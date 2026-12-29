import { createHash } from 'node:crypto';
import type { CoachCall } from '../../shared/coach-observability';
import { queueLimit, type CoachTelemetryStore } from './CoachTelemetryStore';

export const coachTraceId = (row: CoachCall) => createHash('sha256')
  .update('paircoach:' + row.sessionHash12 + ':' + row.callHash12).digest('hex').slice(0, 32);
const spanId = (row: CoachCall) => coachTraceId(row).slice(16);
const unixNanos = (ms: number) => (BigInt(ms) * 1_000_000n).toString();
const nanos = (at: string) => unixNanos(Date.parse(at));
const resource = { attributes: [{key:'service.name',value:{stringValue:'paircoach'}}] };
const scope = {name:'paircoach.coach', version:'1'};

export interface CoachGauge {
  name: string;
  help: string;
  points: {labels?: Record<string, string>; value: number}[];
}

export function localOtlpUrl(value?: string): URL | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') return;
    return new URL('/v1/traces', url);
  } catch { return; }
}

function attributes(obj: object, prefix: string): {key: string; value: object}[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    const name = prefix + '.' + key;
    if (typeof value === 'string') return [{key: name, value: {stringValue: value}}];
    if (typeof value === 'number') return [{key: name, value: Number.isSafeInteger(value) ?
      {intValue: String(value)} : {doubleValue: value}}];
    if (value && typeof value === 'object') return attributes(value, name);
    return [];
  });
}

type SpanBudget = {
  wastedTokens: number | null;
  warmInput: number;
  warmCachedInput: number;
  effectiveAction: number;
  measuredCall: number;
  unmeasuredCall: number;
  costUsdNano: number;
  creditsNano: number;
};

function envelope(rows: CoachCall[], budget: (call: CoachCall) => SpanBudget) {
  return {resourceSpans: [{
    resource,
    scopeSpans: [{scope, spans: rows.map(row => ({
      traceId: coachTraceId(row), spanId: spanId(row), name: 'coach.' + row.reason.toLowerCase(), kind: 1,
      startTimeUnixNano: nanos(row.startedAt),
      // Tempo search needs a positive span duration even for same-millisecond turns.
      endTimeUnixNano: unixNanos(Math.max(Date.parse(row.finishedAt!), Date.parse(row.startedAt) + 1)),
      attributes: attributes({...row,budget:budget(row)}, 'paircoach'),
      status: {code: ['VALIDATION_REJECTED', 'PROVIDER_ERROR', 'TIMEOUT'].includes(row.outcome ?? '') ? 2 : 0}
    }))}]
  }]};
}

function metricsEnvelope(gauges: readonly CoachGauge[]) {
  const timeUnixNano = unixNanos(Date.now());
  return {resourceMetrics:[{resource,scopeMetrics:[{scope,metrics:gauges
    .filter(gauge=>gauge.points.length)
    .map(gauge=>({
      name:'paircoach.coach.'+gauge.name,description:gauge.help,
      gauge:{dataPoints:gauge.points.map(point=>({
        timeUnixNano,asDouble:point.value,
        attributes:Object.entries(point.labels ?? {}).map(([key,value])=>({key,value:{stringValue:value}}))
      }))}
    }))}]}]};
}

type Signal = 'traces' | 'metrics';
type Receipt = 'accepted' | 'partial' | 'retry' | 'rejected';

async function acknowledgement(response: Response, signal: Signal): Promise<Receipt> {
  if (response.status !== 200) {
    await response.body?.cancel();
    const status = response.status;
    return status === 429 || (status >= 500 && status <= 599) ? 'retry' : 'rejected';
  }
  if (!response.body) return 'accepted';
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 16 * 1024) { await reader.cancel(); return 'retry'; }
      chunks.push(Buffer.from(part.value));
    }
  } finally { reader.releaseLock(); }
  if (!size) return 'accepted';
  const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!result || typeof result !== 'object' || Array.isArray(result)) return 'retry';
  const field = signal === 'traces' ? 'rejectedSpans' : 'rejectedDataPoints';
  const count = result.partialSuccess?.[field] ?? 0;
  const rejected = Number(count);
  if (!/^[0-9]+$/.test(String(count)) || !Number.isSafeInteger(rejected)) return 'retry';
  return rejected > 0 ? 'partial' : 'accepted';
}

export class CoachOtlpOutbox {
  private queue: CoachCall[];
  private metricsPending: boolean;
  private pending: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly controller = new AbortController();
  private backoffMs = 1000;
  private closing: Promise<void> | undefined;
  readonly stats = {accepted:0, rejected:0, partial:0, dropped:0, retry:0,
    metrics:{accepted:0,rejected:0,partial:0,retry:0}};

  constructor(private readonly store: CoachTelemetryStore, private readonly endpoint: URL,
      private readonly gauges: () => readonly CoachGauge[],
      private readonly budgetFor: (batch: CoachCall[]) => (call: CoachCall) => SpanBudget,
      private readonly bytes = queueLimit) {
    const saved = store.readQueue();
    this.queue = saved.rows;
    this.metricsPending = saved.metricsPending;
    this.schedule(0);
  }

  get size() { return this.queue.length; }

  private persist(rows: CoachCall[], metricsPending = this.metricsPending) {
    const prefix = '{"metricsPending":'+metricsPending+',"rows":[';
    const suffix = ']}';
    const serialized = rows.map(row => JSON.stringify(row));
    let bytes = serialized.reduce((n,row)=>n+Buffer.byteLength(row)+1,Buffer.byteLength(prefix+suffix));
    if (serialized.length) bytes--;
    let drop = 0;
    while (bytes > this.bytes && drop < serialized.length) bytes -= Buffer.byteLength(serialized[drop++])+1;
    this.store.writeQueue(prefix+serialized.slice(drop).join(',')+suffix);
    this.queue = rows.slice(drop);
    this.metricsPending = metricsPending;
    this.stats.dropped += drop;
  }

  enqueue(row: CoachCall) {
    const index = this.queue.findIndex(call => call.callHash12 === row.callHash12);
    if (index >= 0) this.persist(this.queue.map((call, i) => i === index ? row : call));
    else this.persist([...this.queue, row]);
    if (!this.pending && !this.timer) this.schedule(0);
  }

  update(row: CoachCall) {
    if (this.queue.some(call => call.callHash12 === row.callHash12)) this.enqueue(row);
  }

  private schedule(ms: number) {
    if (this.closing || this.controller.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pending = this.flush().catch(() => this.retry()).finally(() => { this.pending = undefined; });
    }, ms);
    this.timer.unref();
  }

  private retry() {
    this.stats.retry++;
    this.schedule(this.backoffMs);
    this.backoffMs = Math.min(60_000, this.backoffMs * 2);
  }

  private async send(signal: Signal, body: object, deadline: AbortSignal): Promise<Receipt> {
    try {
      const response = await fetch(new URL('/v1/'+signal,this.endpoint), {
        method:'POST', redirect:'error',headers:{'Content-Type':'application/json'},
        signal:deadline,body:JSON.stringify(body)
      });
      return await acknowledgement(response,signal);
    } catch { return 'retry'; }
  }

  private async flush(force = false): Promise<void> {
    const due = (call: CoachCall) => call.intent === 'HINT' && call.reason === 'EDITOR' && call.supersededByEditMs === null
      ? Date.parse(call.startedAt)+30_001 : 0;
    const now = Date.now();
    const batch = this.queue.filter(row=>force || due(row)<=now).slice(0,16);
    const deadline = AbortSignal.any([this.controller.signal,AbortSignal.timeout(2000)]);
    let retry = false;
    if (batch.length) {
      const result = await this.send('traces',envelope(batch,this.budgetFor(batch)),deadline);
      if (result === 'retry') retry = true;
      else {
        const sent = new Set(batch.map(row=>row.callHash12));
        // Acknowledge traces and retain the need to push metrics in one write.
        this.persist(this.queue.filter(row=>!sent.has(row.callHash12)),true);
        this.stats[result] += batch.length;
      }
    }
    if (this.metricsPending) {
      const result = await this.send('metrics',metricsEnvelope(this.gauges()),deadline);
      this.stats.metrics[result]++;
      if (result === 'retry') retry = true;
      else this.persist(this.queue,false);
    }
    if (retry) this.retry();
    else {
      this.backoffMs = 1000;
      if (this.size) this.schedule(Math.max(0,Math.min(...this.queue.map(due))-Date.now()));
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.closing = this.finishClose();
    return this.closing;
  }

  private async finishClose() {
    // Let an admitted batch settle before touching the durable queue again.
    try {
      await this.pending;
      await this.flush(true);
    } catch { this.stats.retry++; }
    finally { this.controller.abort(); }
  }
}

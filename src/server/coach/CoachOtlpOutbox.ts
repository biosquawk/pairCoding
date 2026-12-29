import { createHash } from 'node:crypto';
import type { CoachCall } from '../../shared/coach-observability';
import { queueLimit, type CoachTelemetryStore } from './CoachTelemetryStore';

export const coachTraceId = (row: CoachCall) => createHash('sha256')
  .update('paircoach:' + row.sessionHash12 + ':' + row.callHash12).digest('hex').slice(0, 32);
const spanId = (row: CoachCall) => coachTraceId(row).slice(16);
const nanos = (at: string) => (BigInt(Date.parse(at)) * 1_000_000n).toString();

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

function envelope(rows: CoachCall[]) {
  return {resourceSpans: [{
    resource: { attributes: [{key: 'service.name', value: {stringValue: 'paircoach'}}] },
    scopeSpans: [{scope: {name: 'paircoach.coach', version: '1'}, spans: rows.map(row => ({
      traceId: coachTraceId(row), spanId: spanId(row), name: 'coach.' + row.reason.toLowerCase(), kind: 1,
      startTimeUnixNano: nanos(row.startedAt), endTimeUnixNano: nanos(row.finishedAt!),
      attributes: attributes(row, 'paircoach'),
      status: {code: ['VALIDATION_REJECTED', 'PROVIDER_ERROR', 'TIMEOUT'].includes(row.outcome ?? '') ? 2 : 0}
    }))}]
  }]};
}

async function acknowledgement(response: Response): Promise<'accepted' | 'partial' | 'retry' | 'rejected'> {
  if (response.status !== 200) {
    await response.body?.cancel();
    return [429, 502, 503, 504].includes(response.status) ? 'retry' : 'rejected';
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
  const count = result.partialSuccess?.rejectedSpans ?? 0;
  const rejected = Number(count);
  if (!/^[0-9]+$/.test(String(count)) || !Number.isSafeInteger(rejected)) return 'retry';
  return rejected > 0 ? 'partial' : 'accepted';
}

export class CoachOtlpOutbox {
  private queue: CoachCall[];
  private pending: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly controller = new AbortController();
  private backoffMs = 1000;
  readonly stats = {accepted: 0, rejected: 0, partial: 0, dropped: 0, retry: 0};

  constructor(private readonly store: CoachTelemetryStore, private readonly endpoint: URL,
      private readonly bytes = queueLimit) {
    this.queue = store.readQueue();
    this.schedule(0);
  }

  get size() { return this.queue.length; }

  private persist(rows: CoachCall[]) {
    let serialized = rows.map(row => JSON.stringify(row));
    let bytes = serialized.reduce((n, row) => n + Buffer.byteLength(row) + 1, 1);
    let drop = 0;
    while (bytes > this.bytes && drop < serialized.length) bytes -= Buffer.byteLength(serialized[drop++]) + 1;
    serialized = serialized.slice(drop);
    this.store.writeQueue('[' + serialized.join(',') + ']');
    this.queue = rows.slice(drop);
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
    if (this.controller.signal.aborted) return;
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

  private async flush(): Promise<void> {
    if (!this.size) return;
    const due = (call: CoachCall) => call.intent === 'HINT' && call.reason === 'EDITOR' && call.supersededByEditMs === null
      ? Date.parse(call.startedAt) + 30_001 : 0;
    const now = Date.now();
    const batch = this.queue.filter(row => due(row) <= now).slice(0, 16);
    if (!batch.length) { this.schedule(Math.max(1, Math.min(...this.queue.map(due)) - now)); return; }
    const response = await fetch(this.endpoint, {
      method: 'POST', redirect: 'error', headers: {'Content-Type': 'application/json'},
      signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(2000)]),
      body: JSON.stringify(envelope(batch))
    });
    const result = await acknowledgement(response);
    if (this.controller.signal.aborted) return;
    if (result === 'retry') { this.retry(); return; }
    const sent = new Set(batch.map(row => row.callHash12));
    this.persist(this.queue.filter(row => !sent.has(row.callHash12)));
    this.stats[result] += batch.length;
    this.backoffMs = 1000;
    if (this.size) this.schedule(0);
  }

  async close() {
    this.controller.abort();
    clearTimeout(this.timer);
    await this.pending;
  }
}

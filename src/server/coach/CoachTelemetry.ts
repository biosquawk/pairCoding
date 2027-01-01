import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { CoachCall, CoachIntent, CoachOutcome, CoachSessionSummary, ObservedProvider, ThreadResetReason } from '../../shared/coach-observability';
import { coachOutcomes, observedProviders } from '../../shared/coach-observability';
import { coachFailureCodes, coachHttpFailureCodes } from '../../shared/coachFailure';
import { isCoachModelTier } from '../../shared/coachModel';
import { estimateTokenCredits, tokenUsageReasons, type TokenUsageCall, type TokenUsageReason } from '../../shared/token-usage';
import type { CoachContext } from './context';
import { coachApiSecrets } from './credentials';
import { requestsAnnotations } from './editorRequest';
import { CoachTelemetryStore, type StoredCall } from './CoachTelemetryStore';
import { CoachOtlpOutbox, localOtlpUrl, type CoachGauge } from './CoachOtlpOutbox';

export const hash12 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12);
const ids = new Set<string>([...coachFailureCodes, 'COACH_CODEX_ABORTED', 'COACH_CODEX_FAILED', 'COACH_CODEX_INPUT_LIMIT',
  'COACH_ANALYSIS_TIMEOUT', 'OBSERVABILITY_INTERRUPTED', 'COACH_TURN_ABORTED', 'COACH_EMPTY_RESPONSE',
  'REPORT_GENERATION_TIMEOUT', 'REPORT_PERSIST_FAILED', 'INVALID_REPORT_OUTPUT', 'COACH_PROVIDER_ERROR',
  ...coachHttpFailureCodes]);
const decisionKinds = new Set(['SILENT','HINT','REPLY','EDIT','PROPOSE','MUTE','HISTORY_APPLY','HISTORY_READ']);
const reasons = new Set<string>(['INITIAL','RESUME_OK','IDLE_TIMEOUT','INPUT_BUDGET','TURN_LIMIT','MODEL_CHANGED',
  'SCOPE_CHANGED','ERROR_RECOVERY','STATELESS']);
const emptyTokens: CoachCall['tokens'] = {input:null,cachedInput:null,freshInput:null,output:null,reasoning:null,freshPlusOutput:null,total:null};
const attempts = new AsyncLocalStorage<CoachInvocation>();

export function observeProvider<T>(call: CoachInvocation | undefined, invoke: () => T): T {
  return call ? attempts.run(call, invoke) : invoke();
}

export function currentCoachInvocation(): CoachInvocation | undefined { return attempts.getStore(); }

export function coachIntent(context: Readonly<CoachContext>): CoachIntent {
  const request = context.editorRequest;
  if (!request) return 'CHAT';
  if (request.fullSolution) return 'FULL_SOLUTION';
  return requestsAnnotations(request) ? 'ANNOTATE' : request.intent;
}

export function observedProvider(mode?: string): ObservedProvider {
  return observedProviders.find(provider => provider === mode) ?? 'INJECTED';
}

const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const count = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0 ? Number(v) : null;
const millis = (v: unknown) => number(v) === null ? null : Math.round(Number(v));

function payloadSizes(input: string, instruction: string, schema?: string): NonNullable<CoachCall['payloadBytes']> {
  let payload: Record<string, unknown> | null = null;
  try { payload = JSON.parse(input); }
  catch { /* Plain text contributes to totalInput but has no JSON sections. */ }
  const bytes = (...keys: string[]) => keys.reduce((n, key) =>
    n + (payload?.[key] === undefined ? 0 : Buffer.byteLength(JSON.stringify(payload[key]))), 0);
  return {
    instructions:Buffer.byteLength(instruction), schema:Buffer.byteLength(schema ?? ''),
    documents:bytes('documents','taskExcerpt'), activeFileLines:bytes('activeFileLines'), diffs:bytes('changes'),
    memoryAndSprint:bytes('durableProject','durableProjectChanges','sprint','snapshots','availableSnapshots','recentCoachEdits','previousInterventions'),
    runFacts:bytes('lastRun','lastRunChange','lastRunOutput','runs'),
    chatAndRequest:bytes('messages','question','request','editorRequest','recentChat','chat','applicationTurnRules','fileHistory','view'),
    totalInput:Buffer.byteLength(input)+Buffer.byteLength(instruction)+Buffer.byteLength(schema ?? '')
  };
}

type Pricing = {input: number; cachedInput: number; output: number};
function priceTable(json?: string): Map<string, Pricing> {
  const prices = new Map<string, Pricing>();
  if (!json || json.length > 32_768) return prices;
  try {
    for (const [model, value] of Object.entries(JSON.parse(json))) {
      const rate = value as Pricing;
      if (rate && [rate.input, rate.cachedInput, rate.output].every(v => number(v) !== null && v <= 1_000_000))
        prices.set(model, rate);
    }
  } catch { /* An invalid price table never supplies an estimate. */ }
  return prices;
}

interface BeginCall {
  sessionId: string; projectId: string; exerciseId: string; file?: string | null;
  provider: ObservedProvider; modelTier?: unknown; reason: TokenUsageReason; intent: CoachIntent;
}
interface ProviderFacts {
  model?: string; observedModel?: unknown; effort?: unknown; requestId?: unknown; threadId?: unknown;
  mode?: CoachCall['turnMode']; index?: number; reset?: ThreadResetReason;
  authWaitMs?: number; providerMs?: number; fallbackProviderMs?: number; receipts?: number;
  billingMode?: CoachCall['billingMode'];
}

export class CoachInvocation {
  private readonly start = performance.now();

  constructor(private readonly service: CoachTelemetry, private row: StoredCall) {}

  request(input: string, instruction: string, schema?: string) {
    this.update(call => {
      call.payloadBytes = payloadSizes(input, instruction, schema);
      call.instructionHash12 = hash12(instruction);
      call.schemaHash12 = schema === undefined ? null : hash12(schema);
    });
  }

  provider(facts: ProviderFacts) {
    this.update(call => {
      if (facts.model !== undefined) call.requestedModel = this.service.model(facts.model);
      if (facts.observedModel !== undefined) call.observedModel = this.service.model(facts.observedModel);
      if (typeof facts.requestId === 'string') call.providerRequestId = hash12(facts.requestId);
      if (typeof facts.threadId === 'string') call.threadHash12 = hash12(facts.threadId);
      if (facts.effort !== undefined) call.reasoningEffort =
        ['none','minimal','low','medium','high','xhigh'].find(mode => mode === facts.effort) ?? null;
      if (facts.billingMode !== undefined) call.billingMode = facts.billingMode;
      if (facts.mode) call.turnMode = facts.mode;
      if (facts.reset && reasons.has(facts.reset)) call.threadResetReason = facts.reset;
      if (facts.index !== undefined) call.threadTurnIndex = count(facts.index);
      if (facts.authWaitMs !== undefined) call.timings.authWaitMs = millis(facts.authWaitMs);
      if (facts.providerMs !== undefined) call.timings.providerMs = millis(facts.providerMs);
      else if (facts.fallbackProviderMs !== undefined) call.timings.providerMs ??= millis(facts.fallbackProviderMs);
      if (facts.receipts !== undefined) call.providerReceipts = count(facts.receipts) ?? 0;
    });
  }

  usage(usage: TokenUsageCall) {
    if (usage.status === 'PENDING' ||
        this.row.call.measurementStatus === 'MEASURED' && usage.status !== 'MEASURED') return;
    this.update(call => {
      call.measurementStatus = usage.status;
      if (usage.status !== 'MEASURED' || !usage.counts) return;
      const {inputTokens, cachedInputTokens, outputTokens, reasoningTokens, totalTokens} = usage.counts;
      const input = count(inputTokens), cached = count(cachedInputTokens), output = count(outputTokens);
      const fresh = input !== null && cached !== null && cached <= input ? input - cached : null;
      call.tokens = {input,cachedInput:cached, output, freshInput:fresh,
        reasoning:count(reasoningTokens), freshPlusOutput:fresh === null || output === null ? null : count(fresh + output), total: count(totalTokens)};
      this.service.cost(call, usage);
    }, true, false, true);
  }

  decision(value: unknown) {
    this.update(call => { if (typeof value === 'string' && decisionKinds.has(value)) call.decisionKind = value as CoachCall['decisionKind']; });
  }

  finish(outcome: CoachOutcome, code?: unknown) {
    this.update(call => {
      call.finishedAt = new Date().toISOString();
      call.outcome = outcome;
      call.errorCode = typeof code === 'string' && ids.has(code) ? code : null;
      call.timings.totalTurnMs = millis(performance.now() - this.start);
      if (call.measurementStatus === 'PENDING') call.measurementStatus = 'UNMEASURED';
    }, true, true);
  }

  private update(fn: (call: CoachCall) => void, persist = false, finish = false, lateUsage = false) {
    if (this.row.call.finishedAt && !lateUsage) return;
    this.service.safely(() => {
      const event = structuredClone(this.row);
      fn(event.call);
      if (persist) this.service.record(event, finish);
      this.row = event;
    });
  }
}

export class CoachTelemetry {
  private store?: CoachTelemetryStore;
  private outbox?: CoachOtlpOutbox;
  private ordinal = 0;
  private readonly prices: Map<string, Pricing>;
  private readonly endpoint: URL | undefined;
  private readonly pending = new Map<string, { event: StoredCall; finished: boolean; initial?: StoredCall }>();
  private scheduled?: NodeJS.Immediate;
  private closed = false;
  private storageError = false;
  private dropped = 0;
  private exportError = false;
  private readonly superseded = new Map<string, number>();

  constructor(private readonly directory: string, private readonly options: {
    endpoint?: string; pricing?: string; secrets?: readonly string[];
    segmentBytes?: number; outboxBytes?: number;
  } = {}) {
    this.prices = priceTable(options.pricing);
    this.endpoint = localOtlpUrl(options.endpoint);
  }

  safely(fn: () => void) {
    if (this.closed) return;
    try { fn(); } catch { this.storageError = true; }
  }

  recover() {
    this.safely(() => { if (existsSync(this.directory)) this.open(); });
  }

  private export(fn: () => void) {
    try { fn(); } catch { this.exportError = true; }
  }

  private open() {
    if (this.store || this.closed || this.storageError) return;
    this.store = new CoachTelemetryStore(this.directory, this.options.segmentBytes);
    const rows = this.store.values();
    this.ordinal = Math.max(0, ...rows.map(event => event.call.ordinal));

    const endpoint = this.endpoint, store = this.store;
    if (endpoint) this.export(() => { this.outbox = new CoachOtlpOutbox(store,endpoint,
      ()=>coachGauges(this.calls(),this.health()), batch=>spanBudget(this.calls(),batch), this.options.outboxBytes); });
    for (const event of rows) {
      if (event.call.finishedAt !== null) continue;
      const call: CoachCall = {...event.call, finishedAt:new Date().toISOString(),outcome:'ABORTED',
        errorCode:'OBSERVABILITY_INTERRUPTED', measurementStatus: event.call.measurementStatus === 'PENDING' ? 'UNMEASURED' : event.call.measurementStatus};
      this.write({...event, call}, true);
    }
  }

  model(value: unknown): string | null {
    if (typeof value !== 'string' || value.length > 100) return null;
    const secrets = [...(this.options.secrets ?? []), ...coachApiSecrets()];
    if (secrets.some(secret => secret && value.includes(secret))) return null;
    // Keep known public model naming families. Arbitrary IDs and paths stay opaque.
    const model = value.replace(/^models\//,'');
    return /^(gpt-|codex-|gemini-|claude-|sonnet$|o[134](?:-|$))[a-zA-Z0-9._-]*$/.test(model) ? model : 'sha256:' + hash12(model);
  }

  cost(call: CoachCall, usage: TokenUsageCall) {
    if (call.billingMode === 'subscription') call.estimatedCredits = number(estimateTokenCredits(usage));
    const rate = this.prices.get(call.observedModel ?? '') ?? this.prices.get(call.requestedModel ?? '');
    const {freshInput, cachedInput, output} = call.tokens;
    if (call.billingMode === 'payg_api' && rate && freshInput !== null && cachedInput !== null && output !== null)
      call.estimatedCostUsd = number((freshInput*rate.input + cachedInput*rate.cachedInput + output*rate.output)/1_000_000);
  }

  begin(input: BeginCall): CoachInvocation | undefined {
    let invocation: CoachInvocation | undefined;
    this.safely(() => {
      this.open();
      if (!this.store || this.storageError) return;
      const startedAt = new Date().toISOString();
      const sessionHash12 = hash12(input.sessionId), exerciseId = hash12(input.exerciseId), projectId = hash12(input.projectId);
      const fileHash12 = input.file ? hash12(input.file) : null;
      const call: CoachCall = {
        callHash12:hash12(randomUUID()), ordinal:++this.ordinal, startedAt, finishedAt:null, sessionHash12, projectId, exerciseId,
        threadHash12:null, provider:observedProvider(input.provider), billingMode:['GEMINI','OPENAI_URL'].includes(input.provider) ? 'payg_api' : null,
        modelTier:isCoachModelTier(input.modelTier) ? input.modelTier : null, requestedModel:null, observedModel:null,
        reasoningEffort:null, providerRequestId:null, reason:tokenUsageReasons.includes(input.reason) ? input.reason : 'CHAT',
        intent:input.intent, decisionKind:null, outcome:null, errorCode:null, supersededByEditMs:null,
        turnMode:'stateless', threadTurnIndex:null, threadResetReason:'STATELESS', instructionHash12:null, schemaHash12:null,
        providerReceipts:0, payloadBytes:null, measurementStatus:'PENDING', tokens:{...emptyTokens},
        timings:{authWaitMs:null,providerMs:null,totalTurnMs:null}, estimatedCredits:null, estimatedCostUsd:null
      };
      if (input.reason === 'EDITOR' && input.intent === 'EDIT' && fileHash12)
        this.linkHints({version:1,fileHash12,call});
      const event: StoredCall = {version:1,fileHash12,call};
      this.record(event, false);
      invocation = new CoachInvocation(this, event);
    });
    return invocation;
  }

  private linkHints(edit: StoredCall) {
    for (const prior of this.events()) {
      const hint = prior.call;
      const elapsed = Date.parse(edit.call.startedAt) - Date.parse(hint.startedAt);
      if (elapsed < 0 || elapsed > 30_000 || hint.supersededByEditMs !== null ||
          hint.sessionHash12 !== edit.call.sessionHash12 || hint.projectId !== edit.call.projectId ||
          hint.exerciseId !== edit.call.exerciseId || prior.fileHash12 !== edit.fileHash12 ||
          hint.reason !== 'EDITOR' || hint.intent !== 'HINT') continue;
      if (hint.finishedAt === null) this.superseded.set(hint.callHash12, elapsed);
      const event: StoredCall = {...prior, call:{...hint,supersededByEditMs:elapsed}};
      this.record(event,false);

    }
    while (this.superseded.size > 4096) this.superseded.delete(this.superseded.keys().next().value!);
  }

  private write(event: StoredCall, finished: boolean) {
    if (!this.store?.append(event)) { this.dropped++; return; }
    if (finished) this.export(() => this.outbox?.enqueue(event.call));
    else if (event.call.finishedAt !== null) this.export(() => this.outbox?.update(event.call));
  }

  record(event: StoredCall, finished: boolean) {
    const id = event.call.callHash12;
    const superseded = this.superseded.get(id);
    if (superseded !== undefined) event = {...event,call:{...event.call,supersededByEditMs:superseded}};
    if (finished) this.superseded.delete(id);
    if (this.pending.size >= 256 && !this.pending.has(id)) { this.dropped++; return; }
    const previous = this.pending.get(id);
    // Keep the pending snapshot until it reaches disk. A fast provider may
    // complete before the scheduled writer wakes.
    const initial = previous?.initial ?? (previous?.event.call.measurementStatus === 'PENDING' &&
      event.call.measurementStatus !== 'PENDING' ? previous.event : undefined);
    this.pending.set(id,{event,finished:finished || previous?.finished === true,initial});
    this.scheduled ??= setImmediate(() => this.drain());
  }

  private drain() {
    clearImmediate(this.scheduled);
    this.scheduled = undefined;
    for (const {event,finished,initial} of this.pending.values()) this.safely(() => {
      if (initial) this.write(initial,false);
      this.write(event,finished);
    });
    this.pending.clear();
  }

  private events() {
    const values = new Map(this.store?.values().map(event => [event.call.callHash12,event]));
    for (const [id, {event}] of this.pending) values.set(id,event);
    return [...values.values()];
  }

  calls(): CoachCall[] {
    this.safely(() => this.open());
    return this.events().map(event => structuredClone(event.call)).sort((a,b) => a.ordinal-b.ordinal);
  }

  health() {
    return {storageError:this.storageError, dropped:this.dropped, exportEnabled:!!this.endpoint, exportError:this.exportError,
      exportQueued:this.outbox?.size ?? 0, export:this.outbox?.stats ?? null};
  }

  async close() {
    if (this.closed) return;
    this.drain();
    this.closed = true;
    try { await this.outbox?.close(); }
    finally { try { this.store?.close(); } catch { this.storageError = true; } }
  }
}

const wasted = new Set(['ABORTED','VALIDATION_REJECTED','PROVIDER_ERROR','TIMEOUT']);
const isWasted = (row: CoachCall) => wasted.has(row.outcome ?? '') || row.supersededByEditMs !== null ||
  row.outcome === 'SILENT' && row.errorCode === 'COACH_EMPTY_RESPONSE';
const isEffectiveAction = (row: CoachCall) => row.supersededByEditMs === null &&
  (row.outcome === 'APPLIED' || (row.outcome === 'DELIVERED' && row.decisionKind !== 'HISTORY_READ'));

function knownSum(rows: CoachCall[], get: (row:CoachCall)=>number|null): number | null {
  let total: number | null = null;
  for (const row of rows) { const n = get(row); if (n !== null) total = (total ?? 0) + n; }
  return total;
}
const ratio = (a: number | null, b: number | null) => a !== null && b !== null && b > 0 ? a / b : null;

function warmTurns(rows: CoachCall[]): CoachCall[] {
  const previous = new Map<string, number>();
  return rows.filter(row=>{
    if (row.reason === 'REPORT' || row.reason === 'REPORT_RETRY') return false;
    let warm = (row.threadTurnIndex ?? 0)>1;
    if (row.requestedModel !== null) {
      const key = JSON.stringify([row.sessionHash12,row.provider,row.requestedModel]);
      const at = Date.parse(row.startedAt);
      const elapsed = at-(previous.get(key) ?? -Infinity);
      if (row.turnMode === 'stateless') warm = elapsed>=0 && elapsed<=600_000;
      previous.set(key,at);
    } else if (row.turnMode === 'stateless') warm = false;
    return warm && row.tokens.input !== null && row.tokens.cachedInput !== null;
  });
}

// Keep the KPI predicates identical in session summaries and in the spans
// Grafana filters. Historical batches can outlive the local read window.
function spanBudget(retained: CoachCall[], batch: CoachCall[]) {
  const calls = new Map([...batch,...retained].map(row=>[row.callHash12,row]));
  const warm = new Set(warmTurns([...calls.values()].sort((a,b)=>a.ordinal-b.ordinal)).map(row=>row.callHash12));
  return (row: CoachCall) => ({
    wastedTokens:row.tokens.total === null ? null : isWasted(row) ? row.tokens.total : 0,
    warmInput:warm.has(row.callHash12) ? row.tokens.input ?? 0 : 0,
    warmCachedInput:warm.has(row.callHash12) ? row.tokens.cachedInput ?? 0 : 0,
    effectiveAction:Number(isEffectiveAction(row)),
    measuredCall:Number(row.measurementStatus==='MEASURED'),
    unmeasuredCall:Number(row.measurementStatus==='UNMEASURED'),
    // Use fixed-point attributes for TraceQL aggregations. The per-call
    // estimates retain their original precision in both the span and API.
    costUsdNano:row.estimatedCostUsd === null ? -1 : Math.round(row.estimatedCostUsd*1e9),
    creditsNano:row.estimatedCredits === null ? -1 : Math.round(row.estimatedCredits*1e9)
  });
}

export function summarize(rows: CoachCall[]): CoachSessionSummary {
  const warm = warmTurns(rows);
  const settled = rows.filter(row => row.finishedAt !== null);
  const measured = settled.filter(row => row.tokens.total !== null);
  const fresh = knownSum(settled, row=>row.tokens.freshPlusOutput);
  const actions = settled.filter(isEffectiveAction).length;
  return {sessionHash12:rows[0].sessionHash12, projectId:rows[0].projectId, startedAt:rows[0].startedAt,
    lastActivityAt:rows.reduce((last,row) => [last,row.finishedAt ?? row.startedAt].sort()[1], rows[0].startedAt),
    calls:rows.length, pending:rows.length-settled.length, unmeasured:settled.filter(row=>row.measurementStatus==='UNMEASURED').length,
    measured:measured.length, unknownFresh:settled.filter(row=>row.tokens.freshPlusOutput===null).length,
    priced:settled.filter(row=>row.estimatedCostUsd!==null).length, credited:settled.filter(row=>row.estimatedCredits!==null).length,
    wastedTokenRatio:ratio(knownSum(measured,row=>isWasted(row)?row.tokens.total:0),
      knownSum(measured,row=>row.tokens.total)),
    warmCacheHitRatio:ratio(knownSum(warm,row=>row.tokens.cachedInput),knownSum(warm,row=>row.tokens.input)),
    freshTokensPerAppliedAction:ratio(fresh,actions),
    totalEstimatedCostUsd:knownSum(settled,row=>row.estimatedCostUsd),totalEstimatedCredits:knownSum(settled,row=>row.estimatedCredits)};
}

export function sessionSummaries(rows: CoachCall[]) {
  const sessions = new Map<string, CoachCall[]>();
  for (const row of rows) {
    const existing = sessions.get(row.sessionHash12);
    if (existing) existing.push(row);
    else sessions.set(row.sessionHash12, [row]);
  }
  return [...sessions.values()].map(summarize).sort((a,b)=>b.lastActivityAt.localeCompare(a.lastActivityAt));
}

function coachGauges(rows: CoachCall[], health: ReturnType<CoachTelemetry['health']>): CoachGauge[] {
  const gauges: CoachGauge[] = [];
  const gauge = (name: string, help: string, points: CoachGauge['points']) => gauges.push({name,help,points});
  gauge('calls_retained','Calls in the bounded local retention window.',observedProviders.flatMap(provider =>
    coachOutcomes.map(outcome=>({labels:{provider,outcome},value:rows.filter(row=>row.provider===provider && row.outcome===outcome).length}))));
  gauge('tokens_retained','Known token counts in the bounded local retention window.',observedProviders.flatMap(provider =>
    (['input','cachedInput','freshInput','output','reasoning','total'] as const).flatMap(kind=>{
      const value = knownSum(rows.filter(row=>row.provider===provider),row=>row.tokens[kind]);
      return value === null ? [] : [{labels:{provider,kind},value}];
    })));
  const last = sessionSummaries(rows)[0];
  const metrics = {wasted_token_ratio:last?.wastedTokenRatio,warm_cache_hit_ratio:last?.warmCacheHitRatio,
    fresh_tokens_per_applied_action:last?.freshTokensPerAppliedAction,estimated_cost_usd:last?.totalEstimatedCostUsd,
    estimated_credits:last?.totalEstimatedCredits};
  for (const [key,value] of Object.entries(metrics))
    gauge(key,'Most recently active session within local retention.',value == null ? [] : [{value}]);
  gauge('observations_dropped','Records dropped by the in-process writer since startup.',[{value:health.dropped}]);
  gauge('outbox_dropped','Records evicted by the durable outbox since startup.',[{value:health.export?.dropped ?? 0}]);
  gauge('outbox_queued','Records waiting for the local OTLP collector.',[{value:health.exportQueued}]);
  gauge('storage_error','A telemetry history operation failed since process start.',[{value:Number(health.storageError)}]);
  gauge('outbox_storage_error','A durable outbox operation failed since process start.',[{value:Number(health.exportError)}]);
  return gauges;
}

export function coachMetrics(rows: CoachCall[], health: ReturnType<CoachTelemetry['health']>) {
  return coachGauges(rows,health).map(({name,help,points})=>{
    const metric = 'paircoach_coach_'+name;
    const series = points.map(({labels,value})=> {
      const labelset = labels ? '{'+Object.entries(labels).map(([key,v])=>key+'='+JSON.stringify(v)).join(',')+'}' : '';
      return metric+labelset+' '+value;
    });
    return ['# HELP '+metric+' '+help,'# TYPE '+metric+' gauge',...series].join('\n');
  }).join('\n')+'\n';
}

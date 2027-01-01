import type { CoachModelTier } from './coachModel';
import type { CoachDecision } from './protocol';
import type { TokenUsageReason } from './token-usage';

export const observedProviders = ['CODEX', 'CLAUDE', 'GEMINI', 'OPENAI_URL', 'INJECTED'] as const;
export type ObservedProvider = typeof observedProviders[number];
export const coachOutcomes = ['APPLIED', 'DELIVERED', 'SILENT', 'STALE_FALLBACK', 'ABORTED',
  'VALIDATION_REJECTED', 'PROVIDER_ERROR', 'TIMEOUT'] as const;
export type CoachOutcome = typeof coachOutcomes[number];
export type CoachIntent = 'HINT' | 'EDIT' | 'COMMENT' | 'ANNOTATE' | 'FULL_SOLUTION' | 'CHAT' | 'REPORT';
export type ThreadResetReason = 'INITIAL' | 'RESUME_OK' | 'IDLE_TIMEOUT' | 'INPUT_BUDGET' | 'TURN_LIMIT' |
  'MODEL_CHANGED' | 'SCOPE_CHANGED' | 'ERROR_RECOVERY' | 'STATELESS';

export interface CoachCall {
  callHash12: string;
  ordinal: number;
  startedAt: string;
  finishedAt: string | null;
  sessionHash12: string;
  projectId: string;
  exerciseId: string;
  threadHash12: string | null;
  provider: ObservedProvider;
  billingMode: 'subscription' | 'payg_api' | null;
  modelTier: CoachModelTier | null;
  requestedModel: string | null;
  observedModel: string | null;
  reasoningEffort: string | null;
  providerRequestId: string | null;
  reason: TokenUsageReason;
  intent: CoachIntent;
  decisionKind: CoachDecision['kind'] | null;
  outcome: CoachOutcome | null;
  errorCode: string | null;
  supersededByEditMs: number | null;
  turnMode: 'fresh' | 'resume' | 'stateless';
  threadTurnIndex: number | null;
  threadResetReason: ThreadResetReason;
  instructionHash12: string | null;
  schemaHash12: string | null;
  providerReceipts: number;
  payloadBytes: { instructions: number; schema: number; documents: number; activeFileLines: number;
    diffs: number; memoryAndSprint: number; runFacts: number; chatAndRequest: number; totalInput: number } | null;
  measurementStatus: 'PENDING' | 'MEASURED' | 'UNMEASURED';
  tokens: { input: number | null; cachedInput: number | null; freshInput: number | null;
    output: number | null; reasoning: number | null; freshPlusOutput: number | null; total: number | null };
  timings: { authWaitMs: number | null; providerMs: number | null; totalTurnMs: number | null };
  estimatedCredits: number | null;
  estimatedCostUsd: number | null;
}

export interface CoachSessionSummary {
  sessionHash12: string;
  projectId: string;
  startedAt: string;
  lastActivityAt: string;
  calls: number;
  pending: number;
  unmeasured: number;
  measured: number;
  unknownFresh: number;
  priced: number;
  credited: number;
  wastedTokenRatio: number | null;
  warmCacheHitRatio: number | null;
  freshTokensPerAppliedAction: number | null;
  totalEstimatedCostUsd: number | null;
  totalEstimatedCredits: number | null;
}

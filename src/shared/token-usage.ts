import { array, bool, enumeration, id, integer, nullable, object, string } from './schema-v2';

export const tokenUsageSocketProtocol = 'paircoach-token-usage';
export const tokenUsageReasons = ['CHAT', 'EDITOR', 'EDIT', 'HISTORY', 'RUN', 'START', 'OVERTIME', 'REPORT', 'REPORT_RETRY'] as const;
export type TokenUsageReason = typeof tokenUsageReasons[number];

export interface TokenCounts {
  totalTokens: number;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens?: number | null;
}

export interface TokenUsageCall {
  callId: string;
  provider: 'CODEX' | 'GEMINI';
  model: string;
  reason: TokenUsageReason;
  startedAt: string;
  status: 'PENDING' | 'MEASURED' | 'UNMEASURED';
  counts: TokenCounts | null;
}

export interface TokenUsageTotals extends TokenCounts {
  calls: number;
  pending: number;
  unmeasured: number;
  missingCacheCalls?: number;
  missingReasoningCalls?: number;
  missingCreditCalls?: number;
  freshInputTokens?: number;
  estimatedCredits?: number;
  observedSubtotal?: { inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningTokens: number };
}

export interface TokenUsageView {
  measurementId: string;
  revision: number;
  startedAt: string;
  storageError: boolean;
  session: TokenUsageTotals;
  project: TokenUsageTotals;
  recent: TokenUsageCall[];
}

const date = { type: 'string', format: 'date-time' };
const numbers = { totalTokens: integer(), inputTokens: nullable(integer()), cachedInputTokens: nullable(integer()), outputTokens: nullable(integer()) };
const counts = { ...object({ ...numbers, reasoningTokens: nullable(integer()) }), required: Object.keys(numbers) };
const aggregate = { ...numbers, calls: integer(), pending: integer(), unmeasured: integer() };
const totals = { ...object({ ...aggregate, reasoningTokens: nullable(integer()), missingCacheCalls: integer(),
  missingReasoningCalls: integer(), missingCreditCalls: integer(), freshInputTokens: integer(),
  observedSubtotal: object({ inputTokens: integer(), cachedInputTokens: integer(), outputTokens: integer(), reasoningTokens: integer() }),
  estimatedCredits: { type: 'number', minimum: 0 } }), required: Object.keys(aggregate) };
export const TokenUsageCallSchema = object({
  callId: id, provider: enumeration('CODEX', 'GEMINI'), model: string(128), reason: enumeration(...tokenUsageReasons),
  startedAt: date, status: enumeration('PENDING', 'MEASURED', 'UNMEASURED'), counts: nullable(counts),
});
export const TokenUsageViewSchema = object({
  measurementId: id, revision: integer(), startedAt: date, storageError: bool,
  session: totals, project: totals, recent: array(TokenUsageCallSchema, 12),
});

export function emptyTokenTotals(): TokenUsageTotals {
  return { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, calls: 0, pending: 0, unmeasured: 0 };
}

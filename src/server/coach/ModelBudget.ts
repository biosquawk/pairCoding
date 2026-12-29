import { currentCoachInvocation } from './CoachTelemetry';
import { randomUUID } from 'node:crypto';
import type { TokenUsageCall, TokenUsageReason } from '../../shared/token-usage';

interface TokenUsage {
  totalTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

const isTokenCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function addReported(first?: number, second?: number): number | undefined {
  const parts = [first, second].filter(isTokenCount);
  if (parts.length < 2) return parts[0];
  const total = parts[0] + parts[1];
  return isTokenCount(total) ? total : undefined;
}

export function geminiTokenUsage(usage: {
  promptTokenCount?: number; cachedContentTokenCount?: number;
  toolUsePromptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number;
  totalTokenCount?: number;
} | undefined) {
  if (!usage) return;
  return {
    totalTokens: usage.totalTokenCount,
    inputTokens: addReported(usage.promptTokenCount, usage.toolUsePromptTokenCount),
    cachedInputTokens: usage.cachedContentTokenCount,
    outputTokens: addReported(usage.candidatesTokenCount, usage.thoughtsTokenCount),
    reasoningTokens: usage.thoughtsTokenCount,
  };
}

export class ModelBudget {
  private readonly totals = { calls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, unmeasuredAborts: 0 };

  constructor(private readonly onCall?: (call: TokenUsageCall, measurementId?: string) => void,
    private readonly currentMeasurement?: () => string, readonly auditDirectory?: string) {}

  snapshot() {
    return { ...this.totals };
  }

  start(details?: Pick<TokenUsageCall, 'provider' | 'model' | 'reason'>, measurementId?: string) {
    const measurement = measurementId ?? this.currentMeasurement?.();
    const telemetry = currentCoachInvocation();
    if (details) telemetry?.provider({model: details.model});
    let dispatched = false;
    let settled = false;
    const callId = randomUUID();
    let startedAt: string;
    const publish = (status: TokenUsageCall['status'], counts: TokenUsageCall['counts'] = null) => {
      if (!details) return;
      const call = { ...details, model: details.model.slice(0, 128), callId, startedAt, status, counts };
      telemetry?.usage(call);
      this.onCall?.(call, measurement);
    };
    const markStarted = () => {
      if (settled || dispatched) return;
      dispatched = true;
      this.totals.calls++;
      startedAt = new Date().toISOString();
      publish('PENDING');
    };
    return {
      callId, measurementId: measurement,
      markStarted,
      complete: (usage?: Partial<TokenUsage>) => {
        if (settled) return;
        markStarted();
        settled = true;
        const input = isTokenCount(usage?.inputTokens) ? usage.inputTokens : 0;
        this.totals.inputTokens += input;
        if (isTokenCount(usage?.cachedInputTokens) && usage.cachedInputTokens <= input)
          this.totals.cachedInputTokens += usage.cachedInputTokens;
        if (isTokenCount(usage?.outputTokens)) this.totals.outputTokens += usage.outputTokens;
        const inputTokens = isTokenCount(usage?.inputTokens) ? usage.inputTokens : null;
        const outputTokens = isTokenCount(usage?.outputTokens) ? usage.outputTokens : null;
        const total = isTokenCount(usage?.totalTokens) ? usage.totalTokens :
          inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : undefined;
        if (isTokenCount(total)) {
          const cachedInputTokens = isTokenCount(usage?.cachedInputTokens) && (inputTokens === null || usage.cachedInputTokens <= inputTokens)
            ? usage.cachedInputTokens : null;
          const reasoningTokens = isTokenCount(usage?.reasoningTokens) &&
            (outputTokens === null || usage.reasoningTokens <= outputTokens) ? usage.reasoningTokens : undefined;
          publish('MEASURED', { totalTokens: total, inputTokens, cachedInputTokens, outputTokens,
            ...(reasoningTokens !== undefined && { reasoningTokens }) });
        } else publish('UNMEASURED');
      },
      abort: () => {
        if (settled) return;
        settled = true;
        if (dispatched) {
          this.totals.unmeasuredAborts++;
          publish('UNMEASURED');
        }
      },
    };
  }
}

export function coachTokenReason(context: import('./context').CoachContext): TokenUsageReason {
  if (context.fileHistory?.preview) return 'HISTORY';
  if (context.editorRequest) return 'EDITOR';
  const reason = context.trigger?.reason;
  return reason === 'EDIT' || reason === 'RUN' || reason === 'START' || reason === 'OVERTIME' ? reason : 'CHAT';
}

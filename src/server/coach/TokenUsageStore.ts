import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { emptyTokenTotals, type TokenUsageCall, type TokenUsageTotals, type TokenUsageView } from '../../shared/token-usage';
import { validateTokenUsageCall } from '../../shared/validation-v2';
import { JournalLease } from '../runtime-coordinator/JournalLease';
import { createRecord, readRecord, replaceRecord } from '../runtime-coordinator/storage';
import { recoverCalls } from './CodexCallJournal';

type Entry = TokenUsageCall & { measurementId: string; owner: string };
type State = { version: 1; projectId: string; startedAt: string; revision: number; entries: Entry[] };
const maxBytes = 8 * 1024 * 1024;
const validId = (value: unknown) => typeof value === 'string' && /^[a-z0-9-]{36}$/i.test(value);

// Standard input/output rates from https://learn.chatgpt.com/docs/pricing.
// The estimate applies the requested MVN 10% cache weight, not a billing receipt.
const inputOutputRates: Record<string, readonly [number, number]> = {
  'gpt-6.1-sol': [50, 250], 'gpt-6.1-terra': [25, 125], 'gpt-6-luna': [2.5, 12.5],
  'gpt-5.6-sol': [100, 500], 'gpt-5.6-terra': [50, 300], 'gpt-5.6-luna': [5, 30],
};

function sum(entries: Entry[]): TokenUsageTotals {
  const totals = { ...emptyTokenTotals(), reasoningTokens: 0, missingCacheCalls: 0,
    missingReasoningCalls: 0, missingCreditCalls: 0, freshInputTokens: 0, estimatedCredits: 0 };
  for (const entry of entries) {
    totals.calls++;
    if (entry.status === 'PENDING') totals.pending++;
    else if (entry.status === 'UNMEASURED') totals.unmeasured++;
    const counts = entry.counts;
    if (counts?.cachedInputTokens == null) totals.missingCacheCalls++;
    if (counts?.reasoningTokens == null) totals.missingReasoningCalls++;
    const rate = entry.provider === 'CODEX' ? inputOutputRates[entry.model] : undefined;
    if (!counts || !rate || counts.inputTokens === null || counts.cachedInputTokens === null || counts.outputTokens === null)
      totals.missingCreditCalls++;
    else totals.estimatedCredits += ((counts.inputTokens - counts.cachedInputTokens + 0.1 * counts.cachedInputTokens) * rate[0] +
      counts.outputTokens * rate[1]) / 1_000_000;
    if (!counts) continue;
    totals.totalTokens += counts.totalTokens;
    for (const key of ['inputTokens', 'cachedInputTokens', 'outputTokens'] as const) {
      totals[key] = (totals[key] ?? 0) + (counts[key] ?? 0);
    }
    if (counts.inputTokens !== null && counts.cachedInputTokens !== null)
      totals.freshInputTokens += counts.inputTokens - counts.cachedInputTokens;
    totals.reasoningTokens += counts.reasoningTokens ?? 0;
  }
  return { ...totals, observedSubtotal: {
    inputTokens: totals.inputTokens ?? 0, cachedInputTokens: totals.cachedInputTokens ?? 0,
    outputTokens: totals.outputTokens ?? 0, reasoningTokens: totals.reasoningTokens,
  } };
}

/** Project-local accounting. The lock covers only an atomic read/modify/write, not an AI call. */
export class TokenUsageStore {
  readonly file: string;
  private readonly owner = randomUUID();
  private current: State;
  private lastBytes?: Buffer;
  private storageError = false;
  private readonly unwritten = new Map<string, Entry>();
  private lostReceipts = false;

  constructor(directory: string, private readonly projectId: string) {
    this.file = path.join(directory, 'token-usage.json');
    this.current = { version: 1, projectId, startedAt: new Date().toISOString(), revision: 0, entries: [] };
    const recovered = recoverCalls(directory);
    this.update(state => {
      let changed = false;
      for (const entry of state.entries) {
        if (entry.status === 'PENDING' && entry.owner !== this.owner) {
          entry.status = 'UNMEASURED';
          changed = true;
        }
      }
      for (const { call, measurementId } of recovered) {
        if (!validId(measurementId)) continue;
        const index = state.entries.findIndex(entry => entry.callId === call.callId);
        const previous = state.entries[index];
        if (previous && (previous.measurementId !== measurementId || previous.status === 'MEASURED' || call.status !== 'MEASURED')) continue;
        const entry = { ...call, measurementId, owner: this.owner };
        if (previous) state.entries[index] = entry; else state.entries.push(entry);
        changed = true;
      }
      return changed;
    });
  }

  private update(change: (state: State) => boolean): void {
    try {
      const lease = new JournalLease(this.file + '.lock');
      try {
        const bytes = readRecord(this.file, maxBytes, true);
        const state = bytes && !bytes.equals(this.lastBytes ?? Buffer.alloc(0)) ? this.decode(bytes) : structuredClone(this.current);
        const changed = change(state);
        if (!bytes || changed) {
          lease.assertCurrent();
          state.revision++;
          const next = Buffer.from(JSON.stringify(state) + '\n');
          if (next.length > maxBytes) throw Error('Token usage storage limit');
          if (bytes) replaceRecord(this.file, next); else createRecord(this.file, next);
          this.lastBytes = next;
        } else {
          this.lastBytes = bytes;
        }
        this.current = state;
        this.storageError = false;
      } finally { lease.close(); }
    } catch { this.storageError = true; }
  }

  private decode(bytes: Buffer): State {
    const state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as State;
    if (state.version !== 1 || state.projectId !== this.projectId || !Number.isSafeInteger(state.revision) ||
        state.revision < 1 || !Number.isFinite(Date.parse(state.startedAt)) || !Array.isArray(state.entries))
      throw Error('Invalid token usage record');
    const seen = new Set<string>();
    for (const { measurementId, owner, ...call } of state.entries) {
      if (!validId(measurementId) || !validId(owner) || !validateTokenUsageCall(call) || seen.has(call.callId))
        throw Error('Invalid token usage call');
      seen.add(call.callId);
    }
    return state;
  }

  record(measurementId: string, call: TokenUsageCall): void {
    this.unwritten.set(call.callId, { ...call, measurementId, owner: this.owner });
    if (this.unwritten.size > 256) {
      this.unwritten.delete(this.unwritten.keys().next().value!);
      this.lostReceipts = true;
    }
    this.update(state => {
      let changed = false;
      for (const entry of this.unwritten.values()) {
        const known = state.entries.findIndex(previous => previous.callId === entry.callId);
        if (known === -1) {
          state.entries.push(entry);
          changed = true;
          continue;
        }
        const previous = state.entries[known];
        if (previous.owner !== entry.owner || previous.measurementId !== entry.measurementId || previous.status === 'MEASURED' ||
            entry.status === 'PENDING' || previous.status === entry.status) continue;
        state.entries[known] = entry;
        changed = true;
      }
      return changed;
    });
    if (!this.storageError) this.unwritten.clear();
  }

  snapshot(measurementId: string): TokenUsageView {
    const entries = this.current.entries;
    const session = entries.filter(entry => entry.measurementId === measurementId);
    return { measurementId, revision: this.current.revision, startedAt: this.current.startedAt, storageError: this.storageError || this.lostReceipts,
      session: sum(session), project: sum(entries), recent: entries.slice(-12).reverse().map(({ measurementId, owner, ...call })=>call) };
  }
}

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { emptyTokenTotals, estimateTokenCredits, type TokenUsageCall, type TokenUsageTotals, type TokenUsageView } from '../../shared/token-usage';
import { validateTokenUsageCall } from '../../shared/validation-v2';
import { JournalLease } from '../runtime-coordinator/JournalLease';
import { createRecord, readRecord, replaceRecord } from '../runtime-coordinator/storage';
import { recoverCalls } from './CodexCallJournal';

type Entry = TokenUsageCall & { measurementId: string; owner: string };
type State = { version: 1; projectId: string; startedAt: string; revision: number; entries: Entry[] };
const maxBytes = 8 * 1024 * 1024;
const validId = (value: unknown) => typeof value === 'string' && /^[a-z0-9-]{36}$/i.test(value);
const tokenFields = ['inputTokens', 'cachedInputTokens', 'outputTokens'] as const;
const receiptOrder = { PENDING: 0, UNMEASURED: 1, MEASURED: 2 } as const;

function advancesReceipt(previous: Entry, next: Entry): boolean {
  return previous.owner === next.owner && previous.measurementId === next.measurementId &&
    receiptOrder[previous.status] < receiptOrder[next.status];
}

function sum(entries: Entry[]): TokenUsageTotals {
  const totals = { ...emptyTokenTotals(), reasoningTokens: 0, missingCacheCalls: 0,
    missingReasoningCalls: 0, missingCreditCalls: 0, freshInputTokens: 0, estimatedCredits: 0 };
  const missingFields = new Set<(typeof tokenFields)[number]>();
  for (const entry of entries) {
    totals.calls++;
    if (entry.status === 'PENDING') totals.pending++;
    else if (entry.status === 'UNMEASURED') totals.unmeasured++;
    const counts = entry.counts;
    if (counts?.cachedInputTokens == null) totals.missingCacheCalls++;
    if (counts?.reasoningTokens == null) totals.missingReasoningCalls++;
    const credits = estimateTokenCredits(entry);
    if (credits === undefined) totals.missingCreditCalls++;
    else totals.estimatedCredits += credits;
    if (!counts) continue;
    totals.totalTokens += counts.totalTokens;
    for (const key of tokenFields) {
      const count = counts[key];
      if (count === null) missingFields.add(key);
      else totals[key] = (totals[key] ?? 0) + count;
    }
    if (counts.inputTokens !== null && counts.cachedInputTokens !== null)
      totals.freshInputTokens += counts.inputTokens - counts.cachedInputTokens;
    totals.reasoningTokens += counts.reasoningTokens ?? 0;
  }
  const observedSubtotal = {
    inputTokens: totals.inputTokens ?? 0, cachedInputTokens: totals.cachedInputTokens ?? 0,
    outputTokens: totals.outputTokens ?? 0, reasoningTokens: totals.reasoningTokens,
  };
  for (const field of missingFields) totals[field] = null;
  return { ...totals, observedSubtotal };
}

/** Project-local accounting. The lock covers only an atomic read/modify/write, not an AI call. */
export class TokenUsageStore {
  readonly file: string;
  private readonly owner = randomUUID();
  private current: State;
  private summary?: Omit<TokenUsageView, 'storageError'>;
  private lastBytes?: Buffer;
  private storageError = false;
  private startupRecovery?: ReturnType<typeof recoverCalls>;
  private readonly unwritten = new Map<string, Entry>();
  private lostReceipts = false;

  constructor(directory: string, private readonly projectId: string) {
    this.file = path.join(directory, 'token-usage.json');
    this.current = { version: 1, projectId, startedAt: new Date().toISOString(), revision: 0, entries: [] };
    try {
      const saved = readRecord(this.file, maxBytes, true);
      if (saved) {
        this.current = this.decode(saved);
        this.lastBytes = saved;
      }
    } catch { /* Invalid ledger bytes cannot suppress journal recovery. */ }
    const settled = new Set(this.current.entries.filter(entry => entry.status === 'MEASURED').map(entry => entry.callId));
    this.startupRecovery = recoverCalls(directory, settled);
    this.flushBufferedReceipts();
  }

  private reconcileStartupReceipts(entries: Entry[], recovered: ReturnType<typeof recoverCalls>): boolean {
    let changed = false;
    const indices = new Map<string, number>();
    for (const [index, entry] of entries.entries()) {
      indices.set(entry.callId, index);
      if (entry.status === 'PENDING' && entry.owner !== this.owner) {
        entry.status = 'UNMEASURED';
        changed = true;
      }
    }
    for (const { call, measurementId } of recovered) {
      if (!validId(measurementId)) continue;
      const index = indices.get(call.callId);
      const previous = index === undefined ? undefined : entries[index];
      if (previous && (previous.measurementId !== measurementId || previous.status === 'MEASURED' || call.status !== 'MEASURED')) continue;
      const entry = { ...call, measurementId, owner: this.owner };
      if (index === undefined) {
        indices.set(call.callId, entries.length);
        entries.push(entry);
      } else entries[index] = entry;
      changed = true;
    }
    return changed;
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
        this.summary = undefined;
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
    const entry = { ...call, measurementId, owner: this.owner };
    const previous = this.unwritten.get(call.callId);
    if (!previous || advancesReceipt(previous, entry)) {
      this.unwritten.set(call.callId, entry);
      this.summary = undefined;
      if (this.unwritten.size > 256) {
        this.unwritten.delete(this.unwritten.keys().next().value!);
        this.lostReceipts = true;
      }
    }
    this.flushBufferedReceipts();
  }

  private flushBufferedReceipts(): void {
    const recovered = this.startupRecovery;
    if (!recovered && !this.unwritten.size) return;
    this.update(({ entries }) => {
      const reconciled = recovered ? this.reconcileStartupReceipts(entries, recovered) : false;
      return this.applyBufferedReceipts(entries) || reconciled;
    });
    if (!this.storageError) {
      this.startupRecovery = undefined;
      this.unwritten.clear();
    }
  }

  private applyBufferedReceipts(entries: Entry[]): boolean {
    let changed = false;
    for (const entry of this.unwritten.values()) {
      const known = entries.findIndex(previous => previous.callId === entry.callId);
      if (known === -1) {
        entries.push(entry);
        changed = true;
        continue;
      }
      if (!advancesReceipt(entries[known], entry)) continue;
      entries[known] = entry;
      changed = true;
    }
    return changed;
  }

  snapshot(measurementId: string): TokenUsageView {
    // A client reconnect can persist existing receipts even when the coach is idle.
    this.flushBufferedReceipts();
    if (this.summary?.measurementId !== measurementId) {
      const { revision, startedAt } = this.current;
      let entries = this.current.entries;
      if (this.startupRecovery) {
        // Project the known receipts while retaining the original ledger for a later retry.
        entries = entries.map(entry => ({ ...entry }));
        this.reconcileStartupReceipts(entries, this.startupRecovery);
      } else if (this.unwritten.size) {
        entries = [...entries];
      }
      this.applyBufferedReceipts(entries);
      const session = entries.filter(entry => entry.measurementId === measurementId);
      // Recovery can append a historical receipt after newer calls.
      const recent = [...entries].reverse().sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
      this.summary = {
        measurementId, revision, startedAt, session: sum(session), project: sum(entries),
        recent: recent.slice(0, 12).map(({ measurementId, owner, ...call }) => call),
      };
    }
    return structuredClone({ ...this.summary, storageError: this.storageError || this.lostReceipts });
  }
}

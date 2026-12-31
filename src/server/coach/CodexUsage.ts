import fs from 'node:fs/promises';
import path from 'node:path';
import { canonical } from '../runtime-coordinator/storage';

export type NativeUsage = { inputTokens: number; cachedInputTokens?: number; outputTokens: number; reasoningTokens?: number };
export type InvocationUsage = { total: NativeUsage; last: NativeUsage };
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
export const isNativeThreadId = (id: string | undefined): id is string => !!id && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);

export function nativeUsage(value: any): NativeUsage | undefined {
  if (!count(value?.input_tokens) || !count(value?.output_tokens)) return;
  const cached = value.cached_input_tokens ?? value.input_tokens_details?.cached_tokens;
  const reasoning = value.reasoning_output_tokens ?? value.reasoning_tokens ?? value.output_tokens_details?.reasoning_tokens;
  return { inputTokens: value.input_tokens, outputTokens: value.output_tokens,
    cachedInputTokens: count(cached) && cached <= value.input_tokens ? cached : undefined,
    reasoningTokens: count(reasoning) && reasoning <= value.output_tokens ? reasoning : undefined };
}

export async function locateRollout(home: string, threadId?: string) {
  if (!isNativeThreadId(threadId)) return;
  const root = path.join(home, 'sessions');
  const candidates = (await fs.readdir(root, { recursive: true, withFileTypes: true }).catch(() => []))
    .filter(file => file.isFile() && file.name.endsWith('-' + threadId + '.jsonl'));
  if (candidates.length !== 1) return;
  const file = path.join(candidates[0].parentPath, candidates[0].name);
  const { size, dev, ino } = await fs.stat(file);
  return { file, size, dev, ino };
}

type Rollout = NonNullable<Awaited<ReturnType<typeof locateRollout>>>;

export function turnUsageOffset(rollout: Rollout, resumed: boolean, previous?: Rollout): number | undefined {
  if (!resumed) return 0;
  // A resumed thread can already contain other turns. Read an appended suffix
  // only when the file has the same identity as before spawning the CLI.
  if (previous?.file === rollout.file && previous.dev === rollout.dev && previous.ino === rollout.ino)
    return previous.size;
}

const addOptional = (left: number | undefined, right: number | undefined): number | undefined =>
  left === undefined || right === undefined ? undefined : left + right;

function rolloutPayload(line: string) {
  const event = JSON.parse(line);
  return event.type === 'event_msg' ? event.payload : undefined;
}

function sumUsageReceipts(lines: string[], receipts: Set<string>): InvocationUsage | undefined {
  let started = false;
  let total: NativeUsage | undefined;
  let last: NativeUsage | undefined;
  for (const line of lines) {
    if (!line) continue;
    const item = rolloutPayload(line);
    if (item?.type === 'task_started') {
      started = true;
      continue;
    }
    if (!started || item?.type !== 'token_count') continue;
    const usage = nativeUsage(item.info?.last_token_usage);
    const cumulative = item.info?.total_token_usage;
    if (!usage || cumulative === undefined) continue;
    const receipt = canonical(cumulative);
    if (receipts.has(receipt)) continue;
    receipts.add(receipt);
    last = usage;
    total = total ? {
      inputTokens: total.inputTokens + usage.inputTokens,
      outputTokens: total.outputTokens + usage.outputTokens,
      cachedInputTokens: addOptional(total.cachedInputTokens, usage.cachedInputTokens),
      reasoningTokens: addOptional(total.reasoningTokens, usage.reasoningTokens),
    } : usage;
  }
  if (total && last) return {total, last};
}

/** Codex 0.174 emits thread totals to stdout on resume. The local rollout also
 * records response-level receipts, so prior turns never enter the calculation. */
export async function readTurnUsage(rollout: Rollout, previousSize = 0): Promise<InvocationUsage | undefined> {
  const { file, size } = rollout;
  const handle = await fs.open(file, 'r');
  try {
    const opened = await handle.stat();
    if (opened.dev !== rollout.dev || opened.ino !== rollout.ino || opened.size < size) return;
    const start = Math.max(0, size - 2 * 1024 * 1024);
    if (previousSize < start || previousSize >= size) return;
    const bytes = Buffer.alloc(size - start);
    const {bytesRead} = await handle.read(bytes, 0, bytes.length, start);
    if (bytesRead !== bytes.length) return;
    const boundary = previousSize - start;
    const earlier = bytes.toString('utf8', 0, boundary).split('\n');
    earlier.pop();
    if (start > 0) earlier.shift();
    const receipts = new Set<string>();
    // Resuming can repeat a usage event already written before this invocation.
    // Its cumulative receipt identifies the replay without adding prior tokens.
    for (const line of earlier) {
      if (!line) continue;
      try {
        const item = rolloutPayload(line);
        const cumulative = item?.info?.total_token_usage;
        if (item?.type === 'token_count' && cumulative !== undefined) receipts.add(canonical(cumulative));
      } catch { /* Earlier malformed records cannot contribute a receipt. */ }
    }
    const lines = bytes.toString('utf8', boundary).split('\n');
    lines.pop();
    return sumUsageReceipts(lines, receipts);
  } finally { await handle.close(); }
}

export async function readInvocationUsage({ home, threadId, resumeId, previousRollout, completed, stdoutUsage }: {
  home: string;
  threadId?: string;
  resumeId?: string;
  previousRollout?: Rollout;
  completed: boolean;
  stdoutUsage?: NativeUsage;
}): Promise<InvocationUsage | undefined> {
  // A resumed CLI can record usage before its stdout delivers thread.started.
  // The pre-launch rollout identity and offset still bound that receipt to this invocation.
  const rollout = await locateRollout(home, threadId ?? resumeId).catch(() => undefined);
  const offset = rollout ? turnUsageOffset(rollout, !!resumeId, previousRollout) : undefined;
  const fromRollout = rollout && offset !== undefined
    ? await readTurnUsage(rollout, offset).catch(() => undefined) : undefined;
  if (fromRollout || !completed) return fromRollout;
  // A fresh CLI invocation has no historical charges, even if its rollout
  // lacks a usable receipt. Native resumes can emit lifetime totals instead.
  if (stdoutUsage && (!resumeId || !isNativeThreadId(resumeId) && !rollout && !previousRollout))
    return {total:stdoutUsage, last:stdoutUsage};
}

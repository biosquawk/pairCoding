import fs from 'node:fs';
import path from 'node:path';
import type { TokenUsageCall } from '../../shared/token-usage';
import { validateTokenUsageCall } from '../../shared/validation-v2';
import { JournalLease } from '../runtime-coordinator/JournalLease';
import { createRecord, privateDirectory, readRecord, replaceRecord } from '../runtime-coordinator/storage';

type Launch = Pick<TokenUsageCall, 'callId' | 'provider' | 'model' | 'reason' | 'startedAt'> & { measurementId: string };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');
const dirname = /^(\d+)-[a-f0-9-]{36}$/u;
const safeThreadId = (id: string) => /^[a-zA-Z0-9_-]{1,128}$/u.test(id) ? id : null;

export function journalCodexCall(directory: string, launch: Launch) {
  const root = path.join(directory, 'codex-calls');
  privateDirectory(root);
  const allocator = new JournalLease(path.join(root, 'ordinal.lock'));
  let callDirectory: string;
  let live: JournalLease;
  const status = { authWaitMs: null as number | null, processMs: null as number | null,
    exitCode: null as number | null, sessionStarted: false, threadId: null as string | null, errorCode: null as string | null,
    lastEventType: null as string | null, lastItemType: null as string | null };
  try {
    const ordinal = fs.readdirSync(root).reduce((max, name) => Math.max(max, +(dirname.exec(name)?.[1] ?? 0)), 0) + 1;
    callDirectory = path.join(root, `${String(ordinal).padStart(6, '0')}-${launch.callId}`);
    privateDirectory(callDirectory);
    live = new JournalLease(path.join(callDirectory, 'active.lock'));
    try {
      createRecord(path.join(callDirectory, 'launch.json'), encode(launch));
      createRecord(path.join(callDirectory, 'events.jsonl'), Buffer.alloc(0));
      createRecord(path.join(callDirectory, 'status.json'), encode(status));
    } catch (error) { live.close(); throw error; }
  } finally { allocator.close(); }
  const append = (value: unknown) => {
    live.assertCurrent();
    const fd = fs.openSync(path.join(callDirectory, 'events.jsonl'), fs.constants.O_APPEND | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try { fs.writeFileSync(fd, encode(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  };
  return {
    waited(authWaitMs: number) { status.authWaitMs = authWaitMs; },
    started() {
      if (status.sessionStarted) return;
      status.sessionStarted = true;
      append({ type: 'started' });
    },
    thread(id: string) { status.threadId = safeThreadId(id); },
    event(type: unknown, itemType: unknown) {
      const name = (value: unknown) => typeof value === 'string' && /^[a-z][a-z0-9._]{0,63}$/.test(value) ? value : null;
      status.lastEventType = name(type);
      status.lastItemType = name(itemType) ?? status.lastItemType;
    },
    measured(counts: TokenUsageCall['counts']) { append({ type: 'usage', counts }); },
    close(exitCode: number | null, processMs: number | null, errorCode?: string) {
      try {
        Object.assign(status, { exitCode, processMs, errorCode: errorCode && /^COACH_[A-Z0-9_]+$/.test(errorCode) ? errorCode : null });
        replaceRecord(path.join(callDirectory, 'status.json'), encode(status));
      } finally { live.close(); }
    },
  };
}

export function recoverCalls(directory: string, settled?: ReadonlySet<string>): Array<{ call: TokenUsageCall; measurementId: string }> {
  const root = path.join(directory, 'codex-calls');
  if (!fs.existsSync(root)) return [];
  const calls: ReturnType<typeof recoverCalls> = [];
  for (const name of fs.readdirSync(root).filter(name => dirname.test(name)).sort()) {
    const callId = name.slice(name.indexOf('-') + 1);
    if (settled?.has(callId)) continue;
    const callDirectory = path.join(root, name);
    try {
      const live = new JournalLease(path.join(callDirectory, 'active.lock'));
      try {
        const { measurementId, ...launch } = JSON.parse(readRecord(path.join(callDirectory, 'launch.json'), 4096)!.toString());
        if (typeof measurementId !== 'string' || callId !== launch.callId) continue;
        const lines = readRecord(path.join(callDirectory, 'events.jsonl'), 65536)!.toString().split('\n');
        let started = false, counts: TokenUsageCall['counts'] = null;
        for (const line of lines.slice(0, -1)) {
          const event = JSON.parse(line);
          if (event.type === 'started') started = true;
          if (event.type === 'usage') counts = event.counts;
        }
        if (!started && !counts) continue;
        const call = { ...launch, status: counts ? 'MEASURED' : 'UNMEASURED', counts };
        if (validateTokenUsageCall(call)) calls.push({ measurementId, call });
      } finally { live.close(); }
    } catch { /* An active call or an incomplete artifact is not a usage receipt. */ }
  }
  return calls;
}

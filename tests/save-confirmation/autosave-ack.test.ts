/** Public LiveBackend contract with controlled HTTP/WS, local storage and ordered server frames. */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { LiveBackend, type LiveOptions } from '../../src/services/LiveBackend';
import type { ServerMessage, ServerPayloads } from '../../src/services/liveTypes';
import { bundle, doc } from '../frontend-cutover/fixtures';

const path = 'main.txt';
const other = 'other.txt';
const local = 'first local edit';
const newer = 'newer local edit';
const external = 'independently updated disk';

type SaveFrame = { messageId: string; type: 'CODE_CHANGED'; payload: { path: string; content: string; baseVersion: number } };
type ReadyFrame = { type: 'CONTROL_READY'; payload: { requestId: string; workspaceVersion: number; ready: boolean } };

async function fixture(t: TestContext) {
  const snapshot = { ...bundle(), languageBootstrap: { connectionGeneration: 'local', shadowGeneration: 'view',
    provider: 'builtin' as const, features: { completion: true, diagnostics: false } } };
  snapshot.project.files.push({ path: other, kind: 'FILE', version: 1 });
  const values = new Map<string, string>();
  const files = new Map([[path, doc()], [other, doc(other, 'second file')]]);
  const sent: (SaveFrame | ReadyFrame | { type: 'OTHER' })[] = [];
  const reads: string[] = [];
  let heldRead: Promise<Response> | undefined;
  const holdRead = () => {
    let deliver!: (response: Response) => void;
    heldRead = new Promise(resolve => { deliver = resolve; });
    return deliver;
  };
  let readyState: WebSocket['readyState'] = 1;
  const socket: ReturnType<NonNullable<LiveOptions['socket']>> = { get readyState() { return readyState; },
    onopen: null, onerror: null, onmessage: null, onclose: null,
    send(raw: string) { sent.push(JSON.parse(raw)); }, close() { readyState = 3; } };
  const backend = new LiveBackend({ token: 'fixture-token', clientId: 'student-tab', socket: () => socket,
    storage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); },
      removeItem: key => { values.delete(key); } },
    fetch: async input => {
      const url = new URL(String(input));
      switch (url.pathname) {
        case '/api/durable-project': return Response.json({ durableProject: null, locale: 'pl', projectError: null });
        case '/api/project': return Response.json(snapshot.project);
        case '/api/session': return Response.json(snapshot.session);
        case '/api/snapshots': return Response.json([]);
        case '/api/file': {
          const file = url.searchParams.get('path')!;
          reads.push(file);
          if (file === path && heldRead) return heldRead;
          return files.has(file) ? Response.json(files.get(file)) : new Response(null, { status: 404 });
        }
        default: throw new Error(`Unexpected fixture request: ${url.pathname}`);
      }
    } });
  t.after(() => backend.close());
  let seq = 0;
  function receive<K extends keyof ServerPayloads>(type: K, payload: ServerPayloads[K], messageId = `receipt-${seq + 1}`) {
    backend.receive({ protocolVersion: '3.0', sessionId: snapshot.session.sessionId, seq: ++seq, messageId, type, payload } as ServerMessage);
  }
  await backend.connect();
  receive('SESSION_SNAPSHOT', snapshot as ServerPayloads['SESSION_SNAPSHOT']);
  await setImmediate();
  assert.equal(backend.getState().isOffline, false);
  const events: string[] = [];
  const binding = backend.getEditorLanguageBinding();
  assert.ok(binding);
  binding.subscribe(event => events.push(event.type));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const writes = () => sent.filter(frame => frame.type === 'CODE_CHANGED');
  const ready = () => sent.filter(frame => frame.type === 'CONTROL_READY').map(frame => frame.payload);
  const file = (name = path) => backend.getState().files.find(entry => entry.path === name);
  const draft = () => {
    const record = [...values].find(([key]) => key.startsWith('paircoach:draft:v3:') && !key.includes(':conflict:'));
    return record ? JSON.parse(record[1])[path] : undefined;
  };
  const first = () => {
    backend.saveFileContent(path, local);
    t.mock.timers.tick(150);
    const [current] = writes();
    assert.deepEqual(current?.payload, { path, content: local, baseVersion: 1, controlEpoch: 0, editKind: 'TYPING' });
    return current;
  };
  const ack = (save: SaveFrame, overrides: Partial<ServerPayloads['ACK']> = {}, receiptId?: string) =>
    receive('ACK', { replyTo: save.messageId, status: 'OK', documentVersion: 2, workspaceVersion: 2, controlEpoch: 0,
      error: null, ...overrides }, receiptId);
  const prepare = () => receive('CONTROL_PREPARE', { requestId: 'takeover', purpose: 'demo', path, basedOnWorkspaceVersion: 1 });
  const control = (controlEpoch: number, writeOwner: 'STUDENT' | 'COACH' = 'STUDENT') => receive('CONTROL_STATE', {
    controlEpoch, writeOwner, coachMode: writeOwner === 'COACH' ? 'INTERVENING' : 'ACTIVE_WATCHING',
    cooldownAfterVeto: false, interventionId: writeOwner === 'COACH' ? 'demo' : null, purpose: null,
  });
  return { backend, files, reads, events, writes, ready, file, draft, first, ack, prepare, receive, control, holdRead };
}

test('an unrelated reply does not settle a save; a replay after success cannot settle a newer flight', async t => {
  const f = await fixture(t);
  const first = f.first();
  f.ack(first, { replyTo: 'another-client-command' });
  assert.deepEqual(f.draft(), { content: local, baseVersion: 1 });
  assert.deepEqual(f.backend.getState().pendingPaths, [path]);
  assert.equal(f.events.includes('AUTOSAVE_ACK'), false);
  f.ack(first, {}, 'original-save-receipt');
  assert.equal(f.draft(), undefined);
  assert.deepEqual(f.backend.getState().pendingPaths, []);
  assert.equal(f.file()?.version, 2);
  assert.equal(f.file()?.content, local);

  f.backend.saveFileContent(path, newer);
  t.mock.timers.tick(150);
  const second = f.writes()[1];
  f.ack(first, { status: 'DUPLICATE' }, 'original-save-receipt');
  assert.deepEqual(f.draft(), { content: newer, baseVersion: 2 });
  assert.equal(f.events.filter(event => event === 'AUTOSAVE_ACK').length, 1);
  f.ack(second, { documentVersion: 3, workspaceVersion: 3 });
  assert.deepEqual(f.backend.getState().pendingPaths, []);
  assert.equal(f.file()?.version, 3);
  assert.equal(f.file()?.content, newer);
});

test('a first receipt may be an exact ledger DUPLICATE; during prepare the latest bytes need their own ACK', async t => {
  const f = await fixture(t);
  const first = f.first();
  f.backend.saveFileContent(path, newer);
  f.prepare();
  assert.deepEqual(f.ready(), []);
  f.ack(first, { status: 'DUPLICATE' });
  const [_, second] = f.writes();
  assert.equal(second.payload.content, newer);
  assert.equal(second.payload.baseVersion, 2);
  assert.notEqual(second.messageId, first.messageId);
  assert.deepEqual(f.ready(), []);
  assert.deepEqual(f.draft(), { content: newer, baseVersion: 2 });
  f.ack(second, { documentVersion: 3, workspaceVersion: 3 });
  assert.deepEqual(f.ready(), [{ requestId: 'takeover', workspaceVersion: 3, ready: true }]);
  assert.equal(f.draft(), undefined);
});

const invalidReceipts: [string, Partial<ServerPayloads['ACK']>][] = [
  ['stale document version', { documentVersion: 1, status: 'DUPLICATE' }],
  ['stale workspace version', { workspaceVersion: 1 }],
  ['wrong control epoch', { controlEpoch: 1, workspaceVersion: 9 }],
  ['explicit rejection', { status: 'REJECTED', documentVersion: null, workspaceVersion: 1,
    error: { code: 'VERSION_CONFLICT', message: 'fixture rejection', currentVersion: 1, retryable: false, requestId: null } }],
  ['malformed envelope', { documentVersion: 2.5 }],
];
for (const [reason, overrides] of invalidReceipts) test(`${reason} preserves the draft and denies prepared takeover`, async t => {
  const f = await fixture(t);
  const save = f.first();
  f.prepare();
  f.ack(save, overrides);
  await setImmediate();
  assert.deepEqual(f.backend.getState().pendingPaths, [path]);
  assert.deepEqual(f.draft(), { content: local, baseVersion: 1 });
  assert.equal(f.file()?.version, 1);
  assert.equal(f.backend.getState().workspaceVersion, 1);
  assert.deepEqual(f.ready(), [{ requestId: 'takeover', workspaceVersion: 1, ready: false }]);
  assert.equal(f.events.includes('AUTOSAVE_ACK'), false);
  if (reason === 'explicit rejection') {
    assert.match(f.backend.getState().connectionError ?? '', /VERSION_CONFLICT/);
    assert.equal(f.reads.at(-1), path);
  }
  t.mock.timers.tick(300);
  assert.equal(f.writes().length, 1);
});

test('late save ACK cannot overwrite a newer externally observed document after changing tabs', async t => {
  const f = await fixture(t);
  const save = f.first();
  await f.backend.selectFile(other);
  f.prepare();
  const disk = { ...doc(path, external, 3), languageId: 'plaintext' as const, eol: 'LF' as const };
  f.files.set(path, disk);
  f.receive('EXTERNAL_FILE_SYNC', { operation: 'UPDATED', path, version: 3, workspaceVersion: 3, document: disk });
  f.ack(save);
  assert.equal(f.backend.getState().activePath, other);
  assert.equal(f.backend.getState().workspaceVersion, 3);
  assert.equal(f.file(other)?.content, 'second file');
  assert.deepEqual(f.draft(), { content: local, baseVersion: 1 });
  assert.equal(f.events.includes('AUTOSAVE_ACK'), false);
  assert.deepEqual(f.ready(), [{ requestId: 'takeover', workspaceVersion: 3, ready: false }]);
  assert.equal(f.backend.getState().fileConflict?.diskContent, external);
  await f.backend.resolveConflict('LOAD_DISK');
  assert.equal(f.file()?.content, external);
  assert.equal(f.file()?.version, 3);
});

test('late ACK cannot resurrect a deleted file or discard the local recovery copy', async t => {
  const f = await fixture(t);
  const save = f.first();
  f.prepare();
  f.files.delete(path);
  f.receive('EXTERNAL_FILE_SYNC', { operation: 'DELETED', path, version: 2, workspaceVersion: 2, document: null });
  f.ack(save);
  assert.deepEqual(f.draft(), { content: local, baseVersion: 1 });
  assert.equal(f.backend.getState().fileConflict?.diskDeleted, true);
  assert.deepEqual(f.ready(), [{ requestId: 'takeover', workspaceVersion: 2, ready: false }]);
  assert.equal(f.events.includes('AUTOSAVE_ACK'), false);
});

test('switching tabs leaves a still-current original document flight eligible to settle', async t => {
  const f = await fixture(t);
  const save = f.first();
  await f.backend.selectFile(other);
  f.ack(save);
  assert.equal(f.backend.getState().activePath, other);
  assert.equal(f.file(other)?.content, 'second file');
  assert.equal(f.file()?.content, local);
  assert.equal(f.file()?.version, 2);
  assert.deepEqual(f.backend.getState().pendingPaths, []);
});

test('a still-current document ACK does not roll back SESSION_STATE or CONTROL_READY', async t => {
  const f = await fixture(t);
  const save = f.first();
  f.prepare();
  f.receive('SESSION_STATE', { ...(bundle().session as ServerPayloads['SESSION_STATE']), workspaceVersion: 7 });
  assert.equal(f.backend.getState().workspaceVersion, 7);
  f.ack(save, { status: 'DUPLICATE' });
  assert.equal(f.backend.getState().workspaceVersion, 7);
  assert.deepEqual(f.ready(), [{ requestId: 'takeover', workspaceVersion: 7, ready: true }]);
  assert.equal(f.file()?.version, 2);
  assert.equal(f.file()?.content, local);
  assert.equal(f.draft(), undefined);
  assert.deepEqual(f.backend.getState().pendingPaths, []);
});

test('old-epoch ACK keeps the latest draft until explicit KEEP_LOCAL and a new current-epoch ACK', async t => {
  const f = await fixture(t);
  const save = f.first();
  f.backend.saveFileContent(path, newer);
  const deliver = f.holdRead();
  f.control(1);
  f.ack(save);
  assert.deepEqual(f.reads, [path]);
  assert.deepEqual(f.draft(), { content: newer, baseVersion: 1 });
  await f.backend.selectFile(path);
  assert.equal(f.backend.getState().fileConflict, null, 'old cached bytes are not a conflict choice');
  await f.backend.resolveConflict('KEEP_LOCAL');
  t.mock.timers.tick(300);
  assert.equal(f.writes().length, 1);

  const latest = `${newer} after receipt`;
  f.backend.saveFileContent(path, latest);
  deliver(Response.json(doc(path, external, 3)));
  await setImmediate();
  assert.deepEqual(f.backend.getState().fileConflict, { path, diskContent: external, localDraftContent: latest });
  assert.deepEqual(f.draft(), { content: latest, baseVersion: 1 });
  assert.equal(f.events.includes('AUTOSAVE_ACK'), false);
  t.mock.timers.tick(300);
  assert.equal(f.writes().length, 1, 'readback does not resend');

  await f.backend.resolveConflict('KEEP_LOCAL');
  t.mock.timers.tick(150);
  const retry = f.writes()[1];
  assert.notEqual(retry.messageId, save.messageId);
  assert.deepEqual(retry.payload, { path, content: latest, baseVersion: 3, controlEpoch: 1, editKind: 'TYPING' });
  f.ack(save, { status: 'DUPLICATE' });
  assert.deepEqual(f.draft(), { content: latest, baseVersion: 3 });
  f.ack(retry, { controlEpoch: 1, documentVersion: 4, workspaceVersion: 4 });
  assert.deepEqual(f.backend.getState().pendingPaths, []);
  assert.equal(f.draft(), undefined);
  assert.equal(f.file()?.content, latest);
  assert.equal(f.file()?.version, 4);
});

test('identical readback is not old-epoch ACK success; KEEP_LOCAL cannot send under coach control', async t => {
  const f = await fixture(t);
  const save = f.first();
  f.files.set(path, doc(path, local, 2));
  f.control(1, 'COACH');
  f.ack(save);
  await setImmediate();
  assert.deepEqual(f.draft(), { content: local, baseVersion: 1 });
  assert.deepEqual(f.backend.getState().fileConflict, { path, diskContent: local, localDraftContent: local });
  assert.equal(f.events.includes('AUTOSAVE_ACK'), false);
  await f.backend.resolveConflict('KEEP_LOCAL');
  t.mock.timers.tick(150);
  assert.equal(f.writes().length, 1);
  f.control(2);
  t.mock.timers.tick(150);
  assert.deepEqual(f.writes()[1]?.payload, { path, content: local, baseVersion: 2, controlEpoch: 2, editKind: 'TYPING' });
});

test('readback that loses to deletion leaves the explicit deleted-file conflict and draft intact', async t => {
  const f = await fixture(t);
  const save = f.first();
  const deliver = f.holdRead();
  f.control(1);
  f.ack(save);
  assert.deepEqual(f.reads, [path]);
  f.receive('EXTERNAL_FILE_SYNC', { operation: 'DELETED', path, version: 2, workspaceVersion: 2, document: null });
  f.backend.saveFileContent(path, newer);
  deliver(Response.json(doc(path, external, 2)));
  await setImmediate();
  assert.deepEqual(f.backend.getState().fileConflict, { path, diskContent: '', localDraftContent: newer, diskDeleted: true });
  assert.deepEqual(f.draft(), { content: newer, baseVersion: 1 });
  assert.equal(f.writes().length, 1);
});

test('an invalid current readback cannot open a conflict from cached bytes or resend the draft', async t => {
  const f = await fixture(t);
  const save = f.first();
  f.control(1);
  f.files.set(path, { ...doc(path, external, 2), contentHash: '0'.repeat(64) });
  f.ack(save);
  await setImmediate();
  assert.deepEqual(f.reads, [path]);
  await f.backend.selectFile(path);
  assert.equal(f.backend.getState().fileConflict, null);
  await f.backend.resolveConflict('KEEP_LOCAL');
  t.mock.timers.tick(300);
  assert.match(f.backend.getState().connectionError ?? '', /Draft zachowany; połącz ponownie/);
  assert.deepEqual(f.draft(), { content: local, baseVersion: 1 });
  assert.equal(f.writes().length, 1);
});

test('scope mismatch cannot read the old flight path from a different project context', async t => {
  const f = await fixture(t);
  const save = f.first();
  f.receive('SESSION_STATE', { ...(bundle().session as ServerPayloads['SESSION_STATE']), projectId: 'unrelated-project', controlEpoch: 1 });
  f.ack(save);
  await setImmediate();
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.draft(), { content: local, baseVersion: 1 });
  assert.equal(f.backend.getState().fileConflict, null);
  assert.equal(f.writes().length, 1);
});

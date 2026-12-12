/** Real loopback HTTP/WS and filesystem with controlled transport loss and delay. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { LiveBackend } from '../../src/services/LiveBackend';
import { createPairCoachServer } from '../../src/server/http';
import type * as Wire from '../../src/shared/protocol';
import { fixtureRuntimeArguments } from '../qa/helpers';

async function until(read: () => boolean, label: string) {
  const end = Date.now() + 3000;
  while (!read()) { assert.ok(Date.now() < end, label); await delay(10); }
}
function deferred() {
  let resolve!: () => void, settled=false;
  const promise = new Promise<void>(r => { resolve = () => { settled=true; r(); }; });
  return { promise, resolve, get settled(){return settled;} };
}
type Gate = { path: string; drop: boolean; arrived: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> };
async function fixture(t: TestContext, withTrainingProject = false) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-cache-'));
  const root = path.join(base, 'first'), other = path.join(base, 'second');
  for (const dir of [root, other]) {
    fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'challenge.md'), '# Exercise\n');
    fs.writeFileSync(path.join(dir, 'main.py'), `print(${JSON.stringify(path.basename(dir))})\n`);
  }
  const runtimeRoot = path.join(base, 'runtime');
  fs.mkdirSync(runtimeRoot);
  const token = 'fixture-' + crypto.randomUUID();
  const app = createPairCoachServer({ rootPath: withTrainingProject ? undefined : root, token,
    port: 0, enableCoach: false, enableExecution: true,
    runtimeArguments: await fixtureRuntimeArguments(runtimeRoot), runtimeEnvironment: {} });
  const port = await app.listen(), baseUrl = `http://127.0.0.1:${port}`;
  const gates: Gate[] = [], allGates: Gate[] = [], requests: { path: string; method: string; body: any; status?: number; value?: any; done?: boolean }[] = [];
  const frames: { direction: string; type: string; payload: any }[] = [];
  const heldSaveSessions = new Set<string>();
  let suppressVetoFrame = false;
  let heldIncoming: (() => void)[] | null = null;
  const client = new LiveBackend({ baseUrl, token, clientId: 'cache-tab',
    fetch: async (url, options) => {
      assert.equal(new Headers(options?.headers).get('Authorization'), `Bearer ${token}`);
      const pathname = new URL(String(url)).pathname;
      const request: (typeof requests)[number] = { path: pathname, method: options?.method ?? 'GET', body: options?.body ? JSON.parse(String(options.body)) : null };
      requests.push(request);
      const index = gates.findIndex(g => g.path === pathname), gate = index < 0 ? null : gates.splice(index, 1)[0];
      const response = await fetch(url, options);
      request.status = response.status; request.value = await response.clone().json();
      if (gate) {
        gate.arrived.resolve();
        await new Promise<void>((resolve, reject) => {
          const signal = options!.signal!;
          const abort = () => reject(new DOMException('Controlled response delay aborted', 'AbortError'));
          if (signal.aborted) { abort(); return; }
          signal.addEventListener('abort', abort, { once: true });
          gate.release.promise.then(() => { signal.removeEventListener('abort', abort); resolve(); });
        });
        if (gate.drop) throw new TypeError('Controlled loss of actual HTTP response');
      }
      request.done = true;
      return response;
    },
    socket: url => {
      const ws = new WebSocket(url), proxy: any = { get readyState() { return ws.readyState; },
        send: (raw: string) => {
          const m = JSON.parse(raw);
          frames.push({ direction: 'out', type: m.type, payload: m.payload });
          if (m.type === 'VETO_ESCAPE' && suppressVetoFrame) return;
          if (m.type !== 'CODE_CHANGED' || !heldSaveSessions.has(m.sessionId)) ws.send(raw);
        }, close: () => ws.close() };
      ws.addEventListener('open', e => proxy.onopen?.(e));
      ws.addEventListener('message', e => {
        const m = JSON.parse(String(e.data));
        frames.push({ direction: 'in', type: m.type, payload: m.payload });
        const deliver = () => proxy.onmessage?.(e);
        if (heldIncoming) heldIncoming.push(deliver);
        else deliver();
      });
      ws.addEventListener('error', e => proxy.onerror?.(e)); ws.addEventListener('close', e => proxy.onclose?.(e)); return proxy;
    },
  });
  t.after(async () => { client.close(); allGates.forEach(g => g.release.resolve()); await app.close(); fs.rmSync(base, { recursive: true, force: true }); });
  function hold(pathname = '/api/snapshots', drop = false) {
    const gate: Gate = { path: pathname, drop, arrived: deferred(), release: deferred() }; gates.push(gate); allGates.push(gate); return gate;
  }
  const posts = () => requests.filter(r => r.method === 'POST');
  const lists = () => requests.filter(r => r.path === '/api/snapshots');
  const ids = () => client.getState().snapshots.map(s => s.id);
  const actual = async () => {
    const r = await fetch(baseUrl + '/api/snapshots', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200); return await r.json() as Wire.Snapshot[];
  };
  async function finished() {
    await until(() => client.getState().report?.status === 'READY' && client.getState().connectionError === null, 'READY and settled finish');
    assert.equal(app.session.state.lifecycle, 'FINISHED');
    const report = requests.find(r => r.path === '/api/session/finish')!.value as Wire.Report;
    const durable = await actual();
    assert.equal(durable.length, 1); assert.equal(durable[0].snapshotId, report.snapshotId);
    assert.equal(fs.readFileSync(path.join(root, 'main.py'), 'utf8'), 'print("first")\n');
    return durable[0].snapshotId;
  }
  async function cached() { const id = await finished(); await until(() => ids().includes(id), 'same-session durable final snapshot visible without reconnect/restart'); return id; }
  async function finish() { await client.finishSession('COMPLETED'); return cached(); }
  await client.connect();
  if (withTrainingProject) {
    assert.equal(client.getState().durableProject, null);
    assert.equal(await client.createDurableProject(base, 'Snapshot cache'), true, client.getState().projectError ?? undefined);
    assert.equal(client.getState().durableProject?.locale, 'pl');
    assert.equal(await client.openProject(root), true, client.getState().connectionError ?? undefined);
  }
  await until(() => !client.getState().isOffline && lists().some(r => r.done), 'real HELLO snapshot and initial empty list');
  const { layout } = JSON.parse(fs.readFileSync(path.join(app.workspace.dataDir, 'runtime-execution-layout.json'), 'utf8'));
  assert.equal(path.dirname(layout.stateDirectory), path.join(runtimeRoot, '.paircoach-runtime', 'projects'));
  assert.deepEqual(ids(), []);
  assert.ok(frames.some(f => f.direction === 'out' && f.type === 'HELLO'));
  const openOnServer = async (rootPath: string) => {
    const settings = client.getState().projectSettings.runtimeSettings;
    assert.ok(settings);
    const response = await fetch(baseUrl + '/api/project/open', { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: crypto.randomUUID(), clientId: 'cache-tab', rootPath, settings }) });
    assert.equal(response.status, 201, await response.text());
  };
  const updateDurableOnServer = async (route: 'coach-model-tier' | 'workspace', payload: object) => {
    const response = await fetch(baseUrl + '/api/durable-project/' + route, {method:'POST',
      headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
      body:JSON.stringify({...payload,requestId:crypto.randomUUID(),clientId:'cache-tab',projectId:client.getState().durableProject?.id,
        sessionId:app.session.state.sessionId})});
    assert.equal(response.status, 200, await response.text());
  };
  return { app, client, root, other, requests, frames, hold, posts, lists, ids, actual, finished, cached, finish, updateDurableOnServer,
    openOnServer, holdSaves: () => heldSaveSessions.add(app.session.state.sessionId),
    releaseSaves: () => heldSaveSessions.delete(app.session.state.sessionId),
    holdIncoming: () => {
      assert.equal(heldIncoming, null);
      heldIncoming = [];
      return () => {
        const messages = heldIncoming;
        heldIncoming = null;
        messages?.forEach(deliver => deliver());
      };
    },
    suppressVetoFrame: () => { suppressVetoFrame = true; } };
}

test('REAL delayed HTTP Veto completion cannot publish after its tab closes', {timeout: 15000}, async t => {
  const f = await fixture(t);
  f.suppressVetoFrame();
  const gate = f.hold('/api/session/veto');
  f.client.triggerVeto();
  await gate.arrived.promise;
  const [submitted] = f.posts();
  assert.equal(submitted.status, 200);
  assert.equal(f.app.session.state.cooldownAfterVeto, true);

  f.client.close();
  const before = structuredClone(f.client.getState());
  let publications = 0;
  const unsubscribe = f.client.subscribe('state', () => { publications++; });
  t.after(unsubscribe);
  gate.release.resolve();
  await until(() => !!submitted.done, 'held Veto response released');
  assert.equal(publications, 0);
  assert.deepEqual(f.client.getState(), before);
  assert.equal(f.posts().length, 1);
});

for (const mode of ['normal', 'loss', 'timeout'] as const) {
  test(`REAL finish ${mode}: durable list refresh in same session, original request, no extra mutation`, { timeout: 15000 }, async t => {
    const f = await fixture(t), before = f.lists().length;
    const gate = mode === 'normal' ? null : f.hold('/api/session/finish', true);
    // Retain an independent list-read error while finish starts; finish must not clear it.
    const bad = f.hold('/api/snapshots', true), badRead = f.client.refreshSnapshots();
    await bad.arrived.promise; bad.release.resolve(); await badRead;
    const listError = f.client.getState().snapshotsError; assert.match(listError!, /Controlled loss/);
    const wait = f.client.finishSession('COMPLETED');
    if (gate) {
      await gate.arrived.promise;
      if (mode === 'loss') gate.release.resolve();
    }
    const start = performance.now(); await wait;
    if (gate) {
      const notice = f.client.getState().connectionError;
      assert.match(notice!, /Wynik zakończenia jest nieznany/);
      assert.ok(notice!.includes(f.posts()[0].body.requestId));
      if (mode === 'timeout') { assert.match(notice!, /5 s/); assert.ok(performance.now() - start >= 4500); gate.release.resolve(); }
      await f.client.finishSession('ABANDONED');
    }
    const id = await f.cached();
    assert.equal(f.client.getState().snapshotsError, null, 'successful fresh list clears only list error');
    await f.client.finishSession('COMPLETED');
    assert.equal(f.posts().length, 1, 'GET refresh/reconciliation never adds a mutation or re-POSTs finish');
    assert.ok(f.lists().length > before + 1, 'finish issued another real snapshots GET');
    assert.equal(f.frames.filter(m => m.direction === 'out' && m.type === 'HELLO').length, 1, 'no reconnect workaround');
    t.diagnostic(JSON.stringify({ mode, finishRequestId: f.posts()[0].body.requestId, posts: f.posts().length,
      listGets: f.lists().length, durableId: id, cached: f.ids(), status: f.client.getState().report?.status }));
  });
}

for (const dropOld of [false, true]) {
  test(`REAL latest GET guard: stale ${dropOld ? 'error' : 'empty success'} cannot overwrite newer final list/error`, async t => {
    const f = await fixture(t);
    const old = f.hold('/api/snapshots', dropOld), oldRead = f.client.refreshSnapshots(); await old.arrived.promise;
    assert.deepEqual(f.lists().at(-1)!.value, [], 'older GET actually read pre-finish empty durable list');
    await f.client.finishSession('COMPLETED'); const durableId = (await f.actual())[0].snapshotId;
    // Wait for the automatic read, but before-baseline is allowed to have none: the
    // explicit newer GET also independently exercises latest-request protection.
    await f.client.refreshSnapshots(); assert.deepEqual(f.ids(), [durableId]);
    const newer = f.hold('/api/snapshots', true), newerRead = f.client.refreshSnapshots();
    await newer.arrived.promise; newer.release.resolve(); await newerRead;
    const error = f.client.getState().snapshotsError; assert.match(error!, /Controlled loss/);
    let stalePublishes = 0; const unsubscribe = f.client.subscribe('state', () => { stalePublishes++; });
    old.release.resolve(); await oldRead; unsubscribe();
    assert.equal(stalePublishes, 0, 'superseded response must not publish, even if its error text/list is unchanged');
    assert.deepEqual(f.ids(), [durableId]); assert.equal(f.client.getState().snapshotsError, error, 'old success/error cannot replace current error');
    await f.client.refreshSnapshots(); assert.equal(f.client.getState().snapshotsError, null);
    assert.equal(f.posts().length, 1);
  });
}

for (const dropOld of [false, true]) {
  test(`REAL generation guard: stale ${dropOld ? 'error' : 'empty success'} after same-project snapshot is ignored`, async t => {
    const f = await fixture(t), old = f.hold('/api/snapshots', dropOld), oldRead = f.client.refreshSnapshots();
    await old.arrived.promise;
    // Public service creates real durable fixture material (not a fabricated GET).
    const durable = await f.app.workspace.createSnapshotAsync('generation fixture');
    const fresh = f.hold('/api/snapshots');
    assert.equal(await f.client.updateProjectSettings({ ...f.client.getState().projectSettings, aiConsent: false }), true);
    // V2 SAVE is metadata-only. Obtain a genuine same-project HELLO snapshot
    // through the public reconnect; the held old GET still resolves afterwards.
    f.client.reconnect();
    await until(()=>fresh.arrived.settled, 'Expected new generation GET: '+JSON.stringify(f.requests.map(r=>({path:r.path,status:r.status,done:r.done})))); // New generation's GET still in flight, not yet installed.
    const before = { ids: f.ids(), error: f.client.getState().snapshotsError };
    let stalePublishes = 0; const unsubscribe = f.client.subscribe('state', () => { stalePublishes++; });
    old.release.resolve(); await oldRead; unsubscribe();
    assert.equal(stalePublishes, 0, 'prior generation response must not publish even unchanged empty data');
    assert.deepEqual({ ids: f.ids(), error: f.client.getState().snapshotsError }, before);
    fresh.release.resolve(); await until(() => f.ids().includes(durable.snapshotId), 'current generation durable snapshot');
    assert.equal(f.client.getState().snapshotsError, null);
  });
}

for (const dropOld of [false, true]) {
  test(`REAL project switch: clear old copies/errors immediately; delayed ${dropOld ? 'error' : 'success'} cannot leak them`, async t => {
    const f = await fixture(t, true);
    const durable = await f.app.workspace.createSnapshotAsync('first-project fixture'); await f.client.refreshSnapshots(); assert.deepEqual(f.ids(), [durable.snapshotId]);
    const bad = f.hold('/api/snapshots', true), badRead = f.client.refreshSnapshots(); await bad.arrived.promise; bad.release.resolve(); await badRead;
    assert.ok(f.client.getState().snapshotsError);
    const old = f.hold('/api/snapshots', dropOld), oldRead = f.client.refreshSnapshots(); await old.arrived.promise;
    const fresh = f.hold('/api/snapshots');
    const leaked: string[] = [];
    f.client.subscribe('state', state => { if (state.scenario.title === f.other && (state.snapshots.length || state.snapshotsError)) leaked.push(JSON.stringify({ ids: state.snapshots.map((s: any) => s.id), error: state.snapshotsError })); });
    assert.equal(await f.client.openProject(f.other), true, f.client.getState().connectionError ?? undefined);
    await until(()=>fresh.arrived.settled, 'Expected new generation GET: '+JSON.stringify(f.requests.map(r=>({path:r.path,status:r.status,done:r.done}))));
    assert.deepEqual(f.ids(), [], 'old project copies hidden before new list resolves');
    assert.equal(f.client.getState().snapshotsError, null);
    old.release.resolve(); await oldRead;
    assert.deepEqual(f.ids(), []); assert.equal(f.client.getState().snapshotsError, null);
    fresh.release.resolve(); await until(() => f.lists().at(-1)?.done === true, 'new project empty list'); await delay(10);
    assert.deepEqual(await f.actual(), []); assert.deepEqual(leaked, [], 'no published new-project state exposes old copies/errors');
  });
}

test('REAL reconnect to another exercise preserves unsent edits only for their original folder', { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  const file = 'main.py', draft = 'print("first exercise draft")\n';
  await f.client.selectFile(file);
  f.holdSaves();
  f.client.saveFileContent(file, draft);
  await until(() => f.frames.some(frame => frame.direction === 'out' && frame.type === 'CODE_CHANGED'), 'old draft submitted but withheld');
  assert.equal(fs.readFileSync(path.join(f.root, file), 'utf8'), 'print("first")\n');

  await f.openOnServer(f.other);
  await until(() => !f.client.getState().isOffline && f.client.getState().scenario.title === f.other, 'connected to second exercise');
  await f.client.selectFile(file);
  assert.equal(f.client.getState().files.find(item => item.path === file)?.content, 'print("second")\n');
  await f.client.flushAll();
  assert.equal(fs.readFileSync(path.join(f.other, file), 'utf8'), 'print("second")\n');

  await f.openOnServer(f.root);
  await until(() => !f.client.getState().isOffline && f.client.getState().scenario.title === f.root, 'reconnected to original exercise');
  await f.client.selectFile(file);
  assert.equal(f.client.getState().files.find(item => item.path === file)?.content, draft);
  await f.client.flushAll();
  assert.equal(fs.readFileSync(path.join(f.root, file), 'utf8'), draft);
});

const recreationCases = {
  edit: 'preserves a newer draft',
  switch: 'preserves a newer exercise',
  delete: 'preserves a later deletion',
  loss: 'settles a WebSocket-confirmed restore despite a lost HTTP response',
} as const;
async function deletedDraftFixture(t: TestContext) {
  const f = await fixture(t, true);
  const file = 'main.py', diskPath = path.join(f.root, file);
  const draft = 'print("restored draft")\n';
  await f.client.selectFile(file);
  const reconnect = f.hold('/api/durable-project');
  f.client.reconnect();
  await reconnect.arrived.promise;
  f.client.saveFileContent(file, draft);
  fs.unlinkSync(diskPath);
  f.app.workspace.scanExternal();
  reconnect.release.resolve();
  await until(() => f.client.getState().writeOwner === 'STUDENT' && !!f.client.getState().fileConflict?.diskDeleted, 'deleted draft conflict');
  return { ...f, file, diskPath, draft };
}

for (const mode of Object.keys(recreationCases) as (keyof typeof recreationCases)[]) test(`REAL recreation of a deleted file ${recreationCases[mode]}`, { timeout: 15000 }, async t => {
  const f = await deletedDraftFixture(t);
  const { file, diskPath, draft } = f;
  const newer = 'print("newer edit")\n';
  const held = f.hold('/api/file', mode === 'loss');
  const restore = f.client.resolveConflict('KEEP_LOCAL');
  await held.arrived.promise;
  assert.equal(fs.readFileSync(diskPath, 'utf8'), draft);
  await until(() => f.client.getState().pendingPaths.length === 0, 'WebSocket confirmed the recreated file');
  if (mode === 'edit') {
    f.holdSaves();
    f.client.saveFileContent(file, newer);
    assert.deepEqual(f.client.getState().pendingPaths, [file]);
  } else if (mode === 'switch') {
    await f.openOnServer(f.other);
    await until(() => !f.client.getState().isOffline && f.client.getState().scenario.title === f.other, 'connected to second exercise');
  } else if (mode === 'delete') {
    fs.unlinkSync(diskPath);
    f.app.workspace.scanExternal();
    await until(() => !f.client.getState().files.some(item => item.path === file), 'later deletion visible in this exercise');
  }

  const reads = () => f.requests.filter(request => request.path === '/api/file' && request.method === 'GET').length;
  const readsBeforeResponse = reads();
  held.release.resolve();
  await restore;
  if (mode === 'edit') {
    assert.deepEqual(f.client.getState().pendingPaths, [file]);
    assert.equal(f.client.getState().files.find(item => item.path === file)?.content, newer);
    f.releaseSaves();
    f.client.reconnect();
    await until(() => !f.client.getState().isOffline && !f.client.getState().pendingPaths.length, 'new draft committed after reconnect');
    assert.equal(fs.readFileSync(diskPath, 'utf8'), newer);
  } else if (mode === 'switch') {
    assert.equal(f.client.getState().scenario.title, f.other);
    assert.equal(fs.readFileSync(path.join(f.other, file), 'utf8'), 'print("second")\n');
  } else {
    assert.equal(f.client.getState().fileConflict, null);
    assert.equal(f.client.getState().connectionError, null);
    assert.equal(reads(), readsBeforeResponse);
    assert.equal(f.posts().filter(request => request.path === '/api/file' && request.body.operation === 'CREATE').length, 1);
    if (mode === 'loss') assert.equal(fs.readFileSync(diskPath, 'utf8'), draft);
    else assert.equal(fs.existsSync(diskPath), false);
  }
});

for (const deleteAgain of [false, true]) test(`REAL recreated draft readback ${deleteAgain ? 'cannot reopen a later deletion' : 'confirms bytes before releasing the draft'}`, { timeout: 15000 }, async t => {
  const f = await deletedDraftFixture(t);
  const { file, diskPath, draft } = f;
  const releaseIncoming = f.holdIncoming();
  const create = f.hold('/api/file');
  const resolving = f.client.resolveConflict('KEEP_LOCAL');
  await create.arrived.promise;
  assert.equal(fs.readFileSync(diskPath, 'utf8'), draft);
  const read = f.hold('/api/file');
  create.release.resolve();
  await read.arrived.promise;
  assert.deepEqual(f.client.getState().pendingPaths, [file]);
  assert.equal(f.client.getState().fileConflict?.diskDeleted, true);

  if (deleteAgain) {
    releaseIncoming();
    await until(() => !f.client.getState().pendingPaths.length, 'WebSocket confirmed the recreated bytes');
    fs.unlinkSync(diskPath);
    f.app.workspace.scanExternal();
    await until(() => !f.client.getState().files.some(item => item.path === file), 'later deletion adopted before file readback');
  }
  read.release.resolve();
  await resolving;
  assert.equal(f.client.getState().connectionError, null);
  assert.equal(f.client.getState().fileConflict, null);
  if (deleteAgain) {
    f.client.saveFileContent(file, 'Must require opening a file again\n');
    assert.equal(f.client.getState().files.some(item => item.path === file), false);
    assert.equal(fs.existsSync(diskPath), false);
  } else {
    assert.equal(f.client.getState().files.find(item => item.path === file)?.content, draft);
    releaseIncoming();
  }
  assert.deepEqual(f.client.getState().pendingPaths, []);
});

test('REAL delayed Open cannot publish an exercise replaced before its readback', { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  const latest = path.join(path.dirname(f.root), 'latest');
  fs.mkdirSync(latest);
  fs.writeFileSync(path.join(latest, 'challenge.md'), '# Latest exercise\n');
  const held = f.hold('/api/project/open');
  const open = f.client.openProject(f.other);
  await held.arrived.promise;
  await f.openOnServer(latest);
  const stale: string[] = [];
  f.client.subscribe('state', state => {
    if (state.durableProject?.exercisePath === latest && state.scenario.title === f.other) stale.push(state.scenario.title);
  });
  held.release.resolve();
  assert.equal(await open, false);
  await until(() => !f.client.getState().isOffline && f.client.getState().scenario.title === latest, 'current exercise after stale response');
  assert.deepEqual(stale, []);
});

for (const drop of [false, true]) test(`REAL late exercise confirmation ${drop ? 'failure' : 'read'} preserves the exercise already synchronized`, { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  const latest = path.join(path.dirname(f.root), 'latest');
  fs.mkdirSync(latest);
  fs.writeFileSync(path.join(latest, 'challenge.md'), '# Latest exercise\n');
  const held = f.hold('/api/durable-project', drop);
  const firstRequest = f.requests.length;

  const opening = f.client.openProject(f.other);
  await Promise.race([held.arrived.promise, opening]);
  const readback = f.requests.slice(firstRequest).find(request => request.path === '/api/durable-project' && !request.done);
  assert.equal(readback?.value.durableProject.exercisePath, f.other);
  await f.openOnServer(latest);
  await until(() => !f.client.getState().isOffline && f.client.getState().scenario.title === latest, 'newer exercise synchronized');
  const stale: string[] = [];
  t.after(f.client.subscribe('state', state => { if (state.scenario.title === f.other) stale.push(state.scenario.title); }));

  held.release.resolve();
  const result = await opening;
  assert.equal(f.client.getState().scenario.title, latest);
  assert.equal(f.client.getState().durableProject?.exercisePath, latest);
  assert.equal(f.client.getState().connectionError, null);
  assert.deepEqual(stale, []);
  assert.equal(result, false);
});

for (const drop of [false, true]) test(`REAL delayed task file ${drop ? 'error' : 'read'} cannot complete a settings form in a newer exercise`, { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  const held = f.hold('/api/file', drop);
  const saving = f.client.updateProjectSettings({ ...f.client.getState().projectSettings, taskFilePath: 'main.py' });
  await Promise.race([held.arrived.promise, saving]);
  assert.equal(held.arrived.settled, true, 'the current settings write is followed by a real task-file read');
  assert.equal(f.app.workspace.settings.taskFilePath, 'main.py');

  await f.openOnServer(f.other);
  await until(() => !f.client.getState().isOffline && f.client.getState().scenario.title === f.other, 'newer exercise synchronized');
  const before = f.client.getState().projectSettings.taskFilePath;
  let published = 0;
  const unsubscribe = f.client.subscribe('state', () => { published++; });
  held.release.resolve();
  const result = await saving;
  unsubscribe();

  assert.equal(f.client.getState().projectSettings.taskFilePath, before);
  assert.equal(f.client.getState().connectionError, null);
  assert.equal(published, 0);
  assert.equal(result, false);
});

test('REAL delayed Start cannot restore the clock of the previous exercise', { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  const held = f.hold('/api/session/start');
  const starting = f.client.startTimer();
  await held.arrived.promise;
  assert.equal(f.app.session.state.timer.status, 'RUNNING');
  await f.openOnServer(f.other);
  await until(() => !f.client.getState().isOffline && f.client.getState().scenario.title === f.other, 'connected to second exercise');
  assert.equal(f.client.getState().sessionStatus, 'STOPPED');
  held.release.resolve();
  await starting;
  assert.equal(f.client.getState().sessionStatus, 'STOPPED');
  assert.equal(f.client.getState().scenario.title, f.other);
});

test('REAL delayed Start cannot overwrite a more recent Pause', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const held = f.hold('/api/session/start');
  const starting = f.client.startTimer();
  await held.arrived.promise;
  await until(() => f.client.getState().sessionStatus === 'RUNNING', 'Start WebSocket state reached the client');
  f.client.pauseTimer();
  await until(() => f.client.getState().sessionStatus === 'PAUSED', 'newer Pause reached the client');
  held.release.resolve();
  await starting;
  assert.equal(f.client.getState().sessionStatus, 'PAUSED');
});

test('REAL delayed coach model response leaves the current exercise selected', { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  const held = f.hold('/api/durable-project/coach-model-tier');
  const changing = f.client.setCoachModelTier('luna');
  await held.arrived.promise;
  await f.openOnServer(f.other);
  await until(() => !f.client.getState().isOffline && f.client.getState().durableProject?.exercisePath === f.other,
    'model is committed and second exercise is connected');
  held.release.resolve();
  assert.equal(await changing, true);
  assert.equal(f.client.getState().durableProject?.exercisePath, f.other);
  assert.equal(f.client.getState().coachModelTier, 'luna');
});

test('REAL lost coach model response is confirmed through a read without another mutation', { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  const held = f.hold('/api/durable-project/coach-model-tier', true);
  const before = f.requests.filter(request => request.path === '/api/durable-project' && request.method === 'GET').length;
  const changing = f.client.setCoachModelTier('luna');
  await held.arrived.promise;
  const posts = () => f.posts().filter(request => request.path === '/api/durable-project/coach-model-tier');
  assert.equal(posts()[0].status, 200);
  assert.equal(f.client.getState().coachModelPending, true);
  held.release.resolve();
  assert.equal(await changing, true);
  assert.equal(posts().length, 1);
  assert.ok(f.requests.filter(request => request.path === '/api/durable-project' && request.method === 'GET').length > before);
  assert.equal(f.client.getState().coachModelTier, 'luna');
  assert.equal(f.client.getState().durableProject?.coachModelTier, 'luna');
  assert.equal(f.client.getState().coachModelPending, false);
  assert.equal(f.client.getState().projectError, null);
});

test('REAL an older model confirmation cannot restore a replaced model in the UI', {timeout: 15000}, async t => {
  const f = await fixture(t, true);
  const held = f.hold('/api/durable-project/coach-model-tier');
  const changing = f.client.setCoachModelTier('luna');
  await held.arrived.promise;
  await until(() => f.client.getState().coachModelTier === 'luna', 'first model acknowledged through WebSocket');
  await f.updateDurableOnServer('coach-model-tier', { tier: 'terra' });
  await until(() => f.client.getState().coachModelTier === 'terra', 'newer model acknowledged through WebSocket');
  held.release.resolve();
  assert.equal(await changing, false);
  assert.equal(f.client.getState().coachModelTier, 'terra');
  assert.equal(f.client.getState().durableProject?.coachModelTier, 'terra');
  assert.equal(f.app.session.state.coachModelTier, 'terra');
});

test('REAL delayed language response leaves the current exercise selected', { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  const held = f.hold('/api/durable-project/locale');
  const changing = f.client.setLocale('en');
  await held.arrived.promise;
  await f.openOnServer(f.other);
  await until(() => !f.client.getState().isOffline && f.client.getState().durableProject?.exercisePath === f.other,
    'language is committed and second exercise is connected');
  held.release.resolve();
  assert.equal(await changing, true);
  assert.equal(f.client.getState().durableProject?.exercisePath, f.other);
  assert.equal(f.client.getState().locale, 'en');
});

test('REAL delayed workspace Save keeps the newer coach model selection', { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  const held = f.hold('/api/durable-project/workspace');
  const workspace = { ...f.client.getState().durableProject!.workspace, sidebarTab: 'chat' as const };
  const saving = f.client.saveProjectWorkspace(workspace);
  await held.arrived.promise;
  assert.equal(await f.client.setCoachModelTier('luna'), true);
  held.release.resolve();
  assert.equal(await saving, true);
  assert.equal(f.client.getState().durableProject?.workspace.sidebarTab, 'chat');
  assert.equal(f.client.getState().coachModelTier, 'luna');
});

for (const via of ['broadcast', 'readback']) test(`REAL workspace Save with a lost response confirms the exact layout by ${via}`, { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  const releaseIncoming = via === 'readback' ? f.holdIncoming() : undefined;
  const reads = () => f.requests.filter(request => request.path === '/api/durable-project' && request.method === 'GET').length;
  const readsBeforeSave = reads();
  const held = f.hold('/api/durable-project/workspace', true);
  const workspace = { ...f.client.getState().durableProject!.workspace, sidebarTab: 'chat' as const };
  const submitted = structuredClone(workspace);
  const saving = f.client.saveProjectWorkspace(workspace);
  await held.arrived.promise;
  if (via === 'broadcast') await until(() => f.client.getState().durableProject?.workspace.sidebarTab === 'chat', 'exact layout confirmed through WebSocket');
  workspace.openTabs = ['unsubmitted-view.ts'];
  held.release.resolve();

  assert.equal(await saving, true);
  assert.deepEqual(f.client.getState().durableProject?.workspace, submitted);
  assert.equal(f.client.getState().projectError, null);
  assert.equal(f.posts().filter(request => request.path === '/api/durable-project/workspace').length, 1);
  assert.equal(reads(), readsBeforeSave + (via === 'readback' ? 1 : 0));
  releaseIncoming?.();
});

for (const drop of [false, true]) test(`REAL workspace Save with a delayed ${drop ? 'failure' : 'response'} preserves the newer tab selection`, { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  const original = structuredClone(f.client.getState().durableProject!.workspace);
  const held = f.hold('/api/durable-project/workspace', drop);
  const saving = f.client.saveProjectWorkspace({ ...original, sidebarTab: 'chat' });
  await held.arrived.promise;
  await until(() => f.client.getState().durableProject?.workspace.sidebarTab === 'chat', 'first save broadcast');

  await f.updateDurableOnServer('workspace', { workspace: original });
  await until(() => f.client.getState().durableProject?.workspace.sidebarTab === original.sidebarTab, 'restored selection broadcast');
  const subsequent: (string | undefined)[] = [];
  const unsubscribe = f.client.subscribe('state', state => subsequent.push(state.durableProject?.workspace.sidebarTab));
  t.after(unsubscribe);
  held.release.resolve();
  const result = await saving;

  assert.deepEqual(f.client.getState().durableProject?.workspace, original);
  assert.equal(f.client.getState().projectError, null);
  assert.equal(subsequent.includes('chat'), false);
  assert.equal(result, false);
});

test('REAL lost workspace Save skips reconciliation after the exercise changes', { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  const held = f.hold('/api/durable-project/workspace', true);
  const saving = f.client.saveProjectWorkspace({ ...f.client.getState().durableProject!.workspace, sidebarTab: 'chat' });
  await held.arrived.promise;
  assert.equal(f.posts().at(-1)?.status, 200);
  await f.openOnServer(f.other);
  await until(() => !f.client.getState().isOffline && f.client.getState().durableProject?.exercisePath === f.other, 'connected to second exercise');
  const reads = () => f.requests.filter(request => request.path === '/api/durable-project' && request.method === 'GET').length;
  const readsBeforeResponse = reads();
  const latestWorkspace = structuredClone(f.client.getState().durableProject!.workspace);
  held.release.resolve();

  assert.equal(await saving, false);
  assert.equal(reads(), readsBeforeResponse);
  assert.equal(f.client.getState().durableProject?.exercisePath, f.other);
  assert.deepEqual(f.client.getState().durableProject?.workspace, latestWorkspace);
  assert.equal(f.client.getState().projectError, null);
});

test('REAL delayed file creation keeps the newer workspace and its file selection', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const held = f.hold('/api/file');
  const older = f.client.mutateFile('CREATE', 'first-new.txt', null, 'first\n');
  await held.arrived.promise;
  assert.equal(f.posts().at(-1)?.status, 200);
  await f.client.mutateFile('CREATE', 'second-new.txt', null, 'second\n');
  await until(() => f.client.getState().activePath === 'second-new.txt', 'newer file selected');
  const version = f.client.getState().workspaceVersion;
  held.release.resolve();
  await older;
  assert.equal(f.client.getState().workspaceVersion, version);
  assert.equal(f.client.getState().activePath, 'second-new.txt');
  for (const [file, content] of [['first-new.txt', 'first\n'], ['second-new.txt', 'second\n']]) {
    assert.ok(f.client.getState().files.some(item => item.path === file), file);
    assert.equal(fs.readFileSync(path.join(f.root, file), 'utf8'), content);
  }
});

test('REAL editor history applies Undo and Redo once and keeps its receipt scoped to the current file', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const file = 'main.py', original = 'print("first")\n', saved = 'print("edited")\n';
  await f.client.selectFile(file);
  f.client.saveFileContent(file, saved);
  await f.client.flushAll();
  const history = await f.client.fileHistory(file);
  assert.equal(history?.undo, 1);
  assert.equal(history?.redo, 0);

  const held = f.hold('/api/file-history');
  const undo = f.client.changeFileHistory(file, 'UNDO');
  await held.arrived.promise;
  await until(() => f.client.getState().files.find(item => item.path === file)?.content === original, 'authoritative undo bytes');
  assert.equal(fs.readFileSync(path.join(f.root, file), 'utf8'), original);
  await f.client.selectFile('challenge.md');
  held.release.resolve();
  assert.equal(await undo, null);
  assert.equal(f.client.getState().activePath, 'challenge.md');
  assert.equal(await f.client.fileHistory(file), null);

  await f.client.selectFile(file);
  assert.equal((await f.client.fileHistory(file))?.redo, 1);
  await f.client.changeFileHistory(file, 'REDO');
  await until(() => f.client.getState().files.find(item => item.path === file)?.content === saved, 'authoritative redo bytes');
  assert.equal(fs.readFileSync(path.join(f.root, file), 'utf8'), saved);
  assert.deepEqual(f.posts().filter(request => request.path === '/api/file-history').map(request => request.body.action),
    ['UNDO', 'REDO']);
});

for (const drop of [false, true]) {
  test(`REAL history read from a previous tab visit discards delayed ${drop ? 'failure' : 'success'} after returning`, async t => {
    const f = await fixture(t);
    const file = 'main.py';
    await f.client.selectFile(file);
    const held = f.hold('/api/file-history', drop);
    const previous = f.client.fileHistory(file);
    await held.arrived.promise;
    await f.client.selectFile('challenge.md');
    await f.client.selectFile(file);
    held.release.resolve();

    assert.equal(await previous, null);
    assert.equal((await f.client.fileHistory(file))?.path, file);
  });
}

for (const invalidate of ['tab visit', 'control epoch'] as const) {
  test(`REAL queued Undo never posts after a change of ${invalidate}`, { timeout: 15000 }, async t => {
    const f = await fixture(t);
    const file = 'main.py', saved = 'print("preserve this save")\n';
    await f.client.selectFile('challenge.md');
    await f.client.selectFile(file);
    const deliver = f.holdIncoming();
    let undo: Promise<unknown>;
    try {
      f.client.saveFileContent(file, saved);
      undo = f.client.changeFileHistory(file, 'UNDO');
      await until(() => fs.readFileSync(path.join(f.root, file), 'utf8') === saved, 'save committed but ACK held');
      if (invalidate === 'tab visit') {
        await f.client.selectFile('challenge.md');
        await f.client.selectFile(file);
      } else {
        const before = f.app.session.state.controlEpoch;
        f.app.session.veto();
        assert.equal(f.app.session.state.controlEpoch, before + 1);
      }
    } finally { deliver(); }

    assert.equal(await undo, null);
    await f.client.flushAll();
    assert.equal(fs.readFileSync(path.join(f.root, file), 'utf8'), saved);
    assert.equal(f.posts().filter(request => request.path === '/api/file-history').length, 0);
  });
}

for (const dropOld of [false, true]) {
  test(`REAL close guard: delayed ${dropOld ? 'error' : 'success'} publishes nothing after disposal`, async t => {
    const f = await fixture(t), old = f.hold('/api/snapshots', dropOld), oldRead = f.client.refreshSnapshots(); await old.arrived.promise;
    f.client.close(); const before = structuredClone(f.client.getState()); let publishes = 0;
    f.client.subscribe('state', () => { publishes++; });
    old.release.resolve(); await oldRead;
    assert.deepEqual(f.client.getState(), before); assert.equal(publishes, 0);
  });
}

test('REAL current list error stays separate from file/connection failure; newer success beats delayed error', async t => {
  const f = await fixture(t);
  await f.client.selectFile('missing.py');
  const independent = f.client.getState().connectionError; assert.match(independent!, /FILE_NOT_FOUND/);
  const old = f.hold('/api/snapshots', true), oldRead = f.client.refreshSnapshots(); await old.arrived.promise;
  await f.client.refreshSnapshots();
  old.release.resolve(); await oldRead;
  assert.equal(f.client.getState().snapshotsError, null, 'stale error must not replace newer success');
  assert.equal(f.client.getState().connectionError, independent);
  const current = f.hold('/api/snapshots', true), currentRead = f.client.refreshSnapshots(); await current.arrived.promise;
  current.release.resolve(); await currentRead;
  assert.match(f.client.getState().snapshotsError!, /Controlled loss/);
  assert.equal(f.client.getState().connectionError, independent, 'current list failure does not overwrite independent error');
  await f.client.refreshSnapshots(); assert.equal(f.client.getState().snapshotsError, null);
  assert.equal(f.client.getState().connectionError, independent, 'list success does not clear independent error');
});

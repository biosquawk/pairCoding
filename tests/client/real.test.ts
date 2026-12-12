import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { LiveBackend } from '../../src/services/LiveBackend';
import { createPairCoachServer } from '../../src/server/http';
import type { RunProfileV2 } from '../../src/shared/runtime-v2';
import { seedRuntimeSettings, settings as fixtureSettings } from '../qa/helpers';

async function until(condition: () => boolean, label: string, timeoutMs = 6000) {
  const end = performance.now() + timeoutMs;
  while (!condition()) { if (performance.now() >= end) throw new Error(`Timeout: ${label}`); await delay(20); }
}
test('REAL reconnect refreshes a bootstrap token after the local server restarts', {timeout: 15000}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paircoach-local-token-'));
  fs.writeFileSync(path.join(root, 'challenge.md'), '# Local token recovery\n');
  fs.writeFileSync(path.join(root, 'solution.ts'), 'const value = 0;\n');
  const options = {rootPath:root,devBootstrap:true,enableCoach:false,enableExecution:false};
  let app = createPairCoachServer({...options,port:0});
  const port = await app.listen();
  const client = new LiveBackend({baseUrl:`http://127.0.0.1:${port}`});
  t.after(async () => { client.close(); await app.close(); fs.rmSync(root,{recursive:true,force:true}); });
  await client.connect();
  await until(() => !client.getState().isOffline, 'initial authorized session');
  const initialToken = client.getAuthToken();
  assert.ok(initialToken);

  await app.close();
  app = createPairCoachServer({...options,port});
  await app.listen();
  await until(() => !client.getState().isOffline && client.getAuthToken() !== initialToken,
    'automatic reconnect uses replacement bootstrap token');
  await client.selectFile('solution.ts');
  client.saveFileContent('solution.ts', 'const value = 1;\n');
  await until(() => client.getState().pendingPaths.length === 0, 'save acknowledged by restarted server');
  assert.equal(fs.readFileSync(path.join(root, 'solution.ts'), 'utf8'),'const value = 1;\n');
});

test('REAL reconnect reopens a saved project after slow server recovery', { timeout: 45000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paircoach-reopen-'));
  const root = path.join(dir, 'exercise');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'challenge.md'), '# Reopen an exercise\n');
  fs.writeFileSync(path.join(root, 'solution.ts'), 'const value = 0;\n');
  const options = { devBootstrap: true, enableCoach: false, enableExecution: false };
  let app = createPairCoachServer({ ...options, port: 0 });
  const port = await app.listen();
  let openPosts = 0;
  const client = new LiveBackend({ baseUrl: `http://127.0.0.1:${port}`, fetch: async (target, init) => {
    const response = await fetch(target, init);
    if (new URL(String(target)).pathname !== '/api/durable-project/open' || init?.method !== 'POST') return response;
    openPosts++;
    // Hold delivery of the successful recovery receipt beyond the ordinary HTTP deadline.
    const receipt = await response.text();
    await delay(5250, undefined, { signal: init.signal ?? undefined });
    return new Response(receipt, { status: response.status, headers: response.headers });
  } });
  t.after(async () => { client.close(); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const exerciseConnected = () => !client.getState().isOffline &&
    client.getState().files.some(file => file.path === 'solution.ts');
  const synchronizationDeadline = 12000;
  await client.connect();
  assert.equal(await client.createDurableProject(dir, 'Reopen fixture'), true, client.getState().projectError ?? undefined);
  assert.equal(await client.openProject(root), true, client.getState().connectionError ?? undefined);
  await until(exerciseConnected, 'initial saved exercise snapshot received', synchronizationDeadline);
  const selected = client.getState().durableProject!;
  const oldToken = client.getAuthToken();
  assert.ok(oldToken);

  await app.close();
  // An ordinary service restart can stay offline past the first three short retries.
  await delay(4500);
  app = createPairCoachServer({ ...options, port });
  await app.listen();
  await until(() => !!client.getAuthToken() && client.getAuthToken() !== oldToken && !client.getState().isOffline &&
    client.getState().durableProject === null, 'authorized empty launcher after restart', synchronizationDeadline);
  assert.equal(await client.openDurableProject(selected.projectFile), true, client.getState().projectError ?? undefined);
  await until(exerciseConnected, 'replacement socket has the saved exercise', synchronizationDeadline);
  assert.equal(client.getState().durableProject?.id, selected.id);
  assert.equal(openPosts, 1, 'recovery does not replay the open mutation');
});

test('REAL HTTP/WS GATE001 client bootstrap, HELLO, CODE_CHANGED, disk/ACK, external conflict, veto and reconnect', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-client-real-'));
  const root = path.join(dir, 'workspace'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'challenge.md'), '# Real client exercise\n');
  fs.writeFileSync(path.join(root, 'solution.ts'), 'const value = 0;\n');
  const app = createPairCoachServer({ port: 0, devBootstrap: true });
  const port = await app.listen();
  const stored = new Map<string, string>();
  const client = new LiveBackend({ baseUrl: `http://127.0.0.1:${port}`, storage: { getItem: k => stored.get(k) ?? null, setItem: (k,v) => { stored.set(k,v); }, removeItem: k => { stored.delete(k); } } });
  t.after(async () => { client.close(); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await client.connect();
  assert.equal(client.getState().durableProject, null);
  assert.equal(await client.createDurableProject(dir, 'Real client'), true, client.getState().projectError ?? undefined);
  assert.equal(client.getState().durableProject?.locale, 'pl');
  assert.equal(await client.openProject(root), true, client.getState().connectionError ?? undefined);
  await until(() => !client.getState().isOffline, 'snapshot sync');
  assert.equal(client.getState().transportMode, 'LIVE_BACKEND');
  assert.ok(client.getState().files.find(f => f.path === 'challenge.md')?.content.includes('Real client exercise'));
  await client.selectFile('solution.ts');
  client.saveFileContent('solution.ts', 'const value = 1;\n');
  client.saveFileContent('solution.ts', 'const value = 2;\n');
  await until(() => client.getState().pendingPaths.length === 0, 'CODE_CHANGED ACK');
  assert.equal(fs.readFileSync(path.join(root, 'solution.ts'), 'utf8'), 'const value = 2;\n');
  assert.equal(client.getState().files.find(f => f.path === 'solution.ts')?.version, app.workspace.getDocument('solution.ts').version);
  const approved:RunProfileV2={kind:'RUN_MAIN',task:{workingDirectory:'.',entry:{kind:'SCRIPT',path:'main.js'},tests:{paths:[],names:[]}},timeoutMs:1000};
  const currentSettings=client.getState().projectSettings.runtimeSettings!;
  assert.equal((await client.saveRuntimeSettings({...currentSettings,aiConsent:false,runProfiles:[approved],contextPatterns:['**/*.ts','**/*.md']},client.getState().workspaceVersion)).ok,true);
  const firstSettingsPath=path.join(root,'.paircoach','settings.json');
  const firstSettingsBytes=fs.readFileSync(firstSettingsPath);
  const persisted=JSON.parse(firstSettingsBytes.toString('utf8'));
  assert.equal(persisted.aiConsent,false);
  assert.equal(client.getState().projectSettings.aiConsent,false);
  assert.deepEqual(persisted.runProfiles,[approved]);
  assert.deepEqual(app.workspace.settings.runProfiles,[],'V2 tasks never become legacy host executable profiles');
  assert.deepEqual(app.workspace.settings.contextPatterns, ['**/*.ts', '**/*.md']);
  const epoch = client.getState().controlEpoch;
  client.triggerVeto(); client.saveFileContent('solution.ts', 'const value = 3;\n');
  await until(() => client.getState().controlEpoch > epoch && client.getState().pendingPaths.length === 0, 'veto cutoff ACK and draft save');
  assert.equal(fs.readFileSync(path.join(root, 'solution.ts'), 'utf8'), 'const value = 3;\n');
  client.saveFileContent('solution.ts', 'const local = 4;\n');
  fs.writeFileSync(path.join(root, 'solution.ts'), 'const disk = 5;\n'); app.workspace.scanExternal();
  await until(() => !!client.getState().fileConflict, 'external conflict');
  assert.equal(client.getState().fileConflict?.localDraftContent, 'const local = 4;\n');
  assert.equal(client.getState().fileConflict?.diskContent, 'const disk = 5;\n');
  assert.equal(client.getState().files.find(f => f.path === 'solution.ts')?.content, 'const local = 4;\n');
  client.reconnect(); await until(() => !client.getState().isOffline, 'real WS reconnect and resnapshot');
  assert.equal(client.getState().files.find(f => f.path === 'solution.ts')?.content, 'const local = 4;\n');
  assert.equal(fs.readFileSync(path.join(root, 'solution.ts'), 'utf8'), 'const disk = 5;\n');
  await client.resolveConflict('LOAD_DISK');
  assert.equal(client.getState().files.find(f => f.path === 'solution.ts')?.content, 'const disk = 5;\n');
  assert.equal(client.getState().fileConflict, null);
  const secondRoot = path.join(dir, 'second-workspace'); fs.mkdirSync(secondRoot);
  fs.writeFileSync(path.join(secondRoot, 'challenge.md'), '# Second root');
  fs.writeFileSync(path.join(secondRoot, 'solution.ts'), 'const other = 9;\n');
  const secondSettingsPath=path.join(secondRoot,'.paircoach','settings.json');
  assert.equal(fs.existsSync(secondSettingsPath),false);
  assert.equal(await client.openProject(secondRoot),true,client.getState().connectionError ?? undefined);
  await until(() => !client.getState().isOffline && client.getState().scenario.title === secondRoot, 'open new project and handshake');
  await client.selectFile('solution.ts');
  assert.equal(client.getState().files.find(f => f.path === 'solution.ts')?.content, 'const other = 9;\n');
  assert.equal(client.getState().projectSettings.aiConsent,true,'new root uses its own canonical default, not the prior root\'s saved false');
  assert.deepEqual(client.getState().projectSettings.runProfiles, []);
  assert.equal(fs.existsSync(secondSettingsPath),false,'open and HELLO must not persist defaults');
  assert.deepEqual(fs.readFileSync(firstSettingsPath),firstSettingsBytes,'the previous binding keeps its saved settings');
  const noTask = path.join(dir, 'no-task'); fs.mkdirSync(noTask); fs.writeFileSync(path.join(noTask, 'main.py'), 'value = 1\n');
  await seedRuntimeSettings(noTask,{...fixtureSettings,taskFilePath:'challenge.md'});
  await client.openProject(noTask);
  await until(() => !client.getState().isOffline && client.getState().scenario.title === noTask, 'missing task does not disconnect editor');
  assert.match(client.getState().connectionError ?? '', /challenge.md/);
  await client.selectFile('main.py');
  client.saveFileContent('main.py', 'value = 2\n');
  await until(() => client.getState().pendingPaths.length === 0, 'editor still saves without challenge.md');
  assert.equal(fs.readFileSync(path.join(noTask, 'main.py'), 'utf8'), 'value = 2\n');
});

test('REGRESSION: lost veto ACK then real reconnect snapshot proves cutoff and unlocks preserved draft', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-veto-reconnect-'));
  const root = path.join(dir, 'workspace'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'challenge.md'), '# Task\n');
  fs.writeFileSync(path.join(root, 'solution.ts'), 'const value = 0;\n');
  const app = createPairCoachServer({ rootPath: root, port: 0, devBootstrap: true });
  const port = await app.listen();
  const sockets: { block: boolean }[] = [];
  const client = new LiveBackend({ baseUrl: `http://127.0.0.1:${port}`, socket: url => {
    const ws = new WebSocket(url);
    const control = { block: false }; sockets.push(control);
    const proxy = { get readyState() { return ws.readyState; }, send: (value: string) => ws.send(value), close: () => ws.close(), onopen: null as any, onmessage: null as any, onerror: null as any, onclose: null as any };
    ws.addEventListener('open', event => proxy.onopen?.(event));
    ws.addEventListener('message', event => { if (!control.block) proxy.onmessage?.(event); });
    ws.addEventListener('error', event => proxy.onerror?.(event)); ws.addEventListener('close', event => proxy.onclose?.(event));
    return proxy;
  } });
  t.after(async () => { client.close(); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await client.connect(); await until(() => !client.getState().isOffline, 'initial snapshot'); await client.selectFile('solution.ts');
  const epoch = app.session.getSession().controlEpoch;
  sockets[0].block = true;
  client.triggerVeto(); client.saveFileContent('solution.ts', 'const preserved = 42;\n');
  await until(() => app.session.getSession().controlEpoch > epoch, 'actual backend veto cutoff');
  client.reconnect(); await until(() => !client.getState().isOffline && sockets.length === 2, 'reconnected authoritative snapshot');
  // No ACK was delivered. Only the new authoritative STUDENT/epoch snapshot may discharge the veto barrier.
  await until(() => client.getState().pendingPaths.length === 0, 'draft save after cutoff proof');
  assert.equal(fs.readFileSync(path.join(root, 'solution.ts'), 'utf8'), 'const preserved = 42;\n');
  assert.equal(client.getState().fileConflict, null);
});

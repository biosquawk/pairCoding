import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import WebSocket from 'ws';
import {createPairCoachServer} from '../../src/server/http';
import {LiveBackend} from '../../src/services/LiveBackend';

async function fixture(t:TestContext){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'project-open-reconcile-'));
  const P=path.join(root,'P'),Q=path.join(root,'Q');fs.mkdirSync(P);fs.mkdirSync(Q);
  const token='project-open-reconcile-local-token';
  const app=createPairCoachServer({port:0,token,runtimeEnvironment:{}}),port=await app.listen();
  let posts=0,reads=0,readFault=false,ambiguous=false,conflict=false;
  let holdClose: ((response: Response) => Promise<Response>) | undefined;
  let holdRead: typeof holdClose;
  let holdLocale: typeof holdClose;
  const base={baseUrl:`http://127.0.0.1:${port}`,token,socket:(url:string)=>new WebSocket(url) as any};
  const stale=new LiveBackend({...base,clientId:'old-empty-tab',fetch:async(url,options)=>{
    const route=new URL(String(url)).pathname;
    if(route==='/api/durable-project/open'&&options?.method==='POST'){
      posts++;if(ambiguous)throw new TypeError('Connection lost; outcome unknown');
      if(conflict)return Response.json({code:'PROJECT_STATE_CHANGED',message:'Injected explicit conflict'},{status:409});
    }
    if(route==='/api/durable-project'&&options?.method==='GET'){
      reads++;if(readFault)throw new TypeError('Readback unavailable');
    }
    const response = await fetch(url,options);
    if(route==='/api/durable-project'&&options?.method==='GET'&&holdRead) return holdRead(response);
    if(route==='/api/durable-project/locale'&&options?.method==='POST'&&holdLocale) return holdLocale(response);
    return route === '/api/durable-project/close' && holdClose ? holdClose(response) : response;
  }});
  const other=new LiveBackend({...base,clientId:'other-tab'});
  t.after(async()=>{stale.close();other.close();await app.close();fs.rmSync(root,{recursive:true,force:true});});
  await stale.connect();await other.connect();
  assert.equal(stale.getState().durableProject,null);
  assert.equal(await other.createDurableProject(P,'Existing'),true);
  const file=other.getState().durableProject!.projectFile;
  return {app,stale,other,file,Q,get posts(){return posts;},get reads(){return reads;},set readFault(v:boolean){readFault=v;},set ambiguous(v:boolean){ambiguous=v;},set conflict(v:boolean){conflict=v;},
    set holdClose(value: typeof holdClose) { holdClose = value; },
    set holdLocale(value: typeof holdLocale) { holdLocale = value; },
    set holdRead(value: typeof holdRead) { holdRead = value; }};
}

test('stale empty tab reconciles an already-open requested project by authenticated readback, without replaying POST',async t=>{
  const f=await fixture(t),reads=f.reads;
  assert.equal(await f.stale.openDurableProject(f.file),true);
  assert.equal(f.stale.getState().durableProject!.projectFile,f.file);
  assert.equal(f.stale.getState().projectError,null);
  assert.equal(f.posts,1);assert.ok(f.reads>reads);
});

test('stale open of a different project does not silently change the current project or replay the command',async t=>{
  const f=await fixture(t);
  assert.equal(await f.stale.openDurableProject(path.join(f.Q,'Other.paircoding.json')),false);
  assert.equal(f.stale.getState().durableProject,null);
  assert.equal(f.other.getState().durableProject!.projectFile,f.file);
  assert.match(f.stale.getState().projectError!,/PROJECT_STATE_CHANGED/);assert.equal(f.posts,1);
});

test('unavailable authoritative readback leaves the explicit rejection visible, without inventing success',async t=>{
  const f=await fixture(t);f.readFault=true;
  assert.equal(await f.stale.openDurableProject(f.file),false);
  assert.equal(f.stale.getState().durableProject,null);
  assert.match(f.stale.getState().projectError!,/PROJECT_STATE_CHANGED/);assert.equal(f.posts,1);
});

test('delayed Open readback publishes nothing after its tab closes', async t => {
  const f = await fixture(t);
  let ready!: () => void, release!: () => void;
  const arrived = new Promise<void>(resolve => { ready = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  f.holdRead = async response => {
    assert.equal(response.status, 200);
    ready();
    await resume;
    return response;
  };
  const opening = f.stale.openDurableProject(f.file);
  await arrived;
  f.stale.close();
  const before = structuredClone(f.stale.getState());
  let newStates = 0;
  f.stale.subscribe('state', () => { newStates++; });
  release();
  assert.equal(await opening, false);
  assert.equal(newStates, 0);
  assert.deepEqual(f.stale.getState(), before);
  assert.equal(f.posts, 1);
});

for (const drop of [false, true]) test(`a closed tab ignores a delayed connection ${drop ? 'error' : 'readback'}`, async t => {
  const f = await fixture(t);
  let announce!: () => void, release!: () => void;
  const arrived = new Promise<void>(resolve => { announce = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  f.holdRead = async response => {
    assert.equal((await response.clone().json()).durableProject.projectFile, f.file);
    announce();
    await resume;
    if (drop) throw new TypeError('Controlled connection read failure');
    return response;
  };

  const connecting = f.stale.connect();
  await Promise.race([arrived, connecting]);
  f.stale.close();
  const before = structuredClone(f.stale.getState());
  let publications = 0;
  t.after(f.stale.subscribe('state', () => { publications++; }));
  release();
  await connecting;

  assert.equal(publications, 0);
  assert.deepEqual(f.stale.getState(), before);
});

test('an unknown transport outcome never enters the explicit-rejection recovery path',async t=>{
  const f=await fixture(t),reads=f.reads;f.ambiguous=true;
  assert.equal(await f.stale.openDurableProject(f.file),false);
  assert.equal(f.stale.getState().durableProject,null);assert.equal(f.reads,reads);assert.equal(f.posts,1);
});

test('an existing local project is never discarded by empty-shell reconciliation',async t=>{
  const f=await fixture(t);
  assert.equal(await f.stale.openDurableProject(f.file),true);
  const current=f.stale.getState().durableProject,reads=f.reads;
  f.conflict=true;
  assert.equal(await f.stale.openDurableProject(f.file),false);
  assert.deepEqual(f.stale.getState().durableProject,current);
  assert.equal(f.reads,reads,'no adoption/readback for a client with an existing project');
  assert.match(f.stale.getState().projectError!,/PROJECT_STATE_CHANGED/);
});

test('reconciliation restores an exercise through real HELLO with this tab identity',async t=>{
  const f=await fixture(t),exercise=path.join(f.Q,'exercise');fs.mkdirSync(exercise);fs.writeFileSync(path.join(exercise,'challenge.md'),'# Existing exercise');
  assert.equal(await f.other.openProject(exercise),true);
  const until=Date.now()+10000;while(f.other.getState().isOffline){assert.ok(Date.now()<until);await delay(10);}
  f.other.close();await delay(30);
  assert.equal(await f.stale.openDurableProject(f.file),true);
  while(f.stale.getState().isOffline||f.stale.getState().writeOwner!=='STUDENT'){assert.ok(Date.now()<until);await delay(10);}
  assert.equal(f.stale.getState().writeOwner,'STUDENT');
  assert.equal(f.stale.getState().durableProject!.exercisePath,exercise);assert.equal(f.posts,1);
});

test('a project close rechecks coach ownership after saving the active exercise', async t => {
  const f = await fixture(t);
  const exercise = path.join(f.Q,'exercise');
  fs.mkdirSync(exercise);
  fs.writeFileSync(path.join(exercise,'solution.js'),'original\n');
  assert.equal(await f.other.openProject(exercise),true);
  const until = Date.now() + 10000;
  while (f.other.getState().isOffline) { assert.ok(Date.now()<until); await delay(10); }
  f.other.close();
  await delay(30);
  assert.equal(await f.stale.openDurableProject(f.file),true);
  while (f.stale.getState().isOffline || f.stale.getState().writeOwner !== 'STUDENT') {
    assert.ok(Date.now()<until);
    await delay(10);
  }
  await f.stale.selectFile('solution.js');
  f.stale.saveFileContent('solution.js','saved before close\n');

  let arrived!: () => void, release!: () => void;
  const flushed = new Promise<void>(resolve => { arrived = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  const realFlush = f.stale.flushAll.bind(f.stale);
  t.mock.method(f.stale,'flushAll',async (...args: Parameters<LiveBackend['flushAll']>) => {
    await realFlush(...args);
    arrived();
    await resume;
  });
  let closePosted = false;
  f.holdClose = async response => { closePosted = true; return response; };
  const closing = f.stale.closeDurableProject();
  await Promise.race([flushed,closing]);
  assert.equal(fs.readFileSync(path.join(exercise,'solution.js'),'utf8'),'saved before close\n');
  f.app.session.setAiStatus('READY');
  f.app.session.setPresence('FOCUSED');
  f.app.session.acquireCoach('close-after-save-coach');
  while (f.stale.getState().writeOwner !== 'COACH') { assert.ok(Date.now()<until); await delay(10); }
  release();
  assert.equal(await closing,false);
  assert.equal(closePosted,false);
  assert.equal(f.stale.getState().durableProject?.exercisePath,exercise);
  assert.match(f.stale.getState().projectError!,/Przerwij pisanie trenera/);
});

test('a late Close response cannot hide a new project opened after the close', async t => {
  const f = await fixture(t);
  await f.stale.connect();
  assert.equal(f.stale.getState().durableProject?.projectFile, f.file);
  let announce!: () => void, release!: () => void;
  const committed = new Promise<void>(resolve => { announce = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  f.holdClose = async response => {
    assert.equal(response.status, 200);
    announce();
    await resume;
    return response;
  };
  const closing = f.stale.closeDurableProject();
  await committed;
  await f.other.connect();
  assert.equal(f.other.getState().durableProject, null);
  assert.equal(await f.other.createDurableProject(f.Q, 'Latest'), true);
  const latest = f.other.getState().durableProject?.id;
  assert.ok(latest);
  release();
  assert.equal(await closing, false);
  const deadline = Date.now() + 5000;
  while (f.stale.getState().durableProject?.id !== latest) {
    assert.ok(Date.now() < deadline, 'latest project is read back');
    await delay(10);
  }
});

test('a replaced project releases a pending locale change without publishing its old error', async t => {
  const f = await fixture(t);
  await f.stale.connect();
  let announce!: () => void, release!: () => void;
  const committed = new Promise<void>(resolve => { announce = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  f.holdLocale = async response => {
    assert.equal(response.status,200);
    announce();
    await resume;
    throw new TypeError('Controlled loss of the old locale response');
  };
  const changing = f.stale.setLocale('en');
  await committed;
  assert.equal(await f.other.closeDurableProject(),true);
  assert.equal(await f.other.setLocale('pl'),true);
  assert.equal(await f.other.createDurableProject(f.Q,'Replacement'),true);
  await f.stale.connect();
  const current = f.stale.getState().durableProject;
  assert.equal(current?.id,f.other.getState().durableProject?.id);
  assert.equal(f.stale.getState().locale,'pl');
  assert.equal(f.stale.folderOpenProblem(),null);
  release();
  assert.equal(await changing,false);
  assert.deepEqual(f.stale.getState().durableProject,current);
  assert.equal(f.stale.getState().projectError,null);
});

test('a lost Close response cannot publish an error into a newly synchronized project', async t => {
  const f = await fixture(t);
  await f.stale.connect();
  assert.equal(f.stale.getState().durableProject?.projectFile, f.file);
  let announce!: () => void, release!: () => void;
  const committed = new Promise<void>(resolve => { announce = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  f.holdClose = async response => {
    assert.equal(response.status, 200);
    assert.equal((await response.clone().json()).durableProject, null);
    announce();
    await resume;
    throw new TypeError('Controlled loss of the committed Close response');
  };
  const closing = f.stale.closeDurableProject();
  await committed;
  await f.other.connect();
  assert.equal(await f.other.createDurableProject(f.Q, 'Latest'), true);
  const latest = f.other.getState().durableProject;
  assert.ok(latest);
  await f.stale.connect();
  assert.equal(f.stale.getState().durableProject?.id, latest.id);
  assert.equal(f.stale.getState().projectError, null);
  let publications = 0;
  t.after(f.stale.subscribe('state', () => { publications++; }));

  release();
  assert.equal(await closing, false);
  assert.equal(f.stale.getState().durableProject?.id, latest.id);
  assert.equal(f.stale.getState().projectError, null);
  assert.equal(publications, 0);
});

for (const drop of [false, true]) test(`a late Close confirmation ${drop ? 'failure' : 'read'} preserves the project synchronized by reconnect`, async t => {
  const f = await fixture(t);
  await f.stale.connect();
  assert.equal(f.stale.getState().durableProject?.projectFile, f.file);
  let announce!: () => void, release!: () => void;
  const committed = new Promise<void>(resolve => { announce = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  f.holdRead = async response => {
    assert.equal(response.status, 200);
    assert.equal((await response.clone().json()).durableProject, null);
    f.holdRead = undefined;
    announce();
    await resume;
    if (drop) throw new TypeError('Controlled connection loss after readback');
    return response;
  };

  const closing = f.stale.closeDurableProject();
  await committed;
  await f.other.connect();
  assert.equal(await f.other.createDurableProject(f.Q, 'Latest'), true);
  const latest = f.other.getState().durableProject?.id;
  assert.ok(latest);
  await f.stale.connect();
  assert.equal(f.stale.getState().durableProject?.id, latest);

  release();
  const result = await closing;
  assert.equal(f.stale.getState().durableProject?.id, latest);
  assert.equal(f.stale.getState().projectError, null);
  assert.equal(result, false);
});

/** Archived process ownership only. An in-memory driver never runs a daemon or a provider. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { snapshotFixture } from './snapshot-fixture';
import { hash } from '../runtime-contract/fixtures';
import { DiskLanguageProcessJournal } from '../../src/server/language/LanguageProcessJournal';
import { DockerLanguageProcess, LanguageProcessAdmission } from '../../src/server/language/DockerLanguageProcess';
import type { LanguageContainerInspection, LanguageDockerDriver, LanguageCommandResult } from '../../src/server/language/DockerLanguageDriver';

const success = {exitCode:0, stdout:'', stderr:'', truncated:false};
const removed = {confirmed:true, removed:true, problem:null};

function fixture(t:TestContext) {
  const { root, owned, store, authority } = snapshotFixture(t);
  const copy = store.materialize('diagnostics',authority);
  const dir = join(root,'journal');
  mkdirSync(dir, {mode:0o700});
  const journal = new DiskLanguageProcessJournal(dir);
  const spec = { ...copy.manifest.identity, launchId:copy.launchId, phase:copy.phase, installationId:'unit',
    engineId:'local',argv:['python','-m','pylsp'] };
  const ops:string[] = [];
  const state = { engine:spec.engineId, actual:null as LanguageContainerInspection|null,
    unknownCreate:false, stop:false, logs:false, remove:false, lostReply:false };
  let resolve!:(result:LanguageCommandResult)=>void, reject!:(error:Error)=>void;
  const promise = new Promise<LanguageCommandResult>((ok,fail)=>{resolve=ok;reject=fail;});
  const done = {promise,resolve,reject};
  const driver:LanguageDockerDriver = {
    async engineId(){ return state.engine; },
    async inspect(){ return structuredClone(state.actual); },
    async command(args){
      ops.push(args[0]);
      const row = state.actual;
      switch (args[0]) {
        case 'create': {
          const intent = journal.readIntent(spec.launchId);
          assert.equal(row,null);
          assert.ok(args.includes('--network=none'));
          assert.ok(args.includes('--pull=never'));
          assert.equal(args.filter(x=>x==='--mount').length,3);
          state.actual = { id:hash,name:intent.name, imageId:intent.imageId, labels:intent.labels,
            running:false,status:'created', startedAt:'',exitCode:0 };
          if (state.unknownCreate) throw Error('CLI lost the create response');
          break;
        }
        case 'stop':
          assert.ok(row);
          assert.deepEqual(args,['stop','--time','3',row.id]);
          if (state.stop) throw Error('unknown stop');
          row.running=false; row.status='exited';
          break;
        case 'logs':
          if (state.logs) return {...success,exitCode:1};
          return {...success,stdout:'out',stderr:'err'};
        case 'rm':
          assert.ok(row);
          assert.ok(journal.readReceipt(spec.launchId));
          assert.deepEqual(args,['rm',row.id]);
          if (!state.remove) state.actual=null;
          if (state.lostReply) throw Error('no reply after removal');
          break;
        default: assert.fail(args[0]);
      }
      return success;
    },
    attach(id){
      assert.ok(state.actual);
      assert.equal(id,state.actual.id);
      ops.push('attach');
      Object.assign(state.actual,{running:true,status:'running',startedAt:new Date().toISOString()});
      return { input:new PassThrough(), output:new PassThrough(), done:done.promise, disconnect(){done.resolve(success);} };
    },
  };
  const options = {ownedRoot:owned,driver,journal,admission:new LanguageProcessAdmission()};
  const prepare = () => DockerLanguageProcess.prepare(spec,options);
  const handle = prepare();
  return { ops, state, done, handle, prepare, options, spec, journal };
}

test('ambiguous create is inspected once and terminal collection precedes removal even if rm loses its reply', async t => {
  const {handle,ops,state,done,journal,spec} = fixture(t);
  state.unknownCreate=true;
  const start = handle.start();
  assert.equal(handle.start(),start);
  assert.equal(await start,handle.transport);
  assert.equal(Object.isFrozen(handle.intent.labels),true);
  done.reject(Error('transport disconnected'));
  await Promise.resolve();
  assert.equal(handle.transport?.closed,true);
  assert.match(handle.problem!,/unconfirmed/);
  assert.ok(state.actual?.running);
  state.lostReply=true;
  const stop = handle.retire();
  assert.equal(handle.retire(),stop);
  assert.deepEqual(await stop,removed);
  assert.deepEqual(await handle.retire(),removed);
  assert.deepEqual(ops,['create','attach','stop','logs','rm']);
  assert.equal(journal.readReceipt(spec.launchId)?.collection.logs.stdout,'out');
  await assert.rejects(handle.start(),/restarted/);
});

test('a late successful start during retirement cannot grant authority or race a second create', async t => {
  const {handle,ops} = fixture(t);
  const pending = handle.start();
  const retirement = handle.retire();
  await assert.rejects(pending,/retired while starting/);
  assert.deepEqual(await retirement,removed);
  assert.deepEqual(ops,['create','attach','stop','logs','rm']);
});

test('unexpected daemon state never causes another create or an attach to an unverified container', async t => {
  const existing = fixture(t);
  existing.state.actual = { id:hash,name:'unrelated',imageId:'other',labels:{},running:false,status:'created',startedAt:'',exitCode:0 };
  await assert.rejects(existing.handle.start(),/already exists/);
  assert.match((await existing.handle.retire()).problem!,/ownership/);
  assert.deepEqual(existing.ops,[]);
  const failed = fixture(t);
  t.mock.method(failed.options.driver,'command',async()=>({...success,exitCode:1}));
  await assert.rejects(failed.handle.start(),/create failed/);
  assert.match((await failed.handle.retire()).problem!,/absent without/);
  assert.deepEqual(failed.ops,[]);
});

test('unconfirmed Stop, failed collection and unconfirmed removal retain their exact phase and action', async t => {
  const {handle,state,ops,prepare} = fixture(t);
  await handle.start();
  state.stop=true;
  const failed = await handle.retire();
  assert.equal(failed.confirmed,false);
  assert.match(failed.problem!,/STOP_UNCONFIRMED/);
  const other = prepare();
  await assert.rejects(other.start(),/ownership retained/);
  assert.deepEqual(await other.retire(),removed);
  state.stop=false; state.logs=true;
  assert.match((await handle.retire()).problem!,/log collection/);
  state.logs=false; state.remove=true;
  const retained = await handle.retire();
  assert.equal(retained.confirmed,true);
  assert.equal(retained.removed,false);
  state.remove=false;
  assert.deepEqual(await handle.retire(),removed);
  assert.deepEqual(ops,['create','attach','stop','stop','logs','logs','rm','rm']);
});

test('recovered handles never start again or remove a different engine or container', async t => {
  const {handle,state,ops,options,spec,journal} = fixture(t);
  await handle.start();
  const recover = () => DockerLanguageProcess.recover(spec.launchId,{...options,admission:new LanguageProcessAdmission()});
  const restored = recover();
  await assert.rejects(restored.start(),/restarted/);
  state.engine='different';
  assert.match((await restored.retire()).problem!,/engine changed/);
  state.engine=spec.engineId;
  assert.ok(state.actual);
  state.actual.id='b'.repeat(64);
  assert.match((await restored.retire()).problem!,/ownership/);
  state.actual.id=hash;
  assert.deepEqual(ops,['create','attach']);
  assert.deepEqual(await restored.retire(),removed);
  assert.deepEqual(await recover().retire(),removed);
  assert.deepEqual(await handle.retire(),removed);
  const real=journal.readIntent(spec.launchId);
  t.mock.method(journal,'readIntent',()=>({...real,name:'foreign'}));
  assert.throws(recover,/restored process intent/);
  assert.deepEqual(ops,['create','attach','stop','logs','rm']);
});

test('an absent process needs a terminal receipt and invalid launch metadata has no effects', async t => {
  const {handle,state,ops,options,spec} = fixture(t);
  for (const invalid of [{engineId:''},{imageId:'wrong'},{argv:[]},{argv:['other']},{argv:['python','\0']}]) {
    assert.throws(()=>DockerLanguageProcess.prepare({...spec,...invalid},options),/Invalid/);
  }
  assert.deepEqual(ops,[]);
  await handle.start();
  const actual = state.actual;
  state.actual=null;
  assert.match((await handle.retire()).problem!,/absent without/);
  state.actual=actual;
  assert.deepEqual(await handle.retire(),removed);
});

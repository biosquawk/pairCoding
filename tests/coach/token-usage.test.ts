import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createPairCoachServer } from '../../src/server/http';
import { ModelBudget } from '../../src/server/coach/ModelBudget';
import { exerciseTurn } from '../../src/server/coach/exerciseContext';
import { TokenUsageStore } from '../../src/server/coach/TokenUsageStore';
import { journalCodexCall } from '../../src/server/coach/CodexCallJournal';
import { JournalLease } from '../../src/server/runtime-coordinator/JournalLease';
import { LiveBackend } from '../../src/services/LiveBackend';
import { httpRunFixture } from '../backend-cutover/http-run-report-fixture';
import { nativeUsageFixture } from './native-usage-fixture';
import { usePrivateCodexFixture } from './private-codex-fixture';

usePrivateCodexFixture();

async function until(predicate: () => boolean) {
  const deadline=Date.now()+10000;
  while (!predicate()) {
    assert.ok(Date.now()<deadline,'Expected token usage state before deadline');
    await delay(20);
  }
}

test('durable receipts deduplicate, recover interrupted calls, and accept a late result in its original attempt', t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'paircoach-receipts-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const project=randomUUID(), first=randomUUID(), second=randomUUID();
  const initial=new TokenUsageStore(directory,project);
  const budget=new ModelBudget((call, scope)=>initial.record(scope!,call));
  const call=budget.start({provider:'CODEX',model:'test-model',reason:'CHAT'},first);
  call.markStarted();
  assert.equal(initial.snapshot(first).session.pending,1);
  const reopened=new TokenUsageStore(directory,project);
  assert.equal(reopened.snapshot(first).session.unmeasured,1);
  call.complete({inputTokens:100,cachedInputTokens:64,outputTokens:7});
  call.complete({inputTokens:900,cachedInputTokens:64,outputTokens:7});
  call.abort();
  const result=new TokenUsageStore(directory,project);
  assert.deepEqual(result.snapshot(first).session,{
    totalTokens:107,inputTokens:100,cachedInputTokens:64,outputTokens:7,calls:1,pending:0,unmeasured:0,
    reasoningTokens:0,missingCacheCalls:0,missingReasoningCalls:1,missingCreditCalls:1,freshInputTokens:36,estimatedCredits:0,
    observedSubtotal:{inputTokens:100,cachedInputTokens:64,outputTokens:7,reasoningTokens:0},
  });
  assert.equal(result.snapshot(second).session.totalTokens,0);
  assert.equal(result.snapshot(second).project.totalTokens,107);
  assert.equal(result.snapshot(second).recent[0].reason,'CHAT');
  const view=result.snapshot(first);
  view.recent[0].counts!.inputTokens=500;
  view.session.totalTokens=507;
  assert.equal(result.snapshot(first).recent[0].counts!.inputTokens,100);
  assert.equal(result.snapshot(first).session.inputTokens,100);
  assert.equal(result.snapshot(first).session.totalTokens,107);
  const bytes=fs.readFileSync(result.file,'utf8');
  fs.writeFileSync(result.file,'invalid receipt');
  assert.equal(new TokenUsageStore(directory,project).snapshot(first).storageError,true);
  assert.equal(fs.readFileSync(result.file,'utf8'),'invalid receipt');
  fs.writeFileSync(result.file,bytes);
});

test('live token readings persist a buffered receipt after the ledger lock clears, without a new call', t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'paircoach-usage-locked-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const project=randomUUID(), measurement=randomUUID();
  const store=new TokenUsageStore(directory,project);
  const budget=new ModelBudget((call, scope)=>store.record(scope!,call));
  const start=()=>budget.start({provider:'CODEX',model:'test-model',reason:'CHAT'},measurement);
  const persisted=fs.readFileSync(store.file);
  const lease=new JournalLease(store.file+'.lock');
  try {
    const call=start();
    call.markStarted();
    const pending=store.snapshot(measurement);
    assert.equal(pending.session.pending,1);
    assert.equal(pending.storageError,true);
    call.complete({inputTokens:100,cachedInputTokens:64,outputTokens:7});
    store.record(measurement,pending.recent[0]); // A replay must not downgrade the buffered measurement.
    assert.equal(store.snapshot(measurement).session.pending,0);
    assert.equal(store.snapshot(measurement).session.totalTokens,107);
    assert.equal(store.snapshot(measurement).storageError,true);
    assert.deepEqual(fs.readFileSync(store.file),persisted);
  } finally { lease.close(); }

  const recovered=store.snapshot(measurement);
  assert.equal(recovered.storageError,false);
  assert.equal(recovered.session.calls,1);
  assert.equal(recovered.session.totalTokens,107);
  assert.deepEqual(new TokenUsageStore(directory,project).snapshot(measurement).session,recovered.session);

  const next=start();
  next.markStarted();
  next.complete({inputTokens:20,cachedInputTokens:0,outputTokens:3});
  const durable=new TokenUsageStore(directory,project).snapshot(measurement);
  assert.equal(durable.storageError,false);
  assert.equal(durable.session.calls,2);
  assert.equal(durable.session.totalTokens,130);
  assert.deepEqual(store.snapshot(measurement).session,durable.session);
});

test('recovering an older receipt preserves chronological order in recent calls', t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'paircoach-usage-recent-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const project=randomUUID(), measurement=randomUUID();
  const oldCall={measurementId:measurement,callId:randomUUID(),provider:'CODEX',model:'test-model',
    reason:'EDITOR',startedAt:'2026-01-01T10:00:00.000Z'} as const;
  const store=new TokenUsageStore(directory,project);
  const {measurementId,...call}=oldCall;
  const latest={...call,callId:randomUUID(),reason:'CHAT',startedAt:'2026-01-01T11:00:00.000Z',
    status:'MEASURED',counts:{totalTokens:23,inputTokens:20,cachedInputTokens:0,outputTokens:3}} as const;
  store.record(measurementId,latest);
  const receipt=journalCodexCall(directory,oldCall);
  receipt.started();
  receipt.measured({totalTokens:107,inputTokens:100,cachedInputTokens:64,outputTokens:7});
  receipt.close(0,200);

  const {recent,session}=new TokenUsageStore(directory,project).snapshot(measurement);
  assert.deepEqual(recent.map(item=>item.callId),[latest.callId,oldCall.callId]);
  assert.equal(session.calls,2);
  assert.equal(session.totalTokens,130);
});

test('a damaged ledger still shows recovered Codex usage and reconciles it when the ledger returns', t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'paircoach-usage-damaged-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const project=randomUUID(), measurement=randomUUID();
  const existing=new TokenUsageStore(directory,project);
  const start=(store:TokenUsageStore)=>new ModelBudget((call, scope)=>store.record(scope!,call))
    .start({provider:'CODEX',model:'test-model',reason:'CHAT'},measurement);
  start(existing).complete({inputTokens:10,cachedInputTokens:0,outputTokens:2});
  const backup=fs.readFileSync(existing.file);
  const receipt=journalCodexCall(directory,{measurementId:measurement,callId:randomUUID(),
    provider:'CODEX',model:'test-model',reason:'CHAT',startedAt:new Date().toISOString()});
  receipt.started();
  receipt.measured({totalTokens:107,inputTokens:100,cachedInputTokens:64,outputTokens:7,reasoningTokens:null});
  receipt.close(0,200);

  const damaged='{"version":1,"entries":';
  fs.writeFileSync(existing.file,damaged);
  const reopened=new TokenUsageStore(directory,project);
  const recovered=reopened.snapshot(measurement);
  assert.equal(recovered.storageError,true);
  assert.equal(recovered.session.calls,1);
  assert.equal(recovered.session.totalTokens,107);
  start(reopened).complete({inputTokens:20,cachedInputTokens:0,outputTokens:3});
  assert.equal(reopened.snapshot(measurement).session.totalTokens,130);
  assert.equal(fs.readFileSync(existing.file,'utf8'),damaged);

  fs.writeFileSync(existing.file,backup);
  const durable=reopened.snapshot(measurement);
  assert.equal(durable.storageError,false);
  assert.equal(durable.session.calls,3);
  assert.equal(durable.session.totalTokens,142);
  assert.deepEqual(new TokenUsageStore(directory,project).snapshot(measurement).session,durable.session);
});

test('a provider total with a missing input count preserves a partial breakdown', t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'paircoach-usage-partial-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const measurement=randomUUID();
  const store=new TokenUsageStore(directory,randomUUID());
  const budget=new ModelBudget((call, scope)=>store.record(scope!,call));
  const start=()=>budget.start({provider:'GEMINI',model:'partial-fixture',reason:'CHAT'},measurement);
  start().complete({totalTokens:920,cachedInputTokens:400,outputTokens:20});
  start().complete({inputTokens:100,cachedInputTokens:64,outputTokens:7});

  const {session}=store.snapshot(measurement);
  assert.equal(session.totalTokens,1027);
  assert.equal(session.inputTokens,null);
  assert.equal(session.cachedInputTokens,464);
  assert.equal(session.outputTokens,27);
  assert.equal(session.freshInputTokens,36);
  assert.deepEqual(session.observedSubtotal,{inputTokens:100,cachedInputTokens:464,outputTokens:27,reasoningTokens:0});
});

test('PairCoach streams one receipt per real CLI dispatch and restores totals across backend restart', {timeout:30000}, async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paircoach-streamed-tokens-'));
  const directory=path.join(root,'training'),exercise=path.join(root,'exercise'),next=path.join(root,'next');
  for(const entry of [directory,exercise,next]) fs.mkdirSync(entry);
  for(const entry of [exercise,next]) fs.writeFileSync(path.join(entry,'challenge.md'),'# Exercise');
  const file=path.join(exercise,'main.js');
  fs.writeFileSync(file,'const sample = 1;\n');
  const executable=path.join(root,'fake-codex.cjs');
  fs.writeFileSync(executable,`#!${process.execPath}
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const emit=value=>process.stdout.write(JSON.stringify(value)+'\\n');
${nativeUsageFixture}
let input='';
process.stdin.setEncoding('utf8');
process.stdin.on('data',chunk=>input+=chunk);
process.stdin.on('end',()=>{
  const context=JSON.parse(input), activeMessage=context.request;
  const editor=!!activeMessage?.intent, resumed=process.argv.indexOf('resume');
  const threadId=resumed===-1?randomUUID():process.argv[resumed+1];
  emit({type:'thread.started',thread_id:threadId});
  if(activeMessage?.text==='Measured after server restart')fs.writeFileSync(${JSON.stringify(path.join(root,'restart-mode'))},resumed===-1?'fresh':'resumed');
  emit({type:'turn.started'});
  setTimeout(()=>{
    const decision=activeMessage?.text==='Inspect edit history' && !context.fileHistory?.preview ?
      {kind:'HISTORY_READ', action:'UNDO', steps:1} : {kind:'REPLY',text:'Local fixture reply.'};
    const text=JSON.stringify({decision,memoryNote:''});
    emit({type:'item.completed',item:{type:'agent_message',text}});
    if(activeMessage?.text==='Missing usage')emit({type:'turn.completed'});
    else recordUsage(threadId,{
      input_tokens: editor ? 150 : 100, cached_input_tokens:64, output_tokens:7,
    });
  },300);
});
`,{mode:0o700});
  const oldProvider=process.env.PAIRCOACH_COACH_PROVIDER,oldExecutable=process.env.PAIRCOACH_CODEX_EXE;
  process.env.PAIRCOACH_COACH_PROVIDER='codex';process.env.PAIRCOACH_CODEX_EXE=executable;
  let app:ReturnType<typeof createPairCoachServer>|undefined,tab:LiveBackend|undefined;
  const start=async()=>{
    app=createPairCoachServer({port:0,devBootstrap:true,enableCoach:true,runtimeEnvironment:{}});
    tab=new LiveBackend({baseUrl:`http://127.0.0.1:${await app.listen()}`});
    await tab.connect();
    await until(()=>!tab!.getState().isOffline);
    return tab;
  };
  t.after(async()=>{
    tab?.close();await app?.close();
    if(oldProvider===undefined)delete process.env.PAIRCOACH_COACH_PROVIDER;else process.env.PAIRCOACH_COACH_PROVIDER=oldProvider;
    if(oldExecutable===undefined)delete process.env.PAIRCOACH_CODEX_EXE;else process.env.PAIRCOACH_CODEX_EXE=oldExecutable;
    fs.rmSync(root,{recursive:true,force:true});
  });
  let client=await start();
  assert.equal(await client.createDurableProject(directory,'Fixture'),true);
  const projectFile=client.getState().durableProject!.projectFile;
  assert.equal(await client.openProject(exercise),true);
  const usage=()=>client.getState().tokenUsage!;
  await until(()=>!!usage()&&!client.getState().isOffline);
  const measurement=usage().measurementId;
  assert.equal(usage().project.totalTokens,0);
  client.sendWindowState('FOCUSED');
  assert.equal(await client.sendChatMessage('One measured question'),true);
  await until(()=>usage().session.pending===1);
  assert.equal(usage().recent[0].reason,'CHAT');
  assert.equal(usage().session.totalTokens,0);
  await until(()=>usage().session.totalTokens===107);
  assert.equal(usage().session.cachedInputTokens,64);
  assert.equal(await client.sendChatMessage('Another measured question'),true);
  await until(()=>usage().session.totalTokens===214);
  await client.selectFile('main.js');
  client.saveFileContent('main.js','const sample = 2;\n');
  await until(()=>fs.readFileSync(file,'utf8').includes('sample = 2') && client.getState().pendingPaths.length===0);
  assert.equal(usage().session.calls,2,'a plain save does not dispatch the current Codex coach');
  await client.selectFile('main.js');
  assert.equal(await client.sendChatMessage('Inspect edit history'),true,client.getState().connectionError ?? undefined);
  await until(()=>usage().recent.some(call=>call.reason==='HISTORY'&&call.status==='MEASURED'));
  assert.equal(usage().session.totalTokens,428);
  client.saveFileContent('main.js','const sample = 2;\n// Could you explain why lookup fails?\n');
  await until(()=>usage().recent.some(call=>call.reason==='EDITOR'&&call.status==='MEASURED'));
  assert.equal(usage().session.totalTokens,585);
  await client.selectFile('main.js');
  assert.equal(await client.sendChatMessage('Missing usage'),true,client.getState().connectionError ?? undefined);
  await until(()=>usage().session.unmeasured===1);
  assert.equal(usage().session.calls,6);
  assert.equal(usage().session.totalTokens,585);
  tab!.close();await app!.close();
  client=await start();
  assert.equal(await client.openDurableProject(projectFile),true);
  await until(()=>!!usage()&&!client.getState().isOffline);
  assert.equal(usage().measurementId,measurement);
  assert.equal(usage().session.totalTokens,585);
  assert.equal(usage().session.unmeasured,1);
  await client.sendChatMessage('Measured after server restart');
  await until(()=>usage().session.totalTokens===692);
  assert.equal(fs.readFileSync(path.join(root,'restart-mode'),'utf8'),'fresh');
  assert.equal(usage().recent[0].reason,'CHAT');
  tab!.close();await app!.close();
  client=await start();
  assert.equal(await client.openDurableProject(projectFile),true);
  await until(()=>usage()?.session.totalTokens===692&&!client.getState().isOffline);
  assert.equal(usage().measurementId,measurement);
  await client.sendChatMessage('Measured after server restart');
  await until(()=>usage().session.totalTokens===799);
  assert.equal(fs.readFileSync(path.join(root,'restart-mode'),'utf8'),'resumed');
  assert.equal(await client.openProject(next),true);
  await until(()=>!!usage()&&!client.getState().isOffline);
  assert.notEqual(usage().measurementId,measurement);
  assert.equal(usage().session.totalTokens,0);
  assert.equal(usage().project.totalTokens,799);
});

test('opening a saved exercise gives the coach its last failed run as historical context', {timeout:30000}, async t=>{
  const f=await httpRunFixture(t,{server:{rootPath:undefined}});
  const training=path.join(f.root,'training');
  fs.mkdirSync(training);
  let client:LiveBackend|undefined;
  t.after(()=>client?.close());
  const start=async()=>{
    const app=f.app(),port=await app.listen();
    client=new LiveBackend({baseUrl:`http://127.0.0.1:${port}`,token:f.token,clientId:'tab'});
    await client.connect();
    await until(()=>!client!.getState().isOffline);
    return {app,port,client};
  };
  const first=await start();
  assert.equal(await first.client.createDurableProject(training,'Run history fixture'),true);
  const saved=first.client.getState().durableProject!.projectFile;
  assert.equal(await first.client.openProject(f.project),true);
  await until(()=>!first.client.getState().isOffline && !!first.client.getState().activePath);
  const p=(await f.http(first.port,'GET','/api/project?readiness=actual')).body;
  const accepted=await f.http(first.port,'POST','/api/run',f.runRequest(p,'RUN_MAIN'));
  assert.equal(accepted.status,202,JSON.stringify(accepted));
  f.fake.finish(1);
  const runId=accepted.body.runId;
  await until(()=>first.client.getState().activeRun?.runId===runId && first.client.getState().activeRun?.status==='FAILED');
  first.client.close();
  await first.app.close();

  const reopened=await start();
  assert.equal(await reopened.client.openDurableProject(saved),true);
  await until(()=>!reopened.client.getState().isOffline && !!reopened.client.getState().activePath);
  assert.equal(await reopened.client.sendChatMessage('What failed in the last run?'),true);
  type Context=import('../../src/server/coach/context').CoachContext;
  const context=()=> (f.analyses as Context[]).filter(value=>value.trigger?.reason==='CHAT').at(-1);
  await until(()=>!!context());
  const restored=context()!;
  assert.equal(restored.lastRun?.runId,runId);
  assert.equal(restored.lastRun?.status,'FAILED');
  assert.equal(restored.lastRun?.previousSession,true);
  assert.equal(restored.lastRun?.workspaceChangedDuringRun,false);
  assert.match(restored.lastRun?.outputTail??'',/RUN_STDERR_SENTINEL/);
  assert.equal(exerciseTurn(restored).input.lastRunMatchesWorkspace,false);
  assert.ok(!JSON.stringify(restored).includes(f.token));

  const next=path.join(f.root,'next-exercise');
  fs.mkdirSync(next);
  fs.writeFileSync(path.join(next,'main.js'),'const next = true;\n');
  assert.equal(await reopened.client.openProject(next),true);
  await until(()=>!reopened.client.getState().isOffline && reopened.client.getState().durableProject?.exercisePath===next);
  const analyses=f.analyses.length;
  assert.equal(await reopened.client.sendChatMessage('What ran in this exercise?'),true);
  await until(()=>f.analyses.length>analyses);
  assert.equal(context()?.lastRun,null);
});

test('report receipts include a failed response with valid usage and a separately measured retry', {timeout:30000}, async t=>{
  const f=await httpRunFixture(t,{server:{coachProvider:undefined,reportGenerate:undefined}});
  const executable=path.join(f.root,'fake-report-codex.cjs'), first=path.join(f.root,'report-dispatched');
  fs.writeFileSync(executable,`#!${process.execPath}
const fs=require('node:fs'), file=${JSON.stringify(first)};
const emit=value=>process.stdout.write(JSON.stringify(value)+'\\n');
process.stdin.resume();
process.stdin.on('end',()=>{
  const retry=fs.existsSync(file);
  fs.writeFileSync(file,'started');
  emit({type:'turn.started'});
  emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({markdown:retry?'# Fixture report':''})}});
  emit({type:'turn.completed',usage:{input_tokens:55,cached_input_tokens:0,output_tokens:5}});
});
`,{mode:0o700});
  const originalProvider=process.env.PAIRCOACH_COACH_PROVIDER,originalExecutable=process.env.PAIRCOACH_CODEX_EXE;
  process.env.PAIRCOACH_COACH_PROVIDER='codex';process.env.PAIRCOACH_CODEX_EXE=executable;
  let client:LiveBackend|undefined;
  t.after(()=>{
    client?.close();
    if(originalProvider===undefined)delete process.env.PAIRCOACH_COACH_PROVIDER;else process.env.PAIRCOACH_COACH_PROVIDER=originalProvider;
    if(originalExecutable===undefined)delete process.env.PAIRCOACH_CODEX_EXE;else process.env.PAIRCOACH_CODEX_EXE=originalExecutable;
  });
  const app=f.app(),port=await app.listen();
  client=new LiveBackend({baseUrl:`http://127.0.0.1:${port}`,token:f.token,clientId:'tab'});
  const state=()=>client!.getState();
  await client.connect();await until(()=>!!state().tokenUsage&&!state().isOffline);
  await client.finishSession('COMPLETED');
  await until(()=>state().report?.status==='FAILED'&&state().tokenUsage?.session.totalTokens===60);
  assert.equal(state().tokenUsage!.recent[0].reason,'REPORT');
  await client.retryReport();
  await until(()=>state().report?.status==='READY'&&state().tokenUsage?.session.totalTokens===120);
  assert.deepEqual(state().tokenUsage!.recent.map(call=>call.reason),['REPORT_RETRY','REPORT']);
});

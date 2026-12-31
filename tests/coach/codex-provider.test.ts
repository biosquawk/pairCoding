/** Real subprocesses implementing only the Codex JSONL protocol. NOT real AI evidence. */
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {CodexCoachProvider,CODEX_COACH_SCHEMA,CodexFailure} from '../../src/server/coach/CodexProvider';
import {OpenAiUrlCoachProvider} from '../../src/server/coach/OpenAiUrlCoachProvider';
import { DEFAULT_CONFIG_PATH, loadCodexConfig } from '../../src/server/coach/codexConfig';
import {defaultCoachProvider} from '../../src/server/coach/provider';
import {ModelBudget} from '../../src/server/coach/ModelBudget';
import {DurableProjectStore} from '../../src/server/DurableProjectStore';
import {parseCoachDecision,COACH_DECISION_SCHEMA,coachResponseSchema} from '../../src/server/coach/schema';
import type {CoachContext} from '../../src/server/coach/context';
import {validExerciseCheckpoint, type ExerciseCheckpoint} from '../../src/server/coach/exerciseContext';
import {CoachTelemetry, hash12, observeProvider} from '../../src/server/coach/CoachTelemetry';
import type {CoachIntent} from '../../src/shared/coach-observability';
import {fixtureRuntimeArguments, workspaceFiles} from '../qa/helpers';
import {nativeUsageFixture} from './native-usage-fixture';
import { usePrivateCodexFixture } from './private-codex-fixture';

usePrivateCodexFixture();

const context:CoachContext={workspaceVersion:4,controlEpoch:2,taskMode:'IMPLEMENTATION',taskFilePath:'task.md',reviewNotesPath:'review.md',activeFilePath:'main.py',timer:{status:'RUNNING',elapsedMs:100,limitMs:null},documents:[{path:'main.py',version:2,content:'def preview_sum(a,b):\n    return a-b\n'}],omittedPaths:[],messages:[{messageId:'student-1',author:'STUDENT',text:'Dlaczego suma jest błędna?',createdAt:'2026-11-10T00:00:00.000Z'}],lastRun:null,previousInterventions:[]};
async function fake(t:TestContext,body:string,timeoutMs=5000) {
  const dirs=await workspaceFiles(t),exe=path.join(dirs.base,'fake codex.cjs'),record=path.join(dirs.base,'record.json');
  // Linux test fixture only. Production Windows uses native codex.exe, never shell.
  const source=`#!${process.execPath}\nconst fs=require('node:fs');const cp=require('node:child_process');const record=${JSON.stringify(record)};let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>input+=s);process.stdin.on('end',()=>{const argv=process.argv.slice(2);fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({pid:process.pid,cwd:process.cwd(),entries:fs.readdirSync(process.cwd()),argv,input,env:process.env,instructions:fs.readFileSync(JSON.parse(argv.find(a=>a.startsWith('model_instructions_file=')).split('model_instructions_file=')[1]),'utf8'),schema:JSON.parse(fs.readFileSync(argv[argv.indexOf('--output-schema')+1],'utf8'))}));const emit=v=>process.stdout.write(JSON.stringify(v)+'\\n');${body}\n});\n`;
  await fs.writeFile(exe,source,{mode:0o700});
  let closeOwner: (()=>Promise<void>) | undefined;
  t.after(async()=>{try {await closeOwner?.();} finally {await dirs.cleanup();}});
  return {...dirs,closeBeforeCleanup(close:()=>Promise<void>){closeOwner=close;},record,provider:new CodexCoachProvider(exe,timeoutMs),read:async()=>JSON.parse(await fs.readFile(record,'utf8'))};
}
const scratchOf = (record: {argv:string[]}) => path.dirname(record.argv[record.argv.indexOf('--output-schema')+1]);
const success=`emit({type:'thread.started',thread_id:'synthetic'});emit({type:'turn.started'});emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision:{kind:'REPLY',text:'preview_sum odejmuje zamiast dodawać.'}})}});emit({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}});`;

test('Codex reconnect notice lets an editor presence question finish, but an exhausted retry still fails', async t => {
  const notice = `emit({type:'error',message:'Reconnecting... 1/1 (stream disconnected before completion: stream closed before response.completed)'});`;
  const request: CoachContext = { ...context, trigger:{reason:'EDITOR_REQUEST',messageId:null},
    editorRequest:{intent:'HINT',path:'main.py',documentVersion:2,line:1,text:'jestes?'} };
  const recovered = success.replace("emit({type:'turn.started'});", "emit({type:'turn.started'});" + notice)
    .replace('preview_sum odejmuje zamiast dodawać.', 'Tak, jestem.');
  const f = await fake(t, recovered);
  const signal = new AbortController().signal;
  assert.deepEqual(await f.provider.decide(request, signal), {kind:'REPLY',text:'Tak, jestem.'});
  const failed = await fake(t, `emit({type:'thread.started',thread_id:'synthetic'});emit({type:'turn.started'});` + notice +
    `emit({type:'error',message:'stream disconnected before completion'});emit({type:'turn.failed',error:{message:'stream disconnected before completion'}});process.exitCode=1;`);
  await assert.rejects(failed.provider.decide(request, signal), {message:'COACH_CODEX_INCOMPLETE'});
});

test('Codex accepts informational errors and planning items', async t => {
  const normal = success.replace("emit({type:'turn.started'});", `emit({type:'turn.started'});
    emit({type:'item.started',item:{type:'error',message:'An informational notice'}});
    emit({type:'item.updated',item:{type:'todo_list',items:[]}});
    emit({type:'item.completed',item:{type:'error',message:'Another informational notice'}});`);
  const f = await fake(t, normal);
  assert.deepEqual(await f.provider.decide(context, new AbortController().signal),
    { kind: 'REPLY', text: 'preview_sum odejmuje zamiast dodawać.' });
});

for (const { event, diagnostic, started } of [
  { event: { type: 'item.started', item: { type: 'command_execution' } }, diagnostic: 'COACH_CODEX_TOOL_EVENT', started: true },
  { event: { type: 'future.event' }, diagnostic: 'COACH_CODEX_UNEXPECTED_EVENT', started: false },
  { event: { type: 'thread.started', thread_id: 'synthetic' }, diagnostic: 'COACH_CODEX_INVALID_RESPONSE', started: false },
]) {
  test(`a resumed ${diagnostic} without turn.started never sends the same request again`, async t => {
    const f = await fake(t, `
      fs.appendFileSync(record+'.attempts',argv.includes('resume')?'resume\\n':'fresh\\n');
      if(argv.includes('resume')){
        emit({type:'thread.started',thread_id:'synthetic'});
        emit(${JSON.stringify(event)});
      }else{${success}}
    `);
    const budget = new ModelBudget();
    const provider = new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000, undefined, undefined, undefined, budget);
    const signal = new AbortController().signal;
    await provider.decide(context, signal);
    await assert.rejects(provider.decide(context, signal), { message: diagnostic, requestStarted: started });
    assert.equal(await fs.readFile(f.record+'.attempts', 'utf8'), 'fresh\nresume\n');
    assert.equal(budget.snapshot().calls, started ? 2 : 1);
    assert.equal(budget.snapshot().unmeasuredAborts, started ? 1 : 0);

    await provider.decide(context, signal);
    assert.equal(await fs.readFile(f.record+'.attempts', 'utf8'), 'fresh\nresume\nfresh\n');
  });
}

test('a different thread on resume is rejected without sending the question twice', async t => {
  const f = await fake(t, `
    fs.appendFileSync(record+'.attempts',argv.includes('resume')?'resume\\n':'fresh\\n');
    if(argv.includes('resume')){
      emit({type:'thread.started',thread_id:'unrelated'});
    }else{${success}}
  `);
  const signal = new AbortController().signal;
  await f.provider.decide(context, signal);
  await assert.rejects(f.provider.decide(context, signal), {message:'COACH_CODEX_INVALID_RESPONSE',requestStarted:false});
  await f.provider.decide(context, signal);
  assert.equal(await fs.readFile(f.record+'.attempts','utf8'),'fresh\nresume\nfresh\n');
});

test('a resumed turn that has already started is accounted for and is not automatically sent again', async t => {
  const f = await fake(t, `
    fs.appendFileSync(record+'.attempts',argv.includes('resume')?'resume\\n':'fresh\\n');
    if(argv.includes('resume')){
      emit({type:'thread.started',thread_id:'synthetic'});
      emit({type:'turn.started'});
      emit({type:'turn.failed',error:{message:'stream disconnected before completion'}});
    }else{${success}}
  `);
  const budget = new ModelBudget();
  const provider = new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000, undefined, undefined, undefined, budget);
  const signal = new AbortController().signal;
  await provider.decide(context, signal);
  await assert.rejects(provider.decide(context, signal), {message:'COACH_CODEX_INCOMPLETE',requestStarted:true});
  assert.equal(budget.snapshot().calls, 2);
  assert.equal(budget.snapshot().unmeasuredAborts, 1);
  assert.equal(await fs.readFile(f.record+'.attempts','utf8'), 'fresh\nresume\n');
  await provider.decide(context, signal);
  assert.equal(await fs.readFile(f.record+'.attempts','utf8'), 'fresh\nresume\nfresh\n');
});

test('a started turn with an invalid decision retires the resumed thread before the next request', async t => {
  const f = await fake(t, `
    fs.appendFileSync(record+'.attempts',argv.includes('resume')?'resume\\n':'fresh\\n');
    if(argv.includes('resume')){
      emit({type:'thread.started',thread_id:'synthetic'});
      emit({type:'turn.started'});
      emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision:{kind:'UNSUPPORTED'}})}});
      emit({type:'turn.completed',usage:{input_tokens:30000,output_tokens:5}});
    }else{${success}}
  `);
  const budget = new ModelBudget();
  const provider = new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000, undefined, undefined, undefined, budget);
  const signal = new AbortController().signal;
  await provider.decide(context, signal);
  await assert.rejects(provider.decide(context, signal), {message:'COACH_CODEX_INVALID_RESPONSE',requestStarted:true});
  assert.equal(await fs.readFile(f.record+'.attempts','utf8'), 'fresh\nresume\n');
  await provider.decide(context, signal);
  assert.equal(await fs.readFile(f.record+'.attempts','utf8'), 'fresh\nresume\nfresh\n');
  assert.equal(budget.snapshot().inputTokens, 30002);
});

test('a rollout first seen after resume cannot bill historical usage', async t => {
  const f = await fake(t, `
    const resume=argv.indexOf('resume');
    if(resume===-1){
      const id=require('node:crypto').randomUUID();
      ${success.replace("'synthetic'", 'id')}
    }else{
      const id=argv[resume+1];
      const dirs=require('node:path').join(process.env.CODEX_HOME,'sessions',id);
      fs.mkdirSync(dirs,{recursive:true});
      const stale={input_tokens:250000,output_tokens:100};
      const receipt=[{type:'task_started'},{type:'token_count',info:{last_token_usage:stale,total_token_usage:stale}}];
      fs.writeFileSync(require('node:path').join(dirs,'rollout-'+id+'.jsonl'),
        receipt.map(payload=>JSON.stringify({type:'event_msg',payload})).join('\\n')+'\\n');
      emit({type:'thread.started',thread_id:id});
      emit({type:'turn.started'});
      emit({type:'turn.failed',error:{message:'stream disconnected before completion'}});
    }
  `);
  const previous = process.env.PAIRCOACH_CODEX_STATE;
  process.env.PAIRCOACH_CODEX_STATE=path.join(f.base,'private-codex');
  t.after(() => {
    if (previous === undefined) delete process.env.PAIRCOACH_CODEX_STATE;
    else process.env.PAIRCOACH_CODEX_STATE=previous;
  });
  const budget = new ModelBudget();
  const provider = new CodexCoachProvider(path.join(f.base,'fake codex.cjs'),5000,undefined,undefined,undefined,budget);
  const signal = new AbortController().signal;
  await provider.decide(context,signal);
  await assert.rejects(provider.decide(context,signal),{message:'COACH_CODEX_INCOMPLETE'});
  assert.deepEqual(budget.snapshot(),{
    calls:2,inputTokens:1,cachedInputTokens:0,outputTokens:1,unmeasuredAborts:1,
  });
});

test('a growing exercise window rotates when its forecast crosses the budget', async t => {
  const f = await fake(t, success.replace('input_tokens:1,output_tokens:1',
    "input_tokens:argv.includes('resume')?20000:10000,cached_input_tokens:10000,output_tokens:1"));
  const signal = new AbortController().signal;
  for (const [expectedResume, hasInitialContext] of [[false, true], [true, false], [false, true]]) {
    await f.provider.decide(context, signal);
    const call = await f.read();
    assert.equal(call.argv.includes('resume'), expectedResume);
    assert.equal(Object.hasOwn(JSON.parse(call.input), 'recentChat'), hasInitialContext);
  }
});

test('a warmed exercise thread keeps its history across eight cached calls', async t => {
  const f = await fake(t, `
    ${nativeUsageFixture}
    const resume=argv.indexOf('resume');
    const id=resume<0?require('node:crypto').randomUUID():argv[resume+1];
    emit({type:'thread.started',thread_id:id}); emit({type:'turn.started'});
    emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision:{kind:'REPLY',text:'Exercise response.'}})}});
    const counts={input_tokens:12000,cached_input_tokens:resume<0?0:10000,output_tokens:20};
    if (resume>=0) recordUsage(id,counts,undefined,false);
    recordUsage(id,counts);
  `);
  const provider = new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000,
    undefined, undefined, undefined, new ModelBudget());
  const telemetry = new CoachTelemetry(path.join(f.base, 'telemetry'));
  f.closeBeforeCleanup(() => telemetry.close());
  const signal = new AbortController().signal;
  for (let turn = 0; turn < 8; turn++) {
    const call = telemetry.begin({sessionId:'session',projectId:'project',exerciseId:'exercise',
      provider:'CODEX', reason:'CHAT', intent:'CHAT'})!;
    await observeProvider(call, () => provider.decide(context, signal));
    call.finish('DELIVERED');
    const sent = await f.read();
    assert.equal(sent.argv.includes('resume'), turn > 0);
    for (const flag of ['features.multi_agent_v2=false', 'features.goals=false', 'features.fast_mode=false',
      'features.shell_tool=false', 'features.unified_exec=false', 'features.apps=false', 'features.sleep_tool=false'])
      assert.ok(sent.argv.includes(flag), flag);
  }
  assert.deepEqual(telemetry.calls().map(call => [call.turnMode, call.threadResetReason, call.threadTurnIndex]),
    [['fresh','INITIAL',1], ...Array.from({length:7}, (_, index) => ['resume','RESUME_OK',index+2])]);
  // Every resume consumes two windows. Billing retains both receipts.
  assert.ok(telemetry.calls().slice(1).every(call => call.tokens.input === 24000 && call.tokens.cachedInput === 20000));
});

test('a window above the hard limit uses a fresh thread even with unknown cache usage', async t => {
  const f = await fake(t, success.replace('input_tokens:1,output_tokens:1', 'input_tokens:28001,output_tokens:1'));
  const signal = new AbortController().signal;
  await f.provider.decide(context, signal);
  await f.provider.decide(context, signal);
  assert.equal((await f.read()).argv.includes('resume'), false);
});

test('legacy exercise checkpoints remain valid without window growth', () => {
  const legacy = {id:'11111111-1111-4111-8111-111111111111', turns:2, inputTokens:20000, runId:null, sent:[], observed:[]};
  assert.ok(validExerciseCheckpoint(legacy));
  assert.ok(validExerciseCheckpoint({...legacy,lastInputTokens:12000,lastInputGrowth:4000}));
  assert.ok(!validExerciseCheckpoint({...legacy,lastInputGrowth:-1}));
});

test('a costly last turn rotates the thread after reopen even if its historical average fits', async t => {
  const f = await fake(t, `
    ${nativeUsageFixture}
    const resume=argv.indexOf('resume');
    const id=resume<0?require('node:crypto').randomUUID():argv[resume+1];
    emit({type:'thread.started',thread_id:id});
    emit({type:'turn.started'});
    emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({
      decision:{kind:'REPLY',text:'Exercise response.'},memoryNote:''
    })}});
    recordUsage(id,{input_tokens:resume<0?2000:15000,cached_input_tokens:resume<0?0:1000,output_tokens:5});
  `);
  let project = DurableProjectStore.create(f.base, 'Growing input costs');
  f.closeBeforeCleanup(async () => project.close());
  project.recordExercise(f.rootPath);
  const ask = async () => {
    const provider = new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000,
      undefined, undefined, scope => project.nativeSession(scope));
    await provider.decide({ ...context, durableProject: project.coachContext(),
      trigger:{reason:'CHAT',messageId:'student-1'} }, new AbortController().signal);
    return f.read();
  };
  assert.equal((await ask()).argv.includes('resume'), false);
  assert.equal((await ask()).argv.includes('resume'), true);
  assert.equal(project.snapshot().exerciseThread?.checkpoint.inputTokens, 17000);
  assert.equal(project.snapshot().exerciseThread?.checkpoint.lastInputTokens, 15000);

  const file = project.projectFile;
  project.close();
  project = DurableProjectStore.open(file);
  const next = await ask();
  assert.equal(next.argv.includes('resume'), false);
  assert.deepEqual(JSON.parse(next.input).activeFileLines, ['1: def preview_sum(a,b):', '2:     return a-b', '3: ']);
});

test('fresh native stdout measures an incomplete rollout, but a resume cannot bill cumulative stdout', async t => {
  const f = await fake(t, `
    const path=require('node:path');
    const resume=argv.indexOf('resume');
    const id=resume===-1?require('node:crypto').randomUUID():argv[resume+1];
    if(resume===-1){
      const directory=path.join(process.env.CODEX_HOME,'sessions',id);
      fs.mkdirSync(directory,{recursive:true});
      fs.writeFileSync(path.join(directory,'rollout-'+id+'.jsonl'),
        JSON.stringify({type:'event_msg',payload:{type:'task_started'}})+'\\n');
    }
    emit({type:'thread.started',thread_id:id});emit({type:'turn.started'});
    emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({
      decision:{kind:'REPLY',text:'Exercise response.'},memoryNote:'Remember this exercise.'
    })}});
    emit({type:'turn.completed',usage:resume===-1?{input_tokens:100,output_tokens:5}:{input_tokens:250000,output_tokens:150}});
  `);
  const replies: string[] = [];
  const statuses: string[] = [];
  let checkpoint: ExerciseCheckpoint | undefined;
  const budget = new ModelBudget(call => statuses.push(call.status));
  const provider = () => new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000, undefined, undefined, () => ({
    started: () => {},
    remember: note => replies.push(note),
    id: () => checkpoint?.id,
    restoreExercise: () => checkpoint,
    checkpointExercise: value => { checkpoint = value; },
    resetExercise: () => { checkpoint = undefined; },
  }), budget);
  const signal = new AbortController().signal;
  await provider().decide(context, signal);
  assert.equal(checkpoint?.inputTokens, 100);
  assert.deepEqual(await provider().decide(context, signal), {kind:'REPLY',text:'Exercise response.'});
  assert.ok((await f.read()).argv.includes('resume'));
  assert.equal(checkpoint, undefined);
  assert.deepEqual(budget.snapshot(), {
    calls:2,inputTokens:100,cachedInputTokens:0,outputTokens:5,unmeasuredAborts:0,
  });
  assert.deepEqual(statuses, ['PENDING', 'MEASURED', 'PENDING', 'UNMEASURED']);
  await provider().decide(context, signal);
  assert.equal((await f.read()).argv.includes('resume'), false);
  assert.equal(replies.length, 3);
});

test('a resumed Codex call with a new usage receipt and no stdout is never resent', async t => {
  const f = await fake(t, `
    ${nativeUsageFixture}
    const resume=argv.indexOf('resume');
    fs.appendFileSync(record+'.attempts',resume<0?'fresh\\n':'resume\\n');
    if(resume>=0){
      recordUsage(argv[resume+1],{input_tokens:140,cached_input_tokens:25,output_tokens:9},undefined,false);
      process.exitCode=1;
      return;
    }
    const id=require('node:crypto').randomUUID();
    emit({type:'thread.started',thread_id:id});emit({type:'turn.started'});
    emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision:{kind:'REPLY',text:'Exercise response.'}})}});
    recordUsage(id,{input_tokens:100,cached_input_tokens:0,output_tokens:5});
  `);
  const budget = new ModelBudget();
  const provider = new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000, undefined, undefined, undefined, budget);
  const signal = new AbortController().signal;
  await provider.decide(context, signal);
  await assert.rejects(provider.decide(context, signal), {message:'COACH_CODEX_INCOMPLETE',requestStarted:true});
  assert.equal(await fs.readFile(f.record+'.attempts','utf8'), 'fresh\nresume\n');
  assert.deepEqual(budget.snapshot(), {calls:2,inputTokens:240,cachedInputTokens:25,outputTokens:14,unmeasuredAborts:0});

  await provider.decide(context, signal);
  assert.equal(await fs.readFile(f.record+'.attempts','utf8'), 'fresh\nresume\nfresh\n');
});

test('a silent failure of a resumed CLI cannot authorize another model request', async t => {
  const f = await fake(t, `
    const resume=argv.indexOf('resume');
    fs.appendFileSync(record+'.attempts',resume<0?'fresh\\n':'resume\\n');
    if(resume>=0){process.exitCode=1;return;}
    ${success}
  `);
  const signal = new AbortController().signal;
  await f.provider.decide(context, signal);
  await assert.rejects(f.provider.decide(context, signal), {message:'COACH_CODEX_INCOMPLETE'});
  assert.equal(await fs.readFile(f.record+'.attempts','utf8'), 'fresh\nresume\n');

  await f.provider.decide(context, signal);
  assert.equal(await fs.readFile(f.record+'.attempts','utf8'), 'fresh\nresume\nfresh\n');
});

test('a saved exercise resumes without resending project memory, numbered source or backup choices', async t => {
  const f = await fake(t, `
    ${nativeUsageFixture}
    const resume=argv.indexOf('resume');
    const id=resume===-1?require('node:crypto').randomUUID():argv[resume+1];
    emit({type:'thread.started',thread_id:id});emit({type:'turn.started'});
    emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({
      decision:{kind:'REPLY',text:'Exercise response.'},memoryNote:''
    })}});
    recordUsage(id,{input_tokens:100,cached_input_tokens:50,output_tokens:5});
  `);
  let project = DurableProjectStore.create(f.base, 'Exercise memory');
  f.closeBeforeCleanup(async () => project.close());
  project.recordExercise(f.rootPath);
  project.remember('Use the paragraph already sent on the first turn.');
  const provider = () => new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000,
    undefined, undefined, scope => project.nativeSession(scope));
  const backup = { snapshotId: 'snapshot-1', label: 'Before changes', workspaceVersion: 1, paths: ['main.py'] };
  const ask = (overrides: Partial<CoachContext> = {}) => provider().decide({ ...context, durableProject: project.coachContext(),
    allowedProposalKinds: ['RESTORE_SNAPSHOT'], availableSnapshots: [backup],
    trigger: { reason: 'CHAT', messageId: 'student-1' }, ...overrides }, new AbortController().signal);
  await ask();
  const initial = await f.read();
  assert.equal(initial.argv.includes('resume'), false);
  assert.deepEqual(JSON.parse(initial.input).durableProject.notes, project.coachContext().notes);
  assert.deepEqual(JSON.parse(initial.input).activeFileLines, ['1: def preview_sum(a,b):', '2:     return a-b', '3: ']);
  assert.deepEqual(JSON.parse(initial.input).snapshots, [{ label: backup.label, pathCount: 1, paths: backup.paths }]);
  assert.match(project.snapshot().exerciseThread?.checkpoint.numberedSourceFingerprint ?? '', /^[a-f0-9]{64}$/);
  assert.match(project.snapshot().exerciseThread?.checkpoint.snapshotFingerprint ?? '', /^[a-f0-9]{64}$/);
  assert.match(project.snapshot().exerciseThread?.checkpoint.inventoryFingerprint ?? '', /^[a-f0-9]{64}$/);
  await ask({ trigger: { reason: 'EDITOR_REQUEST', messageId: null },
    editorRequest: { intent: 'HINT', path: 'main.py', documentVersion: 2, line: 2, text: 'Why does this subtract?' } });
  const hint = await f.read();
  assert.ok(hint.argv.includes('resume'));
  assert.equal(Object.hasOwn(JSON.parse(hint.input), 'activeFileLines'), false);

  const file = project.projectFile;
  project.close();
  project = DurableProjectStore.open(file);
  await ask();
  const resumed = await f.read();
  assert.ok(resumed.argv.includes('resume'));
  assert.equal(Object.hasOwn(JSON.parse(resumed.input), 'durableProject'), false);
  assert.equal(Object.hasOwn(JSON.parse(resumed.input), 'activeFileLines'), false);
  assert.equal(Object.hasOwn(JSON.parse(resumed.input), 'snapshots'), false);
  assert.equal(Object.hasOwn(JSON.parse(resumed.input), 'workspaceFiles'), false);
  assert.equal(JSON.parse(resumed.input).activeFileLinesUnchanged, true);
  assert.match(resumed.instructions, /activeFileLinesUnchanged.*last numbered view/);
  project.remember('A new note requires sending the changed project memory.');
  await ask();
  const updatedMemory = JSON.parse((await f.read()).input);
  assert.equal(updatedMemory.durableProject, undefined);
  assert.deepEqual(updatedMemory.durableProjectChanges, {notes:project.coachContext().notes});

  project.update(state => {
    const checkpoint = state.exerciseThread?.checkpoint;
    assert.ok(checkpoint);
    delete checkpoint.inventoryFingerprint;
  });
  await ask();
  const migrated = await f.read();
  assert.ok(migrated.argv.includes('resume'));
  assert.deepEqual(JSON.parse(migrated.input).workspaceFiles, context.documents.map(document => document.path));
  assert.ok(project.snapshot().exerciseThread?.checkpoint.inventoryFingerprint);

  project.update(state => {
    const checkpoint = state.exerciseThread?.checkpoint;
    assert.ok(checkpoint);
    delete checkpoint.model;
  });
  project.close();
  project = DurableProjectStore.open(file);
  await ask();
  const legacy = await f.read();
  assert.equal(legacy.argv.includes('resume'), false);
  assert.deepEqual(JSON.parse(legacy.input).durableProject.notes, project.coachContext().notes);
  assert.deepEqual(JSON.parse(legacy.input).activeFileLines, JSON.parse(initial.input).activeFileLines);
  assert.deepEqual(JSON.parse(legacy.input).snapshots, JSON.parse(initial.input).snapshots);
  assert.equal(Object.hasOwn(JSON.parse(legacy.input), 'activeFileLinesUnchanged'), false);

  const lastRun: NonNullable<CoachContext['lastRun']> = {
    runId: 'failed-suite', mode: 'RUN_TESTS', status: 'FAILED', exitCode: 1, workspaceVersionAtStart: 4,
    workspaceChangedDuringRun: false, testOutcome: 'FAILED', testCount: 1, startedAt: null,
    finishedAt: '2026-12-12T20:53:13.000Z', outputTail: 'Expected 2 but received 3',
  };
  await ask({ lastRun, modelTier: 'luna', trigger: { reason: 'EDITOR_REQUEST', messageId: null },
    editorRequest: { intent: 'COMMENT', path: 'main.py', line: 1, documentVersion: 2, text: 'Dodaj komentarz.' } });
  assert.equal(JSON.parse((await f.read()).input).lastRun.outputTail, undefined);
  assert.equal(project.snapshot().exerciseThread?.checkpoint.runSummaryOnly, true);
  project.close();
  project = DurableProjectStore.open(file);
  await ask({ lastRun, modelTier: 'luna' });
  const detail = await f.read();
  assert.ok(detail.argv.includes('resume'));
  assert.equal(JSON.parse(detail.input).lastRun.outputTail, lastRun.outputTail);
  assert.equal(project.snapshot().exerciseThread?.checkpoint.runSummaryOnly, undefined);
});

for (const [cacheCase, firstHit, resumedInput] of [
  ['no cached tokens', 0, 6700],
  ['a partial hit smaller than the growth in input', 1024, 8250],
] as const) test('a measured resume with ' + cacheCase + ' prefers fresh turns across a project reopen and then tries again', async t => {
  const f = await fake(t, `
    ${nativeUsageFixture}
    const resume=argv.indexOf('resume');
    let cached=0;
    if(resume!==-1){
      const later=fs.existsSync(record+'.resumed');
      fs.writeFileSync(record+'.resumed','1');
      cached=later?4096:${firstHit};
    }
    const id=resume===-1?require('node:crypto').randomUUID():argv[resume+1];
    emit({type:'thread.started',thread_id:id});emit({type:'turn.started'});
    emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({
      decision:{kind:'REPLY',text:'Exercise response.'},memoryNote:''
    })}});
    recordUsage(id,{input_tokens:resume===-1?6700:${resumedInput},cached_input_tokens:cached,output_tokens:5});
  `);
  let project = DurableProjectStore.create(f.base, 'Reuse after cache miss');
  f.closeBeforeCleanup(async () => project.close());
  project.recordExercise(f.rootPath);
  const ask = async (includeMemory = true) => {
    const provider = new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000,
      undefined, undefined, scope => project.nativeSession(scope));
    const request = includeMemory ? { ...context, durableProject: project.coachContext() } : context;
    assert.deepEqual(await provider.decide(request, new AbortController().signal), { kind: 'REPLY', text: 'Exercise response.' });
    return (await f.read()).argv.includes('resume');
  };
  assert.equal(await ask(), false);
  assert.equal(await ask(), true);
  assert.equal(project.snapshot().exerciseThread?.checkpoint.freshTurnsRemaining, 4);
  const projectFile = project.projectFile;
  project.close();
  project = DurableProjectStore.open(projectFile);
  for (let turn = 0; turn < 4; turn++) assert.equal(await ask(), false);
  assert.equal(await ask(), true, 'a successful cache hit can permit reuse again');
  assert.equal(await ask(false), true, 'reuse survives a positive cache measurement without project memory');
  assert.equal(JSON.parse((await f.read()).input).durableProject, null);
});

test('a project reopened after ten idle minutes uses fresh Codex context while quick follow-ups can resume', async t => {
  const f = await fake(t, `
    ${nativeUsageFixture}
    const resume=argv.indexOf('resume');
    const id=resume===-1?require('node:crypto').randomUUID():argv[resume+1];
    emit({type:'thread.started',thread_id:id});emit({type:'turn.started'});
    emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({
      decision:{kind:'REPLY',text:'Exercise response.'},memoryNote:''
    })}});
    recordUsage(id,{input_tokens:100,cached_input_tokens:resume===-1?0:80,output_tokens:5});
  `);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let project = DurableProjectStore.create(f.base, 'Reuse within the idle window');
  f.closeBeforeCleanup(async () => project.close());
  project.recordExercise(f.rootPath);
  const ask = async () => {
    const provider = new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000,
      undefined, undefined, scope => project.nativeSession(scope));
    await provider.decide({ ...context, durableProject: project.coachContext() }, new AbortController().signal);
    return (await f.read()).argv.includes('resume');
  };
  assert.equal(await ask(), false);
  t.mock.timers.tick(9 * 60_000);
  assert.equal(await ask(), true);

  t.mock.timers.tick(10 * 60_000);
  const projectFile = project.projectFile;
  project.close();
  project = DurableProjectStore.open(projectFile);
  assert.equal(await ask(), false);
  assert.equal(await ask(), true);
});

test('a narrower context never resumes a Codex thread that received the old scope', async t => {
  const f = await fake(t, `
    ${nativeUsageFixture}
    const resume=argv.indexOf('resume');
    const id=resume===-1?require('node:crypto').randomUUID():argv[resume+1];
    emit({type:'thread.started',thread_id:id});emit({type:'turn.started'});
    emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({
      decision:{kind:'REPLY',text:'Exercise response.'},memoryNote:''
    })}});
    recordUsage(id,{input_tokens:100,cached_input_tokens:resume===-1?0:80,output_tokens:5});
  `);
  let project = DurableProjectStore.create(f.base, 'Reuse within the authorized scope');
  f.closeBeforeCleanup(async () => project.close());
  project.recordExercise(f.rootPath);
  const provider = () => new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000,
    undefined, undefined, scope => project.nativeSession(scope));
  const signal = new AbortController().signal;
  const broad = {...context, contextScopeFingerprint:'a'.repeat(64), taskFilePath:'task.md',
    documents:[...context.documents,{path:'task.md',version:2,content:'Previously shared exercise material.'}]};
  const narrow = {...context, contextScopeFingerprint:'b'.repeat(64), taskFilePath:null};
  const strict = {...narrow, contextScopeFingerprint:'c'.repeat(64)};
  const engine = provider();
  await engine.decide(broad, signal);
  assert.match((await f.read()).input,/Previously shared exercise material/);
  await engine.decide(broad, signal);
  assert.ok((await f.read()).argv.includes('resume'));
  await engine.decide(narrow, signal);
  const firstNarrow = await f.read();
  assert.equal(firstNarrow.argv.includes('resume'),false);
  assert.doesNotMatch(firstNarrow.input,/Previously shared exercise material|task\.md/);
  assert.equal(project.snapshot().exerciseThread?.checkpoint.contextScopeFingerprint,narrow.contextScopeFingerprint);

  const projectFile = project.projectFile;
  project.close();
  project = DurableProjectStore.open(projectFile);
  const reopened = provider();
  await reopened.decide(narrow, signal);
  assert.ok((await f.read()).argv.includes('resume'));
  const reopenAgain = provider();
  await reopenAgain.decide(strict, signal);
  assert.equal((await f.read()).argv.includes('resume'),false);
  assert.equal(project.snapshot().exerciseThread?.checkpoint.contextScopeFingerprint,strict.contextScopeFingerprint);
});

test('auto model routing starts fresh across models and resumes only within the same model', async t => {
  const f = await fake(t, `
    ${nativeUsageFixture}
    const resume=argv.indexOf('resume');
    const id=resume===-1?require('node:crypto').randomUUID():argv[resume+1];
    emit({type:'thread.started',thread_id:id});emit({type:'turn.started'});
    emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({
      decision:{kind:'REPLY',text:'Exercise response.'},memoryNote:''
    })}});
    recordUsage(id,{input_tokens:100,cached_input_tokens:resume===-1?0:80,output_tokens:5});
  `);
  let project = DurableProjectStore.create(f.base, 'Reuse within a model');
  f.closeBeforeCleanup(async () => project.close());
  project.recordExercise(f.rootPath);
  const provider = () => new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000,
    { model: 'test-terra', reasoning_effort: 'low', tier: 'auto', models: { luna: 'test-luna', terra: 'test-terra', sol: 'test-sol' } },
    undefined, scope => project.nativeSession(scope));
  const ask = async (engine: CodexCoachProvider, request: CoachContext) => {
    await engine.decide(request, new AbortController().signal);
    const { argv, input } = await f.read();
    return { model: argv[argv.indexOf('--model') + 1], resumed: argv.includes('resume'), input: JSON.parse(input) };
  };
  const comment: CoachContext = { ...context, trigger: { reason: 'EDITOR_REQUEST', messageId: null },
    editorRequest: { intent: 'COMMENT', path: 'main.py', documentVersion: 2, line: 1, text: 'Dodaj komentarz.' } };

  assert.equal((await ask(provider(), context)).model, 'test-terra');
  const projectFile = project.projectFile;
  project.close();
  project = DurableProjectStore.open(projectFile);
  const engine = provider();
  const switched = await ask(engine, comment);
  assert.equal(switched.model, 'test-luna');
  assert.equal(switched.resumed, false);
  assert.ok(switched.input.documents.some((document: { path: string }) => document.path === 'main.py'));
  assert.equal((await ask(engine, comment)).resumed, true);
  const returned = await ask(engine, context);
  assert.equal(returned.model, 'test-terra');
  assert.equal(returned.resumed, false);
  assert.ok(returned.input.recentChat.length);
});

test('a stale managed credential is refreshed regardless of mtime and one auth retry is allowed', async t => {
  const f = await fake(t, `
    const target=require('node:path').join(process.env.CODEX_HOME,'auth.json');
    if(fs.readFileSync(target,'utf8')!=='{"fixture":"host"}')throw Error('Stale credentials');
    if(!fs.existsSync(record+'.retried')){
      fs.writeFileSync(record+'.retried','1');
      emit({type:'thread.started',thread_id:'synthetic'});
      emit({type:'turn.failed',error:{message:'refresh_token_invalidated'}});
    }else{${success}}
  `);
  const before = {CODEX_HOME:process.env.CODEX_HOME,PAIRCOACH_CODEX_STATE:process.env.PAIRCOACH_CODEX_STATE};
  t.after(() => { for (const [k,v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k]=v; });
  const host=path.join(f.base,'host'), managed=path.join(f.base,'managed','auth-home');
  await fs.mkdir(host,{mode:0o700});
  await fs.mkdir(managed,{mode:0o700,recursive:true});
  process.env.CODEX_HOME=host;
  process.env.PAIRCOACH_CODEX_STATE=path.dirname(managed);
  await fs.writeFile(path.join(host,'auth.json'),'{"fixture":"host"}',{mode:0o600});
  await fs.utimes(path.join(host,'auth.json'),1,1);
  await fs.writeFile(path.join(managed,'auth.json'),'{"fixture":"stale"}',{mode:0o600});
  assert.equal((await f.provider.decide(context,new AbortController().signal) as {kind:string}).kind,'REPLY');
});

test('Codex receives instructions and choices matching its compact chat contract', async t => {
  const proposal = {kind:'PROPOSE',proposalKind:'RESTORE_SNAPSHOT',text:'Restore this backup?',snapshotIndex:0};
  const f = await fake(t, success.replace("{kind:'REPLY',text:'preview_sum odejmuje zamiast dodawać.'}", JSON.stringify(proposal)));
  const snapshot = {snapshotId:'fixture-backup',label:'Backup',workspaceVersion:4,paths:['main.py']};
  const decision = await f.provider.decide({
    ...context, trigger:{reason:'CHAT',messageId:'student-1'},
    allowedProposalKinds:['RESTORE_SNAPSHOT'],allowedEvidenceIds:['student-1'],availableSnapshots:[snapshot],
    messages:[{...context.messages[0],text:'Restore the backup.'}],
  }, new AbortController().signal);
  const { instructions, schema, input } = await f.read();
  const fields = JSON.parse(input);
  assert.deepEqual(fields.snapshots,[{label:'Backup',pathCount:1,paths:['main.py']}]);
  assert.deepEqual(fields.evidence,[{index:0,source:'request'}]);
  assert.match(instructions,/evidenceIndices/);
  assert.match(instructions+fields.applicationTurnRules,/request\.text/);
  assert.match(instructions,/lastRunMatchesWorkspace.+earlier workspace/);
  assert.match(instructions+fields.applicationTurnRules,/snapshotIndex/);
  assert.doesNotMatch(instructions+fields.applicationTurnRules,/availableSnapshots|allowedEvidenceIds|trigger\.messageId|sourceUserMessageId/);
  const branch = schema.properties.decision.anyOf.find((entry:{properties:{kind:{const:string}}}) => entry.properties.kind.const==='PROPOSE');
  assert.deepEqual(branch.properties.proposalKind.enum,['RETRY_FROM_SNAPSHOT','RESTORE_SNAPSHOT','FINISH_EXERCISE']);
  assert.deepEqual(fields.allowedProposalKinds,['RESTORE_SNAPSHOT']);
  assert.ok(fields.allowedDecisions.includes('PROPOSE'));
  assert.deepEqual(decision,{kind:'PROPOSE',proposalKind:'RESTORE_SNAPSHOT',questionText:proposal.text,
    snapshotId:snapshot.snapshotId,paths:snapshot.paths,resetTimer:false});
});

test('Codex receives locale, project memory, history and the current chat or editor instruction', async t => {
  const fakeProcess = await fake(t, success);
  const signal = new AbortController().signal;
  const project = { projectId:'fixture-project', rules:['Prefer examples'], notes:['Recent note'], observations:[], transitions:[] };
  const sameModel: CoachContext = { ...context, modelTier: 'luna' };
  await fakeProcess.provider.decide({ ...sameModel, locale:'en', durableProject:project, trigger:{reason:'CHAT',messageId:'student-1'},
    fileHistory:{path:'main.py',documentVersion:2,undo:1,redo:0},
    messages:[{ ...context.messages[0], text:'Show me the full solution.' }] }, signal);
  const chat = await fakeProcess.read();
  const chatInput=JSON.parse(chat.input);
  assert.match(chat.instructions, /top-level applicationTurnRules/);
  assert.match(chatInput.applicationTurnRules, /MUTE requires an explicit current request/);
  assert.match(chatInput.applicationTurnRules, /When EDIT is available.*requested comment.*preserve the code/);
  assert.doesNotMatch(chatInput.applicationTurnRules, /avoid repeating answers/i);
  assert.match(chatInput.applicationTurnRules, /different inputs can give the same answer/i);
  assert.deepEqual(Object.keys(chatInput).slice(-4), ['recentChat', 'request', 'allowedDecisions', 'applicationTurnRules']);
  assert.match(chatInput.applicationTurnRules, /selected ENGLISH/);
  assert.match(chat.instructions, /memoryNote/);
  assert.doesNotMatch(chatInput.applicationTurnRules, /HISTORY_APPLY|HISTORY_READ/);
  assert.equal(Object.hasOwn(chatInput, 'fileHistory'), false);
  assert.match(chatInput.applicationTurnRules, /jawnie poprosił o pełne rozwiązanie/);
  assert.deepEqual(chatInput.durableProject, project);

  const fileHistory = { path:'main.py', documentVersion:2, undo:1, redo:0 };
  for (const [text, kind] of [['Undo the last change.', 'HISTORY_APPLY'], ['Compare it with the previous version.', 'HISTORY_READ']]) {
    await fakeProcess.provider.decide({ ...sameModel, locale:'en', durableProject:project,
      trigger:{reason:'CHAT',messageId:'student-1'}, fileHistory,
      messages:[{ ...context.messages[0], text }] }, signal);
    const history = await fakeProcess.read();
    const input = JSON.parse(history.input);
    assert.ok(input.allowedDecisions.includes(kind));
    assert.match(input.applicationTurnRules, new RegExp(kind));
    assert.deepEqual(input.fileHistory, fileHistory);
  }

  await fakeProcess.provider.decide({ ...sameModel, locale:'pl', durableProject:project, editorRequest:{
    path:'main.py', documentVersion:2, line:1, intent:'COMMENT', text:'Dodaj komentarz',
  } }, signal);
  const comment = await fakeProcess.read();
  const commentInput=JSON.parse(comment.input);
  assert.equal(comment.instructions,chat.instructions);
  assert.match(commentInput.applicationTurnRules, /jawnie wybrał POLSKI/);
  assert.match(comment.instructions, /memoryNote/);
  assert.match(commentInput.applicationTurnRules, /samą treścią jednego krótkiego/);
  assert.match(commentInput.applicationTurnRules, /prośbę z pola request\.text/);
  assert.match(commentInput.applicationTurnRules, /Zachowaj dokładną treść/);
  assert.equal(commentInput.request.text,'Dodaj komentarz');
  assert.doesNotMatch(commentInput.applicationTurnRules, /MUTE requires an explicit current request/);
  assert.doesNotMatch(commentInput.applicationTurnRules, /Jawna prośba o edycję/);
  assert.equal(Object.hasOwn(commentInput,'durableProject'),false);
  await fakeProcess.provider.decide({ ...sameModel, locale:'en', editorRequest:{
    path:'main.py', documentVersion:2, line:1, intent:'HINT', text:'are you there?',
  } }, signal);
  const hint = await fakeProcess.read();
  assert.equal(hint.instructions,comment.instructions);
  assert.match(JSON.parse(hint.input).applicationTurnRules,/selected ENGLISH[\s\S]*dymku/);
  assert.doesNotMatch(JSON.parse(hint.input).applicationTurnRules,/samą treścią jednego krótkiego/);
  assert.equal(JSON.parse(hint.input).durableProject,null);
});
async function until<T>(read:()=>Promise<T>, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { return await read(); }
    catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(10);
    }
  }
}

test('Codex fakeCLI success: fixed argv, embedded character instructions, filtered env and context only stdin; scratch removed',async t=>{
  const f=await fake(t,success);
  const previous=process.env.PAIRCOACH_TOKEN,key=process.env.GEMINI_API_KEY;
  process.env.PAIRCOACH_TOKEN='PRIVATE_HTTP_TOKEN';process.env.GEMINI_API_KEY='PRIVATE_GEMINI_KEY';
  t.after(()=>{if(previous===undefined)delete process.env.PAIRCOACH_TOKEN;else process.env.PAIRCOACH_TOKEN=previous;if(key===undefined)delete process.env.GEMINI_API_KEY;else process.env.GEMINI_API_KEY=key;});
  const dirty={...context,rootPath:'PRIVATE_ROOT',future:'PRIVATE_FUTURE',lastRun:{runId:'run-1',mode:'RUN_MAIN',status:'SUCCEEDED',exitCode:0,workspaceVersionAtStart:4,workspaceChangedDuringRun:false,testOutcome:'NOT_APPLICABLE',testCount:null,startedAt:'s',finishedAt:'e',outputTail:'PRIVATE_STDOUT'}} as any;
  assert.deepEqual(await f.provider.decide(dirty,new AbortController().signal),{kind:'REPLY',text:'preview_sum odejmuje zamiast dodawać.'});
  const r=await f.read();assert.deepEqual(r.entries,[]);assert.notEqual(r.cwd,process.cwd());assert.equal(r.cwd.startsWith(f.rootPath+path.sep),false);
  assert.equal(r.argv[0],'exec');for(const a of ['--skip-git-repo-check','--json'])assert(r.argv.includes(a));
  assert.equal(r.argv[r.argv.indexOf('--sandbox')+1],'read-only');assert.equal(r.argv.at(-1),'-');
  for(const c of ['mcp_servers={}','web_search="disabled"','project_doc_max_bytes=0','skills.include_instructions=false','cli_auth_credentials_store="file"','features.shell_tool=false','features.apps=false','features.plugins=false','features.hooks=false','features.sleep_tool=false'])assert(r.argv.includes(c));
  assert.ok(r.argv.includes('agents.enabled=false'));
  assert.ok(r.argv.includes('features.code_mode.excluded_tool_namespaces=["functions","collaboration"]'));
  const sent=JSON.parse(r.input);assert.equal(sent.documents[0].content,context.documents[0].content);assert.equal(sent.recentChat[0].text,context.messages[0].text);assert.equal(sent.lastRun.runId,'run-1');
  for(const privateValue of ['PRIVATE_HTTP_TOKEN','PRIVATE_GEMINI_KEY','PRIVATE_ROOT','PRIVATE_FUTURE','PRIVATE_STDOUT'])assert.equal(JSON.stringify(r.argv).includes(privateValue)||r.input.includes(privateValue)||JSON.stringify(r.env).includes(privateValue),false);
  assert.ok(r.instructions.includes(f.provider.character.files[0].content.toString('utf8')));
  for (const removed of ['--ephemeral','--ignore-user-config','--ignore-rules']) assert.ok(!r.argv.includes(removed));
  const instructionsPath = JSON.parse(r.argv.find((arg:string)=>arg.startsWith('model_instructions_file=')).split('model_instructions_file=')[1]);
  await assert.rejects(fs.stat(instructionsPath),{code:'ENOENT'});
});

for(const [label,body,code] of [
  ['tool event',`emit({type:'item.started',item:{type:'command_execution',command:'forbidden'}});setInterval(()=>{},1000);`,'COACH_CODEX_TOOL_EVENT'],
  ['malformed JSON',`process.stdout.write('NOT_JSON\\n');setInterval(()=>{},1000);`,'COACH_CODEX_INVALID_RESPONSE'],
  ['extra wrapper field',`emit({type:'item.completed',item:{type:'agent_message',text:'{"decision":{"kind":"REPLY","text":"ok"},"extra":true}'}});`,'COACH_CODEX_INVALID_RESPONSE'],
  ['invalid decision',`emit({type:'item.completed',item:{type:'agent_message',text:'{"decision":{"kind":"EDIT","path":"../../foreign"}}'}});`,'COACH_CODEX_INVALID_RESPONSE'],
  ['stdout bound',`process.stdout.write('x'.repeat(524289));setInterval(()=>{},1000);`,'COACH_CODEX_OUTPUT_LIMIT'],
  ['stderr bound',`process.stderr.write('x'.repeat(65537));setInterval(()=>{},1000);`,'COACH_CODEX_OUTPUT_LIMIT'],
  ['missing completion',`emit({type:'thread.started',thread_id:'synthetic'});`,'COACH_CODEX_INCOMPLETE'],
  ['two starts in a single request',success.replace("emit({type:'turn.started'});","emit({type:'turn.started'});emit({type:'turn.started'});"),'COACH_CODEX_INVALID_RESPONSE'],
  ['an extra turn after the usage receipt',success+"emit({type:'turn.started'});",'COACH_CODEX_INVALID_RESPONSE'],
  ['a second completion receipt',success+"emit({type:'turn.completed'});",'COACH_CODEX_INVALID_RESPONSE'],
  ['nonzero exit',success+'process.exitCode=2;','COACH_CODEX_INCOMPLETE'],
  ['unexpected event',`emit({type:'future.tool'});setInterval(()=>{},1000);`,'COACH_CODEX_UNEXPECTED_EVENT'],
] as const)test('Codex fakeCLI rejects '+label+' and removes scratch',async t=>{
  const f=await fake(t,body);await assert.rejects(f.provider.decide(context,new AbortController().signal),{message:code});
  const r=await f.read();await assert.rejects(fs.stat(scratchOf(r)),{code:'ENOENT'});
});

test('Codex failure exposes an allowlisted code and exit status without stderr contents', async t=>{
  const f=await fake(t,"process.stderr.write('status 401 Unauthorized: PRIVATE_CREDENTIAL');process.exitCode=9;");
  await assert.rejects(f.provider.decide(context, new AbortController().signal), error=>{
    assert.deepEqual((error as {diagnostic?:unknown}).diagnostic,{code:'COACH_CODEX_AUTH_REQUIRED',exitCode:9});
    assert.doesNotMatch(JSON.stringify(error),/PRIVATE_CREDENTIAL/);
    return true;
  });
});

test('Codex fakeCLI AbortSignal kills own process tree before scratch cleanup; no delayed child sentinel',async t=>{
  const f=await fake(t,`const child=cp.spawn(process.execPath,['-e',"setTimeout(()=>require('fs').writeFileSync(process.argv[1],'BAD'),1200)",record+'.sentinel'],{stdio:'ignore'});fs.writeFileSync(record+'.child.pid',String(child.pid));setInterval(()=>{},1000);`);
  const controller=new AbortController(),pending=f.provider.decide(context,controller.signal);
  // Attach immediately: a rejection is the expected completion, never an unhandled error.
  const rejected=assert.rejects(pending,{message:'COACH_CODEX_ABORTED'});
  const r=await until(f.read);await until(()=>fs.readFile(f.record+'.child.pid'));controller.abort();await rejected;
  await delay(1400);await assert.rejects(fs.stat(f.record+'.sentinel'),{code:'ENOENT'});await assert.rejects(fs.stat(scratchOf(r)),{code:'ENOENT'});
});

test('Codex fakeCLI timeout and already-aborted input fail closed',async t=>{
  // The fake CLI must finish startup and record its scratch paths before it hangs.
  const f=await fake(t,'setInterval(()=>{},1000);',1500);
  await assert.rejects(f.provider.decide(context,new AbortController().signal),{message:'COACH_CODEX_TIMEOUT'});
  const r=await f.read();await assert.rejects(fs.stat(scratchOf(r)),{code:'ENOENT'});
  const c=new AbortController();c.abort();await assert.rejects(f.provider.decide(context,c.signal),{name:'AbortError'});
});

test('Codex records completed usage and counts unmeasured aborts only after dispatch', async t => {
  const fresh = new AbortController().signal;
  const before = await fake(t,'');
  const budget = new ModelBudget();
  const provider = () => new CodexCoachProvider(path.join(before.base,'fake codex.cjs'),5000,undefined,undefined,undefined,budget);
  await assert.rejects(provider().decide(context,fresh), {message:'COACH_CODEX_INCOMPLETE'});
  assert.equal(budget.snapshot().calls,0);
  await fs.chmod(path.join(before.base,'fake codex.cjs'),0o600);
  await assert.rejects(provider().decide(context,fresh), {message:'COACH_CODEX_START_FAILED'});
  assert.equal(budget.snapshot().calls,0);
  for (const dispatched of [false,true]) {
    const f = await fake(t,`${dispatched ? "emit({type:'turn.started'});" : ''}setInterval(()=>{},1000);`);
    const controller = new AbortController();
    const codex = new CodexCoachProvider(path.join(f.base,'fake codex.cjs'),5000,undefined,undefined,undefined,budget);
    const failed = assert.rejects(codex.decide(context,controller.signal),{message:'COACH_CODEX_ABORTED'});
    await until(f.read);
    await delay(50); // Allow the local stub's turn.started frame to reach the parser.
    controller.abort();
    await failed;
    assert.equal(budget.snapshot().unmeasuredAborts,dispatched ? 1 : 0);
  }
  const zero = await fake(t,success.replace('input_tokens:1,output_tokens:1','input_tokens:0,cached_input_tokens:0,output_tokens:0'));
  await new CodexCoachProvider(path.join(zero.base,'fake codex.cjs'),5000,undefined,undefined,undefined,budget).decide(context,fresh);
  const measured = await fake(t,success.replace('input_tokens:1,output_tokens:1','input_tokens:100,cached_input_tokens:64,output_tokens:5'));
  await new CodexCoachProvider(path.join(measured.base,'fake codex.cjs'),5000,undefined,undefined,undefined,budget).decide(context,fresh);
  assert.deepEqual(budget.snapshot(), {
    calls:3,inputTokens:100,cachedInputTokens:64,outputTokens:5,unmeasuredAborts:1,
  });
});

test('a Codex audit directory failure is diagnosed before dispatch', async t => {
  const f = await fake(t, success);
  await fs.writeFile(path.join(f.base, 'codex-calls'), 'not a directory');
  const budget = new ModelBudget(undefined, () => '00000000-0000-4000-8000-000000000001', f.base);
  const provider = new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'),5000,undefined,undefined,undefined,budget);
  await assert.rejects(provider.decide(context,new AbortController().signal), error =>
    error instanceof CodexFailure && error.diagnostic.code === 'COACH_CODEX_AUDIT_FAILED' && !error.requestStarted);
  assert.equal(budget.snapshot().calls,0);
  await assert.rejects(fs.stat(f.record), { code: 'ENOENT' });
});

for (const stage of ['start receipt', 'completion receipt']) test(`an audit write failure at ${stage} preserves the dispatched charge`, async t => {
  const f = await fake(t, `
    const path=require('node:path'), root=path.join(path.dirname(record),'codex-calls');
    const name=fs.readdirSync(root).find(name=>/^\\d+-/.test(name));
    const events=path.join(root,name,'events.jsonl');
    const breakAudit=()=>fs.renameSync(events,events+'.unavailable');
    const costs=()=>{
      emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision:{kind:'REPLY',text:'Local fixture reply.'}})}});
      emit({type:'turn.completed',usage:{input_tokens:100,cached_input_tokens:60,output_tokens:5}});
    };
    emit({type:'thread.started',thread_id:'synthetic'});
    if(${JSON.stringify(stage)}==='start receipt') {
      breakAudit();
      emit({type:'turn.started'});
    } else {
      emit({type:'turn.started'});
      const waiting=setInterval(()=>{
        if(!fs.readFileSync(events,'utf8').includes('started'))return;
        clearInterval(waiting);breakAudit();costs();
      },5);
    }
  `);
  const published: string[] = [];
  const budget=new ModelBudget(call=>published.push(call.status),()=> '00000000-0000-4000-8000-000000000001',f.base);
  const provider=new CodexCoachProvider(path.join(f.base,'fake codex.cjs'),5000,undefined,undefined,undefined,budget);
  await assert.rejects(provider.decide(context,new AbortController().signal), error =>
    error instanceof CodexFailure && error.diagnostic.code === 'COACH_CODEX_AUDIT_FAILED' && error.requestStarted);
  assert.equal(budget.snapshot().calls,1);
  if(stage==='start receipt') {
    assert.deepEqual(published,['PENDING','UNMEASURED']);
    assert.equal(budget.snapshot().unmeasuredAborts,1);
  } else {
    assert.deepEqual(published,['PENDING','MEASURED']);
    assert.equal(budget.snapshot().inputTokens,100);
  }
});

for (const providerResult of ['valid reply', 'auth failure'] as const) {
  test(`an audit close error reports the correct cause after a ${providerResult}`, async t => {
    const f = await fake(t, `
      const path=require('node:path');
      const root=path.join(path.dirname(record),'codex-calls');
      const name=fs.readdirSync(root).find(name=>/^\\d+-/.test(name));
      const status=path.join(root,name,'status.json');
      fs.renameSync(status,status+'.original');
      fs.mkdirSync(status);
      emit({type:'thread.started',thread_id:'synthetic'});
      if (${JSON.stringify(providerResult)}==='auth failure') {
        emit({type:'error',message:'Unauthorized status:401'});
      } else {
        emit({type:'turn.started'});
        emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision:{kind:'REPLY',text:'Local fixture reply.'}})}});
        emit({type:'turn.completed',usage:{input_tokens:100,cached_input_tokens:60,output_tokens:5}});
      }
    `);
    const published: string[] = [];
    const budget = new ModelBudget(call=>published.push(call.status),()=> '00000000-0000-4000-8000-000000000001',f.base);
    const provider = new CodexCoachProvider(path.join(f.base,'fake codex.cjs'),5000,undefined,undefined,undefined,budget);
    const auth = providerResult === 'auth failure';
    await assert.rejects(provider.decide(context, new AbortController().signal), error =>
      error instanceof CodexFailure && error.diagnostic.code === (auth ? 'COACH_CODEX_AUTH_REQUIRED' : 'COACH_CODEX_AUDIT_FAILED') &&
      error.requestStarted === !auth);
    assert.deepEqual(published, auth ? [] : ['PENDING', 'MEASURED']);
  });
}

for (const providerResult of ['valid reply', 'auth failure'] as const) {
  test(`a credential cleanup failure preserves the correct result after a ${providerResult}`, async t => {
    const failure = providerResult === 'auth failure';
    const f = await fake(t, `
      fs.truncateSync(require('node:path').join(process.env.CODEX_HOME,'auth.json'), 1048577);
      ${failure ? "emit({type:'error',message:'Unauthorized status:401'});" : success}
    `);
    const account = path.join(f.base, 'synthetic-account');
    await fs.mkdir(account);
    const credentials = '{"fixture":"original"}';
    const auth = path.join(account, 'auth.json');
    await fs.writeFile(auth, credentials, { mode: 0o600 });
    const previous = {CODEX_HOME:process.env.CODEX_HOME,PAIRCOACH_CODEX_STATE:process.env.PAIRCOACH_CODEX_STATE};
    process.env.CODEX_HOME = account;
    process.env.PAIRCOACH_CODEX_STATE = path.join(f.base, 'managed');
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    await assert.rejects(f.provider.decide(context, new AbortController().signal), error =>
      error instanceof CodexFailure && error.diagnostic.code === (failure ? 'COACH_CODEX_AUTH_REQUIRED' : 'COACH_CODEX_CLEANUP_FAILED') &&
      error.requestStarted === !failure);
    assert.equal(await fs.readFile(auth, 'utf8'), credentials);
    await assert.rejects(fs.stat(scratchOf(await f.read())), {code:'ENOENT'});
  });
}

test('chat and editor share a managed Codex home and thread across tab switches, then rotate',async t=>{
  const f=await fake(t,[
    nativeUsageFixture,
    "const home=process.env.CODEX_HOME, resume=argv.indexOf('resume');",
    "const usagePath=require('node:path').join(home,'fixture-turn');",
    "const turns=resume===-1?1:Number(fs.readFileSync(usagePath,'utf8'))+1;",
    "const id=resume===-1?require('node:crypto').randomUUID():argv[resume+1];",
    "fs.writeFileSync(record+'.home',JSON.stringify({entries:fs.readdirSync(home).sort(),config:fs.readFileSync(require('node:path').join(home,'config.toml'),'utf8'),digest:require('node:crypto').createHash('sha256').update(fs.readFileSync(require('node:path').join(home,'auth.json'))).digest('hex')}));",
    "fs.writeFileSync(usagePath,String(turns));",
    "emit({type:'thread.started',thread_id:id});emit({type:'turn.started'});",
    "emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision:{kind:'HINT',text:'Local hint.',evidenceIndices:null}})}});",
    "recordUsage(id,{input_tokens:100,cached_input_tokens:turns===1?0:60,output_tokens:5},{input_tokens:100*turns,cached_input_tokens:60*(turns-1),output_tokens:5*turns});",
  ].join('\n'));
  const {createHash}=await import('node:crypto');
  const userHome=path.join(f.base,'global-codex');
  await fs.mkdir(userHome);
  const auth='{"synthetic":"fixture"}';
  const globalConfig='[mcp_servers.global_fixture]\ncommand = "must-not-load"';
  await fs.writeFile(path.join(userHome,'auth.json'),auth);
  await fs.writeFile(path.join(userHome,'config.toml'),globalConfig);
  await fs.writeFile(path.join(userHome,'AGENTS.md'),'DO NOT INCLUDE GLOBAL FIXTURE');
  await fs.mkdir(path.join(userHome,'skills'));
  const previous={CODEX_HOME:process.env.CODEX_HOME,PAIRCOACH_CODEX_STATE:process.env.PAIRCOACH_CODEX_STATE};
  process.env.CODEX_HOME=userHome;
  process.env.PAIRCOACH_CODEX_STATE=path.join(f.base,'managed-codex');
  const budget=new ModelBudget();
  const provider=new CodexCoachProvider(path.join(f.base,'fake codex.cjs'),5000,undefined,undefined,undefined,budget);
  t.after(()=>{
    provider.resetExerciseThread();
    for (const [name,value] of Object.entries(previous)) {
      if (value===undefined) delete process.env[name];
      else process.env[name]=value;
    }
  });
  const active='main.py', first='def preview_sum(a, b):\n    return a - b\n';
  const request=(content:string,file=active)=>({...context,locale:'en' as const,
    documents:[{path:file,version:2,content},{path:'other.py',version:1,content:'UNRELATED_PRIVATE_TEXT'}],
    editorRequest:{intent:'HINT' as const,path:file,documentVersion:2,line:2,text:'AI: Why?'}});
  const signal=new AbortController().signal;
  assert.equal((await provider.decide(request(first),signal) as {kind:string}).kind,'HINT');
  const one=await f.read(), home=JSON.parse(await fs.readFile(f.record+'.home','utf8'));
  assert.notEqual(one.env.CODEX_HOME,userHome);
  assert.deepEqual(one.entries,[]);
  assert.deepEqual(home.entries,['auth.json','auth.lock','config.toml','work']);
  assert.match(home.config,/mcp_servers = \{\}/);
  assert.match(home.config,/sandbox_mode = "read-only"/);
  assert.equal(home.digest,createHash('sha256').update(auth).digest('hex'));
  assert.equal(await fs.readFile(path.join(userHome,'config.toml'),'utf8'),globalConfig);
  assert.equal(one.input.includes('UNRELATED_PRIVATE_TEXT'),false);
  assert.equal(one.input.includes('DO NOT INCLUDE GLOBAL FIXTURE'),false);
  assert.ok(one.argv.includes('skills.include_instructions=false'));
  assert.ok(one.argv.includes('model_reasoning_effort="low"'));
  assert.ok(one.argv.some((arg:string)=>arg.startsWith('model_instructions_file=')));
  assert.deepEqual(JSON.parse(one.input).allowedDecisions,['REPLY','HINT']);
  await provider.decide(request(first+'# second\n'),signal);
  const two=await f.read();
  assert.ok(two.argv.includes('resume'));assert.equal(two.env.CODEX_HOME,one.env.CODEX_HOME);
  assert.equal(two.input.includes('preview_sum'),false);
  assert.deepEqual(JSON.parse(two.input).changes,[{path:active,version:2,startLine:3,deleteLines:0,insertLines:['# second']}]);
  assert.deepEqual(budget.snapshot(),{calls:2,inputTokens:200,outputTokens:10,cachedInputTokens:60,unmeasuredAborts:0});
  const switched = request(first,'another.py');
  await provider.decide({...switched,editorRequest:undefined,activeFilePath:'another.py',
    trigger:{reason:'CHAT',messageId:context.messages[0].messageId}},signal);
  const chat=await f.read();
  assert.ok(chat.argv.includes('resume'));
  assert.equal(chat.argv.at(-2),two.argv.at(-2));
  assert.equal(JSON.parse(chat.input).request.text,context.messages[0].text);
  for(let turn=4;turn<=15;turn++)await provider.decide(request(first+'# '+turn+'\n'),signal);
  await provider.decide(request(first),signal);
  const rotated=await f.read();
  assert.equal(rotated.argv.includes('resume'),false);
  assert.equal(rotated.env.CODEX_HOME,one.env.CODEX_HOME);
  provider.resetExerciseThread();
  await provider.decide(request(first,'another.py'),signal);
  assert.equal((await f.read()).argv.includes('resume'),false);
});

test('Codex schema preserves original Ajv oracle and explicit provider selection',async t=>{
  assert('oneOf'in COACH_DECISION_SCHEMA);assert.equal(JSON.stringify(CODEX_COACH_SCHEMA).includes('oneOf'),false);assert.equal(JSON.stringify(CODEX_COACH_SCHEMA).includes('(?!'),false);
  assert.throws(()=>parseCoachDecision({kind:'HINT',severity:'WARNING',text:'x',path:'../foreign',documentVersion:1,range:null,showPointer:false,evidenceIds:[]}));
  const selected=process.env.PAIRCOACH_COACH_PROVIDER,key=process.env.GEMINI_API_KEY;
  t.after(()=>{if(selected===undefined)delete process.env.PAIRCOACH_COACH_PROVIDER;else process.env.PAIRCOACH_COACH_PROVIDER=selected;if(key===undefined)delete process.env.GEMINI_API_KEY;else process.env.GEMINI_API_KEY=key;});
  process.env.PAIRCOACH_COACH_PROVIDER='codex';assert.equal(defaultCoachProvider().mode,'CODEX');
  process.env.PAIRCOACH_COACH_PROVIDER='gemini';process.env.GEMINI_API_KEY='synthetic';assert.equal(defaultCoachProvider().mode,'GEMINI');
  delete process.env.PAIRCOACH_COACH_PROVIDER;delete process.env.GEMINI_API_KEY;assert.equal(defaultCoachProvider().mode,'CODEX');
  process.env.PAIRCOACH_COACH_PROVIDER='off';assert.equal(defaultCoachProvider().mode,'LOCAL_FALLBACK');
  await assert.rejects(new CodexCoachProvider('relative.cmd').decide(context,new AbortController().signal),{message:'COACH_CODEX_ABSOLUTE_EXE_REQUIRED'});
});

test('the compact wire schema closes every object and keeps both EDIT alternatives disjoint',()=>{
  const variants=CODEX_COACH_SCHEMA.properties.decision.anyOf;
  assert.deepEqual(variants.map((branch:any)=>branch.properties.kind),
    ['REPLY','HINT','EDIT','EDIT','SILENT','PROPOSE','MUTE','HISTORY_APPLY','HISTORY_READ'].map(kind=>({type:'string',const:kind})));
  assert.deepEqual(variants.filter((branch:any)=>branch.properties.kind.const==='EDIT').map((branch:any)=>branch.required),
    [['kind','steps'],['kind','comments']]);
  function checkObjects(value: unknown) {
    if (!value || typeof value !== 'object') return;
    if ('properties' in value) {
      assert.ok('type' in value && value.type === 'object');
      assert.ok('additionalProperties' in value && value.additionalProperties === false);
      assert.ok('required' in value);
      assert.deepEqual(value.required, Object.keys(value.properties as object));
    }
    for (const child of Object.values(value)) checkObjects(child);
  }
  checkObjects(CODEX_COACH_SCHEMA);
  const original=(COACH_DECISION_SCHEMA.oneOf as any[]);
  assert.deepEqual(original[0].properties.kind,{const:'SILENT'});
  assert.deepEqual(original.find(branch=>branch.properties.kind.const==='PROPOSE').properties.resetTimer,{const:false});
  const proposal={kind:'PROPOSE',proposalKind:'FINISH_EXERCISE',questionText:'Finish?',snapshotId:null,paths:[],resetTimer:false};
  assert.deepEqual(parseCoachDecision(proposal),proposal);
  for(const resetTimer of [true,'false',null]) assert.throws(()=>parseCoachDecision({...proposal,resetTimer}));
});

test('history commands appear only for chat with a current admitted file and previews require a reply', () => {
  const fileHistory = { path: 'main.py', documentVersion: 2, undo: 1, redo: 0 };
  const chat: CoachContext = { ...context, trigger: { reason: 'CHAT', messageId: 'student-1' } };
  const kinds = (value: CoachContext) => coachResponseSchema(value).oneOf?.map(branch=>branch.properties?.kind.const);
  assert.ok(!kinds(chat)?.includes('HISTORY_APPLY'));
  assert.ok(!kinds({ ...chat, fileHistory })?.includes('HISTORY_APPLY'));
  assert.ok(kinds({ ...chat, fileHistory })?.includes('HISTORY_READ'));
  assert.ok(!kinds({ ...chat, fileHistory: { ...fileHistory, undo: 0 } })?.includes('HISTORY_READ'));
  for (const text of ['cofnij zmiany','cofnij ostatnie zmiany','cofnij kod','wróć do poprzedniej wersji','undo changes','revert changes','ponów zmiany']) {
    assert.ok(kinds({ ...chat, fileHistory, messages: [{ ...context.messages[0], text }] })?.includes('HISTORY_APPLY'), text);
  }
  for (const text of ['cofnij zmiany, tylko pokaż podgląd', 'nie cofaj zmian', 'do not undo', 'undo changes? only show me the diff']) {
    assert.ok(!kinds({ ...chat, fileHistory, messages: [{ ...context.messages[0], text }] })?.includes('HISTORY_APPLY'), text);
  }
  assert.ok(!kinds({ ...chat, fileHistory, trigger: { reason: 'EDIT', messageId: null } })?.includes('HISTORY_READ'));
  const preview = { action: 'UNDO' as const, steps: 1, content: 'old', truncated: false };
  assert.equal(coachResponseSchema({ ...chat, fileHistory: { ...fileHistory, preview } }).properties?.kind.const, 'REPLY');
});

test('Codex selection reaches real backend/WS consented chat via fakeCLI, not a provider injection',async t=>{
  const {createPairCoachServer}=await import('../../src/server/http');
  const {Peer,id,settings,seedRuntimeSettings}=await import('../qa/helpers');
  const f=await fake(t,success);
  await fs.writeFile(path.join(f.rootPath,'main.py'),context.documents[0].content);
  await seedRuntimeSettings(f.rootPath, {...settings, aiConsent:false});
  const selected=process.env.PAIRCOACH_COACH_PROVIDER,exe=process.env.PAIRCOACH_CODEX_EXE;
  process.env.PAIRCOACH_COACH_PROVIDER='codex';process.env.PAIRCOACH_CODEX_EXE=path.join(f.base,'fake codex.cjs');
  t.after(()=>{if(selected===undefined)delete process.env.PAIRCOACH_COACH_PROVIDER;else process.env.PAIRCOACH_COACH_PROVIDER=selected;if(exe===undefined)delete process.env.PAIRCOACH_CODEX_EXE;else process.env.PAIRCOACH_CODEX_EXE=exe;});
  const token='backend-'+id(),app=createPairCoachServer({rootPath:f.rootPath,dataDir:path.join(f.rootPath,'.paircoach'),token,port:0,enableCoach:true});
  const port=await app.listen(),baseURL=`http://127.0.0.1:${port}`,clientId=id(),sessionId=app.session.state.sessionId,peers=new Set<{close():void}>();
  f.closeBeforeCleanup(async()=>{for(const peer of peers)peer.close();await app.close();});
  const peer=new Peer({port,baseURL,clientId,sessionId,token,peers} as any);await peer.connect();
  async function http(method:string,url:string,body:unknown){const r=await fetch(baseURL+url,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(body)});return {status:r.status,body:await r.json()};}
  const command=()=>({requestId:id(),clientId,sessionId});
  assert.equal((await http('POST','/api/session/start',{...command(),limitMs:null,pauseOnHidden:true})).status,200);
  await peer.ack(peer.send('CHAT_MESSAGE',{text:'Consent OFF must not run CLI',path:null,documentVersion:null,selection:null}));
  await delay(30);await assert.rejects(fs.stat(f.record),{code:'ENOENT'});
  assert.equal((await http('PUT','/api/project/settings',{...command(),expectedWorkspaceVersion:app.workspace.workspaceVersion,settings:{...settings,schemaVersion:2,aiConsent:true}})).status,200);
  await peer.ack(peer.send('VIEW_CHANGED',{path:'main.py',documentVersion:1,cursor:{line:1,column:1},selection:null}));
  await peer.ack(peer.send('CHAT_MESSAGE',{text:'Dlaczego preview_sum odejmuje zamiast dodawać?',path:null,documentVersion:null,selection:null}));
  const reply=await peer.take(m=>m.type==='CHAT_REPLY'&&m.payload.text.includes('preview_sum'));
  assert(reply.payload.text.includes('odejmuje'));const record=await f.read();const sent=JSON.parse(record.input);
  assert.equal(sent.activeFilePath,'main.py');
  assert.deepEqual(sent.activeFileLines,['1: def preview_sum(a,b):','2:     return a-b','3: ']);
  assert.equal(sent.documents.some((document:{path:string})=>document.path==='main.py'),false);
  assert.match(sent.request.text,/Dlaczego preview_sum/);assert.equal(record.env.PAIRCOACH_TOKEN,undefined);
  peer.assertProtocol();
});

test('Codex report uses report schema/instruction and preserves bounded isolated transport',async t=>{
  const f=await fake(t,`emit({type:'turn.started'});emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({markdown:'# Podsumowanie\\nTesty: 3 zaliczone.'})}});emit({type:'turn.completed'});`);
  const result=await f.provider.generateReport({aiConsent:true,runs:[{testCount:3,testOutcome:'PASSED'}]},'REPORT_INSTRUCTION',new AbortController().signal);
  assert.equal(result,'# Podsumowanie\nTesty: 3 zaliczone.');
  const r=await f.read();
  assert.deepEqual(r.schema.required,['markdown']);
  assert.ok(r.instructions.includes('REPORT_INSTRUCTION'));
  assert.equal(JSON.parse(r.input).runs[0].testCount,3);
  assert.equal(r.env.GEMINI_API_KEY,undefined);
  assert.deepEqual(r.entries,[]);
  for(const flag of ['--ephemeral','project_doc_max_bytes=0','skills.include_instructions=false']) assert.ok(r.argv.includes(flag));
  await assert.rejects(fs.stat(scratchOf(r)));
});

for (const mode of ['codex', 'disabled', 'injected', 'factory', 'injected-report'] as const)
test('public Finish report source and projection: '+mode,async t=>{
  const {createPairCoachServer}=await import('../../src/server/http');
  const {CoachAdapter}=await import('../../src/server/CoachAdapter');
  const {Peer,settings}=await import('../qa/helpers');
  const f=await fake(t,`emit({type:'turn.started'});emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({markdown:'# Raport AI Codex\\nZachowano kod próby.'})}});emit({type:'turn.completed'});`);
  await fs.writeFile(path.join(f.rootPath,'main.js'),'module.exports = 0;');
  await fs.writeFile(path.join(f.rootPath,'.env'),'NEVER_SEND_PRIVATE_FILE');
  const old={provider:process.env.PAIRCOACH_COACH_PROVIDER,exe:process.env.PAIRCOACH_CODEX_EXE,key:process.env.GEMINI_API_KEY};
  process.env.PAIRCOACH_COACH_PROVIDER='codex';process.env.PAIRCOACH_CODEX_EXE=path.join(f.base,'fake codex.cjs');delete process.env.GEMINI_API_KEY;
  t.after(()=>{for(const [key,value] of Object.entries({PAIRCOACH_COACH_PROVIDER:old.provider,PAIRCOACH_CODEX_EXE:old.exe,GEMINI_API_KEY:old.key})){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
  const token='PRIVATE_TEST_HTTP_TOKEN';
  const mock = {name:'mock', mode:'CODEX' as const, async decide(){throw new Error('Coach must stay paused');}};
  let captured: any;
  const custom = mode === 'injected-report' ? {...mock, async generateReport(facts:unknown) {
    captured = facts;
    return '# Synthetic injected report';
  }} : mock;
  const app=createPairCoachServer({...f,dataDir:path.join(f.rootPath,'.paircoach'),port:0,token,enableCoach:mode!=='disabled',enableExecution:true,
    runtimeArguments:await fixtureRuntimeArguments(f.base),
    ...(mode.startsWith('injected') ? {coachProvider:custom} : {}),
    ...(mode === 'factory' ? {coachFactory: (options: ConstructorParameters<typeof CoachAdapter>[0]) => new CoachAdapter({...options,provider:mock})} : {}),
  });
  const peers=new Set<{close():void}>();
  f.closeBeforeCleanup(async()=>{for(const peer of peers)peer.close();await app.close();});
  const port=await app.listen();
  const state=app.session.getSession(),clientId='report-client';assert(app.session.claimLease(clientId));
  const peer=new Peer({port,baseURL:`http://127.0.0.1:${port}`,clientId,sessionId:state.sessionId,token,peers} as any);await peer.connect();
  // Consent/context is an explicit V2 SAVE by the authenticated, bound student.
  const saved=await fetch(`http://127.0.0.1:${port}/api/project/settings`,{method:'PUT',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({requestId:'report-settings',clientId,sessionId:state.sessionId,expectedWorkspaceVersion:app.workspace.workspaceVersion,settings:{...settings,schemaVersion:2,aiConsent:true,contextPatterns:['**/*']}})});
  assert.equal(saved.status,200);
  if (mode === 'injected-report') {
    app.session.start(null,true);
    app.session.timerAction('PAUSE');
    for (let i=0;i<30;i++) await peer.ack(peer.send('CHAT_MESSAGE',{text:'Archived message '+i,path:null,documentVersion:null,selection:null}));
  }
  const response=await fetch(`http://127.0.0.1:${port}/api/session/finish`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({requestId:'report-request',clientId,sessionId:state.sessionId,expectedWorkspaceVersion:app.workspace.workspaceVersion,reason:'COMPLETED'})});
  assert.equal(response.status,202);
  const deadline=Date.now()+5000;let report:any;
  do {await delay(10);report=await fetch(`http://127.0.0.1:${port}/api/session/report?sessionId=${state.sessionId}`,{headers:{Authorization:`Bearer ${token}`}}).then(r=>r.json());}while(report.status==='PENDING'&&Date.now()<deadline);
  assert.equal(report.status,'READY');
  if (mode === 'codex') {
    assert.match(report.markdown,/Raport AI Codex/);
    const record=await f.read();
    assert.doesNotMatch(record.input,/NEVER_SEND_PRIVATE_FILE|PRIVATE_TEST_HTTP_TOKEN|rawBase64|outputTail|systemPrompt/);
    const observed=await fetch(`http://127.0.0.1:${port}/api/observability/calls?session=${hash12(state.sessionId)}`,{headers:{Authorization:`Bearer ${token}`}});
    assert.equal(observed.status,200);
    const {calls}=await observed.json();
    assert.equal(calls.length,1);
    assert.equal(calls[0].reason,'REPORT');
    assert.equal(calls[0].outcome,'DELIVERED');
    assert.equal(calls[0].providerReceipts,1);
    assert.equal(calls[0].schemaHash12,hash12(JSON.stringify(record.schema)));

    assert.deepEqual(record.entries,[]);
    assert.equal(record.schema.required[0],'markdown');
  } else {
    await assert.rejects(fs.stat(f.record),{code:'ENOENT'});
    assert.doesNotMatch(report.markdown,/Raport AI Codex/);
    if (mode === 'injected-report') {
      assert.match(report.markdown,/Synthetic injected report/);
      assert.equal(captured.chat.length,24);
      assert.equal(captured.chat.filter((entry:any)=>entry.author==='STUDENT').at(-1).text,'Archived message 29');
      assert.doesNotMatch(JSON.stringify(captured),/Archived message 0"/);
      const [reportDir] = await fs.readdir(path.join(f.rootPath,'.paircoach','reports'));
      const original = JSON.parse(await fs.readFile(path.join(f.rootPath,'.paircoach','reports',reportDir,'facts.json'),'utf8'));
      assert.equal(JSON.parse(original.serialized).chat.filter((entry:any)=>entry.author==='STUDENT').length,30);
    }
  }
});

test('coach and report use the pinned model with different effort; API credentials stay outside child',async t=>{
  const f=await fake(t,`const report=JSON.parse(fs.readFileSync(argv[argv.indexOf('--output-schema')+1],'utf8')).required[0]==='markdown';if(!report)emit({type:'thread.started',thread_id:'synthetic'});emit({type:'turn.started'});emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(report?{markdown:'Raport Codex.'}:{decision:{kind:'REPLY',text:'Odpowiedź Codex.'}})}});emit({type:'turn.completed'});`);
  const oldKey=process.env.OPENAI_API_KEY,oldUrl=process.env.OPENAI_BASE_URL;
  process.env.OPENAI_API_KEY='SYNTHETIC_DO_NOT_FORWARD';process.env.OPENAI_BASE_URL='https://synthetic.invalid';
  t.after(()=>{if(oldKey===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=oldKey;if(oldUrl===undefined)delete process.env.OPENAI_BASE_URL;else process.env.OPENAI_BASE_URL=oldUrl;});
  await f.provider.decide(context,new AbortController().signal);const coach=await f.read();
  assert.equal(await f.provider.generateReport({aiConsent:true},'Report',new AbortController().signal),'Raport Codex.');const report=await f.read();
  for(const record of [coach,report]){
    assert.equal(record.argv[record.argv.indexOf('--model')+1],'gpt-6.1-terra');
    assert.equal(record.env.OPENAI_API_KEY,undefined);assert.equal(record.env.OPENAI_BASE_URL,undefined);
  }
  assert.ok(coach.argv.includes('model_reasoning_effort="low"'));
  assert.ok(report.argv.includes('model_reasoning_effort="medium"'));

  const override = loadCodexConfig(DEFAULT_CONFIG_PATH, {
    PAIRCOACH_CODEX_MODEL: 'gpt-6.1-sol', PAIRCOACH_CODEX_REASONING_EFFORT: 'high',
  });
  const pinned = new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000, override);
  const signal = new AbortController().signal;
  await pinned.decide({ ...context, modelTier: 'luna' }, signal);
  const pinnedCoach = await f.read();
  await pinned.generateReport({ aiConsent: true }, 'Report', signal, 'pl', 'REPORT', undefined, 'luna');
  const pinnedReport = await f.read();
  for (const { argv } of [pinnedCoach, pinnedReport]) {
    assert.equal(argv[argv.indexOf('--model') + 1], 'gpt-6.1-sol');
    assert.ok(argv.includes('model_reasoning_effort="high"'));
  }
});

test('native calls start fresh even after reopening a project with an existing thread',async t=>{
  const f=await fake(t,`emit({type:'thread.started',thread_id:require('node:crypto').randomUUID()});emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision:{kind:'REPLY',text:'ok'},memoryNote:''})}});emit({type:'turn.completed'});`);
  const { DurableProjectStore } = await import('../../src/server/DurableProjectStore');
  const project = DurableProjectStore.create(f.base, 'Restored');
  const projectFile = project.view().projectFile;
  const legacy = '11111111-1111-4111-8111-111111111111';
  project.nativeSession('default:gpt-6.1-sol:medium').started(legacy);
  project.close();
  let latest = legacy;
  for(const locale of ['en','pl','en'] as const){
    const turn={...context,locale,messages:[
      {messageId:'student-old',author:'STUDENT' as const,text:'Old request must not be replayed.',createdAt:'2026-11-09T00:00:00.000Z'},
      ...context.messages],trigger:{reason:'CHAT',messageId:'student-1'}};
    const reopened = DurableProjectStore.open(projectFile);
    try {
      const provider = new CodexCoachProvider(path.join(f.base,'fake codex.cjs'),5000,undefined,undefined,key=>reopened.nativeSession(key));
      await provider.decide(turn,new AbortController().signal);
      const sessions = reopened.snapshot().nativeSessions;
      assert.equal(sessions['default:gpt-6.1-sol:medium'],legacy);
      assert.notEqual(sessions['default:exercise:latest'],latest);
      latest = sessions['default:exercise:latest'];
      assert.match(latest,/^[a-f0-9-]{36}$/u);
    } finally {
      reopened.close();
    }
    const r=await f.read();
    assert.equal(JSON.parse(r.input).locale,locale);
    assert.ok(r.input.includes('Dlaczego suma jest błędna?'));
    assert.ok(r.input.includes('Old request must not be replayed.'));
    assert.equal(r.argv.includes('resume'),false);
    assert.equal(r.argv.includes('--ephemeral'),false);
  }
});

test('durable live settings path publishes READY before chat and OFF after revoke without restart (synthetic CLI)',async t=>{
  const {createPairCoachServer}=await import('../../src/server/http');
  const {LiveBackend}=await import('../../src/services/LiveBackend');
  const {seedRuntimeSettings,settings}=await import('../qa/helpers');
  const text='synthetic-coach-response-unique';
  const f=await fake(t,`emit({type:'thread.started',thread_id:'77c61bfe-2a61-44de-b2e1-2a6304d0d414'});
    emit({type:'turn.started'});emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision:{kind:'REPLY',text:${JSON.stringify(text)}},memoryNote:''})}});
    emit({type:'turn.completed'});`);
  const source='def sum_two(a,b):\n    return a+b\n';
  await fs.writeFile(path.join(f.rootPath,'main.py'),source);
  await seedRuntimeSettings(f.rootPath,settings);
  const codexEnv={PAIRCOACH_COACH_PROVIDER:'codex',PAIRCOACH_CODEX_EXE:path.join(f.base,'fake codex.cjs')};
  for(const [key,value] of Object.entries(codexEnv)) {
    const previous=process.env[key];process.env[key]=value;
    t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous;});
  }
  const {id}=await import('../qa/helpers');
  const token='synthetic-'+id(),app=createPairCoachServer({port:0,token,enableCoach:true});
  const port=await app.listen(),live=new LiveBackend({baseUrl:`http://127.0.0.1:${port}`,token});
  f.closeBeforeCleanup(async()=>{live.close();await app.close();});
  const state=()=>live.getState();
  const wait=async (predicate:()=>boolean)=>until(async()=>assert.ok(predicate()));
  await live.connect();
  assert.equal(await live.createDurableProject(f.base,'Consent test'),true,state().projectError??undefined);
  assert.equal(await live.openProject(f.rootPath),true,state().connectionError??undefined);
  await wait(()=>!state().isOffline && !!state().projectSettings.runtimeSettings);
  const sessionId=app.session.getSession().sessionId;
  assert.equal(state().projectSettings.aiConsent,false);
  assert.equal(state().aiStatus,'OFF');
  await live.startTimer();
  assert.equal(await live.sendChatMessage('synthetic question without consent'),true);
  await fs.stat(f.record).then(()=>assert.fail('no provider before committed consent'),error=>assert.equal(error.code,'ENOENT'));

  const save=(aiConsent:boolean)=>live.updateProjectSettings({...state().projectSettings,aiConsent});
  assert.equal(await save(true),true,state().connectionError??undefined);
  await wait(()=>state().aiStatus==='READY' && state().coachMode==='ACTIVE_WATCHING');
  assert.equal(state().projectSettings.aiConsent,true);
  await assert.rejects(fs.stat(f.record),{code:'ENOENT'},'SAVE must not send exercise context on its own');
  assert.equal(await live.sendChatMessage('unique synthetic consented question'),true);
  await until(async()=>assert.ok(state().chatEntries.some(e=>e.sender==='COACH'&&e.message===text)),5000);
  const recorded=await fs.readFile(f.record,'utf8');
  assert.match(JSON.parse(recorded).input,/unique synthetic consented question/);

  assert.equal(await save(false),true,state().connectionError??undefined);
  await wait(()=>state().aiStatus==='OFF' && state().coachMode==='UNAVAILABLE');
  assert.equal(state().projectSettings.aiConsent,false);
  assert.equal(app.session.getSession().sessionId,sessionId);
  assert.equal(app.session.getSession().lifecycle,'RUNNING');
  assert.equal(await live.sendChatMessage('question after revocation'),true);
  assert.equal(await fs.readFile(f.record,'utf8'),recorded);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.dataDir,'settings.json'),'utf8')),{...settings,schemaVersion:2});
  assert.equal(await fs.readFile(path.join(f.rootPath,'main.py'),'utf8'),source);
});

test('invalid selected Codex configuration leaves editor open and diagnosis fail-closed', async t => {
  const {createPairCoachServer}=await import('../../src/server/http');
  const {settings,seedRuntimeSettings}=await import('../qa/helpers');
  const f=await fake(t,success);
  await seedRuntimeSettings(f.rootPath,{...settings,aiConsent:true});
  const codexEnv={PAIRCOACH_COACH_PROVIDER:'codex',PAIRCOACH_CONFIG:path.join(f.base,'missing-sensitive-config.json')};
  for(const [key,value] of Object.entries(codexEnv)) {
    const previous=process.env[key];process.env[key]=value;
    t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous;});
  }
  const app=createPairCoachServer({port:0,rootPath:f.rootPath,enableCoach:true,enableExecution:true,
    runtimeArguments:await fixtureRuntimeArguments(f.base)});
  f.closeBeforeCleanup(()=>app.close());
  await app.listen();
  const state=app.session.getSession();
  assert.equal(state.aiStatus,'FAILED');
  assert.equal(state.aiStatusReason,'PROVIDER_UNAVAILABLE');
  assert.equal(state.coachMode,'UNAVAILABLE');
  assert.equal(JSON.stringify(state).includes('missing-sensitive-config'),false);
  assert.match(app.workspace.getDocument('challenge.md').content,/Independent QA challenge/);
  await assert.rejects(fs.stat(f.record),{code:'ENOENT'});
});

test('local Codex readiness rejects absent or non-file executables without a provider call', async t => {
  const f=await fake(t,success);
  assert.equal(f.provider.locallyAvailable(),true);
  assert.equal(new CodexCoachProvider(path.join(f.base,'not-present')).locallyAvailable(),false);
  assert.equal(new CodexCoachProvider(f.base).locallyAvailable(),false);
  await assert.rejects(fs.stat(f.record),{code:'ENOENT'});
});

test('plain saves skip Codex, an editor question produces a bubble, and chat opens a new thread after a model switch',async t=>{
  const thread='11111111-1111-4111-8111-111111111111';
  const otherModelThread='22222222-2222-4222-8222-222222222222';
  const f=await fake(t,`
    const context=JSON.parse(input),isEditor=!!context.request?.intent;
    emit({type:'thread.started',thread_id:isEditor?${JSON.stringify(thread)}:${JSON.stringify(otherModelThread)}});
    const decision=isEditor?{kind:'REPLY',text:'Check the bounds before indexing.'}:{kind:'REPLY',text:'Distinct chat answer.'};
    emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision,memoryNote:''})}});
    emit({type:'turn.completed',usage:{input_tokens:100,output_tokens:5}});`);
  const {createPairCoachServer}=await import('../../src/server/http');
  const {LiveBackend}=await import('../../src/services/LiveBackend');
  const {seedRuntimeSettings,settings}=await import('../qa/helpers');
  const otherContent='def second(xs):\n    return xs[1]\n';
  await fs.writeFile(path.join(f.rootPath,'other.py'),otherContent);
  const baseContent='def first(xs):\n    return xs[0]\n';
  await fs.writeFile(path.join(f.rootPath,'main.py'),baseContent);
  await seedRuntimeSettings(f.rootPath,{...settings,aiConsent:true});
  const env={PAIRCOACH_COACH_PROVIDER:'codex',PAIRCOACH_CODEX_EXE:path.join(f.base,'fake codex.cjs')};
  for(const [key,value] of Object.entries(env)){
    const old=process.env[key];process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  const token='synthetic-editor-token';
  const app=createPairCoachServer({port:0,token,enableCoach:true}),port=await app.listen();
  const live=new LiveBackend({baseUrl:`http://127.0.0.1:${port}`,token});
  f.closeBeforeCleanup(async()=>{live.close();await app.close();});
  await live.connect();assert.equal(await live.createDurableProject(f.base,'Editor flow'),true);
  assert.equal(await live.openProject(f.rootPath),true);
  await until(async()=>assert.equal(live.getState().isOffline,false));
  await live.selectFile('main.py');
  live.startTimer();
  await until(async()=>assert.equal(app.session.state.lifecycle,'RUNNING'));
  const plainEdit = baseContent + '\nprint(first([1]))\n';
  live.saveFileContent('main.py',plainEdit);
  await until(async()=>assert.equal(await fs.readFile(path.join(f.rootPath,'main.py'),'utf8'),plainEdit));
  app.session.timerAction('PAUSE');
  live.reconnect();
  await until(async()=>assert.equal(live.getState().isOffline,false,live.getState().connectionError??undefined));
  await delay(400);
  assert.equal(app.session.state.timer.manualPaused,true);
  await assert.rejects(fs.stat(f.record),{code:'ENOENT'});
  app.session.timerAction('RESUME');
  const projectFile = live.getState().durableProject!.projectFile;
  const savedState = () => fs.readFile(path.join(path.dirname(projectFile),'.pairCoding','codex','state.json'),'utf8').then(JSON.parse);

  const content=plainEdit+'# Please give me a brief hint.\n';
  live.saveFileContent('main.py',content);
  live.updateEditorView({projectId:app.workspace.projectId,path:'main.py',content,cursor:{line:2,column:5},
    selection:{startLine:2,startColumn:5,endLine:2,endColumn:11}});
  await until(async()=>assert.equal(live.getState().activeHintBubble?.text,'Check the bounds before indexing.'),5000);
  await until(async()=>assert.deepEqual(live.getState().chatEntries.map(entry=>entry.message),['Check the bounds before indexing.']));
  assert.equal(live.getState().pendingPaths.length,0);assert.equal(await fs.readFile(path.join(f.rootPath,'main.py'),'utf8'),content);
  const first=await f.read();
  assert.equal(first.argv.includes('resume'),false);
  assert.deepEqual(first.schema.required,['decision','memoryNote']);
  assert.equal(first.argv.includes('--ephemeral'),false);
  assert.equal((await savedState()).nativeSessions['default:exercise:latest'],thread);
  const editorInput=JSON.parse(first.input);
  assert.deepEqual(editorInput.allowedDecisions,['REPLY','HINT']);
  const projection=editorInput.request;
  assert.equal(projection.intent,'HINT');
  assert.equal(projection.text,'Please give me a brief hint.');
  await live.selectFile('other.py');
  live.updateEditorView({projectId:app.workspace.projectId,path:'other.py',content:otherContent,cursor:{line:2,column:5},
    selection:{startLine:2,startColumn:5,endLine:2,endColumn:11}});
  await until(async()=>assert.equal(app.session.getEditorView()?.path,'other.py'));
  const beforeTierChange=live.getState().workspaceVersion;
  assert.equal(await live.setCoachModelTier('sol'),true);
  assert.equal(live.getState().workspaceVersion,beforeTierChange);
  assert.equal(JSON.parse(await fs.readFile(projectFile,'utf8')).coachModelTier,'sol');
  await until(async()=>assert.equal(live.getState().coachModelTier,'sol'));
  assert.equal(await live.sendChatMessage('Which line indexes the collection?'),true,live.getState().connectionError??undefined);
  await until(async()=>assert.equal(live.getState().chatEntries.at(-1)?.message,'Distinct chat answer.'),5000);
  const second=await f.read();
  assert.equal((await savedState()).nativeSessions['default:exercise:latest'],otherModelThread);
  assert.equal(second.argv.includes('resume'),false);
  assert.equal(second.argv[second.argv.indexOf('--model')+1],'gpt-6.1-sol');
  assert.deepEqual(second.schema.required,['decision','memoryNote']);
  assert.deepEqual(first.schema,second.schema);
  assert.equal(first.instructions,second.instructions);
  assert.match(second.input,/Which line indexes the collection/);
  const chatInput=JSON.parse(second.input);
  assert.ok(!chatInput.allowedDecisions.includes('SILENT'));
  assert.match(chatInput.applicationTurnRules,/MUTE requires an explicit current request/);
  assert.doesNotMatch(editorInput.applicationTurnRules,/MUTE requires an explicit current request/);
  assert.equal(chatInput.view.selectedText,'return');
  assert.equal(chatInput.activeFilePath,'other.py');
  assert.deepEqual(chatInput.activeFileLines,otherContent.split('\n').map((line,index)=>`${index+1}: ${line}`));
  assert.equal(chatInput.documents.some((document:{path:string})=>document.path==='other.py'),false);
  assert.ok(chatInput.recentChat.some((entry:{text:string})=>entry.text==='Check the bounds before indexing.'));
});

for(const [label,decision,memory,reason] of [
  ['MUTE editor',{kind:'MUTE',durationSeconds:5,sourceUserMessageId:'fake'},false,'EDITOR_REQUEST'],
  ['memory from editor',{kind:'REPLY',text:'normal answer'},true,'EDITOR_REQUEST'],
  ['SILENT CHAT',{kind:'SILENT',reason:'wrong'},false,'CHAT'],
] as const)test('Codex rejects '+label+' even from a child that ignores its schema',async t=>{
  const f=await fake(t,`emit({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(JSON.stringify({decision,...(memory?{memoryNote:'do not persist'}:{})}))}}});emit({type:'turn.completed'});`);
  const turn:CoachContext={...context,trigger:{reason,messageId:reason==='CHAT'?'student-1':null},
    ...(reason==='EDITOR_REQUEST'?{editorRequest:{path:'main.py',documentVersion:2,text:'How should I proceed?',line:1,intent:'HINT'}}:{})};
  await assert.rejects(f.provider.decide(turn,new AbortController().signal),{message:'COACH_CODEX_INVALID_RESPONSE'});
});

test('observability on a fake Codex subprocess measures exact schema, instruction and resume independently of the answer', async t => {
  const script=success.replace("usage:{input_tokens:1,output_tokens:1}", "model:'gpt-6-luna',request_id:'fixture-req',usage:{input_tokens:10,cached_input_tokens:8,output_tokens:2}");
  const fixture=await fake(t,`
    if (argv.includes('resume')) {
      emit({type:'thread.started',thread_id:'synthetic'});
      emit({type:'turn.started'});
      emit({type:'item.completed',item:{type:'agent_message',text:'not a valid decision'}});
      emit({type:'turn.completed',usage:{input_tokens:25,output_tokens:3}});
    } else { ${script} }
  `);
  const previousHome=process.env.CODEX_HOME;
  const authHome=path.join(fixture.base,'auth');
  await fs.mkdir(authHome,{mode:0o700});
  process.env.CODEX_HOME=authHome;
  t.after(()=>{ if (previousHome===undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME=previousHome; });
  await fs.writeFile(path.join(authHome,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:'synthetic-secret'}}),{mode:0o600});
  const telemetry=new CoachTelemetry(path.join(fixture.base,'telemetry'));
  fixture.closeBeforeCleanup(()=>telemetry.close());
  const provider=new CodexCoachProvider(path.join(fixture.base,'fake codex.cjs'),5000,undefined,undefined,undefined,new ModelBudget());
  const input={sessionId:'session',projectId:'project',exerciseId:fixture.rootPath,
    provider:'CODEX',reason:'CHAT',intent:'CHAT'} as const;
  const signal=new AbortController().signal;
  const first=telemetry.begin(input)!;
  await observeProvider(first,()=>provider.decide(context,signal));
  first.finish('DELIVERED');
  const sent=await fixture.read();
  const second=telemetry.begin(input)!;
  await assert.rejects(observeProvider(second,()=>provider.decide(context,signal)),{message:'COACH_CODEX_INVALID_RESPONSE'});
  second.finish('VALIDATION_REJECTED','COACH_CODEX_INVALID_RESPONSE');
  const [fresh,resume]=telemetry.calls();
  assert.equal(fresh.instructionHash12,hash12(sent.instructions));
  assert.equal(fresh.schemaHash12,hash12(JSON.stringify(sent.schema)));
  assert.equal(fresh.payloadBytes?.totalInput,Buffer.byteLength(sent.input)+Buffer.byteLength(sent.instructions)+Buffer.byteLength(JSON.stringify(sent.schema)));
  assert.equal(fresh.threadHash12,hash12('synthetic'));
  assert.equal(fresh.billingMode,'subscription');
  assert.equal(fresh.providerReceipts,1);
  assert.equal(fresh.observedModel,'gpt-6-luna');
  assert.equal(fresh.providerRequestId,hash12('fixture-req'));
  assert.equal(resume.turnMode,'resume');
  assert.equal(resume.threadTurnIndex,2);
  assert.equal(resume.threadResetReason,'RESUME_OK');
  assert.equal(resume.outcome,'VALIDATION_REJECTED');
  assert.equal(resume.measurementStatus,'MEASURED');
  assert.equal(resume.tokens.total,28);
  assert.equal(resume.tokens.cachedInput,null);
});

test('exercise prefixes stay byte-identical across intents and providers', async t => {
  const f = await fake(t, `
    const fields = JSON.parse(input);
    const schema = JSON.parse(fs.readFileSync(argv[argv.indexOf('--output-schema')+1],'utf8'));
    const kind = fields.allowedDecisions[0];
    const decision = kind === 'EDIT_STEPS' ? {kind:'EDIT',steps:[{startLine:2,deleteLines:1,insertText:'    return a + b'}]}
      : kind === 'EDIT_COMMENTS' ? {kind:'EDIT',comments:[{line:2,text:'Adds both operands.'}]}
      : {kind:'REPLY',text:'Exercise response.'};
    emit({type:'thread.started',thread_id:'synthetic'});
    emit({type:'turn.started'});
    emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(
      {decision,...(schema.required.includes('memoryNote') && {memoryNote:''})})}});
    emit({type:'turn.completed',usage:{input_tokens:12000,cached_input_tokens:10000,output_tokens:20}});
  `);
  const native = new CodexCoachProvider(path.join(f.base, 'fake codex.cjs'), 5000, undefined, undefined,
    () => ({started() {}, remember() {}}));
  const http = new OpenAiUrlCoachProvider({url:'https://test.invalid/v1/responses',key:'synthetic-key',model:'gpt-test'},
    undefined, async (_url, init) => {
      const {input, instructions, text} = JSON.parse(String(init?.body));
      const kind = JSON.parse(input).allowedDecisions[0];
      const decision = kind === 'EDIT_STEPS' ? {kind:'EDIT',steps:[{startLine:2,deleteLines:1,insertText:'    return a + b'}]}
        : kind === 'EDIT_COMMENTS' ? {kind:'EDIT',comments:[{line:2,text:'Adds both operands.'}]}
        : {kind:'REPLY',text:'Exercise response.'};
      await fs.writeFile(f.record,JSON.stringify({input, instructions, schema:text.format.schema}));
      return Response.json({status:'completed',output:[{type:'message',role:'assistant',
        content:[{type:'output_text',text:JSON.stringify({decision})}]}]});
    });
  const telemetry = new CoachTelemetry(path.join(f.base, 'telemetry'));
  f.closeBeforeCleanup(() => telemetry.close());
  const chat: CoachContext = {...context,trigger:{reason:'CHAT',messageId:'student-1'},
    documents:[{path:'task.md', version:1, content:'Implement the requested sum.'}, ...context.documents],
    durableProject:{projectId:'project',rules:['Prefer short explanations'],notes:[],observations:[],transitions:[]}};
  const sprint: NonNullable<CoachContext['sprint']> = {
    sprintId:'sprint',attemptId:'attempt',task:{id:'task',topicId:'arrays',difficulty:2,title:'Compute the sum'},
    runs:[],candidates:[],selfAssessment:null,help:false,sources:[],
  };
  const editor = (intent: 'HINT' | 'EDIT' | 'COMMENT', text: string): CoachContext => ({
    ...chat,sprint,trigger:{reason:'EDITOR_REQUEST',messageId:null},
    editorRequest:{intent,path:'main.py',documentVersion:2,line:2,text},
  });
  const edit = editor('EDIT','Change return to a + b');
  edit.documents = [chat.documents[0],{...context.documents[0],version:3,content:'def preview_sum(a,b):\n    return a*b\n'}];
  edit.editorRequest!.documentVersion = 3;
  const turns: {context: CoachContext; intent: CoachIntent; allowed: string[]}[] = [
    {context:chat,intent:'CHAT',allowed:['REPLY','HINT','EDIT_STEPS']},
    {context:editor('HINT','How does the expression work?'),intent:'HINT',allowed:['REPLY','HINT']},
    {context:edit,intent:'EDIT',allowed:['EDIT_STEPS']},
    {context:editor('COMMENT','Add a short explanatory comment'),intent:'COMMENT',allowed:['REPLY']},
    {context:editor('EDIT','dodaj do kazdej lini komentarz w pliku o co chozdi'),intent:'ANNOTATE',allowed:['EDIT_COMMENTS']},
    {context:{...chat,messages:[{...chat.messages[0],text:'Undo the last change'}],
      fileHistory:{path:'main.py',documentVersion:2,undo:1,redo:0}},intent:'CHAT',allowed:['REPLY','HINT','EDIT_STEPS','HISTORY_APPLY']},
  ];
  const signal = new AbortController().signal;
  const prefixByMode = new Map<string, {instructions:string;schema:unknown}>();
  const httpInputs: string[] = [];
  for (const [mode, provider] of [['subscription',native], ['codex',f.provider], ['http',http]] as const) {
    for (const turn of turns) {
      const call = telemetry.begin({sessionId:mode,projectId:'project',exerciseId:'exercise',
        provider:provider.mode,reason:turn.intent==='CHAT'?'CHAT':'EDITOR',intent:turn.intent})!;
      await observeProvider(call, () => provider.decide(turn.context, signal));
      call.finish('DELIVERED');
      const { input, instructions, schema } = await f.read();
      const fields = JSON.parse(input);
      assert.deepEqual(fields.allowedDecisions,turn.allowed);
      if (fields.fileHistory) assert.deepEqual(fields.allowedHistoryActions,['UNDO']);
      assert.deepEqual(Object.keys(fields).slice(-2), ['allowedDecisions','applicationTurnRules']);
      assert.ok(instructions.includes('Nie twórz planu ani listy zadań'));
      assert.equal(schema.required.includes('memoryNote'),mode==='subscription');
      if (!prefixByMode.has(mode)) prefixByMode.set(mode, {instructions,schema});
      assert.deepEqual({instructions,schema},prefixByMode.get(mode));
      const record = telemetry.calls().at(-1)!;
      assert.equal(record.instructionHash12,hash12(instructions));
      assert.equal(record.schemaHash12,hash12(JSON.stringify(schema)));
      if (mode==='http') httpInputs.push(input);
    }
  }
  assert.deepEqual(prefixByMode.get('http'), prefixByMode.get('codex'));
  const [hint, changed] = httpInputs.slice(1,3);
  const staticPrefix = hint.slice(0,hint.indexOf('"documents"'));
  assert.ok(changed.startsWith(staticPrefix + '"documents"'));
  assert.deepEqual(Object.keys(JSON.parse(staticPrefix.slice(0,-1)+'}')),
    ['locale','taskMode','taskFilePath','workspaceFiles','taskExcerpt','durableProject','sprint']);
  assert.match(staticPrefix,/Implement the requested sum/);
  assert.notDeepEqual(JSON.parse(hint).documents,JSON.parse(changed).documents);
});

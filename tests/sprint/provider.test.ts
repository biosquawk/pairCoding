/** Real provider child stdin and actual CoachAdapter, not real Codex inference. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {coreFixture,workspaceFiles} from '../qa/helpers';
import {CodexCoachProvider} from '../../src/server/coach/CodexProvider';
import {CoachAdapter} from '../../src/server/CoachAdapter';
import {DurableProjectStore} from '../../src/server/DurableProjectStore';
import {readLearningPack} from '../../src/server/sprint/LearningPack';
import {localSprintReport,projectSprintContext,sprintContext,sprintReportFacts} from '../../src/server/sprint/sprintFacts';
import {validSprint} from '../../src/shared/sprint';
import type {CoachContext} from '../../src/server/coach/context';
import type {SprintState} from '../../src/shared/sprint';
import {nativeUsageFixture} from '../coach/native-usage-fixture';
import { usePrivateCodexFixture } from '../coach/private-codex-fixture';

usePrivateCodexFixture();
const pack=readLearningPack(),s:SprintState={sprintId:'s',packId:pack.id,packVersion:pack.version,topics:['http'],startLevel:1,budgetMinutes:45,elapsedMs:0,status:'ACTIVE',activeAttemptId:'a',
 attempts:[{attemptId:'a',taskId:'get-item',sessionId:'sess',startedAt:new Date().toISOString(),outcome:'IN_PROGRESS',runs:[],help:false,selfAssessment:null}],requests:[],recommendation:{taskId:null,reason:'START'}};
const sprint=sprintContext(pack,s,1)!;
async function until(predicate:()=>boolean) {const end=Date.now()+4000;while(!predicate()){assert.ok(Date.now()<end);await new Promise(r=>setTimeout(r,5));}}
test('TEST201 exact admitted fragment and candidates actually reach CodexProvider stdin, no references/future fields',async t=>{
 const f=await workspaceFiles(t),record=path.join(f.base,'received.json'),exe=path.join(f.base,'fake-codex.cjs');
 let project: DurableProjectStore | undefined;
 t.after(async () => { try { project?.close(); } finally { await f.cleanup(); } });
 project = DurableProjectStore.create(f.base, 'Sprint context');
 project.recordExercise(f.rootPath);
 const priorState = process.env.PAIRCOACH_CODEX_STATE;
 process.env.PAIRCOACH_CODEX_STATE = path.join(f.base, 'codex-state');
 t.after(() => { if (priorState === undefined) delete process.env.PAIRCOACH_CODEX_STATE; else process.env.PAIRCOACH_CODEX_STATE = priorState; });
 fs.writeFileSync(exe,`#!${process.execPath}
const fs=require('node:fs');let input='';process.stdin.on('data',s=>input+=s);process.stdin.on('end',()=>{
${nativeUsageFixture}
const resume=process.argv.indexOf('resume');
const threadId=resume<0?require('node:crypto').randomUUID():process.argv[resume+1];
const instructionArg=process.argv.find(arg=>arg.startsWith('model_instructions_file='));
const instructions=fs.readFileSync(JSON.parse(instructionArg.slice('model_instructions_file='.length)),'utf8');
const emit=e=>process.stdout.write(JSON.stringify(e)+'\\n');
fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({input,instructions,resumed:resume>=0}));
emit({type:'thread.started',thread_id:threadId});emit({type:'turn.started'});
emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision:{kind:'REPLY',text:'Current material received.'},memoryNote:''})}});
recordUsage(threadId,{input_tokens:100,cached_input_tokens:resume>=0?80:0,output_tokens:5});
});`,{mode:0o700});
 const augmentedSprint = { ...sprint, reference: 'PRIVATE_REFERENCE', sources: sprint.sources.map(source => ({ ...source, path: 'PRIVATE_PATH' })) };
 const ctx:CoachContext={workspaceVersion:1,controlEpoch:1,taskMode:'IMPLEMENTATION',taskFilePath:'challenge.md',reviewNotesPath:'review.md',activeFilePath:null,timer:{status:'RUNNING',elapsedMs:1,limitMs:null},documents:[],omittedPaths:[],messages:[],lastRun:null,previousInterventions:[],allowedEvidenceIds:sprint.sources.map(source=>source.id),sprint:augmentedSprint};
 const ask = async (value: CoachContext) => {
   const owner = project;
   assert.ok(owner);
   await new CodexCoachProvider(exe, undefined, undefined, undefined, scope => owner.nativeSession(scope))
     .decide(value, new AbortController().signal);
   const captured = JSON.parse(fs.readFileSync(record, 'utf8'));
   return { ...captured, wire: JSON.parse(captured.input) };
 };
 const captured = await ask(ctx), received = captured.wire;
 assert.match(captured.instructions,/attemptId/);
 assert.match(captured.instructions,/verbatim in the supplied fragment/);
 assert.deepEqual(received.sprint.sources,sprint.sources);assert.equal(received.sprint.attemptId,'a');
 assert.doesNotMatch(JSON.stringify(received),/PRIVATE_REFERENCE|PRIVATE_PATH|references|ApiApplication.java/);
 const projectFile = project.projectFile;
 project.close();
 project = DurableProjectStore.open(projectFile);
 const repeat = await ask({ ...ctx, sprint: structuredClone(augmentedSprint) });
 assert.equal(repeat.resumed, true);
 assert.equal(Object.hasOwn(repeat.wire, 'sprint'), false);
 assert.deepEqual(repeat.wire.evidence, received.evidence);
 const changed = await ask({ ...ctx, sprint: { ...augmentedSprint, help: true } });
 assert.equal(changed.resumed, true);
 assert.equal(changed.wire.sprint.help, true);
 assert.deepEqual(changed.wire.sprint.sources, sprint.sources);
 const cleared = await ask({ ...ctx, sprint: undefined, allowedEvidenceIds: [] });
 assert.equal(cleared.resumed, true);
 assert.equal(cleared.wire.sprint, null);
 assert.deepEqual(cleared.wire.evidence, []);
 t.diagnostic(`Unchanged sprint snapshot omitted from resumed stdin (${Buffer.byteLength(JSON.stringify(received.sprint))} B).`);
});
for(const unknown of [false,true])test('TEST201 admitted source IDs: '+(unknown?'unknown rejected':'real fragment citation selected by application'),async t=>{
 const f=await coreFixture(t,{'main.py':'value = 1\n'});f.workspace.updateSettings({...f.workspace.settings,aiConsent:true,contextPatterns:['*.py']});f.session.start(null,false);
 const events:{type:string;payload:any}[]=[];
 const adapter=new CoachAdapter({...f,emit:(type,payload)=>events.push({type,payload}),onProposal(){},contextExtras:()=>({sprint}),
  provider:{name:'controlled',mode:'INJECTED',decide:async ctx=>{
    assert.equal(ctx.sprint?.sources[0].id,sprint.sources[0].id);
    assert.ok(ctx.allowedEvidenceIds?.includes(sprint.sources[0].id));
    return {kind:'HINT',severity:'NEUTRAL',text:'Check the HTTP contract.',path:null,documentVersion:null,range:null,showPointer:false,evidenceIds:[unknown?'invented-source':sprint.sources[0].id]};
  }}});t.after(()=>adapter.close());
 adapter.trigger('CHAT',{messageId:'student-1',author:'STUDENT',text:'Explain this concept.',createdAt:new Date().toISOString()});
 await until(()=>events.some(e=>['COACH_HINT_BUBBLE','CHAT_REPLY','ERROR'].includes(e.type)));
 if(unknown){assert.equal(events.some(e=>e.type==='COACH_HINT_BUBBLE'),false);assert.equal(events.find(e=>e.type==='ERROR')?.payload.code,'COACH_RESPONSE_REJECTED');}
 else {
  const hint=events.find(e=>e.type==='COACH_HINT_BUBBLE');assert.ok(hint);assert.equal(hint.payload.text.length<=400,true);
  const citation=events.find(e=>e.type==='CHAT_REPLY'&&e.payload.text.includes(sprint.sources[0].quote!));assert.ok(citation);assert.ok(sprint.sources[0].text.includes(sprint.sources[0].quote!));
 }
});

test('a long exercise sends recent run evidence once, preserving full history for the local report',t=>{
 const long=structuredClone(s);
 const attempt=long.attempts[0];
 attempt.runs=Array.from({length:1000},(_,i)=>({runId:'test-'+i,inputVersion:i+1,
   outcome:i===999?'PASSED':'FAILED',testCount:3}));
 assert.equal(validSprint(long),true);
 const wire=projectSprintContext(sprintContext(pack,long,1000)!);
 assert.equal(wire.runs.at(-1)?.runId,'test-999');
 assert.equal(wire.runs.at(-1)?.current,true);
 assert.equal(wire.runs.at(-1)?.outcome,'PASSED');
 assert.ok(wire.runs.slice(0,-1).every(run=>!run.current));
 const bytes=Buffer.byteLength(JSON.stringify(wire));
 t.diagnostic('Interactive sprint snapshot: '+bytes+' bytes');
 assert.ok(bytes<5000,'model input for 1,000 test results was '+bytes+' bytes');
 assert.equal(wire.runs.length,8);
 assert.equal(wire.omitted?.runs,992);
 const older=projectSprintContext(sprintContext(pack,long,1)!);
 assert.equal(older.runs.find(run=>run.current)?.runId,'test-0');
 assert.equal(older.runs.at(-1)?.runId,'test-999');
 const facts=sprintReportFacts(pack,long);
 assert.equal(facts.sprint.attempts[0].runs.length,1000);
 assert.equal(long.attempts[0].runs.length,1000);
 for(const locale of ['pl','en'] as const) assert.match(localSprintReport(facts,locale),/1 PASSED.*999 FAILED/);
});

test('a large source pack keeps entire selected fragments, recommendation and provenance within the turn',t=>{
 const many=structuredClone(pack),long=structuredClone(s);
 const active=many.tasks.find(task=>task.id===long.attempts[0].taskId)!;
 many.sources=Array.from({length:40},(_,i)=>({...pack.sources[0],id:'source-'+i,text:'description '+i+' '+'x'.repeat(3600),quote:'description '+i}));
 active.sourceIds=many.sources.map(source=>source.id);
 many.tasks=[active,...Array.from({length:40},(_,i)=>({...active,id:'variant-'+i,ready:true}))];
 long.recommendation={taskId:'variant-39',reason:'PASSED_NEXT'};
 const wire=projectSprintContext(sprintContext(many,long,1)!);
 const bytes=Buffer.byteLength(JSON.stringify(wire));
 t.diagnostic('Interactive sprint snapshot: '+bytes+' bytes');
 assert.ok(bytes<12000,'model input for 40 linked fragments was '+bytes+' bytes');
 assert.ok(wire.sources.length>0);
 for(const source of wire.sources) assert.deepEqual(source,many.sources.find(item=>item.id===source.id));
 assert.ok(wire.candidates.some(item=>item.id==='variant-39'));
 assert.equal(wire.omitted?.sources,40-wire.sources.length);
 assert.equal(wire.omitted?.candidates,40-wire.candidates.length);
 assert.equal(sprintReportFacts(many,long).sources.length,40);
});

test('a different curriculum revision sharing a task ID is not a source for the active attempt',()=>{
  assert.equal(sprintContext({...pack,version:'different'},s,1),undefined);
  assert.equal(sprintContext({...pack,id:'unrelated'},s,1),undefined);
  assert.equal(sprintContext(pack,s,1)?.task.id,sprint.task.id);
});

test('malformed sprint materials return a controlled diagnosis and cannot shadow tasks',async t=>{
  const {rootPath}=await workspaceFiles(t,{});
  function write(curriculum: unknown, index: unknown) {
    fs.writeFileSync(path.join(rootPath,'curriculum.json'),JSON.stringify(curriculum));
    fs.writeFileSync(path.join(rootPath,'knowledge-index.json'),JSON.stringify(index));
  }
  const base={...pack,tasks:[]}, index={sources:[]};
  const invalid=[
    [base, null],
    [{...base,topics:[null]},index],
    [{...base,topics:[...base.topics,base.topics[0]]},index],
    [{...base,tasks:[null]},index],
    [base,{sources:[null]}],
  ];
  for (const [curriculum,knowledge] of invalid) {
    write(curriculum,knowledge);
    assert.throws(()=>readLearningPack(rootPath),{code:'LEARNING_PACK_INVALID'});
  }
  write(base,index);
  fs.writeFileSync(path.join(rootPath,'curriculum.json'),'{truncated');
  assert.throws(()=>readLearningPack(rootPath),{code:'LEARNING_PACK_INVALID'});
});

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
import {sprintContext} from '../../src/server/sprint/sprintFacts';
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

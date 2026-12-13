import test from 'node:test';
import assert from 'node:assert/strict';
import { fitReportPayload, REPORT_AI_BYTES } from '../../src/server/http';

test('complete report provider serialization is byte bounded, including multibyte metadata and chat', () => {
  const facts = { session: { title: '課題'.repeat(90_000) }, chat: [{ text: '😀'.repeat(90_000) }],
    snapshot: { paths: ['路径'.repeat(20_000)] }, events: [], runs: [], documents: ['文'.repeat(80_000)] };
  const output = fitReportPayload(facts);
  assert.ok(Buffer.byteLength(JSON.stringify(output), 'utf8') <= REPORT_AI_BYTES);
  assert.equal(facts.chat[0].text.length, 180_000, 'local source facts are not mutated');
  assert.ok(output.chat[0].text.endsWith('…'));
});

test('report budget trims many short structural values by mutating the actual longest array',()=>{
  const facts={session:{status:'running'},chat:[],snapshot:{paths:[]},events:Array.from({length:200},(_,i)=>({kind:'x',index:i})),runs:[]};
  const output=fitReportPayload(facts,256);
  assert.ok(Buffer.byteLength(JSON.stringify(output),'utf8')<=256);
  assert.ok(output.events.length<facts.events.length);
});

test('report budget truncates a root string without breaking its JSON string shape', () => {
  const output = fitReportPayload('🌿'.repeat(100), 28);
  assert.equal(typeof output, 'string');
  assert.ok(Buffer.byteLength(JSON.stringify(output), 'utf8') <= 28);
  assert.ok(output.length > 1 && output.endsWith('…'));
  assert.doesNotThrow(() => encodeURIComponent(output));
});

test('long sessions prioritize the last completed run and learner goal over historical events',()=>{
  const facts={
    session:{title:'Array'},
    runs:Array.from({length:220},(_,i)=>({runId:'00000000-0000-4000-8000-'+String(i).padStart(12,'0'),status:i===219?'SUCCEEDED':'FAILED',mode:'RUN_TESTS',
      exitCode:i===219?0:1,workspaceVersionAtStart:i,testCount:2,testOutcome:i===219?'PASSED':'FAILED',workspaceChangedDuringRun:false})),
    events:Array.from({length:120},(_,i)=>({type:'COACH_STEP_EDIT',payload:{path:'ArrayProcessor.java',interventionId:'i-'+i}})),
    chat:[{text:'Chcę lepiej rozumieć złożoność amortyzowaną.'}],documents:[{path:'ArrayProcessor.java',content:'class ArrayProcessor {}'}],
  };
  const output=fitReportPayload(facts);
  assert.deepEqual(output.chat,facts.chat);
  assert.deepEqual(output.documents,facts.documents);
  assert.equal(output.runs.length,30);
  assert.deepEqual(output.runs,facts.runs.slice(-30));
  assert.deepEqual(output.events,facts.events.slice(-30));
  assert.equal(Reflect.get(output,'earlierRunsOmitted'),190);
  assert.equal(Reflect.get(output,'earlierEventsOmitted'),90);
  assert.equal(facts.runs.length,220);
  assert.ok(Buffer.byteLength(JSON.stringify(output))<10*1024);
});

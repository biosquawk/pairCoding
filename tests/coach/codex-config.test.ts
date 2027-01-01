import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {loadCodexConfig,routeCodex,DEFAULT_CONFIG_PATH} from '../../src/server/coach/codexConfig';
import {codexCoachArgs} from '../../src/server/coach/CodexProvider';
import {selectedCoachProvider} from '../../src/server/coach/provider';
import type {CoachContext} from '../../src/server/coach/context';

test('configured Codex is enabled by default and an explicit off wins',()=>{
  assert.equal(selectedCoachProvider({OPENAI_API_KEY:'unused-api-key'}),'codex');
  assert.equal(selectedCoachProvider({PAIRCOACH_COACH_PROVIDER:'off'}),'off');
});

test('shipped profiles select Terra medium by default and pass exact model and effort independently', () => {
  const config = loadCodexConfig(DEFAULT_CONFIG_PATH, {});
  assert.equal(config.tier, 'terra-medium');
  assert.equal(routeCodex(config, undefined, 'luna').model, 'gpt-6-luna');
  assert.ok(Object.isFrozen(config));
  for (const [id, model, effort] of [
    [undefined, 'gpt-6.1-terra', 'medium'], ['terra-high', 'gpt-6.1-terra', 'high'],
    ['sol-medium', 'gpt-6.2-sol', 'medium'], ['sol-high', 'gpt-6.2-sol', 'high'],
  ]) {
    const args = codexCoachArgs('schema.json','instruction',routeCodex(config,undefined,id));
    assert.equal(args[args.indexOf('--model')+1], model);
    assert.ok(args.includes('model_reasoning_effort='+JSON.stringify(effort)));
    assert.ok(args.includes('cli_auth_credentials_store="file"'));
    assert.ok(!args.some(a => /api_key|base_url|--oss/.test(a)));
  }
});

test('config file and environment overrides preserve exact model and effort',t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'codex-config-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'config.json');writeFileSync(file,'\uFEFF'+JSON.stringify({codex:{model:'gpt-6.1-sol',reasoning_effort:'high'}}));
  assert.equal(loadCodexConfig(file,{}).reasoning_effort,'high');
  const c=loadCodexConfig(file,{PAIRCOACH_CODEX_MODEL:'gpt-6.1-sol',PAIRCOACH_CODEX_REASONING_EFFORT:'medium'});
  assert.equal(c.reasoning_effort,'medium');
  assert(codexCoachArgs('schema.json','instruction',c).includes('model_reasoning_effort="medium"'));
});

test('explicit operator overrides reach Codex arguments even when the exercise uses a saved tier', () => {
  const model = loadCodexConfig(DEFAULT_CONFIG_PATH, { PAIRCOACH_CODEX_MODEL: 'gpt-6.1-sol' });
  const effort = loadCodexConfig(DEFAULT_CONFIG_PATH, { PAIRCOACH_CODEX_REASONING_EFFORT: 'high' });
  const both = loadCodexConfig(DEFAULT_CONFIG_PATH, { PAIRCOACH_CODEX_MODEL: 'gpt-6-luna', PAIRCOACH_CODEX_REASONING_EFFORT: 'low' });
  for (const [config, expectedModel, expectedEffort] of [
    [model, 'gpt-6.1-sol', 'medium'], [effort, 'gpt-6-luna', 'high'], [both, 'gpt-6-luna', 'low'],
  ] as const) {
    const args = codexCoachArgs('schema.json', 'instruction', routeCodex(config, undefined, 'luna'));
    assert.equal(args[args.indexOf('--model') + 1], expectedModel);
    assert.ok(args.includes(`model_reasoning_effort="${expectedEffort}"`));
  }
});

test('legacy Auto escalates a failed run diagnosis without escalating an unrelated later turn', () => {
  const config = {tier:'auto', model:'gpt-6.1-terra', reasoning_effort:'low'} as const;
  const createdAt = '2026-01-01T10:00:00Z';
  const context: CoachContext = {
    workspaceVersion: 4, controlEpoch: 0, taskMode: 'IMPLEMENTATION', taskFilePath: null, reviewNotesPath: 'review.md',
    activeFilePath: 'main.py', timer: {status:'STOPPED',elapsedMs:0,limitMs:null}, documents: [], omittedPaths: [],
    trigger: {reason:'CHAT',messageId:'question'}, previousInterventions: [],
    messages: [{messageId:'question',author:'STUDENT',text:'Hi, can you see the active file?',createdAt}],
    lastRun: {runId:'past-run',mode:'RUN_TESTS',status:'FAILED',exitCode:1,workspaceVersionAtStart:3,
      workspaceChangedDuringRun:false,testOutcome:'FAILED',testCount:3,startedAt:createdAt,finishedAt:createdAt},
  };
  assert.deepEqual(routeCodex(config, context), {model:'gpt-6.1-terra',reasoning_effort:'low'});
  const comment = {intent:'COMMENT',text:'Dopisz krótki komentarz.',line:1,path:'main.py',documentVersion:4} as const;
  assert.deepEqual(routeCodex(config, {...context, editorRequest:comment}), {model:'gpt-6-luna',reasoning_effort:'none'});
  const followup = {...context, messages:[{...context.messages[0],text:'What happened on the last test run?'}]};
  assert.deepEqual(routeCodex(config, followup), {model:'gpt-6.1-sol',reasoning_effort:'medium'});
  assert.deepEqual(routeCodex(config, {...context, modelTier:'luna'}), {model:'gpt-6-luna',reasoning_effort:'low'});
  assert.deepEqual(routeCodex(config, {...followup, modelTier:'luna'}), {model:'gpt-6-luna',reasoning_effort:'medium'});

  const coachReply = {messageId:'old-coach-reply',author:'COACH',text:'Diagnose the stack trace as the next step.',createdAt} as const;
  assert.deepEqual(routeCodex(config, {...context, messages:[...context.messages,coachReply]}),
    {model:'gpt-6.1-terra',reasoning_effort:'low'});

  const unrelated = {...context.messages[0],messageId:'unrelated'};
  assert.deepEqual(routeCodex(config, {...followup, messages:[...followup.messages,unrelated]}),
    {model:'gpt-6.1-sol',reasoning_effort:'medium'});

  const successfulRun = {...context.lastRun!,status:'SUCCEEDED',testOutcome:'PASSED',exitCode:0} as const;
  assert.deepEqual(routeCodex(config, {...context, trigger:{reason:'RUN',messageId:null}, lastRun:successfulRun, messages:[coachReply]}),
    {model:'gpt-6.1-terra',reasoning_effort:'low'});
});

test('invalid or missing configuration fails explicitly rather than silently switching models',t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'codex-config-bad-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'config.json');
  assert.throws(()=>loadCodexConfig(file,{}),/CODEX_CONFIG_UNREADABLE/);
  assert.throws(()=>loadCodexConfig('relative.json',{}),/ABSOLUTE_PATH_REQUIRED/);
  for(const value of ['{', 'null', '[]','{}',JSON.stringify({codex:[]}),JSON.stringify({codex:{model:'--other-model',reasoning_effort:'medium'}}),JSON.stringify({codex:{model:'gpt-6.1-sol',reasoning_effort:'wrong'}}),JSON.stringify({codex:{model:'gpt-6.1-sol',reasoning_effort:'medium',api_key:'not-supported'}})]){
    writeFileSync(file,value);assert.throws(()=>loadCodexConfig(file,{}),/CODEX_CONFIG_/);
  }
  writeFileSync(file,JSON.stringify({codex:{model:'gpt-6.1-sol',reasoning_effort:'medium'}}));
  assert.throws(()=>loadCodexConfig(file,{PAIRCOACH_CODEX_MODEL:''}),/MODEL_INVALID/);
  assert.throws(()=>loadCodexConfig(file,{PAIRCOACH_CODEX_REASONING_EFFORT:'invalid'}),/REASONING_INVALID/);
});

test('configured tier IDs override family defaults and reject invalid IDs', t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'codex-models-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'config.json');
  const codex={model:'gpt-5.6-terra',tier:'auto',reasoning_effort:'low',models:{luna:'gpt-6-luna'}};
  writeFileSync(file,JSON.stringify({codex}));
  const conf=loadCodexConfig(file,{});
  assert.equal(routeCodex(conf,undefined,'luna').model,'gpt-6-luna');
  assert.equal(routeCodex(conf,undefined,'terra').model,'gpt-5.6-terra');
  assert.equal(routeCodex(conf,undefined,'sol').model,'gpt-5.6-sol');
  for (const models of [null, [], { luna: '--invalid' }, { terra: 42 }, { unknown: 'gpt-6-luna' }]) {
    writeFileSync(file, JSON.stringify({ codex: { ...codex, models } }));
    assert.throws(() => loadCodexConfig(file, {}), /MODELS_INVALID/);
  }
  writeFileSync(file, JSON.stringify({ codex: { ...codex, tier: 'unknown' } }));
  assert.throws(() => loadCodexConfig(file, {}), /TIER_INVALID/);
});

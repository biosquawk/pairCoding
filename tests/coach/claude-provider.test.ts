import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ClaudeCoachProvider, ClaudeFailure } from '../../src/server/coach/ClaudeProvider';
import type { CoachContext } from '../../src/server/coach/context';
import { ModelBudget } from '../../src/server/coach/ModelBudget';
import type { TokenUsageCall } from '../../src/shared/token-usage';

const context: CoachContext = {
  locale:'pl', taskMode:'IMPLEMENTATION', taskFilePath:'challenge.md', reviewNotesPath:'review.md',
  workspaceVersion:1, controlEpoch:0, activeFilePath:null, timer:{status:'STOPPED',elapsedMs:0,limitMs:null},
  documents:[], omittedPaths:[], messages:[], lastRun:null, previousInterventions:[],
};

test('Claude CLI uses a private working directory and preserves usage for locally rejected structured output', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'paircoach-claude-fixture-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const binary = path.join(root,'cli.cjs');
  const control = path.join(root,'mode');
  await writeFile(control,'report');
  await writeFile(binary,`#!/usr/bin/env node
const fs=require('node:fs');
const argv=process.argv.slice(2);
if(argv[0]==='auth') { console.log(JSON.stringify({loggedIn:true})); process.exit(0); }
const assert=require('node:assert/strict');
assert.equal(argv[argv.indexOf('--tools')+1],'');
assert.equal(argv[argv.indexOf('--max-turns')+1],'1');
assert.ok(argv.includes('--safe-mode') && argv.includes('--strict-mcp-config') && argv.includes('--no-session-persistence'));
assert.ok(!fs.readdirSync('.').length);
const chunks=[];
process.stdin.on('data', part=>chunks.push(part));
process.stdin.on('end',()=>{
  const input=Buffer.concat(chunks).toString('utf8');
  assert.ok(!input.includes('fixture-oauth-secret'));
  const kind=fs.readFileSync(${JSON.stringify(control)},'utf8');
  const reply=kind==='report' ? {markdown:'# Wynik'} : {decision:{kind:'REPLY',text:'',extra:true}};
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,num_turns:1,
   structured_output:reply,usage:{input_tokens:20,cache_creation_input_tokens:10,cache_read_input_tokens:70,output_tokens:8}}));
});
`,{mode:0o700});
  const calls: TokenUsageCall[] = [];
  const provider = new ClaudeCoachProvider(undefined,new ModelBudget(call=>calls.push(call)),{
    ...process.env, PAIRCOACH_CLAUDE_EXE:binary, CLAUDE_CODE_OAUTH_TOKEN:'fixture-oauth-secret',
  });
  const signal = new AbortController().signal;
  await provider.prepare(signal);
  assert.equal(await provider.generateReport({fixture:'fixture-oauth-secret'},'report',signal),'# Wynik');
  await writeFile(control,'invalid');
  await assert.rejects(provider.decide(context,signal),error=>error instanceof ClaudeFailure && error.code==='INVALID');
  const measured=calls.filter(call=>call.status==='MEASURED');
  assert.deepEqual(measured.map(call=>[call.provider,call.reason,call.counts?.totalTokens,call.counts?.cachedInputTokens]),
    [['CLAUDE','REPORT',108,70],['CLAUDE','CHAT',108,70]]);
});

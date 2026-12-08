import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {codexCoachArgs,CodexCoachProvider} from '../../src/server/coach/CodexProvider';
import {coachLocaleInstruction} from '../../src/server/coach/prompt';
const config={model:'gpt-6.1-sol',reasoning_effort:'high'} as const;
test('persistent Codex uses only actual scoped session ID and keeps configured teacher model/effort, disabled tools and read-only sandbox',()=>{
 const fresh=codexCoachArgs('/safe/schema.json','rules',config,{});
 assert.equal(fresh.includes('--ephemeral'),false);assert.equal(fresh.includes('resume'),false);
 const sessionId=randomUUID(),args=codexCoachArgs('/safe/schema.json','rules',config,{id:sessionId});
 assert.deepEqual(args.slice(-3),['resume',sessionId,'-']);assert.equal(args.includes('--last'),false);assert.equal(args.includes('--ephemeral'),false);
 assert.equal(args[args.indexOf('--model')+1],'gpt-6.1-sol');assert.equal(args[args.indexOf('--sandbox')+1],'read-only');
 assert.ok(args.includes('features.shell_tool=false'));assert.ok(args.includes('model_reasoning_effort="high"'));
 assert.equal(codexCoachArgs('/safe/schema.json','rules',config).includes('--ephemeral'),true,'legacy nonproject adapter does not claim persistence');
});
test('explicit flag overrides persona and exercise language without rewriting history',()=>{
 assert.match(coachLocaleInstruction('en'),/MUST be in English/);assert.match(coachLocaleInstruction('pl'),/po polsku/);
 assert.match(coachLocaleInstruction('en'),/Do not translate code or historical/);
});

test('fresh and resumed turns carry their own locale even after switching files',async()=>{
 const context:any={workspaceVersion:1,controlEpoch:1,taskMode:'IMPLEMENTATION',taskFilePath:'t',activeFilePath:'a',documents:[],omittedPaths:[],messages:[],lastRun:null};
 const provider=new CodexCoachProvider('',1000,config);
 const capture:any[]=[];
 (provider as any).invoke=async (...args:any[])=>{capture.push(args);args[10]?.();};
 for(const locale of ['pl','en','pl'] as const) await provider.decide({...context,locale},new AbortController().signal);
 assert.deepEqual(capture.map(args=>JSON.parse(args[0]).locale),['pl','en','pl']);
 assert.ok(capture.every(args=>args[2].includes('Follow the locale of the current request')));
 assert.ok(capture.slice(1).every(args=>!Object.hasOwn(JSON.parse(args[0]),'documents')));
});

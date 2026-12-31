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
 const documents=['a','b'].map(path=>({path,version:1,content:path}));
 const context:any={workspaceVersion:1,controlEpoch:1,taskMode:'IMPLEMENTATION',taskFilePath:'t',documents,omittedPaths:[],messages:[],lastRun:null};
 const provider=new CodexCoachProvider('',1000,config);
 const capture:any[]=[];
 const resumed:boolean[]=[];
 const threadId=randomUUID();
 (provider as any).invoke=async (...args:any[])=>{
  capture.push(args);
  const thread=args[9] as {id?:string};
  resumed.push(!!thread.id);
  thread.id=threadId; // The native invocation sets the ID before settling usage.
  const usage = {inputTokens:100,cachedInputTokens:60,outputTokens:5};
  args[10]?.({total:usage,last:usage,receipts:1});
 };
 for(const [locale,activeFilePath] of [['pl','a'],['en','b'],['pl','a']] as const)
  await provider.decide({...context,locale,activeFilePath},new AbortController().signal);
 const requests=capture.map(args=>JSON.parse(args[0]));
 assert.deepEqual(requests.map(request=>[request.locale,request.activeFilePath]),[['pl','a'],['en','b'],['pl','a']]);
 assert.match(requests[0].applicationTurnRules,/po polsku/);
 assert.match(requests[1].applicationTurnRules,/MUST be in English/);
 assert.match(requests[2].applicationTurnRules,/po polsku/);
 assert.deepEqual(resumed,[false,true,true]);
 assert.ok(capture.every(args=>args[2]===capture[0][2]&&args[2].includes('applicationTurnRules')));
 assert.ok(requests.slice(1).every(request=>!Object.hasOwn(request,'documents')));
});

/** Real subprocesses implementing only the Codex JSONL protocol. NOT real AI evidence. */
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {CodexCoachProvider,CODEX_COACH_SCHEMA} from '../../src/server/coach/CodexProvider';
import {defaultCoachProvider} from '../../src/server/coach/provider';
import {parseCoachDecision,COACH_DECISION_SCHEMA} from '../../src/server/coach/schema';
import type {CoachContext} from '../../src/server/coach/context';
import {workspaceFiles} from '../qa/helpers';

const context:CoachContext={workspaceVersion:4,controlEpoch:2,taskMode:'IMPLEMENTATION',taskFilePath:'task.md',reviewNotesPath:'review.md',activeFilePath:'main.py',timer:{status:'RUNNING',elapsedMs:100,limitMs:null},documents:[{path:'main.py',version:2,content:'def preview_sum(a,b):\n    return a-b\n'}],omittedPaths:[],messages:[{messageId:'student-1',author:'STUDENT',text:'Dlaczego suma jest błędna?',createdAt:'2026-11-10T00:00:00.000Z'}],lastRun:null,previousInterventions:[]};
async function fake(t:TestContext,body:string,timeoutMs=5000) {
  const dirs=await workspaceFiles(t),exe=path.join(dirs.base,'fake codex.cjs'),record=path.join(dirs.base,'record.json');
  // Linux test fixture only. Production Windows uses native codex.exe, never shell.
  const source=`#!${process.execPath}\nconst fs=require('node:fs');const cp=require('node:child_process');const record=${JSON.stringify(record)};let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>input+=s);process.stdin.on('end',()=>{const argv=process.argv.slice(2);fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({pid:process.pid,cwd:process.cwd(),entries:fs.readdirSync(process.cwd()),argv,input,env:process.env,schema:JSON.parse(fs.readFileSync(argv[argv.indexOf('--output-schema')+1],'utf8'))}));const emit=v=>process.stdout.write(JSON.stringify(v)+'\\n');${body}\n});\n`;
  await fs.writeFile(exe,source,{mode:0o700});
  let closeOwner: (()=>Promise<void>) | undefined;
  t.after(async()=>{try {await closeOwner?.();} finally {await dirs.cleanup();}});
  return {...dirs,closeBeforeCleanup(close:()=>Promise<void>){closeOwner=close;},record,provider:new CodexCoachProvider(exe,timeoutMs),read:async()=>JSON.parse(await fs.readFile(record,'utf8'))};
}
const success=`emit({type:'thread.started',thread_id:'synthetic'});emit({type:'turn.started'});emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision:{kind:'REPLY',text:'preview_sum odejmuje zamiast dodawać.'}})}});emit({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}});`;
async function until<T>(read:()=>Promise<T>) {
  for(let i=0;i<100;i++){try{return await read();}catch{await delay(10);}}throw Error('fixture not ready');
}

test('Codex fakeCLI success: fixed argv, copied isolated character cwd, filtered env and context only stdin; scratch removed',async t=>{
  const f=await fake(t,success);
  const previous=process.env.PAIRCOACH_TOKEN,key=process.env.GEMINI_API_KEY;
  process.env.PAIRCOACH_TOKEN='PRIVATE_HTTP_TOKEN';process.env.GEMINI_API_KEY='PRIVATE_GEMINI_KEY';
  t.after(()=>{if(previous===undefined)delete process.env.PAIRCOACH_TOKEN;else process.env.PAIRCOACH_TOKEN=previous;if(key===undefined)delete process.env.GEMINI_API_KEY;else process.env.GEMINI_API_KEY=key;});
  const dirty={...context,rootPath:'PRIVATE_ROOT',future:'PRIVATE_FUTURE',lastRun:{runId:'run-1',mode:'RUN_MAIN',status:'SUCCEEDED',exitCode:0,workspaceVersionAtStart:4,workspaceChangedDuringRun:false,testOutcome:'NOT_APPLICABLE',testCount:null,startedAt:'s',finishedAt:'e',outputTail:'PRIVATE_STDOUT'}} as any;
  assert.deepEqual(await f.provider.decide(dirty,new AbortController().signal),{kind:'REPLY',text:'preview_sum odejmuje zamiast dodawać.'});
  const r=await f.read();assert.deepEqual(r.entries.sort(),['.agents','AGENTS.md']);assert.notEqual(r.cwd,process.cwd());assert.equal(r.cwd.startsWith(f.rootPath+path.sep),false);
  assert.equal(r.argv[0],'exec');for(const a of ['--ephemeral','--ignore-user-config','--ignore-rules','--skip-git-repo-check','--json'])assert(r.argv.includes(a));
  assert.equal(r.argv[r.argv.indexOf('--sandbox')+1],'read-only');assert.equal(r.argv.at(-1),'-');
  for(const c of ['mcp_servers={}','web_search="disabled"','project_doc_max_bytes=32768','skills.include_instructions=true','features.shell_tool=false','features.apps=false','features.plugins=false','features.hooks=false'])assert(r.argv.includes(c));
  const sent=JSON.parse(r.input);assert.equal(sent.documents[0].content,context.documents[0].content);assert.equal(sent.messages[0].text,context.messages[0].text);assert.equal(sent.lastRun.runId,'run-1');
  for(const privateValue of ['PRIVATE_HTTP_TOKEN','PRIVATE_GEMINI_KEY','PRIVATE_ROOT','PRIVATE_FUTURE','PRIVATE_STDOUT'])assert.equal(JSON.stringify(r.argv).includes(privateValue)||r.input.includes(privateValue)||JSON.stringify(r.env).includes(privateValue),false);
  assert.deepEqual(r.schema,CODEX_COACH_SCHEMA);await assert.rejects(fs.stat(path.dirname(r.cwd)),{code:'ENOENT'});
});

for(const [label,body,code] of [
  ['tool event',`emit({type:'item.started',item:{type:'command_execution',command:'forbidden'}});setInterval(()=>{},1000);`,'COACH_CODEX_TOOL_EVENT'],
  ['malformed JSON',`process.stdout.write('NOT_JSON\\n');setInterval(()=>{},1000);`,'COACH_CODEX_INVALID_RESPONSE'],
  ['extra wrapper field',`emit({type:'item.completed',item:{type:'agent_message',text:'{"decision":{"kind":"REPLY","text":"ok"},"extra":true}'}});`,'COACH_CODEX_INVALID_RESPONSE'],
  ['invalid decision',`emit({type:'item.completed',item:{type:'agent_message',text:'{"decision":{"kind":"EDIT","path":"../../foreign"}}'}});`,'COACH_CODEX_INVALID_RESPONSE'],
  ['stdout bound',`process.stdout.write('x'.repeat(524289));setInterval(()=>{},1000);`,'COACH_CODEX_OUTPUT_LIMIT'],
  ['stderr bound',`process.stderr.write('x'.repeat(65537));setInterval(()=>{},1000);`,'COACH_CODEX_OUTPUT_LIMIT'],
  ['missing completion',`emit({type:'thread.started'});`,'COACH_CODEX_INCOMPLETE'],
  ['nonzero exit',success+'process.exitCode=2;','COACH_CODEX_INCOMPLETE'],
  ['unexpected event',`emit({type:'future.tool'});setInterval(()=>{},1000);`,'COACH_CODEX_UNEXPECTED_EVENT'],
] as const)test('Codex fakeCLI rejects '+label+' and removes scratch',async t=>{
  const f=await fake(t,body);await assert.rejects(f.provider.decide(context,new AbortController().signal),{message:code});
  const r=await f.read();await assert.rejects(fs.stat(path.dirname(r.cwd)),{code:'ENOENT'});
});

test('Codex fakeCLI AbortSignal kills own process tree before scratch cleanup; no delayed child sentinel',async t=>{
  const f=await fake(t,`const child=cp.spawn(process.execPath,['-e',"setTimeout(()=>require('fs').writeFileSync(process.argv[1],'BAD'),1200)",record+'.sentinel'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify('child.pid')},String(child.pid));setInterval(()=>{},1000);`);
  const controller=new AbortController(),pending=f.provider.decide(context,controller.signal);
  // Attach immediately: a rejection is the expected completion, never an unhandled error.
  const rejected=assert.rejects(pending,{message:'COACH_CODEX_ABORTED'});
  const r=await until(f.read);await until(()=>fs.readFile(path.join(r.cwd,'child.pid')));controller.abort();await rejected;
  await delay(1400);await assert.rejects(fs.stat(f.record+'.sentinel'),{code:'ENOENT'});await assert.rejects(fs.stat(path.dirname(r.cwd)),{code:'ENOENT'});
});

test('Codex fakeCLI timeout and already-aborted input fail closed',async t=>{
  const f=await fake(t,'setInterval(()=>{},1000);',150);
  await assert.rejects(f.provider.decide(context,new AbortController().signal),{message:'COACH_CODEX_TIMEOUT'});
  const r=await f.read();await assert.rejects(fs.stat(path.dirname(r.cwd)),{code:'ENOENT'});
  const c=new AbortController();c.abort();await assert.rejects(f.provider.decide(context,c.signal),{name:'AbortError'});
});

test('Codex schema preserves original Ajv oracle and provider selection preserves Gemini/fallback',async t=>{
  assert('oneOf'in COACH_DECISION_SCHEMA);assert.equal(JSON.stringify(CODEX_COACH_SCHEMA).includes('oneOf'),false);assert.equal(JSON.stringify(CODEX_COACH_SCHEMA).includes('(?!'),false);
  assert.throws(()=>parseCoachDecision({kind:'HINT',severity:'WARNING',text:'x',path:'../foreign',documentVersion:1,range:null,showPointer:false,evidenceIds:[]}));
  const selected=process.env.PAIRCOACH_COACH_PROVIDER,key=process.env.GEMINI_API_KEY;
  t.after(()=>{if(selected===undefined)delete process.env.PAIRCOACH_COACH_PROVIDER;else process.env.PAIRCOACH_COACH_PROVIDER=selected;if(key===undefined)delete process.env.GEMINI_API_KEY;else process.env.GEMINI_API_KEY=key;});
  process.env.PAIRCOACH_COACH_PROVIDER='codex';assert.equal(defaultCoachProvider().mode,'CODEX');
  process.env.PAIRCOACH_COACH_PROVIDER='gemini';process.env.GEMINI_API_KEY='synthetic';assert.equal(defaultCoachProvider().mode,'GEMINI');
  delete process.env.PAIRCOACH_COACH_PROVIDER;delete process.env.GEMINI_API_KEY;assert.equal(defaultCoachProvider().mode,'LOCAL_FALLBACK');
  await assert.rejects(new CodexCoachProvider('relative.cmd').decide(context,new AbortController().signal),{message:'COACH_CODEX_ABSOLUTE_EXE_REQUIRED'});
});

test('Codex projection types all constant discriminators without changing the Ajv decision oracle',()=>{
  const variants=CODEX_COACH_SCHEMA.properties.decision.anyOf;
  assert.deepEqual(variants.map((branch:any)=>branch.properties.kind),
    ['SILENT','HINT','EDIT','PROPOSE','REPLY','MUTE'].map(kind=>({type:'string',const:kind})));
  assert.deepEqual(variants.find((branch:any)=>branch.properties.kind.const==='PROPOSE').properties.resetTimer,
    {type:'boolean',const:false});
  const original=(COACH_DECISION_SCHEMA.oneOf as any[]);
  assert.deepEqual(original[0].properties.kind,{const:'SILENT'});
  assert.deepEqual(original[3].properties.resetTimer,{const:false});
  const proposal={kind:'PROPOSE',proposalKind:'FINISH_EXERCISE',questionText:'Finish?',snapshotId:null,paths:[],resetTimer:false};
  assert.deepEqual(parseCoachDecision(proposal),proposal);
  for(const resetTimer of [true,'false',null]) assert.throws(()=>parseCoachDecision({...proposal,resetTimer}));
});

test('Codex selection reaches real backend/WS consented chat via fakeCLI, not a provider injection',async t=>{
  const {createPairCoachServer}=await import('../../src/server/http');
  const {Peer,id,settings}=await import('../qa/helpers');
  const f=await fake(t,success);
  await fs.writeFile(path.join(f.rootPath,'main.py'),context.documents[0].content);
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
  assert(sent.documents.some((d:any)=>d.path==='main.py'&&d.content.includes('return a-b')));
  assert(sent.messages.some((m:any)=>m.text.includes('Dlaczego preview_sum')));assert.equal(record.env.PAIRCOACH_TOKEN,undefined);
  peer.assertProtocol();
});

test('Codex report uses report schema/instruction and preserves bounded isolated transport',async t=>{
  const f=await fake(t,`emit({type:'turn.started'});emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({markdown:'# Podsumowanie\\nTesty: 3 zaliczone.'})}});emit({type:'turn.completed'});`);
  const result=await f.provider.generateReport({aiConsent:true,runs:[{testCount:3,testOutcome:'PASSED'}]},'REPORT_INSTRUCTION',new AbortController().signal);
  assert.equal(result,'# Podsumowanie\nTesty: 3 zaliczone.');
  const r=await f.read();
  assert.deepEqual(r.schema.required,['markdown']);
  assert(r.argv.some((a:string)=>a.includes('developer_instructions=')&&a.includes('REPORT_INSTRUCTION')));
  assert.equal(JSON.parse(r.input).runs[0].testCount,3);
  assert.equal(r.env.GEMINI_API_KEY,undefined);
  assert.deepEqual(r.entries.sort(),['.agents','AGENTS.md']);
  await assert.rejects(fs.stat(r.cwd));
});

test('public Finish selects Codex report without Gemini key and filters private context',async t=>{
  const {createPairCoachServer}=await import('../../src/server/http');
  const {Peer,settings}=await import('../qa/helpers');
  const f=await fake(t,`emit({type:'turn.started'});emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({markdown:'# Raport AI Codex\\nZachowano kod próby.'})}});emit({type:'turn.completed'});`);
  await fs.writeFile(path.join(f.rootPath,'main.js'),'module.exports = 0;');
  await fs.writeFile(path.join(f.rootPath,'.env'),'NEVER_SEND_PRIVATE_FILE');
  const old={provider:process.env.PAIRCOACH_COACH_PROVIDER,exe:process.env.PAIRCOACH_CODEX_EXE,key:process.env.GEMINI_API_KEY};
  process.env.PAIRCOACH_COACH_PROVIDER='codex';process.env.PAIRCOACH_CODEX_EXE=path.join(f.base,'fake codex.cjs');delete process.env.GEMINI_API_KEY;
  t.after(()=>{for(const [key,value] of Object.entries({PAIRCOACH_COACH_PROVIDER:old.provider,PAIRCOACH_CODEX_EXE:old.exe,GEMINI_API_KEY:old.key})){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
  const token='PRIVATE_TEST_HTTP_TOKEN';
  const app=createPairCoachServer({...f,dataDir:path.join(f.rootPath,'.paircoach'),port:0,token,enableCoach:false,enableExecution:true});
  const peers=new Set<{close():void}>();
  f.closeBeforeCleanup(async()=>{for(const peer of peers)peer.close();await app.close();});
  const port=await app.listen();
  const state=app.session.getSession(),clientId='report-client';assert(app.session.claimLease(clientId));
  const peer=new Peer({port,baseURL:`http://127.0.0.1:${port}`,clientId,sessionId:state.sessionId,token,peers} as any);await peer.connect();
  // Consent/context is an explicit V2 SAVE by the authenticated, bound student.
  const saved=await fetch(`http://127.0.0.1:${port}/api/project/settings`,{method:'PUT',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({requestId:'report-settings',clientId,sessionId:state.sessionId,expectedWorkspaceVersion:app.workspace.workspaceVersion,settings:{...settings,schemaVersion:2,aiConsent:true,contextPatterns:['**/*']}})});
  assert.equal(saved.status,200);
  const response=await fetch(`http://127.0.0.1:${port}/api/session/finish`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({requestId:'report-request',clientId,sessionId:state.sessionId,expectedWorkspaceVersion:app.workspace.workspaceVersion,reason:'COMPLETED'})});
  assert.equal(response.status,202);
  const deadline=Date.now()+5000;let report:any;
  do {await delay(10);report=await fetch(`http://127.0.0.1:${port}/api/session/report?sessionId=${state.sessionId}`,{headers:{Authorization:`Bearer ${token}`}}).then(r=>r.json());}while(report.status==='PENDING'&&Date.now()<deadline);
  assert.equal(report.status,'READY');assert.match(report.markdown,/Raport AI Codex/);
  const record=await f.read();assert.doesNotMatch(record.input,/NEVER_SEND_PRIVATE_FILE|PRIVATE_TEST_HTTP_TOKEN|rawBase64|outputTail/);
  assert.equal(record.schema.required[0],'markdown');
});

test('coach and report subprocesses receive identical pinned config; API credentials stay outside child',async t=>{
  const f=await fake(t,`const report=JSON.parse(fs.readFileSync(argv[argv.indexOf('--output-schema')+1],'utf8')).required[0]==='markdown';emit({type:'turn.started'});emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(report?{markdown:'Raport Codex.'}:{decision:{kind:'REPLY',text:'Odpowiedź Codex.'}})}});emit({type:'turn.completed'});`);
  const oldKey=process.env.OPENAI_API_KEY,oldUrl=process.env.OPENAI_BASE_URL;
  process.env.OPENAI_API_KEY='SYNTHETIC_DO_NOT_FORWARD';process.env.OPENAI_BASE_URL='https://synthetic.invalid';
  t.after(()=>{if(oldKey===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=oldKey;if(oldUrl===undefined)delete process.env.OPENAI_BASE_URL;else process.env.OPENAI_BASE_URL=oldUrl;});
  await f.provider.decide(context,new AbortController().signal);const coach=await f.read();
  assert.equal(await f.provider.generateReport({aiConsent:true},'Report',new AbortController().signal),'Raport Codex.');const report=await f.read();
  for(const record of [coach,report]){
    assert.equal(record.argv[record.argv.indexOf('--model')+1],'gpt-6.1-sol');
    assert(record.argv.includes('model_reasoning_effort="medium"'));
    assert.equal(record.env.OPENAI_API_KEY,undefined);assert.equal(record.env.OPENAI_BASE_URL,undefined);
  }
});

test('native turns carry current explicit locale on fresh and exact-ID resume without rewriting project data',async t=>{
  const f=await fake(t,`emit({type:'thread.started',thread_id:'11111111-1111-4111-8111-111111111111'});emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision:{kind:'REPLY',text:'ok'},memoryNote:''})}});emit({type:'turn.completed'});`);
  let sessionId:string|undefined;
  const native={directory:f.rootPath,id:()=>sessionId,started:(id:string)=>{sessionId=id;},remember:()=>{}};
  const provider=new CodexCoachProvider(path.join(f.base,'fake codex.cjs'),5000,undefined,undefined,()=>native);
  for(const locale of ['en','pl','en'] as const){
    const resumed=!!sessionId;
    const turn={...context,locale,messages:[
      {messageId:'student-old',author:'STUDENT' as const,text:'Old request must not be replayed.',createdAt:'2026-11-09T00:00:00.000Z'},
      ...context.messages],trigger:{reason:'CHAT',messageId:'student-1'}};
    await provider.decide(turn,new AbortController().signal);
    const r=await f.read();
    assert.match(r.input,locale==='en'?/ALL future user-facing replies.*MUST be in English/:/Wszystkie przyszłe odpowiedzi.*po polsku/);
    assert.ok(r.input.includes('Dlaczego suma jest błędna?'));
    if(resumed) assert.equal(r.input.includes('Old request must not be replayed.'),false);
    if(locale==='pl')assert.deepEqual(r.argv.slice(-3),['resume','11111111-1111-4111-8111-111111111111','-']);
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
  await wait(()=>state().chatEntries.some(e=>e.sender==='COACH'&&e.message===text));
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
  const app=createPairCoachServer({port:0,rootPath:f.rootPath,enableCoach:true,enableExecution:true});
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

test('editor autosave uses a reply-only Codex turn, appears in LiveBackend chat and resumes same ID for ordinary CHAT',async t=>{
  const thread='11111111-1111-4111-8111-111111111111';
  const f=await fake(t,`
    const context=JSON.parse(input.slice(input.indexOf('\\n{')+1));
    const isEditor=context.trigger?.reason==='EDITOR_REQUEST';
    emit({type:'thread.started',thread_id:${JSON.stringify(thread)}});
    const decision=isEditor?{kind:'REPLY',text:'Check the bounds before indexing.'}:
      context.trigger?.reason==='CHAT'?{kind:'REPLY',text:'Distinct chat answer.'}:{kind:'SILENT',reason:'not a question'};
    emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(isEditor?{decision}:{decision,memoryNote:''})}});
    emit({type:'turn.completed'});`);
  const {createPairCoachServer}=await import('../../src/server/http');
  const {LiveBackend}=await import('../../src/services/LiveBackend');
  const {seedRuntimeSettings,settings}=await import('../qa/helpers');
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
  const content=baseContent+'# Please give me a brief hint.\n';
  live.saveFileContent('main.py',content);
  live.updateEditorView({projectId:app.workspace.projectId,path:'main.py',content,cursor:{line:2,column:5},
    selection:{startLine:2,startColumn:5,endLine:2,endColumn:11}});
  await until(async()=>assert.equal(live.getState().activeHintBubble?.text,'Check the bounds before indexing.'));
  assert.deepEqual(live.getState().chatEntries,[]);
  assert.equal(live.getState().pendingPaths.length,0);assert.equal(await fs.readFile(path.join(f.rootPath,'main.py'),'utf8'),content);
  const first=await f.read();
  assert.equal(first.argv.includes('resume'),false);
  assert.deepEqual(first.schema.required,['decision']);assert.deepEqual(first.schema.properties.decision.properties.kind,{const:'REPLY',type:'string'});
  assert.match(first.input.split('\n{')[0],/Tylko w tej turze/);
  const projection=JSON.parse(first.input.slice(first.input.indexOf('\n{')+1));
  assert.deepEqual(Object.keys(projection.editorRequest).sort(),['documentVersion','intent','line','path','text']);
  assert.equal(projection.editorRequest.intent,'HINT');
  assert.equal(projection.editorRequest.text,'Please give me a brief hint.');
  assert.equal(await live.sendChatMessage('Which line indexes the collection?'),true,live.getState().connectionError??undefined);
  await until(async()=>assert.equal(live.getState().chatEntries.at(-1)?.message,'Distinct chat answer.'));
  const second=await f.read();
  assert.deepEqual(second.argv.slice(-3),['resume',thread,'-']);
  assert.deepEqual(second.schema.required,['decision','memoryNote']);
  assert.equal(second.schema.properties.decision.anyOf.some((branch:any)=>branch.properties.kind.const==='SILENT'),false);
  assert.doesNotMatch(second.input.split('\n{')[0],/Tylko w tej turze/);
  assert.match(second.input,/Which line indexes the collection/);
  assert.equal(JSON.parse(second.input.slice(second.input.indexOf('\n{')+1)).view.selectedText,'return');
});

for(const [label,decision,memory,reason] of [
  ['SILENT editor',{kind:'SILENT',reason:'wrong'},false,'EDITOR_REQUEST'],
  ['memory from editor',{kind:'REPLY',text:'normal answer'},true,'EDITOR_REQUEST'],
  ['SILENT CHAT',{kind:'SILENT',reason:'wrong'},false,'CHAT'],
] as const)test('Codex rejects '+label+' even from a child that ignores its schema',async t=>{
  const f=await fake(t,`emit({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(JSON.stringify({decision,...(memory?{memoryNote:'do not persist'}:{})}))}}});emit({type:'turn.completed'});`);
  const turn:CoachContext={...context,trigger:{reason,messageId:reason==='CHAT'?'student-1':null},
    ...(reason==='EDITOR_REQUEST'?{editorRequest:{path:'main.py',documentVersion:2,text:'How should I proceed?',line:1,intent:'HINT'}}:{})};
  await assert.rejects(f.provider.decide(turn,new AbortController().signal),{message:'COACH_CODEX_INVALID_RESPONSE'});
});

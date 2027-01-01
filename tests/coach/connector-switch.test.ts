import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { access, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { createPairCoachServer } from '../../src/server/http';
import { LiveBackend } from '../../src/services/LiveBackend';
import { fixtureRuntimeArguments, seedRuntimeSettings, settings, workspaceFiles } from '../qa/helpers';

test('a live binding switches connectors atomically, rejects a competing selection and keeps its conversation', async t => {
  const fixture = await workspaceFiles(t, {'main.py':'print(2+2)\n'});
  let close: (() => Promise<void>) | undefined;
  t.after(async () => { try { await close?.(); } finally { await fixture.cleanup(); } });
  await seedRuntimeSettings(fixture.rootPath,{...settings,aiConsent:true});
  const httpCalls: string[] = [];
  const peer = createServer(async (req,res) => {
    const chunks:Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    httpCalls.push(input.model);
    res.end(JSON.stringify({status:'completed',model:input.model,usage:{input_tokens:100,output_tokens:10},
      output:[{type:'message',role:'assistant',content:[{type:'output_text',
        text:JSON.stringify({decision:{kind:'REPLY',text:'Pierwszy krok przez połączenie testowe.'}})}]}]}));
  });
  t.after(() => new Promise<void>(resolve => { peer.close(() => resolve()); peer.closeAllConnections(); }));
  peer.listen(0,'127.0.0.1');
  await once(peer,'listening');
  const bound=peer.address();
  assert.ok(bound && typeof bound === 'object');

  const config=path.join(fixture.base,'llm.json');
  const catalog={llm:{provider:'openaiUrl',defaultProfile:'test-medium',
    claude:{defaultProfile:'sonnet-medium',profiles:[
      {id:'sonnet-medium',label:'Sonnet medium',model:'sonnet',reasoningEffort:'medium'},
      {id:'sonnet-high',label:'Sonnet high',model:'sonnet',reasoningEffort:'high'},
    ]},
    profiles:[{id:'test-medium',label:'Profil testowy',model:'gpt-fixture',reasoningEffort:'medium'}],
    http:{url:'http://127.0.0.1:'+bound.port+'/v1/responses',apiKeyEnv:null,allowLoopbackHttp:true}}};
  await writeFile(config, JSON.stringify(catalog));
  const launcher=path.join(fixture.base,'fake-cli.cjs');
  const started=path.join(fixture.base,'login-started');
  const ready=path.join(fixture.base,'login-ready');
  const firstTurn=path.join(fixture.base,'first-turn');
  await writeFile(launcher, `#!/usr/bin/env node
const fs=require('node:fs');
const argv=process.argv.slice(2);
if(argv[0]==='login' && argv[1]==='status'){
 fs.writeFileSync(${JSON.stringify(started)},'started');
 const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(ready)})){clearInterval(timer);process.exit(0);}},20);
}else{
 const pieces=[];
 process.stdin.on('data',x=>pieces.push(x));
 process.stdin.on('end',()=>{
  fs.writeFileSync(${JSON.stringify(firstTurn)},Buffer.concat(pieces));
  for (const event of [
    {type:'thread.started',thread_id:'11223344-2233-4455-6677-889900aabbcc'},
    {type:'turn.started'},
    {type:'item.completed',item:{type:'agent_message',text:JSON.stringify({decision:{kind:'REPLY',text:'Drugi krok z tą samą historią.'},memoryNote:''})}},
    {type:'turn.completed',usage:{input_tokens:100,output_tokens:6,cached_input_tokens:0}},
  ]) process.stdout.write(JSON.stringify(event)+'\\n');
 });
}
`,{mode:0o700});
  const thirdLauncher = path.join(fixture.base,'third-cli.cjs');
  await writeFile(thirdLauncher, `#!/usr/bin/env node
if(process.argv[2]==='auth' && process.argv[3]==='status'){
 process.stdout.write(JSON.stringify({loggedIn:true}));
}else{
 if(process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY) process.exit(8);
 const chunks=[];
 process.stdin.on('data', part=>chunks.push(part));
 process.stdin.on('end',()=>{
  const text=Buffer.concat(chunks).toString('utf8');
  if(!text.includes('Drugi krok z tą samą historią')) process.exit(9);
  const effort=process.argv[process.argv.indexOf('--effort')+1];
  process.stdout.write(JSON.stringify({type:'result',subtype:'success',is_error:false,num_turns:1,
   modelUsage:{'claude-sonnet-fixture':{}},
   structured_output:{decision:{kind:'REPLY',text:'Trzeci krok. Profil '+effort+'.'}},
   usage:{input_tokens:30,cache_creation_input_tokens:10,cache_read_input_tokens:60,output_tokens:8}}));
 });
}
`,{mode:0o700});
  const env = {
    PAIRCOACH_CONFIG:config, PAIRCOACH_COACH_PROVIDER:undefined, PAIRCOACH_CODEX_EXE:launcher,
    PAIRCOACH_CODEX_STATE:path.join(fixture.base,'private-cli'), CODEX_HOME:path.join(fixture.base,'test-home'),
    PAIRCOACH_CLAUDE_EXE:thirdLauncher, ANTHROPIC_API_KEY:'fixture-foreign-secret', OPENAI_API_KEY:'fixture-other-secret',
    PAIRCOACH_HTTP_API_KEY_ENV:undefined, PAIRCOACH_HTTP_URL:undefined, PAIRCOACH_HTTP_MODEL:undefined,
  };
  const old=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  const apply=(values:Record<string,string|undefined>)=>{
    for(const [key,value] of Object.entries(values)) if(value===undefined)delete process.env[key];else process.env[key]=value;
  };
  t.after(()=>apply(old));
  apply(env);
  const token='paircoach-connector-test-token';
  const app=createPairCoachServer({port:0,token,enableCoach:true,
    runtimeArguments:await fixtureRuntimeArguments(fixture.base)});
  close=()=>app.close();
  const base='http://127.0.0.1:'+await app.listen();
  const live=new LiveBackend({baseUrl:base,token});
  close=async()=>{live.close();await app.close();};
  const until=async (condition:()=>unknown|Promise<unknown>)=>{
    const end=Date.now()+6500;
    while(Date.now()<end){if(await condition())return;await delay(30);}
    assert.fail(live.getState().connectionError ?? 'Expected connector state');
  };
  const api=(method:string, id?:string, auth=true)=>fetch(base+'/api/coach/connectors',{
    method,headers:{...(auth && {Authorization:'Bearer '+token}),...(id && {'Content-Type':'application/json'})},
    ...(id && {body:JSON.stringify({id})}),
  });
  await live.connect();
  assert.equal(await live.createDurableProject(fixture.base,'Zmiana połączenia'),true);
  assert.equal(await live.openProject(fixture.rootPath),true);
  await until(()=>live.getReportHistoryScope());
  const initial=app.session.state.sessionId;
  await live.selectFile('main.py');
  assert.equal(live.getState().coachConnectors?.activeId,'openaiurl');
  assert.equal(await live.sendChatMessage('Podpowiedz pierwszy krok.'),true);
  await until(()=>live.getState().chatEntries.some(e=>e.message==='Pierwszy krok przez połączenie testowe.'));

  const switching=live.setCoachConnector('codex');
  await until(async()=>{try{await access(started);return true;}catch{return false;}});
  assert.equal(live.getState().coachConnectorPending,'codex');
  const pendingResponse = await api('GET');
  assert.deepEqual((await pendingResponse.json()).pendingId,'codex');
  assert.equal(live.getState().coachConnectors?.activeId,'openaiurl');
  const competing=await api('POST','openaiurl');
  assert.equal(competing.status,409);
  await competing.body?.cancel();

  await writeFile(ready,'ready');
  assert.equal(await switching,true);
  assert.equal(live.getState().coachConnectors?.activeId,'codex');
  assert.equal(app.session.state.sessionId,initial);
  assert.equal(await live.sendChatMessage('Podpowiedz następny krok.'),true);
  await until(()=>live.getState().chatEntries.some(e=>e.message==='Drugi krok z tą samą historią.'));
  assert.match(await readFile(firstTurn,'utf8'), /Pierwszy krok przez połączenie testowe/);

  assert.deepEqual(live.getState().coachConnectors?.options.map(option=>option.id), ['codex','claude','openaiurl']);
  assert.equal(await live.setCoachModelTier('test-medium'),true);
  assert.equal(await live.setCoachConnector('claude'),true);
  await until(()=>live.getState().coachModelTier==='sonnet-medium');
  assert.equal(await live.setCoachModelTier('sonnet-high'),true,live.getState().projectError ?? JSON.stringify(live.getState().coachModelOptions));
  assert.equal(await live.sendChatMessage('Podpowiedz trzeci krok.'),true);
  await until(()=>live.getState().chatEntries.some(e=>e.message==='Trzeci krok. Profil high.'));
  assert.equal(live.getState().tokenUsage?.recent.find(call=>call.provider==='CLAUDE')?.counts?.cachedInputTokens,60);
  assert.equal(await live.setCoachConnector('codex'),true);
  await until(()=>live.getState().coachModelTier==='test-medium');
  assert.equal(await live.setCoachConnector('claude'),true);
  await until(()=>live.getState().coachModelTier==='sonnet-high');
  assert.equal(app.session.state.sessionId,initial);
  assert.equal(await live.setCoachConnector('codex'),true);

  await writeFile(config, JSON.stringify({...catalog,llm:{...catalog.llm,http:{url:'https://test.invalid/v1/responses',
    apiKeyEnv:'PAIRCOACH_TEST_MISSING_CREDENTIAL'}}}));
  assert.equal(await live.setCoachConnector('openaiurl'),false);
  assert.equal(live.getState().coachConnectors?.activeId,'codex');
  assert.equal(live.getState().coachConnectorError,true);
  const unauthorized=await api('POST','openaiurl',false);
  assert.equal(unauthorized.status,401);
  await unauthorized.body?.cancel();
  assert.deepEqual(httpCalls,['gpt-fixture']);
});

test('PairCoach application code uses the port and opaque connector options', async () => {
  const sources = ['server/CoachAdapter.ts','server/ReportService.ts','server/http.ts','server/DurableProjectStore.ts',
    'components/HeaderBar.tsx','components/CoachStatusBadge.tsx','services/LiveBackend.ts','i18n.ts'];
  for (const source of sources) {
    const text=await readFile(new URL('../../src/'+source,import.meta.url),'utf8');
    assert.doesNotMatch(text,/\b(?:ClaudeProvider|ClaudeCoachProvider|ClaudeFailure|Claude CLI|CodexProvider|CodexHome|CodexFailure|OpenAiUrlCoachProvider|httpCoachFailure|OPENAI_URL|GEMINI|CODEX|openaiurl)\b|\bCOACH_(?:CODEX|HTTP)_|\bCodex CLI\b/i,source);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { createPairCoachServer } from '../../src/server/http';
import { LiveBackend } from '../../src/services/LiveBackend';
import { seedRuntimeSettings, fixtureRuntimeArguments, settings, workspaceFiles } from '../qa/helpers';
import { Fault, httpTransport } from '../../src/server/coach/transport';
import { hash12 } from '../../src/server/coach/CoachTelemetry';

test('root configuration admits new model profiles end to end on keyless loopback Chat Completions', async t => {
  const fixture = await workspaceFiles(t, {'main.py':'print(2+2)\n'});
  const token = 'paircoach-model-profile-fixture';
  let close: (() => Promise<void>) | undefined;
  t.after(async () => { try { await close?.(); } finally { await fixture.cleanup(); } });
  await seedRuntimeSettings(fixture.rootPath, {...settings, aiConsent:true});
  const requests: {authorization?: string; model: string; reasoning_effort?: string; format: string}[] = [];
  const peer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({authorization:req.headers.authorization, model:input.model, reasoning_effort:input.reasoning_effort,
      format:input.response_format?.type});
    res.end(JSON.stringify({model:input.model,choices:[{finish_reason:'stop',
      message:{role:'assistant', content:JSON.stringify({decision:{kind:'REPLY', text:'Zacznij od wyniku dodawania.'}})}}],
      usage:{prompt_tokens:120, completion_tokens:12, prompt_tokens_details:{cached_tokens:30}}}));
  });
  t.after(() => new Promise<void>(resolve => { peer.close(() => resolve()); peer.closeAllConnections(); }));
  peer.listen(0,'127.0.0.1');
  await once(peer,'listening');
  const bound = peer.address();
  assert.ok(bound && typeof bound === 'object');
  const config = path.join(fixture.base,'paircoach.config.json');
  const profiles = [
    {id:'terra-medium',label:'GPT-6.1 Terra medium',model:'gpt-6.1-terra',reasoningEffort:'medium',highlight:{pl:'Domyślny',en:'Default'}},
    {id:'local-35b',label:'Local 35B',model:'local/35b'},
  ];
  await writeFile(config, JSON.stringify({llm:{provider:'openaiUrl',defaultProfile:profiles[0].id,profiles,http:{
    protocol:'chat-completions',url:'http://127.0.0.1:'+bound.port+'/v1/chat/completions',
    apiKeyEnv:null,allowLoopbackHttp:true,
  }}}));
  const overrides = ['PAIRCOACH_CONFIG','PAIRCOACH_COACH_PROVIDER','PAIRCOACH_HTTP_MODEL','PAIRCOACH_HTTP_URL',
    'PAIRCOACH_HTTP_REASONING_EFFORT','PAIRCOACH_HTTP_API_KEY_ENV'];
  const saved = new Map(overrides.map(key => [key,process.env[key]]));
  t.after(() => { for (const [key,value] of saved) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }});
  for (const key of overrides) delete process.env[key];
  process.env.PAIRCOACH_CONFIG = config;

  const app = createPairCoachServer({port:0,token,enableCoach:true, observabilityDirectory:path.join(fixture.base,'telemetry'),
    runtimeArguments:await fixtureRuntimeArguments(fixture.base)});
  close = () => app.close();
  const baseUrl = 'http://127.0.0.1:'+await app.listen();
  const live = new LiveBackend({baseUrl,token});
  close = async () => { live.close(); await app.close(); };
  await live.connect();
  assert.equal(await live.createDurableProject(fixture.base,'Model profiles'),true);
  assert.equal(await live.openProject(fixture.rootPath),true);
  const until = async (condition: () => unknown) => {
    const deadline = Date.now()+6000;
    while (!condition() && Date.now()<deadline) await delay(25);
    assert.ok(condition(),live.getState().connectionError ?? 'PairCoach response missing');
  };
  await until(() => live.getReportHistoryScope());
  assert.equal(live.getState().coachModelTier,'terra-medium');
  assert.deepEqual(live.getState().coachModelOptions,profiles.map(({id,label,highlight}) => ({id,label,...(highlight && {highlight})})));
  assert.equal(await live.setCoachModelTier('unknown-model'), false);
  await live.selectFile('main.py');
  assert.equal(await live.sendChatMessage('Podpowiedz pierwszy krok.'),true);
  await until(() => live.getState().chatEntries.filter(entry => entry.sender==='COACH').length===1);

  assert.equal(await live.setCoachModelTier('local-35b'),true);
  assert.equal(live.getState().durableProject?.coachModelTier,'local-35b');
  assert.equal(await live.sendChatMessage('Wyjaśnij wynik.'),true);
  await until(() => live.getState().chatEntries.filter(entry => entry.sender==='COACH').length===2);
  assert.deepEqual(requests,[
    {authorization:undefined,model:'gpt-6.1-terra',reasoning_effort:'medium',format:'json_schema'},
    {authorization:undefined,model:'local/35b',reasoning_effort:undefined,format:'json_schema'},
  ]);
  const response = await fetch(baseUrl+'/api/observability/calls?session='+hash12(app.session.state.sessionId),
    {headers:{Authorization:'Bearer '+token}});
  assert.equal(response.status,200);
  const telemetry = await response.json();
  assert.equal(telemetry.calls.length,2);
  assert.ok(telemetry.calls.every((call:{billingMode:unknown; estimatedCostUsd:unknown}) =>
    call.billingMode === null && call.estimatedCostUsd === null));
});

test('plaintext HTTP stays restricted to explicitly configured numeric loopback endpoints', () => {
  for (const url of ['http://192.168.0.1:8000/v1/chat/completions','http://example.test/v1/chat/completions']) {
    assert.throws(() => httpTransport({url,key:'fixture',model:'local/35b',protocol:'chat-completions',
      allowLoopbackHttp:true}), {code:'CONFIG'});
  }
  assert.throws(() => httpTransport({url:'http://127.0.0.1:8000/v1/chat/completions',key:'',
    model:'local/35b'}), Fault);
});

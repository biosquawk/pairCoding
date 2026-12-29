import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { CoachTelemetry, coachMetrics, hash12, observeProvider, sessionSummaries } from '../../src/server/coach/CoachTelemetry';
import { ModelBudget } from '../../src/server/coach/ModelBudget';
import { localOtlpUrl } from '../../src/server/coach/CoachOtlpOutbox';
import { createPairCoachServer } from '../../src/server/http';

const scope = {sessionId:'session-raw',projectId:'project-raw',exerciseId:'/home/private/exercise',
  file:'/home/private/exercise/main.py',provider:'GEMINI',reason:'EDITOR',intent:'HINT'} as const;
const paid = {provider:'GEMINI',model:'gemini-2.5-flash',reason:'EDITOR'} as const;
const key = 'gemini-private-key', openai = 'openai-private-key', token = 'session-token-private';
const sensitive = [key,openai,token,scope.exerciseId,scope.sessionId,scope.projectId,'print(private_code)'];
async function tmp(run: (dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'coach-observe-'));
  try { await run(dir); } finally { await fs.rm(dir,{recursive:true,force:true}); }
}
async function waitFor(fn:()=>boolean) {
  const deadline=Date.now()+5000;
  while (!fn()) {
    assert.ok(Date.now()<deadline,'observability work did not settle');
    await delay(10);
  }
}
function complete(service:CoachTelemetry, overrides:Partial<NonNullable<Parameters<CoachTelemetry['begin']>[0]>> = {}) {
  const call=service.begin({...scope,...overrides})!;
  call.provider({model:'gemini-2.5-flash'});
  observeProvider(call,()=>{
    const usage=new ModelBudget().start(paid);
    usage.markStarted();
    usage.complete({inputTokens:100,cachedInputTokens:60,outputTokens:5,reasoningTokens:2});
  });
  const input=JSON.stringify({documents:[{content:'print(private_code)'}],request:sensitive});
  call.request(input,sensitive.join(' '),'{"type":"object"}');
  call.provider({authWaitMs:1,providerMs:3,observedModel:'gemini-2.5-flash',requestId:key,receipts:1,threadId:scope.file});
  call.decision('REPLY');
  call.finish('DELIVERED');
}
test('hashes and byte counts describe the exact input and priced warm turns', async () => tmp(async dir=>{
  const service=new CoachTelemetry(path.join(dir,'state'),{secrets:sensitive,
    pricing:JSON.stringify({'gemini-2.5-flash':{input:3,cachedInput:1,output:10}})});
  try {
    complete(service);
    const unrelated = service.begin({...scope,file:'/other.py',intent:'EDIT'})!;
    unrelated.finish('PROVIDER_ERROR');
    assert.equal(service.calls()[0].supersededByEditMs,null);
    const edit = service.begin({...scope,intent:'EDIT'})!;
    edit.finish('APPLIED');
    const [hint]=service.calls();
    assert.equal(hint.instructionHash12,hash12(sensitive.join(' ')));
    assert.equal(hint.schemaHash12,hash12('{"type":"object"}'));
    assert.equal(hint.payloadBytes?.totalInput,Buffer.byteLength(JSON.stringify({documents:[{content:'print(private_code)'}],request:sensitive})) +
      Buffer.byteLength(sensitive.join(' ')) + Buffer.byteLength('{"type":"object"}'));
    assert.equal(hint.providerRequestId,hash12(key));
    assert.equal(hint.threadHash12,hash12(scope.file));
    assert.ok(hint.supersededByEditMs!>=0 && hint.supersededByEditMs!<=30000);
    assert.equal(hint.estimatedCostUsd,230/1_000_000);
    assert.equal(hint.tokens.freshPlusOutput,45);
    assert.equal(sessionSummaries(service.calls())[0].wastedTokenRatio,1);
    const summary=sessionSummaries(service.calls())[0];
    assert.equal(summary.freshTokensPerAppliedAction,45);
    assert.equal(summary.unknownFresh,2);
  } finally { await service.close(); }
}));

test('restart reconciles orphan and respects both JSONL byte caps', async () => tmp(async dir=>{
  const state=path.join(dir,'state');
  let service=new CoachTelemetry(state,{segmentBytes:2350});
  try {
    for(let i=0;i<20;i++) complete(service);
    service.begin(scope);
    await service.close();
    service=new CoachTelemetry(state,{segmentBytes:2350});
    service.recover();
    assert.ok(service.calls().length<21);
    assert.equal(service.calls().at(-1)?.measurementStatus,'UNMEASURED');
    assert.equal(service.calls().at(-1)?.errorCode,'OBSERVABILITY_INTERRUPTED');
    assert.ok(service.begin(scope));
    assert.equal(service.calls().at(-1)!.ordinal,22);
    await service.close();
    for(const entry of ['calls.jsonl','calls.previous.jsonl'])
      assert.ok((await fs.stat(path.join(state,entry))).size<=2350);
  } finally { await service.close(); }
}));

test('HTTP 500 keeps the outbox bounded and replays traces after restart', async () => tmp(async dir=>{
  const state=path.join(dir,'state');
  const sent:any[]=[];
  let accepting=false;
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const part of req) chunks.push(part);
    const traces = req.url==='/v1/traces';
    if (traces) sent.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(accepting?200:500,{'Content-Type':'application/json'});
    res.end(accepting && traces?'{"partialSuccess":{"rejectedSpans":"1"}}':'{}');
  });
  server.listen(0,'127.0.0.1');
  let service:CoachTelemetry|undefined;
  try {
    await once(server,'listening');
    const addr=server.address();
    assert.ok(addr && typeof addr==='object');
    const options={endpoint:'http://127.0.0.1:'+addr.port,outboxBytes:2900};
    service=new CoachTelemetry(state,options);
    for(let i=0;i<14;i++) complete(service,{reason:'CHAT',intent:'CHAT'});
    await waitFor(()=>service!.health().export!.retry>0);
    assert.equal(service.health().export!.rejected,0);
    assert.ok((await fs.stat(path.join(state,'outbox.json'))).size<=2900);
    assert.ok(service.health().export!.dropped>0);
    const expected=service.health().exportQueued;
    await service.close();
    const outbox=path.join(state,'outbox.json');
    const oldTraceQueue=JSON.parse(await fs.readFile(outbox,'utf8')).rows;
    assert.equal(oldTraceQueue.length,expected);
    await fs.writeFile(outbox,JSON.stringify(oldTraceQueue)); // trace-only format from PR #1
    accepting=true;
    service=new CoachTelemetry(state,options);
    service.recover();
    await waitFor(()=>service!.health().export!.metrics.accepted===1);
    assert.equal(service.health().exportQueued,0);
    assert.equal(service.health().export!.partial,expected);
    assert.equal(sent.at(-1).resourceSpans[0].resource.attributes[0].value.stringValue,'paircoach');
    const span=sent.at(-1).resourceSpans[0].scopeSpans[0].spans[0];
    assert.match(span.traceId,/^[0-9a-f]{32}$/);
    assert.match(span.spanId,/^[0-9a-f]{16}$/);
    for(const secret of sensitive) assert.ok(!JSON.stringify(sent).includes(secret));
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(state,'outbox.json'),'utf8')),
      {rows:[],metricsPending:false});
  } finally {
    await service?.close();
    await new Promise<void>(resolve=>{server.close(()=>resolve()); server.closeAllConnections();});
  }
}));

test('observability routes require the server bearer and expose sanitized retained rows', async () => tmp(async dir=>{
  const state=path.join(dir,'observations');
  const telemetry=new CoachTelemetry(state,{secrets:sensitive});
  try {
    const row=telemetry.begin(scope)!;
    row.provider({model:key,observedModel:openai,requestId:token,threadId:scope.exerciseId});
    row.request(JSON.stringify({documents:[{content:'print(private_code)'}]}),sensitive.join(' '));
    row.finish('PROVIDER_ERROR',sensitive.join(' '));
  } finally { await telemetry.close(); }
  const workspace=path.join(dir,'workspace');
  await fs.mkdir(workspace);
  const server=createPairCoachServer({rootPath:workspace,dataDir:path.join(workspace,'.paircoach'),
    enableCoach:false,enableExecution:false,port:0,token,observabilityDirectory:state,devBootstrap:false});
  try {
    const base='http://127.0.0.1:'+await server.listen();
    const headers={Authorization:'Bearer '+token};
    for (const route of ['/metrics','/api/observability/sessions','/api/observability/calls?session='+hash12(scope.sessionId)]) {
      assert.equal((await fetch(base+route)).status,401);
      const res=await fetch(base+route,{headers});
      assert.equal(res.status,200);
      const body=await res.text();
      for(const secret of sensitive) assert.ok(!body.includes(secret));
      if(route==='/metrics') assert.match(body,/paircoach_coach_calls_retained/);
      if(route.includes('/calls?')) {
        const {calls}=JSON.parse(body);
        assert.equal(calls[0].outcome,'PROVIDER_ERROR');
        assert.match(calls[0].traceId,/^[a-f0-9]{32}$/);
        assert.equal(calls[0].requestedModel,null);
        assert.equal(calls[0].errorCode,null);
      }
    }
    assert.equal((await fetch(base+'/api/observability/calls?session='+scope.sessionId,{headers})).status,400);
    assert.equal((await fetch(base+'/metrics',{headers,method:'POST'})).status,405);
    for (const secret of sensitive) assert.ok(!(await fs.readFile(path.join(state,'calls.jsonl'),'utf8')).includes(secret));
  } finally { await server.close(); }
}));

test('collector URL permits only loopback and disallows redirectable URL inputs',()=>{
  for (const url of ['https://example.com','http://localhost:4318','http://127.0.0.1:4318/v1/traces',
    'http://user@127.0.0.1','http://127.0.0.1/?key=secret']) assert.equal(localOtlpUrl(url),undefined);
  assert.equal(localOtlpUrl('http://127.0.0.1:4318')?.href,'http://127.0.0.1:4318/v1/traces');
});

test('outbox read failure cannot disable local history', async () => tmp(async dir=>{
  const state=path.join(dir,'state');
  await fs.mkdir(state,{mode:0o700});
  await fs.writeFile(path.join(state,'outbox.json'),'broken');
  const service=new CoachTelemetry(state,{endpoint:'http://127.0.0.1:1'});
  try {
    service.recover();
    complete(service);
    assert.equal(service.calls().length,1);
    assert.equal(service.health().exportError,true);
    assert.equal(service.health().storageError,false);
  } finally { await service.close(); }
}));


test('supersession is scoped to the same session and exercise and inclusive at 30 seconds', async t => tmp(async dir=>{
  t.mock.timers.enable({apis:['Date'],now:100_000});
  const telemetry=new CoachTelemetry(path.join(dir,'state'));
  try {
    complete(telemetry);
    t.mock.timers.tick(30_000);
    const unrelatedSession=telemetry.begin({...scope,sessionId:'other-session',intent:'EDIT'})!;
    unrelatedSession.finish('APPLIED');
    const unrelatedExercise=telemetry.begin({...scope,exerciseId:'other-exercise',intent:'EDIT'})!;
    unrelatedExercise.finish('APPLIED');
    assert.equal(telemetry.calls()[0].supersededByEditMs,null);
    const same=telemetry.begin({...scope,intent:'EDIT'})!;
    same.finish('APPLIED');
    assert.equal(telemetry.calls()[0].supersededByEditMs,30_000);
    complete(telemetry);
    t.mock.timers.tick(30_001);
    const late=telemetry.begin({...scope,intent:'EDIT'})!;
    late.finish('APPLIED');
    assert.equal(telemetry.calls().at(-2)!.supersededByEditMs,null);
  } finally { await telemetry.close(); }
}));

test('close flushes an editor hint before its due time and pushes the same gauges as /metrics', async () => tmp(async dir=>{
  const received: {path:string|undefined; authorization:string|undefined; payload:any}[] = [];
  const server = createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const chunk of req) chunks.push(chunk);
    received.push({path:req.url,authorization:req.headers.authorization,payload:JSON.parse(Buffer.concat(chunks).toString())});
    res.end('{}');
  });
  const state = path.join(dir,'state');
  server.listen(0,'127.0.0.1');
  let service: CoachTelemetry | undefined;
  try {
    await once(server,'listening');
    const address=server.address();
    assert.ok(address && typeof address==='object');
    service=new CoachTelemetry(state,{endpoint:'http://127.0.0.1:'+address.port,secrets:sensitive});
    complete(service);
    const awaitingHint=service.calls()[0];
    assert.equal(awaitingHint.intent,'HINT');
    assert.equal(awaitingHint.supersededByEditMs,null);
    assert.equal(received.length,0);
    await service.close();
    assert.deepEqual(received.map(item=>item.path),['/v1/traces','/v1/metrics']);
    assert.equal(received[1].authorization,undefined);
    assert.ok(Date.now()-Date.parse(awaitingHint.startedAt)<30_000);
    const [resource] = received[1].payload.resourceMetrics;
    assert.deepEqual(resource.resource.attributes,[{key:'service.name',value:{stringValue:'paircoach'}}]);
    const samples = resource.scopeMetrics[0].metrics.flatMap((metric:any)=>metric.gauge.dataPoints.map((point:any)=>{
      assert.match(point.timeUnixNano,/^[0-9]+$/);
      const labels=point.attributes.map(({key,value}:any)=>key+'='+JSON.stringify(value.stringValue));
      return metric.name.replace('paircoach.coach.','paircoach_coach_')+
        (labels.length ? '{'+labels.join(',')+'}' : '')+' '+point.asDouble;
    }));
    assert.deepEqual(samples,coachMetrics(service.calls(),service.health()).trim().split('\n').filter(line=>!line.startsWith('#')));
    for (const secret of sensitive) assert.ok(!JSON.stringify(received).includes(secret));
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(state,'outbox.json'),'utf8')),
      {rows:[],metricsPending:false});
  } finally {
    await service?.close();
    await new Promise<void>(resolve=>{server.close(()=>resolve()); server.closeAllConnections();});
  }
}));

test('a transient metrics failure survives close and restart without resending acknowledged traces',async()=>tmp(async dir=>{
  let traces=0, metrics=0, healthy=false;
  const server=createServer(async(req,res)=>{
    for await (const _ of req) { /* Consume the bounded request before replying. */ }
    if (req.url==='/v1/traces') { traces++; res.end('{}'); return; }
    metrics++;
    res.statusCode=healthy ? 200 : 503;
    res.end(healthy ? '{"partialSuccess":{"rejectedDataPoints":"1"}}' : '{}');
  });
  const state=path.join(dir,'state');
  server.listen(0,'127.0.0.1');
  let service:CoachTelemetry|undefined;
  try {
    await once(server,'listening');
    const address=server.address();
    assert.ok(address && typeof address==='object');
    const options={endpoint:'http://127.0.0.1:'+address.port};
    service=new CoachTelemetry(state,options);
    complete(service,{reason:'CHAT',intent:'CHAT'});
    await waitFor(()=>service!.health().export!.metrics.retry>0);
    await service.close();
    assert.equal(traces,1);
    assert.equal(metrics,2);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(state,'outbox.json'),'utf8')),
      {rows:[],metricsPending:true});
    healthy=true;
    service=new CoachTelemetry(state,options);
    service.recover();
    await waitFor(()=>service!.health().export!.metrics.partial===1);
    assert.equal(traces,1);
    assert.equal(metrics,3);
  } finally {
    await service?.close();
    await new Promise<void>(resolve=>{server.close(()=>resolve()); server.closeAllConnections();});
  }
}));

function measure(service: CoachTelemetry, options: {
  model?: string; observed?: string; cached?: number; reason?: 'REPORT'|'REPORT_RETRY'|'CHAT';
  provider?: 'CODEX'|'GEMINI'; sessionId?: string;
} = {}) {
  const {model=paid.model,observed,cached=60,reason='CHAT',provider='GEMINI',sessionId=scope.sessionId}=options;
  const call=service.begin({...scope,provider,sessionId,reason,intent:reason==='CHAT'?'CHAT':'REPORT'})!;
  call.provider({model,observedModel:observed});
  observeProvider(call,()=>{
    new ModelBudget().start({provider,model,reason}).complete({inputTokens:100,cachedInputTokens:cached,outputTokens:5});
  });
  call.finish('DELIVERED');
}
test('pricing prefers a known observed version after Gemini prefix removal, then falls back to requested model',async()=>tmp(async dir=>{
  const service=new CoachTelemetry(path.join(dir,'state'),{pricing:JSON.stringify({
    'gemini-2.5-flash':{input:3,cachedInput:1,output:10},
    'gemini-2.5-flash-priced':{input:5,cachedInput:2,output:20}
  })});
  try {
    measure(service,{observed:'models/gemini-2.5-flash-priced'});
    measure(service,{observed:'models/gemini-2.5-flash-unpriced'});
    measure(service,{model:'gemini-unpriced',observed:'models/gemini-unpriced-version'});
    const rows=service.calls();
    assert.deepEqual(rows.map(row=>row.observedModel),['gemini-2.5-flash-priced','gemini-2.5-flash-unpriced','gemini-unpriced-version']);
    assert.deepEqual(rows.map(row=>row.estimatedCostUsd),[420/1_000_000,230/1_000_000,null]);
  } finally { await service.close(); }
}));

test('text input records byte lengths and does not disable subsequent telemetry writes',async()=>tmp(async dir=>{
  const service=new CoachTelemetry(path.join(dir,'state'));
  try {
    const call=service.begin(scope)!;
    call.request('Pokaż wątek 🙂','Instrukcje','{}');
    call.finish('DELIVERED');
    complete(service);
    assert.equal(service.health().storageError,false);
    assert.equal(service.calls().length,2);
    assert.deepEqual(service.calls()[0].payloadBytes,{
      instructions:Buffer.byteLength('Instrukcje'),schema:2,documents:0,activeFileLines:0,diffs:0,
      memoryAndSprint:0,runFacts:0,chatAndRequest:0,totalInput:Buffer.byteLength('Pokaż wątek 🙂Instrukcje{}')
    });
    assert.equal(service.calls()[0].schemaHash12,hash12('{}'));
  } finally { await service.close(); }
}));

test('warm stateless cache matches provider and requested model within ten minutes and excludes reports',async t=>tmp(async dir=>{
  t.mock.timers.enable({apis:['Date'],now:100_000});
  const service=new CoachTelemetry(path.join(dir,'state'));
  try {
    measure(service,{reason:'REPORT',cached:90});
    measure(service,{reason:'REPORT_RETRY',cached:95});
    measure(service,{cached:5});
    assert.equal(sessionSummaries(service.calls())[0].warmCacheHitRatio,null);
    t.mock.timers.tick(600_000);
    measure(service,{observed:'gemini-new-version',cached:60}); // matched at the inclusive boundary
    measure(service,{model:'gemini-unrelated',cached:99});
    measure(service,{provider:'CODEX',cached:95});
    measure(service,{sessionId:'different-session',cached:95});
    measure(service,{reason:'REPORT',cached:90});
    t.mock.timers.tick(600_001);
    measure(service,{cached:2}); // the last matching non-report is stale
    const [summary]=sessionSummaries(service.calls());
    assert.equal(summary.sessionHash12,hash12(scope.sessionId));
    assert.equal(summary.warmCacheHitRatio,0.6);
  } finally { await service.close(); }
}));

test('close bounds the forced OTLP attempt and keeps an unacknowledged trace on disk',async()=>tmp(async dir=>{
  let traces=0;
  const server=createServer(req=>{
    traces++;
    req.resume(); // receiver reads the trace but never acknowledges it
  });
  const state=path.join(dir,'state');
  server.listen(0,'127.0.0.1');
  let service:CoachTelemetry|undefined;
  try {
    await once(server,'listening');
    const address=server.address();
    assert.ok(address && typeof address==='object');
    service=new CoachTelemetry(state,{endpoint:'http://127.0.0.1:'+address.port});
    complete(service);
    const started=performance.now();
    await service.close();
    assert.ok(performance.now()-started<3500);
    assert.equal(traces,1);
    const saved=JSON.parse(await fs.readFile(path.join(state,'outbox.json'),'utf8'));
    assert.equal(saved.rows.length,1);
    assert.equal(saved.metricsPending,false);
  } finally {
    await service?.close();
    await new Promise<void>(resolve=>{server.close(()=>resolve()); server.closeAllConnections();});
  }
}));

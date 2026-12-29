import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CoachTelemetry, hash12, observeProvider } from '../src/server/coach/CoachTelemetry';
import { ModelBudget } from '../src/server/coach/ModelBudget';
import type { CoachCall, CoachOutcome } from '../src/shared/coach-observability';

const stamp = process.argv[2];
assert.ok(stamp && process.env.RUN_TMP && process.env.PAIRCOACH_OBS_TEST_PROJECT?.startsWith('paircoach-obs-smoke-'));
const status = await readFile(stamp,'utf8');
const ports = Object.fromEntries([...status.matchAll(/^(grafana|tempo|prometheus|collector) (http:\/\/127\.0\.0\.1:[1-9][0-9]*)$/gm)].map(([,key,value])=>[key,value]));
assert.equal(Object.keys(ports).length,4);
const session = hash12('synthetic-observability-session');
const exercise = hash12('synthetic-exercise');
const telemetry = new CoachTelemetry(path.join(process.env.RUN_TMP,process.env.PAIRCOACH_OBS_TEST_PROJECT!,'synthetic-coach'),{
  endpoint:ports.collector,pricing:JSON.stringify({'gemini-2.5-flash':{input:2,cachedInput:1,output:4}})
});
const budget=new ModelBudget();
const now=Math.floor(Date.now()/1000);
function add(query: Partial<Parameters<CoachTelemetry['begin']>[0]> & {outcome:CoachOutcome; cached?:number; input?:number; output?:number; warm?:boolean}) {
  const {outcome,cached,input=100,output=20,warm=false,...scope}=query;
  const call=telemetry.begin({sessionId:'synthetic-observability-session',projectId:'synthetic-project',exerciseId:'synthetic-exercise',
    file:'Example.java',provider:'CODEX',reason:'CHAT',intent:'CHAT',...scope})!;
  const provider=scope.provider==='GEMINI'?'GEMINI':'CODEX';
  const model=provider==='GEMINI'?'gemini-2.5-flash':'gpt-6-luna';
  call.provider({model,observedModel:model,billingMode:provider==='GEMINI'?'payg_api':'subscription',
    mode:provider==='GEMINI'?'stateless':warm?'resume':'fresh',index:warm?2:1,reset:warm?'RESUME_OK':'INITIAL',
    authWaitMs:1,providerMs:3,receipts:1});
  call.request('{"documents":[{"content":"synthetic"}],"request":{"text":"sample"}}','synthetic instruction','{}');
  call.decision(outcome==='APPLIED'?'EDIT':'REPLY');
  observeProvider(call,()=>{
    const usage=budget.start({provider,model,reason:scope.reason??'CHAT'});
    usage.markStarted();
    if (cached!==undefined) usage.complete({inputTokens:input,cachedInputTokens:cached,outputTokens:output,reasoningTokens:2});
    else usage.abort();
  });
  call.finish(outcome,outcome==='VALIDATION_REJECTED'?'COACH_RESPONSE_REJECTED':undefined);
}

try {
  add({outcome:'DELIVERED',cached:0});
  await delay(10);
  add({reason:'EDITOR',intent:'HINT',outcome:'DELIVERED',cached:80,output:10,warm:true});
  await delay(10);
  add({reason:'EDITOR',intent:'EDIT',outcome:'APPLIED',cached:80,warm:true});
  await delay(10);
  add({provider:'GEMINI',outcome:'VALIDATION_REJECTED',cached:10,input:50,output:5});
  add({sessionId:'other-session',outcome:'ABORTED'});
  add({sessionId:'other-session',outcome:'DELIVERED',cached:55});
} finally { await telemetry.close(); }
assert.equal(telemetry.health().export?.accepted,6);
assert.ok((telemetry.health().export?.metrics.accepted ?? 0)>=1);
const superseded = telemetry.calls()[1].supersededByEditMs;
assert.ok(superseded !== null && superseded >= 0);

async function json(url: string, init?:RequestInit) {
  const response=await fetch(url,{signal:AbortSignal.timeout(3000),...init});
  const body=await response.text();
  assert.equal(response.status,200,body.slice(0,240));
  return JSON.parse(body);
}
async function wait<T>(query:()=>Promise<T>,predicate:(result:T)=>boolean):Promise<T> {
  const deadline=Date.now()+45_000;
  let data: T;
  do {
    data=await query();
    if (predicate(data)) return data;
    await delay(300);
  } while (Date.now()<deadline);
  throw Error('Observability data did not become visible before timeout: '+JSON.stringify(data).slice(0,2000));
}
const {dashboard}=await json(ports.grafana+'/api/dashboards/uid/paircoach-dashboard');
assert.equal(dashboard.panels.length,8);
const explorePage = await fetch(ports.grafana+'/explore',{redirect:'manual',signal:AbortSignal.timeout(3000)});
await explorePage.body?.cancel();
assert.equal(explorePage.status,200);
for (const uid of ['paircoach-tempo','paircoach-prometheus']) {
  assert.equal((await json(ports.grafana+'/api/datasources/uid/'+uid)).uid,uid);
  assert.equal((await json(ports.grafana+'/api/datasources/uid/'+uid+'/health')).status,'OK');
}
const totalQuery='paircoach_coach_calls_retained{provider="GEMINI",outcome="VALIDATION_REJECTED"}';
const metric=await wait(()=>json(ports.prometheus+'/api/v1/query?query='+encodeURIComponent(totalQuery)),result=>result.data.result.length===1);
assert.equal(metric.data.result[0].value[1],'1');
const queryFor=(query:string)=>query.replaceAll('${session:regex}',session).replaceAll('${exercise:regex}',exercise).replaceAll('${provider:regex}','CODEX|GEMINI');
function tempoUrl(route:string,query:string) {
  return ports.tempo+route+'?'+new URLSearchParams({q:query,start:String(now-60),end:String(Math.floor(Date.now()/1000)+1),limit:'500',spss:'1'});
}
const table = dashboard.panels.find((panel:any)=>panel.type==='table');
const traces = await wait(
  ()=>json(tempoUrl('/api/search',queryFor(table.targets[0].query))),
  result=>result.traces?.length===4
);
for (const trace of traces.traces) {
  assert.match(trace.traceID,/^[a-f0-9]{1,32}$/);
  const info=await json(ports.tempo+'/api/traces/'+trace.traceID.padStart(32,'0'));
  assert.ok(JSON.stringify(info).includes(session));
}
const tagValues=await json(ports.tempo+'/api/v2/search/tag/span.paircoach.sessionHash12/values?start='+(now-60)+'&end='+(now+10));
assert.ok(tagValues.tagValues.some((tag:any)=>tag.value===session));
for (const id of [5,6,7]) {
  const query=dashboard.panels.find((panel:any)=>panel.id===id).targets[0].query;
  assert.equal((await json(tempoUrl('/api/search',queryFor(query)))).traces.length,4);
}
const expected=[165/405,0.8,235/3];
async function assertMetric(query: string, value: number) {
  const match = (result: {series?: Array<{value?: number}>}) => {
    if (!result.series?.length) return value === 0;
    return result.series.length === 1 && Math.abs(Number(result.series[0].value ?? 0)-value)<0.000001;
  };
  await wait(()=>json(tempoUrl('/api/metrics/query',queryFor(query))),match).catch(async error=>{
    const rows = await Promise.all(traces.traces.map((trace:any)=>json(ports.tempo+'/api/traces/'+trace.traceID.padStart(32,'0'))));
    for (const row of rows) {
      const attributes = row.batches?.flatMap((batch:any)=>batch.scopeSpans?.flatMap((scope:any)=>scope.spans.flatMap((span:any)=>span.attributes)));
      console.log('Missing metric trace', JSON.stringify(attributes?.filter((item:any)=>/budget|estimated/.test(item.key))));
    }
    throw Error('Tempo KPI failed for '+query+': '+error.message);
  });
}
for (const [index,value] of expected.entries()) await assertMetric(dashboard.panels[index].targets[0].query,value);
const cost = dashboard.panels.find((panel:any)=>panel.id===4);
for (const [i,value] of [0.00011,telemetry.calls().filter((row:CoachCall)=>row.sessionHash12===session).reduce((n,row)=>n+(row.estimatedCredits??0),0),4,0].entries()) {
  await assertMetric(cost.targets[i].query,value);
}
console.log('PASS HTTP: Grafana dashboard and datasources; Prometheus OTLP; Tempo trace search, lookup, variables and all panel queries');

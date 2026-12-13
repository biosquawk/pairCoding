/** In-memory stream contract only. This never starts a provider or an editor session. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { JsonRpcTransport, RpcRemoteError, type RpcTransportOptions } from '../../src/server/language/JsonRpcTransport';

function frame(message: object) {
  const body = JSON.stringify({jsonrpc:'2.0',...message});
  return Buffer.from('Content-Type: application/json\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
}
function fixture(t: TestContext, options: Partial<RpcTransportOptions> = {}) {
  const input = new PassThrough(), output = new PassThrough();
  const sent: {id?:string; method?:string; params?:unknown; result?:unknown; error?:{code:number}}[] = [];
  output.on('data', data => {
    const [header, body] = data.toString().split('\r\n\r\n');
    assert.equal(header,'Content-Length: ' + Buffer.byteLength(body));
    sent.push(JSON.parse(body));
  });
  const rpc = new JsonRpcTransport(input,output,{connectionId:'test',...options});
  t.after(() => {rpc.close(); input.destroy(); output.destroy();});
  return {input, sent, rpc};
}

test('out-of-order responses, split UTF-8 bytes and multiple frames respect correlation and unsubscribe', async t => {
  const {input,sent,rpc}=fixture(t);
  const seen: unknown[]=[];
  const off=rpc.subscribe(event=>seen.push(event));
  const first=rpc.request('initialize',{}), second=rpc.request('textDocument/completion',{});
  await setImmediate();
  assert.deepEqual(sent.map(row=>row.id),['test:1','test:2']);
  const a=frame({id:'test:2',result:'żółć 😀'});
  const split=a.indexOf('😀')+1;
  input.write(a.subarray(0,split));
  assert.equal(rpc.pendingCount,2);
  input.write(Buffer.concat([a.subarray(split),frame({method:'note',params:7}),frame({id:'unknown',result:1}),frame({id:'test:1',result:null})]));
  assert.deepEqual(await Promise.all([first,second]),[null,'żółć 😀']);
  off();
  input.write(frame({method:'later'}));
  assert.deepEqual(seen,[{method:'note',params:7}]);
  assert.equal(rpc.pendingCount,0);
});

test('cancellation before or after send and a deadline release request slots without replay', async t => {
  const {input,sent,rpc}=fixture(t);
  const abort = new AbortController();
  const early=rpc.request('initialize',null,{signal:abort.signal});
  abort.abort();
  await assert.rejects(early,{name:'AbortError'});
  await assert.rejects(rpc.request('initialize',null,{signal:abort.signal}),/before send/);
  await assert.rejects(rpc.request('shutdown',null,{timeoutMs:0}),/deadline/);
  const late=new AbortController();
  const second=rpc.request('initialize',null,{signal:late.signal});
  await setImmediate();
  late.abort();
  await assert.rejects(second,{name:'AbortError'});
  input.write(frame({id:sent[0].id,result:'late'}));
  await assert.rejects(rpc.request('shutdown',null,{timeoutMs:10}),/deadline exceeded/);
  await setImmediate();
  assert.deepEqual(sent.map(row=>row.method),['initialize','$/cancelRequest','shutdown','$/cancelRequest']);
  assert.equal(rpc.pendingCount,0);
});

test('restricted requests and notifications never hand arbitrary changes to configuration', async t => {
  const calls:string[]=[];
  const {input,sent,rpc}=fixture(t,{configuration:method=>{calls.push(method);return [1];}});
  await assert.rejects(rpc.request('workspace/executeCommand',{command:'other',arguments:[]}),/Forbidden/);
  await assert.rejects(rpc.notify('unknown' as never,null),/Forbidden/);
  const introspect=rpc.request('workspace/executeCommand',{command:'java.project.getAll',arguments:[]});
  await setImmediate();
  input.write(frame({id:sent[0].id,error:{code:12,message:'no project'}}));
  await assert.rejects(introspect,(e:unknown)=>e instanceof RpcRemoteError && e.code===12);
  for (const method of ['workspace/configuration','workspace/applyEdit','window/workDoneProgress/create','other']) {
    input.write(frame({id:method,method}));
  }
  await setImmediate();
  assert.deepEqual(calls,['workspace/configuration']);
  assert.deepEqual(sent.find(r=>r.id==='workspace/configuration')?.result,[1]);
  assert.equal((sent.find(r=>r.id==='workspace/applyEdit')?.result as {applied:boolean}).applied,false);
  assert.equal(sent.find(r=>r.id==='window/workDoneProgress/create')?.result,null);
  assert.equal(sent.find(r=>r.id==='other')?.error?.code,-32601);
});

test('malformed streams fail once, reject outstanding work and keep observer errors separate', async t => {
  for (const invalid of ['Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}','Content-Length: 300000\r\n\r\n',
    'x'.repeat(8193), 'Unknown: x\r\n\r\n', 'Content-Length: 2\r\n\r\n!!',
    frame({method:'bad',result:1}),frame({id:null,method:'x'}),frame({jsonrpc:'1.0'})]) {
    const closed:Error[]=[];
    const {rpc,input}=fixture(t,{onClosed:()=>{throw Error('observer');}});
    rpc.subscribeClosed(()=>{throw Error('observer');});
    rpc.subscribeClosed(error=>closed.push(error));
    const pending=rpc.request('initialize',{});
    input.write(invalid);
    await assert.rejects(pending,(error:unknown)=>error===closed[0]);
    rpc.close();
    assert.equal(closed.length,1);
    assert.equal(rpc.pendingCount,0);
    assert.equal(rpc.closed,true);
    await assert.rejects(rpc.notify('exit',null),(error:unknown)=>error===closed[0]);
  }
});

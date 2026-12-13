/** Offline frame exchange. No language provider, socket or container is started. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setImmediate as drain } from 'node:timers/promises';
import { snapshotFixture } from './snapshot-fixture';
import { LanguageServerSession } from '../../src/server/language/LanguageServerSession';
import { LanguageAckLedger, type LanguageSaveCommit } from '../../src/server/language/LanguageAckLedger';
import { JsonRpcTransport } from '../../src/server/language/JsonRpcTransport';
import { type DiagnosticsResult, type OpenOrChange } from '../../src/shared/language-v2';
import { hash } from '../runtime-contract/fixtures';
import * as codec from '../../src/language/uriCodec';

function fixture(t: TestContext, phase:'completion'|'diagnostics'='completion', provider:'pylsp'|'jdt'='pylsp') {
  const { store, authority, lease, overlay } = snapshotFixture(t);
  lease.identity.provider=provider;
  const shadow=store.materialize(phase,authority);
  const document:OpenOrChange={...overlay, reason:'OPEN'};
  const { launchId, workspaceDirectory, bootDirectory, stateDirectory } = shadow;
  const input=new PassThrough(), output=new PassThrough();
  const rpc=new JsonRpcTransport(input,output,{connectionId:'test'});
  const notify=(message:object)=>{
    const text=JSON.stringify({jsonrpc:'2.0',...message});
    input.write('Content-Length: '+Buffer.byteLength(text)+'\r\n\r\n'+text);
  };
  const sent:string[]=[];
  const results:DiagnosticsResult[]=[];
  const state={
    encoding:'utf-16', sync:1 as unknown, hold:false, projects:['file:///workspace/'], retires:0,
    commit:null as LanguageSaveCommit|null, current:overlay.stamp,
  };
  output.on('data', data=>{
    const {id,method}=JSON.parse(data.toString().split('\r\n\r\n')[1]);
    sent.push(method);
    if (!id) return;
    if (method==='initialize') notify({id,result:{capabilities:{
      completionProvider:{},textDocumentSync:state.sync,positionEncoding:state.encoding,
    }}});
    else if (method==='workspace/executeCommand') notify({id,result:state.projects});
    else if (!state.hold) notify({id,result:[{label:'xray',insertText:'xray'}]});
  });
  const ackLedger:LanguageAckLedger=new LanguageAckLedger({
    readCurrent:()=>({stamp:state.current,content:document.content,documentMessageId:'open',
      projectRevision:state.commit?'rev2':'rev1',dependencyManifestSha256:hash}),
    readAnalysisSource:()=>session.readSource(document.stamp),readCommittedSave:()=>state.commit,
  },codec);
  const options = { shadow, codec, settings:{}, ackLedger,
    process:{
      intent:{ ...lease.identity, schemaVersion:1 as const, launchId, phase, workspaceDirectory,bootDirectory,stateDirectory,
        installationId:'fixture',engineId:'fake',name:'offline',labels:{},argv:[],createdUTC:new Date(0).toISOString() },
      async start(){return rpc;},
      async retire(){state.retires++; return {confirmed:true,removed:true,problem:null};},
    },
    assertCurrent: store.assertIntegrity.bind(store),
    onDiagnostics:(result:DiagnosticsResult)=>{results.push(result);},
  };
  const session:LanguageServerSession=new LanguageServerSession(options);
  t.after(async()=>{ await session.retire(); input.destroy();output.destroy(); });
  const request = (requestId:string) => ({requestId,stamp:state.current,position:{line:1,column:2},trigger:null});
  const uri=codec.toWorkspaceUri(document.stamp.path);
  return {session,store,authority,lease,document,sent,state,notify,results,request,uri,options,ackLedger,shadow};
}

test('the requested document must be open, current and bound to the exact completion source',async t=>{
  const {session,store,authority,lease,document,sent,state,request,options,shadow}=fixture(t);
  assert.throws(()=>new LanguageServerSession({...options,shadow:{...shadow,launchId:'different'}}), /identity/);
  await assert.rejects(session.complete(request('before')),/not sent/);
  await session.open(document);
  assert.deepEqual(sent.slice(0,4),['initialize','initialized','workspace/didChangeConfiguration','textDocument/didOpen']);
  assert.equal(session.state,'INDEXING');
  const result=await session.complete(request('one'));
  assert.equal(result.items[0].primary.text,'xray');
  assert.equal(session.state,'ON');
  await assert.rejects(session.complete(request('one')),/Duplicate/);
  await assert.rejects(session.complete(request('cancelled'),AbortSignal.abort()),/Cancelled/);
  state.hold=true;
  const outstanding=session.complete(request('held'));
  await drain();
  session.cancel('held');
  await assert.rejects(outstanding);
  const content='x=42';
  state.current={...document.stamp,contentSha256:codec.contentSha256(content),localModelVersion:2};
  lease.overlays=[{stamp:state.current,content}];
  lease.leaseId='next';
  const next=store.refreshCompletion(shadow,authority);
  session.replaceCompletionShadow(next);
  await session.change({stamp:state.current,content,reason:'TYPING'});
  assert.equal(session.readSource(document.stamp),null);
  const updated=session.readSource(state.current)?.provenance;
  assert.ok(updated?.kind==='VERSIONED_PUSH');
  assert.equal(updated.lspVersion,2);
  await session.close(state.current);
  assert.equal(sent.at(-1),'textDocument/didClose');
  assert.equal(session.readSource(state.current),null);
});

test('save advances the presentation version without resending the document',async t=>{
  const {session,document,sent,state,request,ackLedger}=fixture(t);
  await session.open(document);
  ackLedger.observeDocument('peer','open',document);
  const input={peerId:'peer',transactionMessageId:'save',languageDocumentMessageId:'open',path:document.stamp.path,
    baseVersion:1,controlEpoch:0,content:document.content};
  const handle=ackLedger.beginSave(input);
  assert.ok(handle);
  state.current={...document.stamp,baseDocumentVersion:2,documentVersion:2};
  state.commit={request:input,saveReceiptId:'receipt',replyTo:'save',status:'OK',documentVersion:2,workspaceVersion:2,
    committedContent:document.content,beforeProjectRevision:'rev1',afterProjectRevision:'rev2'};
  const proof=ackLedger.commitSave(handle,'receipt');
  assert.ok(proof);
  assert.throws(()=>session.acknowledgePresentation(structuredClone(proof),ackLedger),/Unverified/);
  session.acknowledgePresentation(proof,ackLedger);
  session.acknowledgePresentation(proof,ackLedger);
  assert.deepEqual((await session.complete(request('new'))).stamp,state.current);
  assert.equal(sent.includes('textDocument/didChange'),false);
  assert.deepEqual(session.readSource(document.stamp)?.sourceStamp,document.stamp);
});

test('early diagnostics are held until exact project import and preserve the original source',async t=>{
  const {session,notify,results,document,uri,shadow}=fixture(t,'diagnostics','jdt');
  await session.open(document);
  await assert.rejects(session.change(document), /Immutable/);
  await assert.rejects(session.close(document.stamp), /Immutable/);
  assert.throws(()=>session.replaceCompletionShadow(shadow),/immutable/);
  const method='textDocument/publishDiagnostics';
  notify({method,params:{uri,version:2,diagnostics:[]}});
  notify({method,params:{uri:'invalid',version:1,diagnostics:[]}});
  notify({method,params:{uri,version:1,diagnostics:[]}});
  assert.equal(results.length,0);
  notify({method:'language/status',params:{type:'Started'}});
  await drain();
  assert.equal(results.length,1);
  assert.deepEqual(results[0].sourceStamp,document.stamp);
  assert.ok(results[0].provenance.kind==='IMMUTABLE_GENERATION');
  assert.equal(results[0].provenance.lspVersion,1);
  notify({method,params:{uri,diagnostics:[]}});
  assert.equal(results.length,2);
  notify({method,params:{uri,diagnostics:[{message:'non-project file'}]}});
  assert.equal(session.state,'FAILED');
});

test('invalid initialization, stale source and incorrect project cannot claim readiness',async t=>{
  const f=fixture(t);
  f.state.encoding='utf-8';
  await assert.rejects(f.session.start(),/UTF16/);
  assert.equal(f.session.state,'FAILED');
  const g=fixture(t,'completion','jdt');
  assert.throws(()=>g.session.open({...g.document,content:'changed'}),/hash/);
  assert.throws(()=>g.session.open({...g.document,stamp:{...g.document.stamp,localModelVersion:2}}),/overlay/);
  await g.session.open(g.document);
  g.state.projects=['file:///foreign'];
  g.notify({method:'language/status',params:{type:'Started'}});
  await drain();
  assert.equal(g.session.state,'FAILED');
  assert.equal(g.state.retires,1);
});

test('unsupported synchronization fails before documents open and reported startup failures are terminal',async t=>{
  const f=fixture(t);
  f.state.sync={openClose:false,change:1};
  await assert.rejects(f.session.start(),/lacks/);
  assert.equal(f.sent.includes('textDocument/didOpen'),false);
  const g=fixture(t);
  g.state.sync={openClose:true,change:2};
  await g.session.open(g.document);
  g.notify({method:'window/logMessage',params:{message:'Only syntax errors reported'}});
  assert.equal(g.session.state,'FAILED');
  const h=fixture(t);
  await h.session.start();
  h.notify({method:'language/status',params:{type:'Error'}});
  assert.equal(h.session.state,'FAILED');
});

test('cancellation before dispatch and caller abort after dispatch both drain without an answer',async t=>{
  const f=fixture(t);
  await f.session.open(f.document);
  const queued=f.session.complete(f.request('queued'));
  f.session.cancel('queued');
  await assert.rejects(queued,/Cancelled/);
  assert.equal(f.sent.includes('textDocument/completion'),false);
  f.state.hold=true;
  const controller=new AbortController();
  const later=f.session.complete({...f.request('sent'),trigger:'.'},controller.signal);
  await drain();
  controller.abort();
  await assert.rejects(later);
  assert.equal(f.sent.filter(m=>m==='textDocument/completion').length,1);
  await assert.rejects(f.session.open(f.document),/lifecycle/);
});

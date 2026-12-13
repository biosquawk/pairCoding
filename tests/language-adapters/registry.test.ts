import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { diagnostics, hash, profile, stamp } from '../runtime-contract/fixtures';
import { LanguageFeatureRegistry, snapshotLanguageFeaturePolicy,
  type RegistryCallbacks, type RegistrySession, type RegistrySnapshot } from '../../src/server/language/LanguageFeatureRegistry';
import { LanguageAckLedger, type LanguageSaveCommit } from '../../src/server/language/LanguageAckLedger';
import { LANGUAGE_LIMITS, type OpenOrChange } from '../../src/shared/language-v2';
import type { ImmutableDiagnosticGeneration, LanguageEvent, LanguageProjectScope } from '../../src/server/language/ports';
import * as codec from '../../src/language/uriCodec';

const scope: LanguageProjectScope = {
  projectId:'p1', sessionId:'s1', profile:profile(), configurationGeneration:'cfg1', providerGeneration:'provider1',
  shadowGeneration:'shadow1', connectionGeneration:'c1', shadowDirectory:'test-only',
};
const pending = (content='original'): OpenOrChange => ({
  content, reason:'TYPING', stamp: { ...stamp(), contentSha256:codec.contentSha256(content) },
});
const request = (doc: OpenOrChange) => ({requestId:'q', stamp:doc.stamp, position:{line:1,column:1}, trigger:null});

function fixture(languageFeatures={completion:true,diagnostics:true}) {
  const document = pending();
  const callbacks = new Map<string,RegistryCallbacks>();
  const timers = new Map<number,()=>void>();
  const actions:string[] = [];
  const events:LanguageEvent[] = [];
  const state = {
    snapshot:{ revision:'v1',documents:[document] } as RegistrySnapshot,
    stop:true, refresh:true, replayCapture:false, commit:null as LanguageSaveCommit|null,
  };
  const ackLedger: LanguageAckLedger = new LanguageAckLedger({
    readCurrent: () => ({documentMessageId:'open',stamp:state.snapshot.documents[0].stamp, content:document.content,
      projectRevision:state.snapshot.revision,dependencyManifestSha256:hash}),
    readAnalysisSource: () => registry.readSentAnalysisSource(document.stamp),
    readCommittedSave: () => state.commit,
  }, codec);
  const source = {sourceStamp:document.stamp, provenance:diagnostics().provenance};
  const generation:ImmutableDiagnosticGeneration = {launchId:'launch1',inputManifestSha256:hash,
    wholeProjectManifestPath:'test-only/manifest',immutableShadowDirectory:'test-only',sources:[source],
    policy:'IMMUTABLE_WHOLE_PROJECT', maxAnalysisMs:30000,retirementDeadlineMs:10000};
  const registry:LanguageFeatureRegistry = new LanguageFeatureRegistry({
    languageFeatures,ackLedger,
    authority: { capture:()=>state.snapshot, isCurrent:(_,snapshot)=>snapshot.revision===state.snapshot.revision },
    clock: { set(ms,fn){timers.set(ms,fn);return ms;}, clear(handle){timers.delete(Number(handle));} },
    factory:{
      async withCaptureLease(_, __, action) { action(); if (state.replayCapture) action(); },
      refreshCompletion(){actions.push('refresh');return state.refresh;},
      acknowledge(){actions.push('acknowledge');},
      create(_,phase,snapshot,hooks,requested){
        callbacks.set(phase,hooks);
        const session:RegistrySession = {
          launchId:phase==='completion'?'completion1':'launch1',
          async start(){actions.push(phase+' start'); hooks.onState('ON',null);},
          async open(doc){actions.push(phase+' open '+doc.content);},
          async change(doc){actions.push('change '+doc.content);},
          async close(){actions.push('close');},
          async complete(input){return {requestId:input.requestId,stamp:input.stamp,items:[],isIncomplete:false};},
          cancel(id){actions.push('cancel '+id);},
          cancelCompletions(){actions.push('cancelAll');},
          invalidate(){actions.push(phase+' invalid');},
          async retire(){actions.push(phase+' retire');return {confirmed:state.stop,removed:state.stop,problem:null};},
        };
        return { session, generation:phase==='diagnostics'? requested??{...generation,sources:snapshot.documents.map(d=>({...source,sourceStamp:d.stamp}))}:null };
      },
    },
  });
  const start = async () => {
    const view=await registry.startProject(scope);
    registry.subscribe(scope,event=>events.push(event));
    await settle();
    return view;
  };
  const fire = async (ms:number) => {
    const action=timers.get(ms);
    assert.ok(action);
    timers.delete(ms);
    action();
    await settle();
  };
  const result={...diagnostics(), ...source,presentationStamp:document.stamp};
  return { registry, start, fire, state, actions, events, callbacks, timers, document, generation, source, result, ackLedger };
}

test('disabled features do not create a session or schedule background work', async()=>{
  const flags={completion:false,diagnostics:false};
  const f=fixture(flags);
  flags.completion=true;
  assert.equal((await f.start()).state,'OFF');
  assert.equal((await f.registry.startProject(scope)).state,'OFF');
  await f.registry.open(f.document);
  await assert.rejects(f.registry.complete(request(f.document)),/disabled/);
  await assert.rejects(f.registry.startDiagnostics(scope,f.generation),/disabled/);
  assert.throws(()=>f.registry.cancel({stamp:{...stamp(),sessionId:'other'},requestId:'q'}),/scope/);
  assert.deepEqual(f.actions,[]);
  assert.equal(f.timers.size,0);
  assert.ok((await f.registry.disposeProject(scope)).confirmed);
  assert.throws(()=>f.registry.subscribe(scope,()=>{}), /Obsolete/);
  assert.throws(()=>snapshotLanguageFeaturePolicy({...flags,diagnostics:undefined!}),/Invalid/);
});

test('refresh cancels old work, updates a changed document once and closes replaced lifetimes first',async()=>{
  const f=fixture({completion:true,diagnostics:false});
  await f.start();
  assert.equal((await f.registry.complete(request(f.document))).requestId,'q');
  f.registry.cancel({stamp:f.document.stamp,requestId:'q'});
  const late=f.registry.complete(request(f.document));
  const next=pending('second');
  f.state.snapshot={revision:'v2',documents:[next]};
  await f.registry.change(next);
  await assert.rejects(late,/Late/);
  await settle();
  assert.deepEqual(f.actions.slice(-4),['cancel q','cancelAll','refresh','change second']);
  const reopened = {...next,stamp:{...next.stamp,modelLifetime:'another'}};
  f.state.snapshot={revision:'v3',documents:[reopened]};
  await f.registry.open(reopened);
  await settle();
  assert.deepEqual(f.actions.slice(-3),['refresh','close','completion open second']);
  f.state.snapshot={revision:'v4',documents:[]};
  await f.registry.close(reopened.stamp);
  await settle();
  assert.equal(f.actions.at(-1),'close');
  await assert.rejects(f.registry.complete(request(reopened)),/not in captured/);
  await f.registry.disposeProject(scope);
});

test('only issued immutable results can be associated with an acknowledged save',async()=>{
  const f=fixture();
  await f.start();
  await f.fire(LANGUAGE_LIMITS.diagnosticCoalesceMs);
  const hooks=f.callbacks.get('diagnostics')!;
  const {stamp:original,content}=f.document;
  hooks.onSourceSent({...original,path:'other.py'},f.source);
  hooks.onSourceSent(original,{...f.source,provenance:{kind:'IMMUTABLE_GENERATION',lspVersion:null,
    inputManifestSha256:hash, launchId:'foreign'}});
  assert.equal(f.registry.readAnalysisSource(original),null);
  hooks.onDiagnostics(f.result);
  assert.equal(f.events.some(e=>e.type==='DIAGNOSTICS'),false);
  hooks.onSourceSent(original,f.source);
  hooks.onSourceSent(original,f.source);
  assert.deepEqual(f.registry.readAnalysisSource(original),f.source);
  f.ackLedger.observeDocument('peer','open',f.document);
  const input={peerId:'peer',transactionMessageId:'save',languageDocumentMessageId:'open',path:original.path,
    baseVersion:1,controlEpoch:0,content};
  const handle=f.ackLedger.beginSave(input);
  assert.ok(handle);
  const saved={...original,baseDocumentVersion:2,documentVersion:2};
  f.state.snapshot={revision:'v2',documents:[{...f.document,stamp:saved}]};
  f.state.commit={request:input,saveReceiptId:'receipt',replyTo:'save',status:'OK',documentVersion:2,workspaceVersion:2,
    committedContent:content,beforeProjectRevision:'v1',afterProjectRevision:'v2'};
  assert.equal(f.registry.readAnalysisSource(original),null);
  const proof=f.ackLedger.commitSave(handle,'receipt');
  assert.ok(proof);
  f.registry.acknowledge(proof);
  f.registry.acknowledge(proof);
  assert.equal(f.actions.filter(a=>a==='acknowledge').length,2);
  hooks.onDiagnostics(f.result);
  hooks.onDiagnostics(f.result);
  await settle();
  const published=f.events.filter(e=>e.type==='DIAGNOSTICS');
  assert.equal(published.length,1);
  assert.deepEqual(published[0].result.presentationStamp,saved);
  assert.equal(published[0].result.association?.saveReceiptId,'receipt');
  assert.equal((await f.registry.retireDiagnostics(scope,'launch1')).confirmed,true);
  f.registry.acknowledge(structuredClone(proof));
  assert.equal(f.registry.readSentAnalysisSource(original),null);
  f.registry.invalidateSource(scope);
  assert.equal(f.registry.readSentAnalysisSource(original),null);
  assert.equal(f.registry.readAnalysisSource(original),null);
  await f.registry.disposeProject(scope);
});

test('a repeated capture callback invalidates the transferred owner before it can start',async()=>{
  const f=fixture({completion:true,diagnostics:false});
  f.state.replayCapture=true;
  await f.start();
  assert.equal(f.actions.includes('completion start'),false);
  assert.equal(f.actions.filter(a=>a==='completion retire').length,1);
  assert.ok(f.events.some(e=>e.type==='STATUS'&&e.status.problem?.message.includes('exactly once')));
  f.state.replayCapture=false;
  await f.registry.refreshSource(scope);
  await settle();
  assert.equal(f.actions.filter(a=>a==='completion start').length,1);
  await f.registry.disposeProject(scope);
});

test('an unresolved stop keeps the same owner without retries until explicit disposal',async()=>{
  const f=fixture({completion:false,diagnostics:true});
  await f.start();
  await f.registry.startDiagnostics(scope,f.generation);
  await f.fire(LANGUAGE_LIMITS.diagnosticCoalesceMs);
  await assert.rejects(f.registry.retireDiagnostics(scope,'other'),/Foreign/);
  f.state.stop=false;
  await f.fire(LANGUAGE_LIMITS.diagnosticAnalysisMs);
  f.registry.invalidateSource(scope);
  await assert.rejects(f.registry.refreshSource(scope),/unresolved/);
  await settle();
  assert.equal(f.actions.filter(a=>a==='diagnostics retire').length,1);
  f.state.stop=true;
  assert.equal((await f.registry.disposeProject(scope)).confirmed,true);
});

test('a replaced source, duplicate overlay or unbound diagnostic generation cannot be used',async()=>{
  const f=fixture();
  await f.start();
  await f.registry.startDiagnostics(scope,{...f.generation,inputManifestSha256:'bad'});
  await f.fire(LANGUAGE_LIMITS.diagnosticCoalesceMs);
  assert.ok(f.events.some(e=>e.type==='STATUS'&&e.status.state==='FAILED'));
  f.state.snapshot={revision:'v2',documents:[f.document,f.document]};
  await assert.rejects(f.registry.refreshSource(scope),/overlays/);
  f.state.snapshot={revision:'v3',documents:[f.document]};
  await f.registry.refreshSource(scope);
  await settle();
  f.state.refresh=false;
  await f.registry.fileOperation(scope,{kind:'DELETE',path:'other.py'});
  await settle();
  assert.equal(f.actions.at(-1),'completion open original');
  f.callbacks.get('completion')!.onState('FAILED','temporary');
  await settle();
  assert.equal(f.actions.at(-1),'completion retire');
  await f.registry.disposeProject(scope);
});

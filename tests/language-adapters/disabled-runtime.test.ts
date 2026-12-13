/** Retained protocol objects only. Both language features stay off, with no external transport. */
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {preparationFixture} from './preparation-fixture';
import {diagnostics} from '../runtime-contract/fixtures';
import {contentSha256} from '../../src/language/uriCodec';
import {createRuntimeLanguageBinding, type RuntimeLanguageBindingOptions} from '../../src/server/runtime-coordinator/RuntimeLanguageBinding';
import {LanguageProcessAdmission} from '../../src/server/language/DockerLanguageProcess';
import {DiskLanguageProcessJournal} from '../../src/server/language/LanguageProcessJournal';
import type {LanguageEvent} from '../../src/server/language/ports';
import type {LanguageClientMessage, OpenOrChange} from '../../src/shared/language-v2';
import {LanguageFeatureRegistry, type RegistrySnapshot} from '../../src/server/language/LanguageFeatureRegistry';

function disabledFixture(t:TestContext) {
  const {root, owned, scope, snapshot, lease} = preparationFixture(t);
  const journal = join(root, 'journal');
  mkdirSync(journal, {mode:0o700});
  const events: LanguageEvent[] = [];
  const fail = () => assert.fail('disabled language features may not start a provider or inspect a container');
  const document: OpenOrChange = {...snapshot.documents[0], reason:'OPEN'};
  const first: RegistrySnapshot = {revision:snapshot.revision, documents:[document]};
  const current = {snapshot:first, stale:false, peer:'peer', authorized:true, latest:'open', attempts:0};
  const options: RuntimeLanguageBindingOptions = {
    scope, languageFeatures:{completion:false, diagnostics:false},
    assertCurrent(){if (!current.authorized) throw Error('owner has changed');},
    assertPeer(peer){if (peer!==current.peer) throw Error('peer has changed');},
    emit(event){events.push(event);},
    selected:{preparedOutputRoots:[], ownedRoot:owned, journal:new DiskLanguageProcessJournal(journal),
      admission:new LanguageProcessAdmission(), transport:{run:fail}, withSourceLease:fail,
      driver:{engineId:fail, command:fail, inspect:fail, attach:fail}},
    sourceAuthority:{
      capture:()=>current.snapshot,
      isCurrent:(_, captured)=>!current.stale && isDeepStrictEqual(captured,current.snapshot),
    },
    saveAuthority:{
      readCurrent(){
        current.attempts++;
        const document = current.snapshot.documents[0];
        return document ? {...document, documentMessageId:current.latest,
          projectRevision:current.snapshot.revision, dependencyManifestSha256:lease.runtime.image.imageId.slice(7)} : null;
      },
      readCommittedSave:()=>null,
    },
  };
  const binding = createRuntimeLanguageBinding(options);
  const base = {protocolVersion:'3.0' as const, sessionId:scope.sessionId, clientId:'client', messageId:'open'};
  const open:LanguageClientMessage = {...base, type:'LANGUAGE_OPEN', payload:document};
  const request = {peerId:'peer', transactionMessageId:'save',languageDocumentMessageId:'open',
    path:document.stamp.path, baseVersion:1, controlEpoch:0, content:document.content};
  const handle = (message: LanguageClientMessage) => binding.handle('peer',message);
  return {binding, journal, options, events, lease, handle, base, open, current, document, request};
}

test('disabled features accept current editor events, preserve manual saves and deny remote completion',async t=>{
  const {binding, journal, events, lease, handle, base, open, current, document, request} = disabledFixture(t);
  assert.throws(()=>binding.view(),/No actual/);
  await assert.rejects(handle(open), /not started/);
  assert.equal(binding.beginSave(request),null);
  const start = binding.start();
  assert.equal(start, binding.start());
  assert.equal((await start).autocomplete,'OFF');
  assert.equal(binding.view().state,'OFF');
  assert.equal(binding.bootstrap().connectionGeneration,document.stamp.connectionGeneration);
  assert.ok(events.some(e=>e.type==='STATUS' && e.status.state==='OFF'));
  assert.equal(await handle(open), null);
  const pending = binding.beginSave(request);
  assert.equal(current.attempts,1);
  assert.equal(pending,null,'disabled analysis has no provider receipt to associate');
  let emitted=0;
  await binding.prepareSaveAcknowledgement(lease);
  assert.equal(binding.publishSaveAck(pending,'receipt',()=>{emitted++;}),false);
  assert.equal(emitted,1);
  assert.throws(()=>binding.publishSaveAck(null,'receipt',()=>{emitted++;throw Error('delivery failed');}), /delivery failed/);
  assert.equal(emitted,2,'a failed publication is never replayed implicitly');
  const content = 'x = 2\n';
  const next: OpenOrChange = {content,reason:'TYPING',stamp:{...document.stamp, localModelVersion:2, contentSha256:contentSha256(content)}};
  const changed: RegistrySnapshot = {revision:'v2',documents:[next]};
  const change = {...base,type:'LANGUAGE_CHANGE' as const,messageId:'change',payload:next};
  await assert.rejects(handle(change),/overlay not admitted/);
  current.snapshot = changed;
  assert.equal(await handle(change),null);
  assert.equal(binding.beginSave(request),null);
  const payload = {stamp:next.stamp,requestId:'request'};
  await assert.rejects(handle({...base,type:'LANGUAGE_COMPLETE',messageId:'complete',
    payload:{...payload,trigger:null,position:{line:1,column:1}}}),/completion disabled/);
  assert.equal(await handle({...base,type:'LANGUAGE_CANCEL',messageId:'cancel',payload}),null);
  const close = {...base,type:'LANGUAGE_CLOSE' as const,messageId:'close',payload:{stamp:next.stamp}};
  await assert.rejects(handle(close),/close not admitted/);
  current.snapshot = {revision:'v3',documents:[]};
  assert.equal(await handle(close),null);
  await binding.fileOperation({kind:'CREATE',path:'more.py',content:'pass'});
  await binding.refreshSource();
  const retirement = binding.retire();
  assert.equal(binding.retire(),retirement);
  assert.ok((await retirement).confirmed);
  assert.throws(()=>binding.bootstrap(), /retired/);
  await assert.rejects(handle(open),/retired/);
  assert.deepEqual(readdirSync(journal),[]);
});

test('disabled binding never accepts stale, out-of-scope or withdrawn messages and can retire before start',async t=>{
  const {binding, journal, options, current, open, handle, request} = disabledFixture(t);
  assert.ok((await createRuntimeLanguageBinding(options).retire()).confirmed);
  await binding.start();
  await assert.rejects(binding.handle('other',open),/peer has changed/);
  await assert.rejects(handle({...open, sessionId:'old'}),/Invalid language/);
  await assert.rejects(handle({...open,payload:{...open.payload,stamp:{...open.payload.stamp,connectionGeneration:'old'}}}), /Invalid language/);
  current.stale=true;
  await assert.rejects(handle(open),/Stale complete/);
  current.stale=false;
  const admission = handle(open);
  binding.invalidateSource();
  await assert.rejects(admission,/revoked|superseded/);
  await handle(open);
  current.peer='other';
  assert.equal(binding.beginSave(request),null);
  current.authorized=false;
  assert.throws(()=>binding.start(),/owner has changed/);
  assert.ok((await binding.retire()).confirmed);
  assert.deepEqual(readdirSync(journal),[]);
});

test('a late registry callback cannot restore diagnostics for a different connection or a retired owner',async t=>{
  const {binding, events, current} = disabledFixture(t);
  const subscribe = LanguageFeatureRegistry.prototype.subscribe;
  let deliver!: (event: LanguageEvent) => void;
  t.mock.method(LanguageFeatureRegistry.prototype, 'subscribe', function(this:LanguageFeatureRegistry,
    ...args: Parameters<typeof subscribe>) {
    deliver = args[1];
    return subscribe.call(this, ...args);
  });
  const status = await binding.start();
  const count = events.length;
  deliver({type:'STATUS',status:{...status,projectId:'different'}});
  const wrong = diagnostics();
  wrong.presentationStamp = {...wrong.presentationStamp,connectionGeneration:'other'};
  deliver({type:'DIAGNOSTICS',result:wrong});
  assert.equal(events.length,count);
  const valid: LanguageEvent = {type:'DIAGNOSTICS',result:diagnostics()};
  deliver(valid);
  assert.equal(events.length,count+1);
  assert.deepEqual(events.at(-1),valid);
  assert.notEqual(events.at(-1),valid);
  current.authorized=false;
  deliver(valid);
  assert.equal(events.length,count+1);
  await binding.retire();
  deliver({type:'STATUS',status});
  deliver(valid);
  assert.equal(events.length,count+1);
});

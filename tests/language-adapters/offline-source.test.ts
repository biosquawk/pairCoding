/** Offline tests of saved and unsaved editor content. No remote provider or language process. */
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {preparationFixture} from './preparation-fixture';
import {diagnostics, settings} from '../runtime-contract/fixtures';
import {contentSha256, normalizeContent} from '../../src/language/uriCodec';
import {LanguageAckLedger} from '../../src/server/language/LanguageAckLedger';
import {createRuntimeWorkspace, type RuntimeWorkspace} from '../../src/server/runtime-coordinator/RuntimeWorkspace';
import {RuntimeLanguageSource} from '../../src/server/runtime-coordinator/RuntimeLanguageSource';
import type {LanguageClientMessage, OpenOrChange} from '../../src/shared/language-v2';
import type {SelectedLanguageLease} from '../../src/server/language/SelectedCacheLanguageAuthority';

async function localSource(t: TestContext) {
  let opened: RuntimeWorkspace | undefined;
  t.after(() => opened?.close());
  const f = preparationFixture(t);
  const core = opened = await createRuntimeWorkspace({rootPath:f.projectRoot});
  core.session.claimLease('client');
  const scope = {...f.scope, projectId:core.workspace.projectId, sessionId:core.session.state.sessionId};
  const auth = {clientId:'client', sessionId:scope.sessionId, controlEpoch:core.session.state.controlEpoch, actor:'STUDENT' as const};
  const path = f.overlay.stamp.path;
  const disk = core.workspace.getDocument(path);
  const stamp = {...f.overlay.stamp, projectId:scope.projectId, sessionId:scope.sessionId, controlEpoch:auth.controlEpoch,
    contentSha256:contentSha256(disk.content), baseDocumentVersion:disk.version, documentVersion:disk.version};
  const base = {clientId:auth.clientId, sessionId:auth.sessionId, protocolVersion:'3.0' as const};
  const open:LanguageClientMessage = {...base, type:'LANGUAGE_OPEN', messageId:'open',
    payload:{reason:'OPEN', stamp, content:disk.content}};
  const content = 'x = 2\n';
  const draft: OpenOrChange = {reason:'TYPING', content, stamp:{...stamp, contentSha256:contentSha256(content),
    documentVersion:null, localModelVersion:2, requestGeneration:2}};
  const change:LanguageClientMessage = {...base, type:'LANGUAGE_CHANGE', messageId:'change', payload:draft};
  const unassociated: string[] = [];
  const options = {core, scope, runtime:f.runtime, installationId:'offline',
    assertCurrent(){assert.equal(core.session.leaseClientId, auth.clientId);},
    assertPeer(peer:string){if (peer !== 'peer' && peer !== 'alternate') throw Error('stale peer');},
    onUnassociatedCommit(file:string){unassociated.push(file);}};
  const source = new RuntimeLanguageSource(options);
  const saveSettings = () => core.settingsStore.save({request:{requestId:'save-settings', clientId:auth.clientId,
    sessionId:auth.sessionId, expectedWorkspaceVersion:core.workspace.workspaceVersion, settings:settings()},
    humanConfirmed:true, expectedSourceSha256:core.readSettings().sourceSha256});
  return {f, core, source, options, auth, scope, path, base, open, draft, change, unassociated, saveSettings};
}

test('retained editor snapshots reject foreign and stale documents without changing student code', async t => {
  const {f, source, options, scope, path, base, open, draft, change} = await localSource(t);
  assert.throws(() => new RuntimeLanguageSource({...options,scope:{...scope,projectId:'other'}}),/canonical runtime/);
  assert.throws(() => source.capture({...scope, sessionId:'old'}), /foreign/);
  await assert.rejects(source.admit('stale', open), /stale peer/);
  await assert.rejects(source.admit('peer', change), /original admitted/);
  const initial = source.capture(scope);
  assert.equal(source.capture(scope), initial);
  await source.admit('peer', open);
  const opened = source.capture(scope);
  assert.equal(source.isCurrent(scope, initial), false);
  await source.admit('peer', open);
  assert.equal(source.isCurrent(scope, opened), true);
  await assert.rejects(source.admit('peer', {...change, messageId:'open'}), /collision/);
  await assert.rejects(source.admit('alternate', change), /Another transport/);
  await assert.rejects(source.admit('peer', {...change, payload:{...draft, content:'different'}}), /normalized/);
  await assert.rejects(source.admit('peer',{...change, payload:{...draft,stamp:{...draft.stamp,connectionGeneration:'old'}}}), /scope/);
  await source.admit('peer', change);
  await assert.rejects(source.admit('peer', {...change, messageId:'another'}), /must advance/);
  assert.ok(source.hasOverlay(path));
  assert.equal(source.readCurrent('peer', path)?.content, draft.content);
  assert.equal(source.readCurrent('alternate', path),null);
  const current = source.capture(scope);
  assert.ok(Object.isFrozen(current.documents[0].stamp));
  assert.equal(source.isCurrent(scope, current),true);
  writeFileSync(join(f.projectRoot, 'helper.py'), 'changed = True\n');
  assert.equal(source.isCurrent(scope, current),false);
  assert.notEqual(source.capture(scope).revision,current.revision);
  await source.admit('peer',{...base,type:'LANGUAGE_CLOSE', messageId:'close',payload:{stamp:draft.stamp}});
  assert.equal(source.hasOverlay(path),false);
  assert.equal(readFileSync(f.disk,'utf8'),'x = 0\n');
  source.retire();
  assert.throws(()=>source.capture(scope),/retired/);
  assert.equal(source.readCurrent('peer', path),null);
  assert.equal(source.isCurrent(scope,current),false);
});

test('a retained source copy needs current settings and loses authority on the next change', async t => {
  const {source, scope, open, change, saveSettings} = await localSource(t);
  await assert.rejects(source.withSourceLease(scope,source.capture(scope),async()=>assert.fail()), /current V2 task/);
  await saveSettings();
  await source.admit('peer',open);
  const before = source.capture(scope);
  await source.admit('peer',change);
  await assert.rejects(source.withSourceLease(scope,before,async()=>assert.fail()), /changed/);
  let held: SelectedLanguageLease | undefined;
  await source.withSourceLease(scope, source.capture(scope), async lease => {
    held = lease;
    lease.assertCurrent();
    assert.equal(lease.source.overlays[0].content,'x = 2\n');
    assert.ok(lease.source.files.every(file=>!file.path.includes('.env')));
  });
  const retained = held;
  assert.ok(retained);
  assert.throws(()=>retained.assertCurrent(), {code:'LANGUAGE_LEASE_RELEASED'});
  retained.assertRetainedCurrent();
  source.invalidate();
  assert.throws(()=>retained.assertRetainedCurrent());
});

test('offline save receipts are tied to the committed document even if the optional observer fails', async t => {
  const {core, auth, path, source, f, saveSettings, open, change, draft, unassociated} = await localSource(t);
  await saveSettings();
  await source.admit('peer',open);
  await source.admit('peer',change);
  let observed = draft;
  const ledger = new LanguageAckLedger({
    readCurrent: (peer,file) => source.readCurrent(peer,file),
    readAnalysisSource: () => ({sourceStamp:observed.stamp,provenance:diagnostics().provenance}),
    readCommittedSave: (request,id) => source.readCommittedSave(request,id),
  }, {contentSha256,normalizeContent});
  ledger.observeDocument('peer','change',draft);
  const changes:boolean[] = [];
  core.workspace.on('changed', change => changes.push(source.ownsCommit(change)));
  const ids = {peerId:'peer', transactionMessageId:'save', languageDocumentMessageId:'change', receiptId:'receipt'};
  const write = {...auth,path,baseVersion:draft.stamp.baseDocumentVersion,content:draft.content};
  const recorded:number[] = [], published:number[] = [];
  let preparations = 0;
  const binding:Parameters<typeof source.writeWithAck>[2] = {
    beginSave: request => ledger.beginSave(request),
    async prepareSaveAcknowledgement(lease) {
      lease.assertCurrent();
      preparations++;
      throw Error('offline observer unavailable');
    },
    publishSaveAck(pending,id,publish) {
      publish();
      return !!pending && !!ledger.commitSave(pending,id);
    },
    invalidateSource: () => source.invalidate(),
  };
  const doc = await source.writeWithAck(write, ids, binding, ()=>core.session.assertClient(auth.clientId,auth.sessionId),
    d=>published.push(d.version), d=>recorded.push(d.version));
  assert.equal(preparations,1);
  assert.deepEqual(changes,[true]);
  assert.deepEqual(recorded,[doc.version]);
  assert.deepEqual(published,recorded);
  assert.deepEqual(unassociated,[]);
  assert.equal(readFileSync(f.disk,'utf8'),draft.content);
  const request = {path,baseVersion:write.baseVersion,controlEpoch:auth.controlEpoch,content:draft.content,
    peerId:ids.peerId,transactionMessageId:ids.transactionMessageId,languageDocumentMessageId:ids.languageDocumentMessageId};
  assert.equal(source.readCommittedSave(request,ids.receiptId)?.documentVersion,doc.version);
  assert.equal(source.readCommittedSave({...request,path:'other.py'},ids.receiptId),null);
  assert.equal(source.ownsCommit({path, actor:'STUDENT', workspaceVersion:core.workspace.workspaceVersion}),false);
  const content = 'x = 3\n';
  observed = {reason:'TYPING', content, stamp:{...draft.stamp, baseDocumentVersion:doc.version,
    localModelVersion:3, requestGeneration:3, contentSha256:contentSha256(content)}};
  await source.admit('peer',{...change, type:'LANGUAGE_CHANGE',messageId:'edit2',payload:observed});
  ledger.observeDocument('peer','edit2',observed);
  // An ID collision must not transfer the earlier receipt to a newer save.
  const after = await source.writeWithAck({...write, baseVersion:doc.version, content},
    {...ids,transactionMessageId:'save2',languageDocumentMessageId:'edit2'}, binding, ()=>{},
    d=>published.push(d.version));
  assert.deepEqual(unassociated,[path]);
  assert.equal(preparations,1);
  assert.equal(source.readCommittedSave(request,ids.receiptId)?.documentVersion,doc.version);
  assert.deepEqual(published,[doc.version,after.version]);
  assert.equal(readFileSync(f.disk,'utf8'),'x = 3\n');
  source.retire();
  assert.equal(source.readCommittedSave(request,ids.receiptId),null);
});

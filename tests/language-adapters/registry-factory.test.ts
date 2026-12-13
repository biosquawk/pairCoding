/** Offline composition of retained language bindings. No daemon or provider is started. */
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync, readdirSync, readFileSync, unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {snapshotFixture} from './snapshot-fixture';
import {hash, profile} from '../runtime-contract/fixtures';
import {normalizeContent, contentSha256} from '../../src/language/uriCodec';
import {DiskLanguageProcessJournal, sha256} from '../../src/server/language/LanguageProcessJournal';
import {LanguageProcessAdmission} from '../../src/server/language/DockerLanguageProcess';
import {ProductionLanguageRegistryFactory, type ProductionLanguageBinding} from '../../src/server/language/ProductionLanguageRegistryFactory';
import {LanguageAckLedger, type LanguageAckCurrent, type LanguageSaveCommit} from '../../src/server/language/LanguageAckLedger';
import type {RegistryLaunch, RegistrySnapshot} from '../../src/server/language/LanguageFeatureRegistry';

function fixture(t: TestContext) {
  const {root, owned, dependencies, overlay, disk, lease, store} = snapshotFixture(t);
  const {identity, ...source} = lease;
  const {projectId, sessionId, configurationGeneration, providerGeneration, shadowGeneration, connectionGeneration} = identity;
  const scope = {projectId, sessionId, configurationGeneration, providerGeneration, shadowGeneration, connectionGeneration,
    profile: profile(), shadowDirectory: owned};
  unlinkSync(join(dependencies, 'shared.py'));
  mkdirSync(join(dependencies, 'site-packages'));
  const files = ['tools.json', 'dependencies-prepared.json', 'site-packages/shared.py'].map(path => {
    const bytes = path.endsWith('.py') ? 'pass' : '{}';
    writeFileSync(join(dependencies, path), bytes);
    return {path, bytes: bytes.length, sha256: sha256(bytes)};
  });
  const binding: ProductionLanguageBinding = {
    installationId: 'unit', engineId: 'local', imageId: identity.imageId,
    source: {...source, dependencies: {root: dependencies, files}},
    prepared: {family:'python', workingDirectory:'.', files, toolchainSha256:hash, dependencySha256:hash},
  };
  const snapshot = (): RegistrySnapshot => ({revision:binding.source.leaseId,
    documents:binding.source.overlays.map(d=>({...d, reason:'TYPING'}))});
  const journal = join(root, 'journal');
  mkdirSync(journal, {mode:0o700});
  const unexpected = () => assert.fail('an unlaunched registry session may not access Docker');
  const counters = {current:true, leases:0, captures:0};
  const factory = new ProductionLanguageRegistryFactory({
    ownedRoot:owned, journal:new DiskLanguageProcessJournal(journal), admission:new LanguageProcessAdmission(),
    driver:{engineId:unexpected, inspect:unexpected, command:unexpected, attach:unexpected},
    authority:{
      capture:()=>{counters.captures++; return binding;},
      isCurrent:()=>counters.current,
      assertCopyLease:()=>{counters.leases++;},
    },
  });
  const callbacks = {onState(){}, onDiagnostics:unexpected, onSourceSent:unexpected};
  const create = (phase:'diagnostics'|'completion')=>factory.create(scope, phase, snapshot(), callbacks);
  return {factory, scope, snapshot, binding, overlay, disk, store, journal, counters, create};
}

test('private capture checks the actual staged operation and cannot reuse a consumed copy', async t=>{
  const {factory, scope, snapshot, create, binding, journal, counters} = fixture(t);
  let launch!: RegistryLaunch;
  await factory.stageCapture(scope, snapshot(), ()=>{
    assert.throws(()=>create('diagnostics'), /Mismatched/);
    launch = create('completion');
    assert.throws(()=>create('completion'), /reused/);
  }, {kind:'CREATE', phase:'completion'});
  assert.equal(launch.generation, null);
  assert.equal(counters.captures, 1);
  assert.ok(counters.leases > 0);
  binding.source.leaseId='v2';
  await factory.stageCapture(scope, snapshot(), ()=>{
    assert.equal(factory.refreshCompletion(scope, snapshot(), launch), true);
  }, {kind:'REFRESH', phase:'completion'});
  assert.equal(counters.captures, 2);
  assert.equal(factory.refreshCompletion(scope, snapshot(), launch), true);
  binding.engineId='other';
  assert.equal(factory.refreshCompletion(scope, snapshot(), launch), false);
  assert.deepEqual(readdirSync(journal), []);
});

test('rejects a stale or mismatched source before launch and releases an unused staged copy', async t=>{
  const {factory, scope, snapshot, create, binding, counters, journal} = fixture(t);
  let manual = 0;
  await factory.stageCapture(scope, snapshot(), ()=>{manual++;});
  assert.equal(manual, 1);
  assert.equal(counters.captures, 0, 'a caller holding its own lease never starts an implicit copy');
  counters.current=false;
  assert.throws(()=>create('completion'), /Stale production/);
  counters.current=true;
  const old = snapshot();
  binding.source.leaseId = 'v2';
  await assert.rejects(factory.stageCapture(scope, old, ()=>assert.fail(), {kind:'CREATE', phase:'completion'}), /Unbound complete/);
  await assert.rejects(factory.stageCapture(scope, snapshot(), ()=>{throw Error('rejected operation');},
    {kind:'CREATE', phase:'completion'}), /rejected operation/);
  const changing = {...scope};
  const stage = factory.stageCapture(changing, snapshot(), ()=>assert.fail('stale operation'),
    {kind:'REFRESH', phase:'completion'});
  changing.connectionGeneration = 'another';
  await assert.rejects(stage, /scope\/snapshot changed/);
  const launch = create('diagnostics');
  assert.equal(launch.generation?.sources.length, 1);
  assert.throws(()=>factory.refreshCompletion(scope, snapshot(), launch), /immutable production/);
  assert.deepEqual(readdirSync(journal), []);
});

test('only a real image identity is accepted even when coercion yields a matching digest', t=>{
  const {binding, create} = fixture(t);
  binding.imageId = [binding.imageId] as unknown as string;
  assert.throws(()=>create('diagnostics'), /Unbound complete/);
});

test('one committed save can advance the presentation without replacing the private diagnostic input', t=>{
  const {factory, scope, snapshot, binding, overlay, disk, store, create, journal} = fixture(t);
  const original = snapshot().documents[0];
  const request = {peerId:'peer', transactionMessageId:'save', languageDocumentMessageId:'edit',
    path:original.stamp.path, baseVersion:1, controlEpoch:0, content:overlay.content};
  const current: LanguageAckCurrent = {documentMessageId:'edit', stamp:original.stamp, content:overlay.content,
    projectRevision:snapshot().revision, dependencyManifestSha256:hash};
  let saved: LanguageSaveCommit | null = null;
  let launch!: RegistryLaunch;
  const ledger = new LanguageAckLedger({
    readCurrent:()=>current, readAnalysisSource:()=>launch.generation!.sources[0], readCommittedSave:()=>saved,
  }, {normalizeContent, contentSha256});
  factory.bindAckLedger(ledger);
  launch = create('diagnostics');
  assert.ok(launch.generation);
  const manifest = launch.generation.wholeProjectManifestPath;
  const before = readFileSync(manifest);
  ledger.observeDocument('peer','edit',original);
  const handle = ledger.beginSave(request);
  assert.ok(handle);
  writeFileSync(disk, overlay.content);
  current.stamp = {...original.stamp, documentVersion:2, baseDocumentVersion:2};
  saved = {request, saveReceiptId:'receipt', replyTo:'save', status:'OK', documentVersion:2, workspaceVersion:5,
    committedContent:overlay.content, beforeProjectRevision:current.projectRevision, afterProjectRevision:'v2'};
  current.projectRevision = saved.afterProjectRevision;
  binding.source = {...binding.source, leaseId:current.projectRevision,
    files:store.captureSource(binding.source.projectRoot).files, overlays:[{...overlay, stamp:current.stamp}]};
  const proof = ledger.commitSave(handle, 'receipt');
  assert.ok(proof);
  const next = snapshot();
  const confirm = () => factory.acknowledge(scope, next, launch, proof, ledger);
  assert.throws(()=>factory.acknowledge(scope, next, launch, structuredClone(proof), ledger), /Unbound production/);
  binding.installationId = 'different';
  assert.throws(confirm, /unrelated production/);
  binding.installationId = 'unit';
  confirm();
  confirm();
  assert.deepEqual(readFileSync(manifest), before);
  assert.deepEqual(launch.generation.sources[0].sourceStamp, original.stamp);
  ledger.retirePeer('peer');
  assert.throws(confirm, /Unbound production/);
  assert.deepEqual(readdirSync(journal), []);
});

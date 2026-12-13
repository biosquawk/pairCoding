import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { diagnostics, hash, stamp } from '../runtime-contract/fixtures';
import { LanguageAckLedger, type LanguageAckCurrent, type LanguageSaveCommit } from '../../src/server/language/LanguageAckLedger';
import type { AnalysisSource, OpenOrChange } from '../../src/shared/language-v2';

const normalizeContent = (content: string) => content.replaceAll('\r\n', '\n');
const contentSha256 = (content: string) => createHash('sha256').update(normalizeContent(content)).digest('hex');

function scenario() {
  const content = 'print("żółć")\n';
  const document: OpenOrChange = { stamp: { ...stamp(), contentSha256: contentSha256(content) }, content, reason: 'TYPING' };
  const request = { peerId: 'peer', transactionMessageId: 'save', languageDocumentMessageId: 'edit',
    path: document.stamp.path, baseVersion: 1, controlEpoch: 0, content: content.replace('\n', '\r\n') };
  const current: LanguageAckCurrent = { documentMessageId: 'edit', stamp: document.stamp, content,
    projectRevision: 'rev1', dependencyManifestSha256: hash };
  const state: { source: AnalysisSource | null; commit: LanguageSaveCommit | null } = {
    source: { sourceStamp: document.stamp, provenance: diagnostics().provenance }, commit: null,
  };
  const ledger = new LanguageAckLedger({
    readCurrent: () => current, readAnalysisSource: () => state.source, readCommittedSave: () => state.commit,
  }, { normalizeContent, contentSha256 });
  ledger.observeDocument('peer', 'edit', document);
  function commit(status: LanguageSaveCommit['status'] = 'OK') {
    current.stamp = { ...document.stamp, documentVersion: 2, baseDocumentVersion: 2 };
    current.projectRevision = 'rev2';
    state.commit = { request, saveReceiptId: 'receipt', replyTo: 'save', status,
      documentVersion: 2, workspaceVersion: 5, committedContent: content,
      beforeProjectRevision: 'rev1', afterProjectRevision: 'rev2' };
    return state.commit;
  }
  return { ledger, current, request, document, commit, state };
}

test('receipt is immutable, bound to its original issuer and retired with its sender', () => {
  const { ledger, request, document, commit } = scenario();
  ledger.observeDocument('peer', 'edit', document);
  const handle = ledger.beginSave(request);
  assert.ok(handle);
  assert.equal(ledger.commitSave(handle, 'receipt'), null);
  commit('DUPLICATE');
  assert.equal(ledger.beginSave({ ...request }), handle);
  assert.equal(ledger.beginSave({ ...request, content: 'changed' }), null);
  assert.equal(ledger.commitSave(structuredClone(handle), 'receipt'), null);
  const proof = ledger.commitSave(handle, 'receipt');
  assert.ok(proof);
  assert.ok(Object.isFrozen(proof.presentation));
  assert.equal(ledger.commitSave(handle, 'receipt'), proof);
  assert.equal(ledger.readVerifiedTransition(structuredClone(proof)), null);
  assert.equal(scenario().ledger.isVerified(proof), false);
  ledger.retirePeer('other');
  assert.deepEqual(ledger.readVerifiedTransition(proof), { beforeProjectRevision: 'rev1', afterProjectRevision: 'rev2' });
  ledger.retirePeer('peer');
  assert.equal(ledger.isVerified(proof), false);
  assert.equal(ledger.commitSave(handle, 'receipt'), null);
  assert.equal(ledger.beginSave(request), null);
});

test('rejects altered content, collisions, stale documents and missing provenance before admission', () => {
  const { ledger, current, request, document, state } = scenario();
  assert.throws(() => ledger.observeDocument('peer', 'edit', { ...document, content: 'no' }), /Invalid/);
  assert.throws(() => ledger.observeDocument('peer', 'edit', { ...document, reason: 'OPEN' }), /collision/);
  for (const change of [{ baseVersion: 0 }, { controlEpoch: -1 }, { path: 'a' }, { peerId: 'other' },
    { transactionMessageId: '' }, { content: 'changed' }, { baseVersion: 2 }, { controlEpoch: 1 }]) {
    assert.equal(ledger.beginSave({ ...request, ...change }), null);
  }
  current.projectRevision = 'bad\nrevision';
  assert.equal(ledger.beginSave(request), null);
  current.projectRevision = 'rev1';
  state.source = null;
  assert.equal(ledger.beginSave(request), null);
});

test('a later revision cannot repurpose an old receipt even with byte-identical content', () => {
  const { ledger, request, current, document, commit, state } = scenario();
  const handle = ledger.beginSave(request);
  assert.ok(handle);
  const receipt = commit();
  for (const change of [{ replyTo: 'other' }, { documentVersion: 1 }, { workspaceVersion: 0 },
    { afterProjectRevision: 'rev1' }, { beforeProjectRevision: 'other' }, { committedContent: 'different' },
    { saveReceiptId: 'other' }, { request: { ...request, peerId: 'other' } }]) {
    state.commit = { ...receipt, ...change };
    assert.equal(ledger.commitSave(handle, 'receipt'), null);
  }
  state.commit = receipt;
  const proof = ledger.commitSave(handle, 'receipt');
  assert.ok(proof);
  current.dependencyManifestSha256 = 'b'.repeat(64);
  assert.equal(ledger.isVerified(proof), false);
  current.dependencyManifestSha256 = hash;
  const saved = current.stamp;
  current.stamp = { ...saved, requestGeneration: 2 };
  assert.equal(ledger.isVerified(proof), false);
  current.stamp = saved;
  assert.equal(ledger.isVerified(proof), true);
  ledger.observeDocument('peer', 'new-edit', document);
  assert.equal(ledger.isVerified(proof), false);
});

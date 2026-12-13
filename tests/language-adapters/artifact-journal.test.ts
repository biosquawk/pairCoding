import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { ftruncateSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash } from '../runtime-contract/fixtures';
import { snapshotFixture } from './snapshot-fixture';
import { DiskLanguageProcessJournal, intentHash, receiptHash, sha256,
  type LanguageProcessIntent, type LanguageProcessReceipt } from '../../src/server/language/LanguageProcessJournal';

const logs = { stdout: 'first\n', stderr: 'note', truncated: false };
function fixture(t: TestContext) {
  const { root, store, authority } = snapshotFixture(t);
  const copy = store.materialize('diagnostics', authority);
  const { launchId, workspaceDirectory, bootDirectory, stateDirectory, phase } = copy;
  const dir = join(root, 'journal');
  mkdirSync(dir, { mode: 0o700 });
  const journal = new DiskLanguageProcessJournal(dir);
  const intent: LanguageProcessIntent = {
    ...copy.manifest.identity, launchId, phase, workspaceDirectory, bootDirectory, stateDirectory,
    installationId: 'local', engineId: 'test', name: 'archived', createdUTC: new Date(0).toISOString(),
    labels: {}, argv: [], schemaVersion: 1,
  };
  function collect(): LanguageProcessReceipt {
    return { schemaVersion: 1, intentSha256: intentHash(intent), containerId: hash,
      exitCode: 0, stoppedUTC: new Date(100).toISOString(), collection: journal.collect(intent, logs) };
  }
  return { root, journal, intent, collect, dir, launchId, records: join(dir, launchId), bootDirectory, stateDirectory };
}

test('existing journal records must be byte-identical and a missing flush target cannot authorize recreation', t => {
  const { journal, intent, dir, launchId, records, root } = fixture(t);
  journal.assertIsolated([intent.workspaceDirectory]);
  assert.throws(() => journal.assertIsolated([root]), /isolated/);
  assert.throws(() => journal.assertIsolated([records]), /isolated/);
  journal.putIntent(intent);
  journal.putIntent(intent);
  assert.deepEqual(journal.listIntents(), [intent]);
  assert.throws(() => journal.putIntent({ ...intent, name: 'modified' }), /conflict/);
  let attempts = 0;
  const failing = new DiskLanguageProcessJournal(dir, {
    policy: 'FILE_AND_DIRECTORY_FSYNC', directory() {},
    file() { if (++attempts === 1) throw Object.assign(new Error('existing flush failed'), { code: 'ENOENT' }); },
  });
  assert.throws(() => failing.putIntent(intent), /existing flush failed/);
  assert.equal(attempts, 1);
  assert.deepEqual(journal.readIntent(launchId), intent);
  assert.deepEqual(readdirSync(records), ['intent.json']);
  const digest = intentHash(intent);
  assert.equal(journal.hasStart(launchId, digest), false);
  assert.throws(() => journal.markStart(launchId, digest, 'bad'), /identity/);
  journal.markStart(launchId, digest, hash);
  assert.equal(journal.startContainerId(launchId, digest), hash);
  assert.throws(() => journal.hasStart(launchId, hash), /conflict/);
});

test('legacy records distinguish an absent state log and detect changed persisted bytes', t => {
  const { journal, intent, collect, records, bootDirectory, stateDirectory, launchId } = fixture(t);
  journal.putIntent(intent);
  assert.equal(journal.readReceipt(launchId), null);
  mkdirSync(join(stateDirectory, '.metadata'));
  writeFileSync(join(bootDirectory, 'language.log'), 'ok');
  const receipt = collect();
  assert.deepEqual(receipt.collection.missing, ['state/.metadata/.log']);
  assert.deepEqual(receipt.collection.files.map(f=>f.path), ['boot/language.log','stdout.log','stderr.log']);
  journal.putReceipt(launchId, receipt);
  assert.deepEqual(journal.readReceipt(launchId), receipt);
  journal.markRemoved(launchId, receiptHash(receipt));
  assert.equal(JSON.parse(readFileSync(join(records, 'removed.json'), 'utf8')).receiptSha256, receiptHash(receipt));
  writeFileSync(join(records, 'stdout.log'), 'wrong\n');
  assert.throws(() => journal.readReceipt(launchId), /readback/);
});

const bundle = 'jdt-config/org.eclipse.osgi/1/0/.cp/jars';
test('archive collection accounts for excluded cache bytes and rejects a missing policy', t => {
  const { journal, intent, collect, records, bootDirectory, stateDirectory, launchId } = fixture(t);
  intent.provider = 'jdt';
  journal.putIntent(intent);
  mkdirSync(join(bootDirectory, bundle), { recursive: true });
  const jar = join(bootDirectory, bundle, 'lib.jar');
  writeFileSync(jar, 'invalid');
  assert.throws(collect, /Malformed/);
  writeFileSync(jar, Buffer.from([0x50, 0x4b, 3, 4]));
  mkdirSync(join(stateDirectory, '.metadata'));
  writeFileSync(join(stateDirectory, '.metadata', '.log'), 'evidence');
  const receipt = collect();
  assert.deepEqual(receipt.collection.missing, []);
  assert.ok(receipt.collection.files.some(f=>f.path === 'state/.metadata/.log'));
  assert.ok(!receipt.collection.files.some(f=>f.path.endsWith('.jar')));
  const policy = JSON.parse(readFileSync(join(records, 'artifact-'+sha256('collection-policy.json')), 'utf8'));
  assert.match(JSON.stringify(policy), /JDT_EXTRACTED_BINARY_CACHE/);
  journal.putReceipt(launchId, receipt);
  assert.deepEqual(journal.readReceipt(launchId), receipt);
  unlinkSync(join(records, 'collection-policy-required.json'));
  assert.throws(() => journal.readReceipt(launchId), /required/);
});

test('a policy record cannot be detached from a receipt, even if every log is present', t => {
  const { journal, intent, collect, bootDirectory, launchId } = fixture(t);
  intent.provider = 'jdt';
  journal.putIntent(intent);
  mkdirSync(join(bootDirectory, 'jdt-config', 'unknown'), { recursive: true });
  assert.throws(collect, /Unknown JDT/);
  rmdirSync(join(bootDirectory, 'jdt-config', 'unknown'));
  writeFileSync(join(bootDirectory, 'summary.json'), '{}');
  const receipt = collect();
  receipt.collection.files = receipt.collection.files.filter(f=>f.path !== 'collection-policy.json');
  journal.putReceipt(launchId, receipt);
  assert.throws(() => journal.readReceipt(launchId), /policy missing/);
});

test('a short write before publication leaves no intent or private temporary bytes', t => {
  const { dir, records, intent, journal } = fixture(t);
  const faulty = new DiskLanguageProcessJournal(dir, {
    policy:'FILE_AND_DIRECTORY_FSYNC', directory() {},
    file(fd) { ftruncateSync(fd,0); },
  });
  assert.throws(()=>faulty.putIntent(intent),/changed while writing/);
  assert.deepEqual(readdirSync(records),[]);
  journal.putIntent(intent);
  assert.throws(()=>faulty.putIntent(intent),/changed during flush/);
});

test('a directory failure after rename must be reported even if the exact intent survived', t => {
  const { dir, records, intent, journal, launchId } = fixture(t);
  const faulty = new DiskLanguageProcessJournal(dir, {
    policy:'FILE_AND_DIRECTORY_FSYNC', file() {},
    directory(path) { if (path===records) throw new Error('test directory failure'); },
  });
  assert.throws(()=>faulty.putIntent(intent),/test directory failure/);
  assert.deepEqual(journal.readIntent(launchId),intent);
  journal.putIntent(intent);
  assert.deepEqual(readdirSync(records),['intent.json']);
});

test('changed bytes while flushing a directory cannot be mistaken for a successful initial write or replay', t => {
  const { dir, records, intent, journal } = fixture(t);
  const path = join(records, 'intent.json');
  const faulty = new DiskLanguageProcessJournal(dir, {
    policy:'FILE_AND_DIRECTORY_FSYNC', file() {},
    directory(directory) { if (directory===records) writeFileSync(path,'{}'); },
  });
  assert.throws(()=>faulty.putIntent(intent),/readback mismatch/);
  unlinkSync(path);
  journal.putIntent(intent);
  assert.throws(()=>faulty.putIntent(intent),/changed after flush/);
});

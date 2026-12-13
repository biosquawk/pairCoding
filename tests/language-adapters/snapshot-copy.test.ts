import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { snapshotFixture } from './snapshot-fixture';
import { readLanguageFilesBounded } from '../../src/server/language/LanguageBoundedRead';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { planLanguageShadowDelta } from '../../src/server/language/LanguageShadowDeltaPlan';
import { LanguageShadowStore } from '../../src/server/language/LanguageShadowStore';
import { readRegular } from '../../src/server/language/LanguageProcessJournal';
import * as codec from '../../src/language/uriCodec';

test('private copy keeps draft bytes separate until the exact save is confirmed', t => {
  const { store, authority, lease, overlay, disk, rescan } = snapshotFixture(t);
  const shadow = store.materialize('diagnostics', authority);
  const read = (path: string) => readFileSync(join(shadow.workspaceDirectory, path), 'utf8');
  assert.equal(read(overlay.stamp.path), 'x = "😀"\n');
  assert.equal(read('.paircoach-dependencies/shared.py'), 'pass');
  assert.equal(existsSync(join(shadow.workspaceDirectory, '.env')), false);
  assert.equal(readFileSync(disk, 'utf8'), 'x = 0\n');
  assert.throws(() => store.refreshCompletion(shadow, authority), /Immutable/);
  const saved = { ...overlay.stamp, documentVersion: 2, baseDocumentVersion: 2 };
  assert.throws(() => store.assertAcknowledgedSnapshot(shadow, authority, overlay.stamp, saved), /disk bytes/);
  writeFileSync(disk, overlay.content);
  rescan();
  lease.overlays = [{ stamp: saved, content: overlay.content }];
  store.assertAcknowledgedSnapshot(shadow, authority, overlay.stamp, saved);
  assert.throws(() => store.assertIntegrity(structuredClone(shadow)));
  store.assertIntegrity(shadow);
});

test('one-use staged copy retains unchanged files and reconciles renamed and removed directories', async t => {
  const { store, authority, projectRoot, lease, disk, rescan } = snapshotFixture(t);
  const token = await store.stage(authority);
  const before = store.consumeStage(token, 'completion');
  assert.throws(() => store.consumeStage(token, 'completion'), /used/);
  const helper = join(before.workspaceDirectory, 'helper.py');
  const inode = lstatSync(helper).ino;
  const capture = store.captureSource(projectRoot);
  lease.overlays = [];
  rmSync(join(projectRoot, 'src'), { recursive: true });
  mkdirSync(join(projectRoot, 'new', 'sub'), { recursive: true });
  writeFileSync(join(projectRoot, 'new', 'sub', 'other.py'), 'print(1)');
  assert.throws(capture.assertCurrent, /changed/);
  rescan();
  const staged = await store.stageRead(authority);
  const after = store.refreshCompletion(before, authority, staged);
  assert.throws(() => store.refreshCompletion(after, authority, staged));
  assert.equal(lstatSync(helper).ino, inode);
  assert.equal(existsSync(disk), false);
  assert.equal(existsSync(join(after.workspaceDirectory, 'src')), false);
  assert.equal(readFileSync(join(after.workspaceDirectory, 'new/sub/other.py'), 'utf8'), 'print(1)');
  assert.throws(() => store.assertIntegrity(before));
  store.assertIntegrity(after);
  const changed = { ...after.manifest, directories: [...after.manifest.directories, 'NEW'] };
  assert.throws(() => planLanguageShadowDelta(after.manifest, changed), /colliding/);
  assert.throws(() => planLanguageShadowDelta(after.manifest, { ...after.manifest, directories: [] }), /parent/);
});

test('copy rejects inconsistent lease, overlay and dependency inventories before publication', async t => {
  const { store, authority, lease, owned, overlay, dependencies, projectRoot } = snapshotFixture(t);
  const create = () => store.materialize('completion', authority);
  lease.overlays = [overlay, overlay];
  assert.throws(create, /duplicate/);
  lease.overlays = [{ ...overlay, content: 'wrong' }];
  assert.throws(create, /stamp/);
  lease.overlays = [{ ...overlay, stamp: { ...overlay.stamp, sessionId: 'other' } }];
  assert.throws(create, /scope/);
  lease.overlays = [overlay];
  assert.throws(() => store.materialize('completion', { ...authority, isCurrent: () => false }), /Stale/);
  lease.dependencies = { root: projectRoot, files: [] };
  assert.throws(create, /separate/);
  lease.dependencies = { root: dependencies, files: [] };
  await assert.rejects(store.stageRead(authority), /inventory|manifest|trusted/);
  lease.dependencies = null;
  lease.identity.imageId = 'invalid';
  assert.throws(create, /identity/);
  assert.deepEqual(readdirSync(owned), []);
});

test('cancelled staged publication does not leave a writable tree behind', async t => {
  const { store, authority, lease, owned } = snapshotFixture(t);
  lease.dependencies = null;
  const token = await store.stage(authority);
  lease.leaseId = 'another';
  assert.throws(() => store.consumeStage(token, 'diagnostics'), /Changed/);
  assert.deepEqual(readdirSync(owned), []);
  const next = await store.stage(authority);
  store.discardStage(next);
  assert.throws(() => store.consumeStage(next, 'completion'), /used/);
  assert.deepEqual(readdirSync(owned), []);
});

test('bounded reads account for reservations, close on error and honour cancellation', async t => {
  const { disk } = snapshotFixture(t);
  assert.throws(() => readRegular(disk, -1), /budget/);
  assert.throws(() => readRegular(disk, 4), /oversize/);
  const job = { path: disk, limit: 6 };
  await assert.rejects(readLanguageFilesBounded([job], { workers: 0 }), /options/);
  await assert.rejects(readLanguageFilesBounded([job, job], { maxTotalBytes: 11 }), /budget/);
  await assert.rejects(readLanguageFilesBounded(Array(1)), /Invalid bounded language read request/);
  await assert.rejects(readLanguageFilesBounded([job], { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.deepEqual(await readLanguageFilesBounded([]), []);
  const controller = new AbortController();
  const pending = readLanguageFilesBounded([job], { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(readLanguageFilesBounded([{ ...job, limit: 1 }]));
  const result = await readLanguageFilesBounded([job, job], { workers: 1 });
  assert.deepEqual(result.map(bytes => bytes.toString()), ['x = 0\n', 'x = 0\n']);
});

test('a failed flush closes every temporary descriptor, including uncertain close callbacks', async t => {
  const { owned, authority, lease } = snapshotFixture(t);
  lease.dependencies = null;
  const descriptors: number[] = [];
  let closed = 0;
  const store = new LanguageShadowStore(owned, codec, undefined, {
    async open(path, flags, mode) {
      const fd = openSync(path, flags, mode);
      descriptors.push(fd);
      return fd;
    },
    async writeFile(fd, bytes) { writeFileSync(fd, bytes); },
    async chmod(fd, mode) { fchmodSync(fd, mode); },
    async sync() { throw new Error('test flush failure'); },
    async close(fd) {
      closed++;
      if (closed === 1) closeSync(fd);
      throw new Error('uncertain close');
    },
  });
  await assert.rejects(store.stage(authority), (error: AggregateError) => {
    assert.ok(error instanceof AggregateError);
    for (const failure of error.errors) {
      assert.deepEqual(failure.errors.map((e: Error) => e.message), ['test flush failure', 'uncertain close']);
    }
    return true;
  });
  assert.equal(closed, 2);
  for (const fd of descriptors) assert.throws(() => fstatSync(fd), { code: 'EBADF' });
  assert.deepEqual(readdirSync(owned), []);
});

test('source changes during staging or a failed atomic refresh invalidate the input', async t => {
  const { owned, authority, lease, disk, rescan, store, projectRoot } = snapshotFixture(t);
  const staged = await store.stage(authority);
  writeFileSync(disk, 'changed');
  assert.throws(() => store.consumeStage(staged, 'completion'), /source changed/);
  rescan();
  const stagedDeps = await store.stage(authority);
  writeFileSync(join(lease.dependencies!.root, 'shared.py'), 'changed');
  assert.throws(() => store.consumeStage(stagedDeps, 'completion'), /dependencies changed/);
  lease.dependencies = null;
  let fail = false;
  const unstable = new LanguageShadowStore(owned, codec, {
    policy: 'FILE_AND_DIRECTORY_FSYNC', directory() {},
    file(fd) { if (fail) throw new Error('test flush failure'); fsyncSync(fd); },
  });
  const shadow = unstable.materialize('completion', authority);
  const path = join(projectRoot, 'helper.py');
  writeFileSync(path, 'updated');
  rescan();
  fail = true;
  assert.throws(() => unstable.refreshCompletion(shadow, authority), /test flush failure/);
  assert.throws(() => unstable.assertIntegrity(shadow));
  assert.equal(readFileSync(path, 'utf8'), 'updated');
  assert.equal(readFileSync(join(shadow.workspaceDirectory, 'helper.py'), 'utf8'), 'y = 1\n');
});

test('private reader rejects invalid job identifiers and still serves the next matching request',async t=>{
  const {disk}=snapshotFixture(t);
  const worker=new Worker(new URL('../../src/server/language/LanguageBoundedRead.worker.mjs',import.meta.url),{execArgv:[]});
  t.after(async()=>{await worker.terminate();});
  const read=async(id:number,path=disk)=>{
    const message=once(worker,'message');
    worker.postMessage({type:'READ',id,path,limit:6});
    return (await message)[0];
  };
  for (const id of [-1,0.5,16000]) {
    const reply=await read(id);
    assert.equal(reply.data,undefined);
    assert.match(reply.error.message,/Invalid private read job/);
  }
  assert.equal((await read(0,disk+'.missing')).error.code,'ENOENT');
  const reply=await read(1);
  assert.equal(reply.id,1);
  assert.equal(reply.data.byteLength,reply.bytes+1);
  assert.equal(Buffer.from(reply.data,reply.offset,reply.bytes).toString(),'x = 0\n');
  const done=once(worker,'exit');worker.postMessage({type:'STOP'});
  assert.deepEqual(await done,[0]);
});

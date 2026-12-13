import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { SnapshotStorage, privateRead, SNAPSHOT_MAX_BYTES } from '../../src/server/SnapshotStorage';
import { fixture, code } from './helpers';

test('signed write/read share an exact byte budget; overflow creates no file', t => {
  const f = fixture(t), store = new SnapshotStorage(f.root, f.data, (p, m) => f.workspace._safePath(p, m));
  // Establish the normal lazy identity first.
  f.workspace.createSnapshot('Identity');
  const envelopeBytes = (value: unknown) => Buffer.byteLength(JSON.stringify({payload: JSON.stringify(value), mac: '0'.repeat(64)}));
  const value = {text: 'ą'.repeat(100)}, limit = envelopeBytes(value);
  const file = path.join(f.parent, 'exact.json');
  store.writeSigned(file, value, limit);
  assert.equal(fs.statSync(file).size, limit);
  assert.deepEqual(store.readSigned(file, limit), value);
  const oversized = path.join(f.parent, 'over.json');
  assert.throws(() => store.writeSigned(oversized, {text: value.text + 'x'}, limit), code('SNAPSHOT_MANIFEST_TOO_LARGE'));
  assert.equal(fs.existsSync(oversized), false);
  assert.throws(() => store.readSigned(file, limit - 1), code('RECOVERY_REQUIRED'));
});

test('a pinned snapshot read allocates by observed size and rejects a file that grows during the read', t => {
  const f = fixture(t);
  const file = path.join(f.parent, 'one-byte.bin');
  fs.writeFileSync(file, 'a', { mode: 0o600 });
  const inode = fs.statSync(file, { bigint: true }).ino;
  const readSync = fs.readSync;
  const buffers: number[] = [];
  let grow = false;
  t.mock.method(fs, 'readSync', (fd: number, buffer: NodeJS.ArrayBufferView, ...args: unknown[]) => {
    if (fs.fstatSync(fd, { bigint: true }).ino === inode) {
      buffers.push(buffer.byteLength);
      if (grow) {
        grow = false;
        fs.appendFileSync(file, 'b');
      }
    }
    return Reflect.apply(readSync, fs, [fd, buffer, ...args]);
  });
  syncBuiltinESMExports();

  assert.equal(privateRead(file, SNAPSHOT_MAX_BYTES).toString(), 'a');
  assert.ok(buffers.length > 0);
  assert.ok(buffers.every(bytes => bytes === 2), `read used buffers of ${buffers.join(', ')} bytes`);
  grow = true;
  assert.throws(() => privateRead(file, SNAPSHOT_MAX_BYTES), code('RECOVERY_REQUIRED'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'ab');
});

test('authenticated snapshot entries must still match the path, metadata and bytes', t => {
  const f = fixture(t);
  const snapshot = f.workspace.createSnapshot('Entry validation');
  const store = new SnapshotStorage(f.root, f.data, (p, m) => f.workspace._safePath(p, m));
  const file = path.join(f.data, 'snapshots-v1', snapshot.snapshotId, 'manifest.json');
  type Entry = { path: string; hash: string; mode: number; size: number };
  const manifest = store.readSigned<{ entries: Entry[] }>(file);
  const [entry, ...rest] = manifest.entries;
  for (const invalid of [null, { ...entry, path: 'other.ts' }, { ...entry, hash: 'invalid' },
    { ...entry, mode: -1 }, { ...entry, mode: 0o1000 }, { ...entry, size: -1 },
    { ...entry, size: SNAPSHOT_MAX_BYTES + 1 }, { ...entry, size: entry.size + 1 },
    { ...entry, hash: 'a'.repeat(64) }]) {
    fs.unlinkSync(file);
    store.writeSigned(file, { ...manifest, entries: [invalid, ...rest] });
    assert.throws(() => store.read(snapshot.snapshotId), code('RECOVERY_REQUIRED'), JSON.stringify(invalid));
  }
  assert.equal(f.bytes('a.ts').toString(), 'SNAP A\n');
});

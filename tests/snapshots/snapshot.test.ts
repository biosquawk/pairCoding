import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { WorkspaceService } from '../../src/server/WorkspaceService';
import { SnapshotStorage } from '../../src/server/SnapshotStorage';
import { SnapshotJournal } from '../../src/server/SnapshotJournal';
import { WriteGate } from '../../src/server/WriteGate';
import { buildContext } from '../../src/server/coach/context';
import { fixture, open, code } from './helpers';

// No existing oracle is changed; these exercise the actual service and real disk.
test('snapshot persistence: stable project identity, frozen bytes and independent return values across restart', t => {
  const f = fixture(t), projectId = f.workspace.projectId;
  const snapshot = f.workspace.createSnapshot('Frozen');
  assert.equal(snapshot.workspaceVersion, 0);
  assert.deepEqual(snapshot.paths, ['a.ts', 'b.ts']);
  const frozen = f.workspace.readSnapshot(snapshot.snapshotId);
  frozen.files[0].rawBase64 = 'tampered caller'; frozen.snapshot.paths.push('not-a-file');
  snapshot.paths.length = 0;
  f.write('a.ts', 'NEW AFTER FREEZE');
  assert.equal(Buffer.from(f.workspace.readSnapshot(snapshot.snapshotId).files[0].rawBase64!, 'base64').toString(), 'SNAP A\n');
  f.close();
  const restarted = open(f.root, f.data);
  try {
    assert.equal(restarted.workspace.projectId, projectId);
    assert.equal(restarted.workspace.listSnapshots().length, 1);
    assert.deepEqual(restarted.workspace.listSnapshots()[0].paths, ['a.ts', 'b.ts']);
    assert.equal(Buffer.from(restarted.workspace.readSnapshot(snapshot.snapshotId).files[0].rawBase64!, 'base64').toString(), 'SNAP A\n');
  } finally { restarted.close(); }
});

test('listing snapshots verifies payloads without creating base64 copies', t => {
  const raw = Buffer.from('snapshot list fixture\n');
  const f = fixture(t, { 'a.ts': raw });
  const snapshot = f.workspace.createSnapshot('Frozen');
  const encode = Buffer.prototype.toString;
  let base64Copies = 0;
  t.mock.method(Buffer.prototype, 'toString', function (this: Buffer, ...args: Parameters<Buffer['toString']>) {
    if (args[0] === 'base64' && this.equals(raw)) base64Copies++;
    return Reflect.apply(encode, this, args);
  });
  assert.deepEqual(f.workspace.listSnapshots(), [snapshot]);
  assert.equal(base64Copies, 0);
  assert.equal(f.workspace.readSnapshot(snapshot.snapshotId).files[0].rawBase64, Reflect.apply(encode, raw, ['base64']));
  assert.equal(base64Copies, 1);

  fs.writeFileSync(path.join(f.data, 'snapshots-v1', snapshot.snapshotId, '0.bin'), Buffer.alloc(raw.length, 0x78));
  assert.throws(() => f.workspace.listSnapshots(), code('RECOVERY_REQUIRED'));
});

test('coach context reads payloads only for the oldest and latest nineteen snapshots', t => {
  const f = fixture(t, { 'a.ts': 'snapshot selection fixture\n' });
  f.workspace.updateSettings({ ...f.workspace.settings, aiConsent: true });
  for (let i = 0; i < 23; i++) f.workspace.createSnapshot(`Backup ${i}`);
  const all = f.workspace.listSnapshots();
  const selected = [all[0], ...all.slice(-19)].map(snapshot => snapshot.snapshotId);
  const base = path.join(f.data, 'snapshots-v1');
  const read = fs.openSync;
  const opened: string[] = [];
  t.mock.method(fs, 'openSync', (file: fs.PathLike, ...args: unknown[]) => {
    if (typeof file === 'string' && file.startsWith(base + path.sep) && path.basename(file) === '0.bin') {
      opened.push(path.basename(path.dirname(file)));
    }
    return Reflect.apply(read, fs, [file, ...args]);
  });
  syncBuiltinESMExports();

  const context = () => buildContext(f.workspace, f.session.getSession(), [], null, []);
  assert.deepEqual(context().availableSnapshots?.map(snapshot => snapshot.snapshotId), selected);
  assert.deepEqual(opened, selected);
  fs.writeFileSync(path.join(base, all[1].snapshotId, '0.bin'), 'damaged old backup');
  assert.equal(context().availableSnapshots?.length, 20);
  assert.throws(() => f.workspace.listSnapshots(), code('RECOVERY_REQUIRED'));
  fs.writeFileSync(path.join(base, selected[0], '0.bin'), 'damaged visible backup');
  assert.throws(context, code('RECOVERY_REQUIRED'));
});

test('snapshot identity is stable even before first persistence; opening does not create private data', t => {
  const f = fixture(t), id = f.workspace.projectId;
  assert.deepEqual(fs.readdirSync(f.root).sort(), ['a.ts', 'b.ts']);
  assert.equal(fs.existsSync(f.data), false);
  f.close(); const again = open(f.root, f.data);
  try { assert.equal(again.workspace.projectId, id); } finally { again.close(); }
});

test('restore is gated, selective, creates durable before-image, advances versions and never resets timer', async t => {
  const f = fixture(t);
  const source = f.workspace.createSnapshot('Original');
  f.session.start(60000, true); f.session.timerAction('PAUSE', null);
  f.write('a.ts', 'WORK A\n'); f.write('b.ts', 'WORK B\n');
  const beforeVersion = f.workspace.workspaceVersion, documentVersion = f.workspace.getDocument('a.ts').version;
  const timer = f.session.getSession().timer;
  assert.throws(() => f.workspace.restoreSnapshot(source.snapshotId, ['a.ts'], f.auth()), code('WRITE_GATE_REQUIRED'));
  const events: any[] = []; f.workspace.on('external', e => events.push(e));
  const backup = await f.restore(source.snapshotId, ['a.ts']);
  assert.equal(backup.workspaceVersion, beforeVersion);
  assert.deepEqual(backup.paths, ['a.ts']);
  assert.equal(Buffer.from(f.workspace.readSnapshot(backup.snapshotId).files[0].rawBase64!, 'base64').toString(), 'WORK A\n');
  assert.equal(f.bytes('a.ts').toString(), 'SNAP A\n'); assert.equal(f.bytes('b.ts').toString(), 'WORK B\n');
  assert.ok(f.workspace.workspaceVersion > beforeVersion); assert.ok(f.workspace.getDocument('a.ts').version > documentVersion);
  assert.equal(f.workspace.listSnapshots().length, 2);
  assert.equal(events.length, 1); assert.equal(events[0].operation, 'UPDATED');
  const after = f.session.getSession().timer;
  assert.equal(after.elapsedMs, timer.elapsedMs); assert.equal(after.status, timer.status); assert.equal(after.limitMs, timer.limitMs);
  const settled = f.workspace.workspaceVersion; f.workspace.scanExternal(); assert.equal(f.workspace.workspaceVersion, settled, 'no own post-close ctime echo');
});

test('snapshot raw BOM/CRLF/binary and source mode are restored byte-for-byte, not re-encoded from live file', async t => {
  const raw = Buffer.from('\ufeffconst text = "ź";\r\n');
  const f = fixture(t, { 'a.ts': raw, 'binary.bin': Buffer.from([0xff, 0, 0xfe]) });
  fs.chmodSync(f.file('a.ts'), 0o640); f.workspace.scanExternal();
  const snapshot = f.workspace.createSnapshot('Raw');
  f.write('a.ts', 'new content'); fs.chmodSync(f.file('a.ts'), 0o600); fs.writeFileSync(f.file('binary.bin'), Buffer.from([1, 2])); f.workspace.scanExternal();
  await f.restore(snapshot.snapshotId, ['a.ts', 'binary.bin']);
  assert.deepEqual(f.bytes('a.ts'), raw); assert.deepEqual(f.bytes('binary.bin'), Buffer.from([0xff, 0, 0xfe]));
  assert.equal(fs.statSync(f.file('a.ts')).mode & 0o777, process.platform === 'win32' ? 0o666 : 0o640);
  assert.equal(f.workspace.getDocument('a.ts').utf8Bom, true); assert.equal(f.workspace.getDocument('a.ts').eol, 'CRLF');
});

test('explicit tombstone deletion and backup restoration create nested parents without full-tree reset', async t => {
  const f = fixture(t);
  const missing = f.workspace.createSnapshot('Absent', ['deep/file.ts']);
  assert.equal(f.workspace.readSnapshot(missing.snapshotId).files[0].rawBase64, null);
  fs.mkdirSync(f.file('deep')); fs.writeFileSync(f.file('deep/file.ts'), 'KEEP BEFORE DELETE'); fs.writeFileSync(f.file('new.ts'), 'UNSELECTED'); f.workspace.scanExternal();
  const backup = await f.restore(missing.snapshotId, ['deep/file.ts']);
  assert.equal(fs.existsSync(f.file('deep/file.ts')), false); assert.equal(f.bytes('new.ts').toString(), 'UNSELECTED');
  fs.rmdirSync(f.file('deep')); f.workspace.scanExternal();
  await f.restore(backup.snapshotId, ['deep/file.ts']);
  assert.equal(f.bytes('deep/file.ts').toString(), 'KEEP BEFORE DELETE'); assert.equal(f.bytes('new.ts').toString(), 'UNSELECTED');
});

test('empty project and explicit empty snapshot are supported but empty restore is rejected', async t => {
  const f = fixture(t, {}), a = f.workspace.createSnapshot('Empty');
  assert.deepEqual(a.paths, []); assert.deepEqual(f.workspace.readSnapshot(a.snapshotId).files, []);
  assert.deepEqual(f.workspace.createSnapshot('Also empty', []).paths, []);
  await assert.rejects(() => f.restore(a.snapshotId, []), code('INVALID_SNAPSHOT_PATHS'));
});

test('snapshot rejects tombstone ancestors separated by similar paths or case differences', t => {
  const f = fixture(t, {});
  for (const paths of [['folder', 'folder-backup', 'folder/lesson.ts'], ['Folder', 'folder/lesson.ts']]) {
    assert.throws(() => f.workspace.createSnapshot('Conflicting paths', paths), code('INVALID_SNAPSHOT_PATHS'));
  }
  assert.deepEqual(f.workspace.listSnapshots(), []);
  const compatible = ['folder-backup', 'folder/lesson.ts'];
  assert.deepEqual(f.workspace.createSnapshot('Independent paths', compatible).paths, compatible);
});

test('snapshot hard excludes secrets/cache independent of AI consent; explicit secret paths fail without publication', t => {
  const f = fixture(t, { 'a.ts': 'code', '.env.local': 'secret', 'a.pem': 'private', '.aws/credentials': 'password',
    'credentials.json': 'secret', '.git/config': 'private', 'node_modules/pkg/a.ts': 'cache' });
  assert.deepEqual(f.workspace.createSnapshot('Safe').paths, ['a.ts']);
  for (const p of ['.env.local', 'a.pem', '.aws/credentials', 'credentials.json']) assert.throws(() => f.workspace.createSnapshot('Bad', [p]), code('SNAPSHOT_PATH_FORBIDDEN'));
  assert.equal(f.workspace.listSnapshots().length, 1); assert.equal(f.bytes('.env.local').toString(), 'secret');
});

test('snapshot path/label/subset/version validation fails closed without changing task bytes', async t => {
  const f = fixture(t), s = f.workspace.createSnapshot('Valid', ['a.ts']);
  for (const label of ['', ' ', 'x'.repeat(201)]) assert.throws(() => f.workspace.createSnapshot(label));
  for (const paths of [['a.ts', 'a.ts'], ['a.ts', 'A.ts'], ['../outside'], ['CON'], ['/absolute'], ['a.ts/x'], ['dir', 'dir/file']]) assert.throws(() => f.workspace.createSnapshot('Bad', paths));
  await assert.rejects(() => f.restore(s.snapshotId, ['b.ts']), code('INVALID_SNAPSHOT_PATHS'));
  await assert.rejects(() => f.restore(s.snapshotId, ['a.ts'], -1), code('INVALID_VERSION'));
  assert.throws(() => f.workspace.readSnapshot('../no'), code('INVALID_SNAPSHOT_ID'));
  assert.throws(() => f.workspace.readSnapshot('00000000-0000-4000-8000-000000000001'), code('SNAPSHOT_NOT_FOUND'));
  assert.equal(f.bytes('a.ts').toString(), 'SNAP A\n'); assert.equal(f.workspace.workspaceVersion, 0);
});

test('oversize and hardlinked live files are never truncated/opened as snapshots', t => {
  const f = fixture(t);
  fs.writeFileSync(f.file('large.bin'), Buffer.alloc(1048577, 65)); f.workspace.scanExternal();
  assert.throws(() => f.workspace.createSnapshot('Large', ['large.bin']), code('FILE_TOO_LARGE'));
  assert.equal(fs.statSync(f.file('large.bin')).size, 1048577);
  fs.linkSync(f.file('a.ts'), path.join(f.parent, 'alias'));
  assert.throws(() => f.workspace.createSnapshot('Linked', ['a.ts']), code('UNSAFE_PATH'));
});

test('symlinked live leaf/ancestor and private snapshot material are rejected without reading outside', t => {
  const f = fixture(t);
  const snapshot = f.workspace.createSnapshot('Safe');
  const outside = path.join(f.parent, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'a.ts'), 'OUTSIDE');
  fs.symlinkSync(outside, f.file('linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => f.workspace.createSnapshot('No', ['linked/a.ts']), code('UNSAFE_PATH'));
  const bin = path.join(f.data, 'snapshots-v1', snapshot.snapshotId, '0.bin'); fs.unlinkSync(bin);
  fs.symlinkSync(path.join(outside, 'a.ts'), bin);
  assert.throws(() => f.workspace.readSnapshot(snapshot.snapshotId), code('RECOVERY_REQUIRED'));
  assert.equal(fs.readFileSync(path.join(outside, 'a.ts'), 'utf8'), 'OUTSIDE');
});

test('frozen read is independent of current public bytes/types, including a later symlink replacement', t => {
  const f = fixture(t), snapshot = f.workspace.createSnapshot('Frozen');
  fs.unlinkSync(f.file('a.ts')); fs.symlinkSync(f.file('b.ts'), f.file('a.ts'));
  assert.equal(Buffer.from(f.workspace.readSnapshot(snapshot.snapshotId).files[0].rawBase64!, 'base64').toString(), 'SNAP A\n');
});

for (const target of ['manifest.json', '0.bin']) test(`snapshot checksum/authentication rejects tampered ${target}`, t => {
  const f = fixture(t), s = f.workspace.createSnapshot('Authenticated');
  const file = path.join(f.data, 'snapshots-v1', s.snapshotId, target);
  if (target === 'manifest.json') {
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8')); const value = JSON.parse(envelope.payload); value.snapshot.label = 'forged'; envelope.payload = JSON.stringify(value); fs.writeFileSync(file, JSON.stringify(envelope));
  } else fs.writeFileSync(file, 'tampered');
  assert.throws(() => f.workspace.readSnapshot(s.snapshotId), code('RECOVERY_REQUIRED'));
  assert.equal(f.bytes('a.ts').toString(), 'SNAP A\n');
});

test('snapshot store cannot be reused by another root/project; no public bytes are touched', t => {
  const f = fixture(t); f.workspace.createSnapshot('First root');
  const other = path.join(f.parent, 'other'); fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'a.ts'), 'OTHER');
  const w = new WorkspaceService(other, f.data);
  try { assert.throws(() => w.listSnapshots(), code('RECOVERY_REQUIRED')); assert.throws(() => w.createSnapshot('Wrong root'), code('RECOVERY_REQUIRED')); }
  finally { w.close(); }
  assert.equal(fs.readFileSync(path.join(other, 'a.ts'), 'utf8'), 'OTHER'); assert.equal(f.bytes('a.ts').toString(), 'SNAP A\n');
});

test('stale proposal, wrong lease/session/epoch and coach restore produce no backup or task effect', async t => {
  const f = fixture(t), s = f.workspace.createSnapshot('Source');
  f.write('a.ts', 'WORK');
  await assert.rejects(() => f.restore(s.snapshotId, ['a.ts'], 0), code('WORKSPACE_VERSION_CONFLICT'));
  for (const [change, expected] of [[{ clientId: 'not-owner' }, 'LEASE_REQUIRED'], [{ sessionId: 'old' }, 'SESSION_MISMATCH'], [{ controlEpoch: -1 }, 'STALE_EPOCH'], [{ actor: 'COACH' }, 'WRITE_OWNER_CONFLICT']] as const) {
    await assert.rejects(() => f.gate.restoreSnapshot({ ...f.auth(), ...change, snapshotId: s.snapshotId, paths: ['a.ts'], expectedWorkspaceVersion: f.workspace.workspaceVersion }), code(expected));
  }
  assert.equal(f.workspace.listSnapshots().length, 1); assert.equal(f.bytes('a.ts').toString(), 'WORK');
});

test('late external change after earlier capture prevents publication with an old workspace version', t => {
  const f = fixture(t); let injected = false;
  f.workspace.on('snapshotCheckpoint', e => {
    if (e.phase === 'SNAPSHOT_FILE_CAPTURED' && e.index === 1) { injected = true; fs.writeFileSync(f.file('a.ts'), 'FOREIGN FIRST FILE'); }
  });
  assert.throws(() => f.workspace.createSnapshot('Must not publish'), code('DISK_CONFLICT'));
  assert.equal(injected, true); assert.equal(f.workspace.listSnapshots().length, 0);
  assert.ok(f.workspace.workspaceVersion > 0); assert.equal(f.bytes('a.ts').toString(), 'FOREIGN FIRST FILE');
});

test('capture revalidates whole workspace after private writes, including an unselected file', t => {
  const f = fixture(t); let captured = false, injected = false;
  f.workspace.on('snapshotCheckpoint', () => { captured = true; });
  const realSync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    realSync(fd);
    if (captured && !injected) { injected = true; fs.writeFileSync(f.file('b.ts'), 'FOREIGN UNSELECTED'); }
  }); syncBuiltinESMExports();
  assert.throws(() => f.workspace.createSnapshot('No stale tag', ['a.ts']), code('DISK_CONFLICT'));
  assert.equal(injected, true); assert.equal(f.workspace.listSnapshots().length, 0); assert.ok(f.workspace.workspaceVersion > 0);
});

test('real backup store failure blocks restore before any capture/publication', async t => {
  const f = fixture(t), source = f.workspace.createSnapshot('Source'); f.write('a.ts', 'WORK');
  let injected = false;
  const base = path.join(f.data, 'snapshots-v1'), held = path.join(f.data, 'held');
  f.workspace.on('snapshotCheckpoint', e => {
    if (e.phase === 'SNAPSHOT_FILE_CAPTURED' && !injected) { injected = true; fs.renameSync(base, held); fs.writeFileSync(base, 'not a directory'); }
  });
  await assert.rejects(() => f.restore(source.snapshotId, ['a.ts']), code('SNAPSHOT_BACKUP_FAILED'));
  assert.equal(injected, true); assert.equal(f.bytes('a.ts').toString(), 'WORK'); assert.equal(f.bytes('b.ts').toString(), 'SNAP B\n');
  assert.equal(fs.existsSync(f.file('.paircoach/snapshot-journal-v1')), false);
  fs.unlinkSync(base); fs.renameSync(held, base);
});

test('lease revocation after backup capture is checked before publication and leaves task bytes intact', async t => {
  const f = fixture(t), source = f.workspace.createSnapshot('Source'); f.write('a.ts', 'WORK');
  f.workspace.once('snapshotCheckpoint', () => f.session.releaseLease('tab'));
  await assert.rejects(() => f.restore(source.snapshotId, ['a.ts']), code('LEASE_REQUIRED'));
  assert.equal(f.bytes('a.ts').toString(), 'WORK'); assert.equal(f.workspace.listSnapshots().length, 1);
});

test('reentrant write/mutate/restore from changed/external listeners is blocked by shared workspace guard', async t => {
  const f = fixture(t), source = f.workspace.createSnapshot('Source'); let blocked = 0;
  const rejections: Promise<void>[] = [];
  const reenter = () => {
    assert.throws(() => f.gate.write({ ...f.auth(), path: 'b.ts', content: 'REENTER', baseVersion: 1 }), code('WORKSPACE_BUSY')); blocked++;
    assert.throws(() => f.gate.mutate({ ...f.auth(), operation: 'CREATE', path: 'new.ts', content: 'REENTER', baseVersion: null, newPath: null }), code('WORKSPACE_BUSY')); blocked++;
    rejections.push(assert.rejects(() => f.restore(source.snapshotId, ['b.ts']), code('WORKSPACE_BUSY'))); blocked++;
  };
  f.workspace.once('changed', reenter); f.write('a.ts', 'WORK');
  f.workspace.once('external', reenter); await f.restore(source.snapshotId, ['a.ts']);
  await Promise.all(rejections);
  assert.equal(blocked, 6); assert.equal(f.bytes('b.ts').toString(), 'SNAP B\n'); assert.equal(fs.existsSync(f.file('new.ts')), false);
});

test('authority revoked after the first publication rolls back instead of continuing a stale restore', async t => {
  const f = fixture(t), source = f.workspace.createSnapshot('Source'); f.write('a.ts', 'WORK A'); f.write('b.ts', 'WORK B');
  f.workspace.on('snapshotCheckpoint', e => { if (e.phase === 'PUBLISHED' && e.index === 0) f.session.releaseLease('tab'); });
  await assert.rejects(() => f.restore(source.snapshotId, ['a.ts', 'b.ts']), code('RESTORE_INCOMPLETE'));
  assert.equal(f.bytes('a.ts').toString(), 'WORK A'); assert.equal(f.bytes('b.ts').toString(), 'WORK B');
  assert.equal(f.workspace.listSnapshots().length, 2);
  f.session.claimLease('tab'); f.write('a.ts', 'AFTER ROLLBACK'); assert.equal(f.bytes('a.ts').toString(), 'AFTER ROLLBACK');
});

test('reentrant second Workspace/WriteGate instance for the same root cannot recover a live synchronous transaction', async t => {
  const f = fixture(t), source = f.workspace.createSnapshot('Source'); f.write('a.ts', 'WORK'); let checked = false;
  f.workspace.on('snapshotCheckpoint', e => {
    if (e.phase !== 'PREPARED') return;
    // No second instance may scan/recover a partially mutated root at construction.
    assert.throws(() => new WorkspaceService(f.root, f.data), code('WORKSPACE_BUSY'));
    checked = true;
  });
  await f.restore(source.snapshotId, ['a.ts']); assert.equal(checked, true); assert.equal(f.bytes('a.ts').toString(), 'SNAP A\n');
});

for (const operation of ['capture', 'publish', 'cleanup']) test(`unknown ${operation} syscall outcome is observed before rollback, never replayed`, async t => {
  const f = fixture(t), source = f.workspace.createSnapshot('Source'); f.write('a.ts', 'WORK A'); f.write('b.ts', 'WORK B');
  let count = 0;
  if (operation === 'capture') {
    f.workspace.on('snapshotCheckpoint', e => {
      // The REAL in-process syscall has returned, but no completion record exists.
      if (e.phase === 'CAPTURE_MOVE_RETURNED' && e.index === 0) { count++; throw Object.assign(Error('unknown native result'), {code: 'EIO'}); }
    });
  } else if (operation === 'publish') {
    const real = fs.linkSync;
    t.mock.method(fs, 'linkSync', (from: fs.PathLike, to: fs.PathLike) => {
      real(from, to);
      if (String(from).endsWith('0.forward')) { count++; throw Object.assign(Error('unknown link result'), { code: 'EIO' }); }
    });
  } else {
    const real = fs.unlinkSync;
    t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
      real(file);
      if (String(file).endsWith('0.forward')) { count++; throw Object.assign(Error('unknown cleanup result'), { code: 'EIO' }); }
    });
  }
  syncBuiltinESMExports();
  await assert.rejects(() => f.restore(source.snapshotId, ['a.ts', 'b.ts']), code('RESTORE_INCOMPLETE'));
  assert.equal(count, 1); assert.equal(f.bytes('a.ts').toString(), 'WORK A'); assert.equal(f.bytes('b.ts').toString(), 'WORK B');
});

test('late foreign source replacement at actual capture syscall survives publicly and in retained material; no success', async t => {
  const f = fixture(t), source = f.workspace.createSnapshot('Source'); f.write('a.ts', 'WORK A');
  let injected = false;
  f.workspace.on('snapshotCheckpoint', e => {
    if (e.phase === 'CAPTURE_MOVE_ARMED' && e.index === 0 && !injected) { injected = true; fs.unlinkSync(f.file('a.ts')); fs.writeFileSync(f.file('a.ts'), 'FOREIGN LATEST'); }
  });
  await assert.rejects(() => f.restore(source.snapshotId, ['a.ts']), code('RECOVERY_REQUIRED'));
  assert.equal(injected, true); assert.equal(f.bytes('a.ts').toString(), 'FOREIGN LATEST');
  const base = f.file('.paircoach/snapshot-journal-v1'), operation = fs.readdirSync(base).find(p => p.startsWith('transaction-'))!;
  assert.equal(fs.readFileSync(path.join(base, operation, '0.captured'), 'utf8'), 'FOREIGN LATEST');
  assert.throws(() => f.write('b.ts', 'MUST BLOCK'), code('RECOVERY_REQUIRED'));
});

test('no-clobber restore and rollback preserve an external destination created between capture and publication', async t => {
  const f = fixture(t), source = f.workspace.createSnapshot('Source'); f.write('a.ts', 'WORK A');
  f.workspace.on('snapshotCheckpoint', e => { if (e.phase === 'BEFORE_PUBLICATION') fs.writeFileSync(f.file('a.ts'), 'FOREIGN NEW PUBLIC', { flag: 'wx' }); });
  await assert.rejects(() => f.restore(source.snapshotId, ['a.ts']), code('RECOVERY_REQUIRED'));
  assert.equal(f.bytes('a.ts').toString(), 'FOREIGN NEW PUBLIC');
  const backup = f.workspace.listSnapshots().find(s => s.snapshotId !== source.snapshotId)!;
  assert.equal(Buffer.from(f.workspace.readSnapshot(backup.snapshotId).files[0].rawBase64!, 'base64').toString(), 'WORK A');
});

test('even a currently authorized COACH owner cannot execute restore', async t => {
  const f = fixture(t), source = f.workspace.createSnapshot('Source');
  f.workspace.updateSettings({ ...f.workspace.settings, aiConsent: true }); f.session.setAiStatus('READY'); f.session.start(null, true); f.session.acquireCoach('intervention');
  await assert.rejects(() => f.gate.restoreSnapshot({ ...f.auth(), actor: 'COACH', snapshotId: source.snapshotId, paths: ['a.ts'], expectedWorkspaceVersion: f.workspace.workspaceVersion }), code('COACH_RESTORE_FORBIDDEN'));
  assert.equal(f.workspace.listSnapshots().length, 1); assert.equal(f.bytes('a.ts').toString(), 'SNAP A\n');
});

test('restore backup revalidates earlier captured files after all files: foreign change leaves no task effect/journal', async t => {
  const f = fixture(t), source = f.workspace.createSnapshot('Source'); f.write('a.ts', 'WORK A'); f.write('b.ts', 'WORK B');
  f.workspace.on('snapshotCheckpoint', e => { if (e.phase === 'SNAPSHOT_FILE_CAPTURED' && e.index === 1) fs.writeFileSync(f.file('a.ts'), 'LATEST FOREIGN'); });
  await assert.rejects(() => f.restore(source.snapshotId, ['a.ts', 'b.ts']), code('DISK_CONFLICT'));
  assert.equal(f.bytes('a.ts').toString(), 'LATEST FOREIGN'); assert.equal(f.bytes('b.ts').toString(), 'WORK B');
  assert.equal(f.workspace.listSnapshots().length, 1); assert.equal(fs.existsSync(f.file('.paircoach/snapshot-journal-v1')), false);
});

test('final verification checks ALL published paths before COMMITTED, never just the last file', async t => {
  const f = fixture(t), source = f.workspace.createSnapshot('Source'); f.write('a.ts', 'WORK A'); f.write('b.ts', 'WORK B');
  f.workspace.on('snapshotCheckpoint', e => { if (e.phase === 'PUBLISHED' && e.index === 1) { fs.unlinkSync(f.file('a.ts')); fs.writeFileSync(f.file('a.ts'), 'LATEST FOREIGN'); } });
  await assert.rejects(() => f.restore(source.snapshotId, ['a.ts', 'b.ts']), code('RECOVERY_REQUIRED'));
  assert.equal(f.bytes('a.ts').toString(), 'LATEST FOREIGN');
  const base = f.file('.paircoach/snapshot-journal-v1'), operation = fs.readdirSync(base).find(n => n.startsWith('transaction-'))!;
  assert.equal(fs.existsSync(path.join(base, operation, 'COMMITTED')), false);
  assert.equal(f.workspace.listSnapshots().length, 2);
});

test('sequential replay using the original proposal version is rejected before a second backup; transport outcome dedupe remains K', async t => {
  const f = fixture(t), source = f.workspace.createSnapshot('Source'); f.write('a.ts', 'WORK');
  const originalVersion = f.workspace.workspaceVersion;
  await f.restore(source.snapshotId, ['a.ts'], originalVersion);
  await assert.rejects(() => f.restore(source.snapshotId, ['a.ts'], originalVersion), code('WORKSPACE_VERSION_CONFLICT'));
  assert.equal(f.workspace.listSnapshots().length, 2);
});

test('malformed snapshot manifest fails as RECOVERY_REQUIRED, never a raw JSON exception', t => {
  const f = fixture(t), source = f.workspace.createSnapshot('Source');
  fs.writeFileSync(path.join(f.data, 'snapshots-v1', source.snapshotId, 'manifest.json'), '{');
  assert.throws(() => f.workspace.readSnapshot(source.snapshotId), code('RECOVERY_REQUIRED'));
});

test('snapshot capture reads sibling names once per pass and still detects a concurrent edit', t => {
  const f = fixture(t,{});
  const paths = Array.from({length:80}, (_,i) => 'siblings/file' + i + '.ts');
  const folder = path.dirname(f.file(paths[0]));
  fs.mkdirSync(folder);
  for (const p of paths) fs.writeFileSync(f.file(p),'original');
  f.workspace.scanExternal();
  const original = fs.readdirSync;
  let listings = 0;
  t.mock.method(fs,'readdirSync',(dir:string,...args:[])=>{
    if (dir===folder) listings++;
    return original(dir,...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(f.workspace.createSnapshot('Batch',paths).paths.length,paths.length);
    assert.ok(listings<=12, 'directory listings for 80 files: '+listings);
    f.workspace.once('snapshotCheckpoint',()=>fs.writeFileSync(f.file(paths[0]),'changed'));
    assert.throws(()=>f.workspace.createSnapshot('Race',paths),code('DISK_CONFLICT'));
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test('a valid signature cannot turn a missing manifest, version or invalid file mode into a usable snapshot', t => {
  const f=fixture(t);
  const snapshot=f.workspace.createSnapshot('Validation');
  const store=new SnapshotStorage(f.root,f.data,(p,m)=>f.workspace._safePath(p,m));
  const file=path.join(f.data,'snapshots-v1',snapshot.snapshotId,'manifest.json');
  const original=store.readSigned<{snapshot:object;entries:object[]}>(file);
  for (const invalid of [null,{...original,snapshot:null},
    ...[{workspaceVersion:-1},{workspaceVersion:'5'},{label:'  '},{createdAt:'not a date'}].map(change=>({
      ...original,snapshot:{...original.snapshot,...change},
    })),
    ...[{mode:-1},{mode:0o1000},{hash:['0'.repeat(64)]},{size:-1}].map(change=>({
      ...original,entries:[{...original.entries[0],...change},...original.entries.slice(1)],
    })),
  ]) {
    fs.unlinkSync(file);
    store.writeSigned(file,invalid);
    assert.throws(()=>f.workspace.readSnapshot(snapshot.snapshotId),code('RECOVERY_REQUIRED'));
  }
});

test('recovery cannot delete a newly restored file on contradictory evidence of a prior file',async t=>{
  const f=fixture(t,{'a.ts':'lesson'});
  const lesson=f.workspace.createSnapshot('Lesson',['a.ts']);
  fs.unlinkSync(f.file('a.ts'));f.workspace.scanExternal();
  await f.restore(lesson.snapshotId,['a.ts']);
  const safe=(p:string,m?:boolean)=>f.workspace._safePath(p,m);
  const store=new SnapshotStorage(f.root,f.data,safe);
  const journal=new SnapshotJournal(store,safe,()=>{});
  const dir=path.join(journal.base,fs.readdirSync(journal.base).find(n=>n.startsWith('transaction-'))!);
  const file=path.join(dir,'intent.json');
  const intent=store.readSigned<{entries:{originalMtime:string|null}[]}>(file);
  assert.equal(intent.entries[0].originalMtime,null);
  fs.unlinkSync(path.join(dir,'COMMITTED')); // simulate interruption just before the terminal marker
  fs.unlinkSync(file);
  store.writeSigned(file,{...intent,entries:[{...intent.entries[0],originalMtime:'123'}]});
  assert.throws(()=>journal.recover(),code('RECOVERY_REQUIRED'));
  assert.equal(f.bytes('a.ts').toString(),'lesson');
  fs.unlinkSync(file);store.writeSigned(file,intent);
  journal.recover();
  assert.equal(fs.existsSync(f.file('a.ts')),false);
});

test('unjoined capture permits recovery only after its in-process owner is gone',async t=>{
  const f=fixture(t,{'a.ts':'lesson'});
  const lesson=f.workspace.createSnapshot('Lesson',['a.ts']);
  await f.write('a.ts','student');
  await f.restore(lesson.snapshotId,['a.ts']);
  const safe=(p:string,m?:boolean)=>f.workspace._safePath(p,m);
  const store=new SnapshotStorage(f.root,f.data,safe);
  const journal=new SnapshotJournal(store,safe,()=>{});
  const dir=path.join(journal.base,fs.readdirSync(journal.base).find(n=>n.startsWith('transaction-'))!);
  const file=path.join(dir,fs.readdirSync(dir).find(n=>n.endsWith('.move-pending'))!);
  const record=store.readSigned<{backend:string;ownerPid:number}>(file);
  fs.unlinkSync(path.join(dir,'COMMITTED'));
  fs.unlinkSync(file+'.joined');
  for(const pending of [record,{...record,backend:'legacy'},{...record,ownerPid:0}]) {
    fs.unlinkSync(file);
    store.writeSigned(file,pending);
    assert.throws(()=>journal.recover(),code('RECOVERY_REQUIRED'));
    assert.equal(f.bytes('a.ts').toString(),'lesson');
    assert.equal(fs.existsSync(file+'.joined'),false);
  }
  const gone=childProcess.spawnSync(process.execPath,['-e','']);
  assert.equal(gone.status,0);
  fs.unlinkSync(file);
  store.writeSigned(file,{...record,ownerPid:gone.pid});
  journal.recover();
  assert.equal(fs.existsSync(file+'.joined'),true);
  assert.equal(f.bytes('a.ts').toString(),'student');
});

test('first durable open rejects malformed or unrelated legacy evidence without publishing a key',t=>{
  const f=fixture(t);
  const safe=(p:string,m?:boolean)=>f.workspace._safePath(p,m);
  const lazy=new SnapshotStorage(f.root,f.data,safe);
  const file=f.file('.paircoach/workspace-v1.json');
  const scope={root:f.root,projectId:lazy.projectId,files:[{path:'a.ts',version:1,stamp:'7:8:9:10:11:12'}]};
  for(const invalid of [{...scope,projectId:'unknown'},{...scope,files:[...scope.files,{path:'b.ts',version:1,stamp:'bad'}]}]){
    assert.throws(()=>new SnapshotStorage(f.root,f.data,safe,invalid),code('RECOVERY_REQUIRED'));
    assert.equal(fs.existsSync(file),false);
  }
  const saved=new SnapshotStorage(f.root,f.data,safe,scope);
  assert.equal(saved.projectId,lazy.projectId);
  assert.equal(new SnapshotStorage(f.root,f.data,safe,scope).projectId,saved.projectId);
});

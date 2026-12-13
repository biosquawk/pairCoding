import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { drainSteps } from './SnapshotSteps';
import { AppError } from './errors';
import { atomicNoReplace, prepareAtomicNoReplace } from './AtomicNoReplace';
import { SnapshotStorage, type FrozenFile, type Identity, type SnapshotImage, isSnapshotImage, identity, sameIdentity, validIdentity, privateDirectory,
  privateRead, privateWrite, syncDirectory, sha256, missing, snapshotFailure, SNAPSHOT_MAX_BYTES } from './SnapshotStorage';

export type RestoreBefore = FrozenFile & { identity: Identity | null; mtimeNs: string | null };
type Entry = { path: string; before: SnapshotImage | null; after: SnapshotImage | null; original: Identity | null;
  originalMtime: string | null; forward: Identity | null; rollback: Identity | null };
type Intent = { format: number; id: string; binding: unknown; backupId: string; ownerPid: number; entries: Entry[] };
type SignedIntent = { intent: Intent; bytes: Buffer };
const operationName = /^transaction-([0-9a-f-]{36})$/;

function checkOwnership(identity: Identity | null, hasImage: boolean): void {
  const valid = hasImage
    ? identity && typeof identity.dev === 'string' && typeof identity.ino === 'string' && validIdentity(identity)
    : identity === null;
  if (!valid) throw snapshotFailure('Invalid journal ownership metadata.');
}

function checkJournalImage(file: string, image: SnapshotImage | null): void {
  if (image === null) return;
  if (!isSnapshotImage(image)) throw snapshotFailure('Invalid journal image.');
  const raw = privateRead(file, SNAPSHOT_MAX_BYTES);
  if (raw.length !== image.size || sha256(raw) !== image.hash) throw snapshotFailure('Journal image checksum mismatch.');
}

function checkBackupEntry(entry: Entry, backup: FrozenFile): void {
  const hash = backup.rawBase64 === null ? null : sha256(Buffer.from(backup.rawBase64, 'base64'));
  if (backup.path !== entry.path || backup.mode !== (entry.before?.mode ?? null) || hash !== (entry.before?.hash ?? null))
    throw snapshotFailure('Before-image does not match durable backup.');
}

/** No forward replay. All captured entries are retained, even after a clean rollback/commit. */
export class SnapshotJournal {
  readonly base: string;
  private settled = new Map<string, string>();
  constructor(private readonly store: SnapshotStorage, private readonly safePath: (p: string, missing?: boolean) => string,
    private readonly checkpoint: (phase: string, index: number) => void) {
    this.base = path.join(store.privateRoot, 'snapshot-journal-v1');
  }

  private operations(): string[] { return drainSteps(this.operationSteps()); }

  private *operationSteps(): Generator<void, string[], void> {
    try { privateDirectory(this.base); } catch (e) { if (missing(e)) return []; throw e; }
    const names = fs.readdirSync(this.base);
    if (names.some(n => !operationName.test(n) && !/^\.prepare-[0-9a-f-]{36}$/.test(n))) throw snapshotFailure(`Unknown journal material in ${this.base}.`);
    for (const name of names.filter(n => n.startsWith('.prepare-'))) {
      const preparing = privateDirectory(path.join(this.base, name));
      if (fs.readdirSync(preparing).some(n => /\.(captured|undone)$|\.foreign-|^(COMMITTED|ROLLED_BACK)$/.test(n))) {
        throw snapshotFailure('A preparation directory contains mutation evidence; preserve and inspect it before writing.');
      }
      yield;
    }
    return names.filter(n => operationName.test(n)).sort().map(n => path.join(this.base, n));
  }

  hasPending(): boolean { return drainSteps(this.pendingSteps()); }

  *pendingSteps(): Generator<void, boolean, void> {
    for (const directory of yield* this.operationSteps()) {
      const stamp = this.terminalStamp(directory);
      if (this.settled.get(directory) === stamp) { yield; continue; }
      const { intent } = this.header(directory);
      if (!(yield* this.terminalSteps(directory, intent))) return true;
      this.settled.set(directory, stamp);
      yield;
    }
    return false;
  }

  private terminalStamp(directory: string): string {
    privateDirectory(directory);
    return ['', 'intent.json', 'COMMITTED', 'ROLLED_BACK'].map(name => {
      try {
        const s = fs.lstatSync(path.join(directory, name), { bigint: true });
        return [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs, s.nlink].join(':');
      } catch (e) { if (missing(e)) return 'MISSING'; throw e; }
    }).join('|');
  }

  private exists(file: string): boolean {
    privateDirectory(path.dirname(file));
    try { fs.lstatSync(file); return true; } catch (e) { if (missing(e)) return false; throw e; }
  }

  private terminal(directory: string, intent: Intent): boolean { return drainSteps(this.terminalSteps(directory, intent)); }

  private *terminalSteps(directory: string, intent: Intent): Generator<void, boolean, void> {
    yield* this.activeMoveSteps(directory, false);
    let terminal = false;
    for (const state of ['COMMITTED', 'ROLLED_BACK']) if (this.exists(path.join(directory, state))) {
      const marker = this.store.readSigned<{ id: string; state: string; binding: unknown }>(path.join(directory, state), 8192);
      this.store.assertBinding(marker?.binding);
      if (marker.id !== intent.id || marker.state !== state || terminal) throw snapshotFailure('Inconsistent journal terminal markers.');
      terminal = true;
    }
    return terminal;
  }

  private marker(directory: string, intent: Intent, state: string): void {
    const temp = path.join(directory, '.marker-' + randomUUID());
    this.store.writeSigned(temp, { id: intent.id, state, binding: this.store.binding }, 8192);
    privateDirectory(directory);
    fs.linkSync(temp, path.join(directory, state));
    fs.unlinkSync(temp);
    syncDirectory(directory);
    this.settled.set(directory, this.terminalStamp(directory));
  }

  private header(directory: string): SignedIntent {
    privateDirectory(directory);
    const { value: intent, bytes } = this.store.readSignedRecord<Intent>(path.join(directory, 'intent.json'));
    if (intent?.format !== 1 || path.basename(directory) !== 'transaction-' + intent.id ||
        !Number.isSafeInteger(intent.ownerPid) || intent.ownerPid <= 0 || !Array.isArray(intent.entries) || !intent.entries.length ||
        intent.entries.some(entry => typeof entry?.path !== 'string')) throw snapshotFailure('Invalid journal intent.');
    this.store.assertBinding(intent.binding);
    this.store.paths(intent.entries.map(e => e.path), false, false);
    return { intent, bytes };
  }

  private *loadSteps(directory: string, signed: SignedIntent): Generator<void, SignedIntent, void> {
    const { intent } = signed;
    // Backup is independently authenticated and is a complete before-image of this transaction.
    const backup = yield* this.store.readSteps(intent.backupId);
    if (backup.files.length !== intent.entries.length) throw snapshotFailure('Journal backup mismatch.');
    for (const [index, entry] of intent.entries.entries()) {
      const hasBeforeImage = entry.before !== null;
      checkOwnership(entry.original, hasBeforeImage);
      checkOwnership(entry.rollback, hasBeforeImage);
      checkOwnership(entry.forward, entry.after !== null);
      const validTime = hasBeforeImage
        ? typeof entry.originalMtime === 'string' && /^\d+$/.test(entry.originalMtime)
        : entry.originalMtime === null;
      if (!validTime) throw snapshotFailure('Invalid journal ownership metadata.');
      this.checkImages(directory, index, entry);
      checkBackupEntry(entry, backup.files[index]);
      yield;
    }
    return signed;
  }

  private checkImages(directory: string, i: number, e: Entry): void {
    checkJournalImage(path.join(directory, `${i}.before`), e.before);
    checkJournalImage(path.join(directory, `${i}.after`), e.after);
  }

  private file(relative: string): string { this.store.assertBinding(this.store.binding); return this.safePath(relative, true); }

  private matches(file: string, id: Identity | null, image: SnapshotImage | null, links = 1, mtime?: string): boolean {
    if (!id || !image) return false;
    const s = fs.lstatSync(file, { bigint: true });
    if (!s.isFile() || s.isSymbolicLink() || !sameIdentity(s, id) || s.nlink < 1n || s.nlink > BigInt(links) ||
        s.size !== BigInt(image.size) || Number(s.mode & 0o777n) !== image.mode || (mtime !== undefined && String(s.mtimeNs) !== mtime)) return false;
    // The same bounded/pinned read rules apply to public paths (ancestry is checked by file()).
    return sha256(privateRead(file, SNAPSHOT_MAX_BYTES, links)) === image.hash;
  }

  private assertFile(file: string, id: Identity | null, image: SnapshotImage | null, links = 1, mtime?: string): void {
    if (!this.matches(file, id, image, links, mtime)) throw snapshotFailure(`Unexpected inode/bytes at ${file}; preserve public paths and all captures.`);
  }

  private *prepareSteps(before: RestoreBefore[], after: FrozenFile[], backupId: string): Generator<void, SignedIntent & { directory: string }, void> {
    privateDirectory(this.base, true);
    const id = randomUUID();
    const staging = privateDirectory(path.join(this.base, '.prepare-' + id), true);
    const entries: Entry[] = [];
    for (const [i, b] of before.entries()) {
      const a = after[i];
      const image = (f: FrozenFile, name: string): SnapshotImage | null => {
        if (f.rawBase64 === null) return null;
        const bytes = Buffer.from(f.rawBase64, 'base64');
        privateWrite(path.join(staging, name), bytes);
        return { hash: sha256(bytes), mode: f.mode!, size: bytes.length };
      };
      const beforeImage = image(b, `${i}.before`), afterImage = image(a, `${i}.after`);
      const forward = afterImage ? privateWrite(path.join(staging, `${i}.forward`), Buffer.from(a.rawBase64!, 'base64'), a.mode!) : null;
      const rollback = beforeImage ? privateWrite(path.join(staging, `${i}.rollback`), Buffer.from(b.rawBase64!, 'base64'), b.mode!) : null;
      entries.push({ path: b.path, before: beforeImage, after: afterImage, original: b.identity, originalMtime: b.mtimeNs, forward, rollback });
      yield;
    }
    const intent: Intent = { format: 1, id, binding: this.store.binding, backupId, ownerPid: process.pid, entries };
    const bytes = this.store.writeSigned(path.join(staging, 'intent.json'), intent);
    const directory = path.join(this.base, 'transaction-' + id);
    fs.renameSync(staging, directory); syncDirectory(this.base);
    return { directory, intent, bytes };
  }

  private requireStoppedOwner(pending: {backend?: string; ownerPid?: number}) {
    if (pending.backend !== 'inprocess-v1' || !Number.isSafeInteger(pending.ownerPid) || pending.ownerPid! <= 0) throw snapshotFailure('Legacy/unknown native worker may be in flight; preserve all material.');
    let live = false;
    try { process.kill(pending.ownerPid!, 0); live = true; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') live = true; }
    if (live) throw snapshotFailure('Another process may still own this in-process move; never race a live writer.');
  }

  private *activeMoveSteps(directory: string, reconcile: boolean): Generator<void, void, void> {
    privateDirectory(directory);
    // New in-process calls cannot outlive their backend. Legacy child-helper records
    // without JOINED remain genuinely ambiguous and must never be guessed/replayed.
    for (const name of fs.readdirSync(directory).filter(name => name.endsWith('.move-pending'))) {
      const file = path.join(directory, name);
      const pending = this.store.readSigned<{binding: unknown; backend?: string; ownerPid?: number}>(file, 8192);
      this.store.assertBinding(pending?.binding);
      let joined: unknown;
      try { joined = this.store.readSigned(file + '.joined', 8192); }
      catch (error) {
        if (!missing(error)) throw error;
        this.requireStoppedOwner(pending);
        if (reconcile) this.store.writeSigned(file + '.joined', pending, 8192);
        joined = pending;
      }
      if (JSON.stringify(joined) !== JSON.stringify(pending)) throw snapshotFailure('Native move completion does not match its durable intent.');
      yield;
    }
  }

  private captureNoReplace(directory: string, i: number, from: string, to: string, undo: boolean, authorize: () => void): void {
    const id = randomUUID();
    const pending = path.join(directory, `${i}.${undo ? 'undo' : 'capture'}.${id}.move-pending`);
    const record = { id, binding: this.store.binding, index: i, undo, ownerPid: process.pid, backend: 'inprocess-v1' };
    this.store.writeSigned(pending, record, 8192);
    try {
      this.checkpoint(undo ? 'UNDO_MOVE_ARMED' : 'CAPTURE_MOVE_ARMED', i);
      authorize();
      atomicNoReplace(from, to);
      this.checkpoint(undo ? 'UNDO_MOVE_RETURNED' : 'CAPTURE_MOVE_RETURNED', i);
    } finally {
      // Control returned from the synchronous native call (or no call was made).
      // SIGKILL skips this append: once that backend is dead, startup can reconcile
      // actual inodes automatically, because there is no external helper to orphan.
      this.store.writeSigned(pending + '.joined', record, 8192);
    }
    this.checkpoint(undo ? 'UNDO_MOVE_JOINED' : 'CAPTURE_MOVE_JOINED', i);
  }

  /** A private alias is removed only after BOTH aliases have been validated. */
  private publish(directory: string, i: number, e: Entry, rollback: boolean): void {
    const id = rollback ? e.rollback : e.forward, image = rollback ? e.before : e.after;
    const stage = path.join(directory, `${i}.${rollback ? 'rollback' : 'forward'}`);
    this.assertFile(stage, id, image);
    const absolute = this.file(e.path);
    fs.linkSync(stage, absolute); // no-clobber, including a file appearing after all prechecks
    syncDirectory(path.dirname(absolute));
    this.cleanAlias(stage, e, id, image);
  }

  private cleanAlias(stage: string, e: Entry, id: Identity | null, image: SnapshotImage | null): void {
    if (!this.exists(stage)) return;
    this.assertFile(stage, id, image, 2);
    this.assertFile(this.file(e.path), id, image, 2);
    fs.unlinkSync(stage); syncDirectory(path.dirname(stage));
    // No pinned handle survives this method. ctime is read only after the last close.
    this.assertFile(this.file(e.path), id, image);
  }

  private parents(relative: string, authorize: () => void): void {
    const parts = relative.split('/').slice(0, -1);
    for (let n = 1; n <= parts.length; n++) {
      const directory = this.file(parts.slice(0, n).join('/'));
      authorize();
      if (!fs.existsSync(directory)) { fs.mkdirSync(directory, { mode: 0o700 }); syncDirectory(path.dirname(directory)); }
      this.file(parts.slice(0, n).join('/'));
    }
  }

  /** A late foreign regular inode captured by THIS live syscall is put back no-clobber.
   * The captured inode is retained regardless. Startup never guesses this provenance from JSON. */
  private returnLateCapture(directory: string, i: number, e: Entry): void {
    const captured = path.join(directory, `${i}.captured`);
    if (!this.exists(captured) || fs.existsSync(this.file(e.path))) return;
    const stat = fs.lstatSync(captured, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.isSymbolicLink() || stat.size > BigInt(SNAPSHOT_MAX_BYTES)) return;
    if (sameIdentity(stat, e.original!) && this.matches(captured, e.original, e.before, 1, e.originalMtime!)) return;
    const raw = privateRead(captured, SNAPSHOT_MAX_BYTES);
    const image = { hash: sha256(raw), size: raw.length, mode: Number(stat.mode & 0o777n) };
    const stage = path.join(directory, `${i}.foreign-${randomUUID()}`);
    const id = privateWrite(stage, raw, image.mode);
    // Recheck ancestry and vacancy immediately before no-clobber publication.
    fs.linkSync(stage, this.file(e.path));
    syncDirectory(path.dirname(this.file(e.path)));
    this.cleanAlias(stage, e, id, image);
  }

  private *verifyPublicPaths(directory: string, intent: Intent, published: boolean): Generator<void, void, void> {
    for (const [i, entry] of intent.entries.entries()) {
      if (entry.before) this.assertFile(path.join(directory, i + '.captured'), entry.original, entry.before, 1, entry.originalMtime!);
      const file = this.file(entry.path);
      if (published && entry.after) this.assertFile(file, entry.forward, entry.after);
      else if (fs.existsSync(file)) throw snapshotFailure(published ? 'Deleted path reappeared.' : 'Public path appeared after capture.');
      yield;
    }
  }

  *runSteps(before: RestoreBefore[], after: FrozenFile[], backupId: string, authorize: () => void, preflight: () => Generator<void, void, void>): Generator<void, void, void> {
    authorize();
    prepareAtomicNoReplace(); // before any journal/public effect; addon/library/symbol failure is fail-closed
    authorize();
    const { directory, intent, bytes } = yield* this.prepareSteps(before, after, backupId);
    let started = false;
    let captureAttempt = -1;
    try {
      this.checkpoint('PREPARED', -1);
      yield* preflight();
      this.assertUnchangedIntent(directory, bytes);
      authorize();
      for (const [i, e] of intent.entries.entries()) {
        authorize();
        const absolute = this.file(e.path);
        if (e.before) {
          this.assertFile(absolute, e.original, e.before, 1, e.originalMtime!);
          const capture = path.join(directory, `${i}.captured`);
          if (this.exists(capture)) throw snapshotFailure('Capture slot already exists.');
          privateDirectory(directory); this.file(e.path); authorize();
          started = true; captureAttempt = i;
          this.captureNoReplace(directory, i, absolute, capture, false, authorize); // one OS no-replace move
          syncDirectory(directory); syncDirectory(path.dirname(absolute));
          this.assertFile(capture, e.original, e.before, 1, e.originalMtime!);
          captureAttempt = -1;
        } else if (fs.existsSync(absolute)) throw new AppError(409, 'DISK_CONFLICT', 'A tombstone path appeared before capture.');
        this.checkpoint('CAPTURED', i);
        yield;
      }
      // Recheck every captured original and every public vacancy, not just the last file.
      yield* this.verifyPublicPaths(directory, intent, false);
      authorize();
      this.checkpoint('BEFORE_PUBLICATION', -1);
      this.assertUnchangedIntent(directory, bytes);
      for (const [i, e] of intent.entries.entries()) {
        authorize();
        if (e.after) { started = true; this.parents(e.path, authorize); this.publish(directory, i, e, false); }
        this.checkpoint('PUBLISHED', i);
        yield;
      }
      yield* this.verifyPublicPaths(directory, intent, true);
      this.assertUnchangedIntent(directory, bytes);
      authorize();
      this.marker(directory, intent, 'COMMITTED');
      this.checkpoint('COMMITTED', -1);
    } catch (error) {
      if (captureAttempt >= 0) {
        try { this.returnLateCapture(directory, captureAttempt, intent.entries[captureAttempt]); }
        catch { /* Never conceal the primary error; the actual capture remains retained. */ }
      }
      // A durable commit is NEVER rolled back, even if an observer subsequently throws.
      try {
        if (!(yield* this.terminalSteps(directory, intent))) {
          this.assertUnchangedIntent(directory, bytes);
          if (!started) this.marker(directory, intent, 'ROLLED_BACK'); // known zero task effects in this live invocation
          else yield* this.rollbackSteps(directory, yield* this.loadSteps(directory, { intent, bytes }));
        }
      } catch (recoveryError) {
        const failure = snapshotFailure(`Restore requires recovery in ${directory}. Copy material to NEW names before manual resolution; do not delete markers/captures.`);
        failure.cause = recoveryError; throw failure;
      }
      if (started) {
        const failure = new AppError(409, 'RESTORE_INCOMPLETE', `Restore did not return success; material retained in ${directory}.`);
        failure.cause = error; throw failure;
      }
      throw error;
    }
  }

  private assertUnchangedIntent(directory: string, bytes: Buffer): void {
    this.store.assertBinding(this.store.binding);
    if (!privateRead(path.join(directory, 'intent.json'), bytes.length).equals(bytes))
      throw snapshotFailure('Journal intent changed during recovery.');
  }

  private *rollbackSteps(directory: string, { intent, bytes }: SignedIntent): Generator<void, void, void> {
    yield* this.activeMoveSteps(directory, true);
    this.checkpoint('ROLLBACK_BEGIN', -1);
    for (let i = intent.entries.length - 1; i >= 0; i--) {
      this.assertUnchangedIntent(directory, bytes);
      this.rollbackFile(directory, i, intent.entries[i]);
      this.checkpoint('ROLLED_BACK_FILE', i);
      yield;
    }
    this.checkpoint('ROLLBACK_BEFORE_DONE', -1);
    this.assertUnchangedIntent(directory, bytes);
    for (const [i, e] of intent.entries.entries()) {
      const captured = this.exists(path.join(directory, `${i}.captured`));
      if (captured) this.assertFile(path.join(directory, `${i}.captured`), e.original, e.before, 1, e.originalMtime!);
      if (e.before) this.assertFile(this.file(e.path), captured ? e.rollback : e.original, e.before, 1, captured ? undefined : e.originalMtime!);
      else if (fs.existsSync(this.file(e.path))) throw snapshotFailure('A rolled-back tombstone path reappeared.');
      yield;
    }
    // Final validation yields between files. Recheck the exact signed intent before settlement.
    this.assertUnchangedIntent(directory, bytes);
    this.marker(directory, intent, 'ROLLED_BACK');
    this.checkpoint('ROLLED_BACK', -1);
  }

  private rollbackFile(directory: string, index: number, entry: Entry): void {
    this.checkImages(directory, index, entry);
    const capture = path.join(directory, `${index}.captured`), undo = path.join(directory, `${index}.undone`);
    const captured = this.exists(capture), undone = this.exists(undo);
    let absolute = this.file(entry.path);
    if (captured) this.assertFile(capture, entry.original, entry.before, 1, entry.originalMtime!);
    if (undone) this.assertFile(undo, entry.forward, entry.after, 1);
    if (entry.before && !captured) {
      // This entry never crossed its capture boundary.
      this.assertFile(absolute, entry.original, entry.before, 1, entry.originalMtime!);
      return;
    }
    if (fs.existsSync(absolute)) {
      // A prior rollback may have left its own publication alias.
      if (entry.before && this.matches(absolute, entry.rollback, entry.before, 2)) {
        this.cleanAlias(path.join(directory, `${index}.rollback`), entry, entry.rollback, entry.before);
        return;
      }
      this.assertFile(absolute, entry.forward, entry.after, 2);
      this.cleanAlias(path.join(directory, `${index}.forward`), entry, entry.forward, entry.after);
      if (undone) throw snapshotFailure('Both forward public and undo capture exist.');
      absolute = this.file(entry.path);
      this.assertFile(absolute, entry.forward, entry.after);
      privateDirectory(directory);
      this.captureNoReplace(directory, index, absolute, undo, true, () => this.store.assertBinding(this.store.binding));
      syncDirectory(directory);
      syncDirectory(path.dirname(absolute));
      this.assertFile(undo, entry.forward, entry.after);
      this.checkpoint('ROLLBACK_CAPTURED', index);
    }
    if (entry.before) {
      this.assertFile(capture, entry.original, entry.before, 1, entry.originalMtime!);
      this.parents(entry.path, () => this.store.assertBinding(this.store.binding));
      this.publish(directory, index, entry, true);
    }
  }

  recover(): void {
    for (const directory of this.operations()) {
      const signed = this.header(directory);
      const { intent } = signed;
      if (this.terminal(directory, intent)) continue;
      if (intent.ownerPid !== process.pid) {
        let live = false;
        try { process.kill(intent.ownerPid, 0); live = true; }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') live = true; }
        if (live) throw snapshotFailure('Another process may still own this restore; never roll back a live writer.');
      }
      drainSteps(this.rollbackSteps(directory, drainSteps(this.loadSteps(directory, signed))));
    }
  }
}

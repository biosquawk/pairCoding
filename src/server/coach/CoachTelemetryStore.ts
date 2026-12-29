import fs from 'node:fs';
import path from 'node:path';
import type { CoachCall } from '../../shared/coach-observability';
import { JournalLease } from '../runtime-coordinator/JournalLease';
import { canonicalDirectory, privateDirectory, readRecord, syncDirectory } from '../runtime-coordinator/storage';

export const segmentLimit = 2 * 1024 * 1024;
export const queueLimit = 2 * 1024 * 1024;

export interface StoredCall {
  version: 1;
  fileHash12: string | null;
  call: CoachCall;
}

/** One owner serializes history and outbox updates. A crashed writer releases the lock in the kernel. */
export class CoachTelemetryStore {
  private readonly lease: JournalLease;
  private readonly current: string;
  private readonly previous: string;
  private readonly outbox: string;
  private size = 0;
  private generation = 1;
  private readonly index = new Map<string, { event: StoredCall; generation: number }>();

  constructor(private readonly directory: string, private readonly bytes = segmentLimit) {
    fs.mkdirSync(path.dirname(directory), {recursive: true, mode: 0o700});
    privateDirectory(directory);
    this.current = path.join(directory, 'calls.jsonl');
    this.previous = path.join(directory, 'calls.previous.jsonl');
    this.outbox = path.join(directory, 'outbox.json');
    this.lease = new JournalLease(path.join(directory, 'writer.lock'));
    try {
      this.restore(this.previous, 0);
      this.size = this.restore(this.current, 1);
    } catch (error) {
      this.lease.close();
      throw error;
    }
  }

  private restore(file: string, generation: number): number {
    const data = readRecord(file, this.bytes, true);
    if (!data) return 0;
    const complete = data.lastIndexOf(10) + 1;
    if (complete < data.length && generation === 1) {
      // Remove only the torn final line before the next append.
      const fd = fs.openSync(file, fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try { fs.ftruncateSync(fd, complete); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    for (const line of data.subarray(0, complete).toString('utf8').trimEnd().split('\n')) {
      if (!line) continue;
      const event: StoredCall = JSON.parse(line);
      if (event.version !== 1 || !/^[0-9a-f]{12}$/.test(event.call?.callHash12)) throw Error('OBSERVABILITY_STORAGE_FORMAT');
      this.index.set(event.call.callHash12, { event, generation });
    }
    return complete;
  }

  values(): StoredCall[] { return [...this.index.values()].map(item => item.event); }

  append(event: StoredCall): boolean {
    const line = JSON.stringify(event) + '\n';
    const length = Buffer.byteLength(line);
    if (length > this.bytes) return false;
    this.lease.assertCurrent();
    canonicalDirectory(this.directory);
    if (this.size + length > this.bytes) {
      fs.renameSync(this.current, this.previous);
      this.generation++;
      this.size = 0;
      for (const [id, item] of this.index) if (item.generation < this.generation - 1) this.index.delete(id);
      syncDirectory(this.directory);
    }
    const fd = fs.openSync(this.current, fs.constants.O_WRONLY | fs.constants.O_APPEND |
      fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      const file = fs.fstatSync(fd);
      if (!file.isFile() || file.nlink !== 1 || file.size !== this.size) throw Error('OBSERVABILITY_STORAGE_CHANGED');
      fs.writeFileSync(fd, line);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (this.size === 0) syncDirectory(this.directory);
    this.size += length;
    this.index.set(event.call.callHash12, {event, generation: this.generation});
    return true;
  }

  readQueue(): {rows: CoachCall[]; metricsPending: boolean} {
    const bytes = readRecord(this.outbox, queueLimit, true);
    if (!bytes) return {rows: [], metricsPending: false};
    const value = JSON.parse(bytes.toString('utf8'));
    // Existing trace-only queues are replayed in the new format.
    const queue = Array.isArray(value) ? {rows:value, metricsPending:false} : value;
    if (!Array.isArray(queue?.rows) || typeof queue.metricsPending !== 'boolean' ||
        queue.rows.some((row: CoachCall) => !/^[0-9a-f]{12}$/.test(row?.callHash12)))
      throw Error('OBSERVABILITY_OUTBOX_FORMAT');
    return queue;
  }

  writeQueue(bytes: string): void {
    if (Buffer.byteLength(bytes) > queueLimit) throw Error('OBSERVABILITY_OUTBOX_LIMIT');
    this.lease.assertCurrent();
    // Exactly one staging filename, including after a crash.
    const staging = this.outbox + '.next';
    try { fs.unlinkSync(staging); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const fd = fs.openSync(staging, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(staging, this.outbox);
    syncDirectory(this.directory);
  }

  close(): void { this.lease.close(); }
}

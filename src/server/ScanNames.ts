import * as fs from 'node:fs';
import { AppError } from './errors';

// Scoped to a single read traversal. Authorization, mutation, and recovery
// always use fresh directory listings. Never reuse file metadata or bytes.
export class ScanNames {
  private readonly folders = new Map<string, {stamp: string; first: Map<string, string>}>();

  lookup(directory: string, lower: string) {
    const stat = fs.lstatSync(directory, {bigint: true});
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new AppError(403, 'UNSAFE_PATH', 'Directory changed during traversal.');
    }
    const stamp = [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size, stat.mode].join(':');
    const previous = this.folders.get(directory);
    if (previous?.stamp === stamp) return previous.first.get(lower);
    const first = new Map<string, string>();
    for (const name of fs.readdirSync(directory)) {
      const key = name.toLowerCase();
      if (!first.has(key)) first.set(key, name);
    }
    this.folders.set(directory, {stamp, first});
    return first.get(lower);
  }
}

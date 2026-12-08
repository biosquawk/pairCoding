import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRecord, privateDirectory, readRecord, replaceRecord, sha256 } from '../runtime-coordinator/storage';

const config = Buffer.from('mcp_servers = {}\nsandbox_mode = "read-only"\ncli_auth_credentials_store = "file"\n');

export function durableCodexHome(desk: string): string {
  const root = process.env.PAIRCOACH_CODEX_STATE || path.join(os.homedir(), '.paircoach-codex');
  return path.join(root, sha256(desk));
}

/** Reuse CLI-owned state and refresh only the single imported credential file. */
export async function prepareCodexHome(directory: string): Promise<void> {
  privateDirectory(directory);
  const configuration = path.join(directory, 'config.toml');
  const current = readRecord(configuration, 4096, true);
  if (!current) createRecord(configuration, config);
  else if (!current.equals(config)) replaceRecord(configuration, config);
  const source = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
  const original = await fs.realpath(source).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!original) return;
  const target = path.join(directory, 'auth.json');
  const stored = readRecord(target, 1024 * 1024, true);
  if (stored && (await fs.stat(target)).mtimeMs >= (await fs.stat(original)).mtimeMs) return;
  const auth = readRecord(original, 1024 * 1024)!;
  if (stored) replaceRecord(target, auth); else createRecord(target, auth);
}

export function codexChildEnvironment(scratch: string, directory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'LANG', 'LC_ALL']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return { ...env, HOME: directory, USERPROFILE: directory, CODEX_HOME: directory, TMPDIR: scratch, TMP: scratch, TEMP: scratch, NO_COLOR: '1' };
}

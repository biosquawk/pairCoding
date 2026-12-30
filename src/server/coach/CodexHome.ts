import { httpKeyVariable } from './credentials';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { JournalLease } from '../runtime-coordinator/JournalLease';
import { createRecord, privateDirectory, readRecord, replaceRecord, sha256 } from '../runtime-coordinator/storage';

const config = Buffer.from('mcp_servers = {}\nsandbox_mode = "read-only"\ncli_auth_credentials_store = "file"\n');

export function durableCodexHome(desk: string): string {
  const root = process.env.PAIRCOACH_CODEX_STATE || path.join(os.homedir(), '.paircoach-codex');
  return path.join(root, sha256(desk));
}

export function sharedCodexHome(): string {
  return path.join(process.env.PAIRCOACH_CODEX_STATE || path.join(os.homedir(), '.paircoach-codex'), 'auth-home');
}

const authLimit = 1024 * 1024;
const writeRecord = (file: string, value: Buffer, current: Buffer | null) =>
  current ? replaceRecord(file, value) : createRecord(file, value);

function prepareConfiguration(directory: string): void {
  privateDirectory(directory);
  const configuration = path.join(directory, 'config.toml');
  const current = readRecord(configuration, 4096, true);
  if (!current) createRecord(configuration, config);
  else if (!current.equals(config)) replaceRecord(configuration, config);
}

/** Serialize Codex processes so they cannot race to refresh the same OAuth login. */
export async function acquireCodexHome(signal: AbortSignal) {
  const started = performance.now();
  const directory = sharedCodexHome();
  privateDirectory(path.dirname(directory));
  privateDirectory(directory);
  let lease: JournalLease;
  for (;;) {
    signal.throwIfAborted();
    try { lease = new JournalLease(path.join(directory, 'auth.lock')); break; }
    catch (error) {
      if (!(error instanceof Error) || !/live kernel owner/.test(error.message)) throw error;
      await delay(50, undefined, { signal });
    }
  }
  const authWaitMs = Math.round(performance.now() - started);
  try {
    prepareConfiguration(directory);
    const credentials = await prepareCredentials(directory);
    return {
      directory, authWaitMs, shouldRetryAuth: credentials.shouldRetry,
      billingMode(): 'subscription' | 'payg_api' | null {
        try {
          const value = readRecord(path.join(directory, 'auth.json'), authLimit, true);
          if (!value) return null;
          const auth = JSON.parse(value.toString('utf8'));
          if (auth?.auth_mode === 'chatgpt' || auth?.auth_mode === 'chatgptAuthTokens') return 'subscription';
          if (auth?.auth_mode === 'apikey' || typeof auth?.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY) return 'payg_api';
          // Older ChatGPT CLI files omit auth_mode.
          if (auth?.tokens?.access_token) return 'subscription';
        } catch { /* Missing or unreadable auth metadata cannot determine billing. */ }
        return null;
      },
      async close() {
        try { lease.assertCurrent(); credentials.sync(); } finally { lease.close(); }
      },
    };
  } catch (error) {
    lease.close();
    throw error;
  }
}

async function prepareCredentials(directory: string): Promise<{ shouldRetry(): boolean; sync(): void }> {
  const unchanged = { shouldRetry: () => false, sync() {} };
  const source = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
  const original = await fs.realpath(source).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!original) return unchanged;
  const target = path.join(directory, 'auth.json');
  if (original === target) return unchanged;
  const auth = readRecord(original, authLimit)!;
  const stored = readRecord(target, authLimit, true);
  const differed = !!stored && !stored.equals(auth);
  if (!stored?.equals(auth)) writeRecord(target, auth, stored);
  return {
    shouldRetry() {
      try {
        const current = readRecord(original, authLimit, true);
        return !!current && (differed || !current.equals(auth));
      } catch { return false; }
    },
    sync() {
      const refreshed = readRecord(target, authLimit, true);
      if (!refreshed || refreshed.equals(auth)) return;
      const host = readRecord(original, authLimit, true);
      // The host CLI has its own lifecycle. A concurrent host login wins.
      if (host?.equals(auth)) replaceRecord(original, refreshed);
    },
  };
}

export function codexChildEnvironment(scratch: string, directory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const keyName = httpKeyVariable()?.toUpperCase();
  for (const name of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'LANG', 'LC_ALL', 'SystemDrive', 'APPDATA', 'LOCALAPPDATA',
    'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy',
    'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    if (name.toUpperCase() !== keyName && process.env[name] !== undefined) env[name] = process.env[name];
  }
  return { ...env, HOME: directory, USERPROFILE: directory, CODEX_HOME: directory, TMPDIR: scratch, TMP: scratch, TEMP: scratch, NO_COLOR: '1' };
}

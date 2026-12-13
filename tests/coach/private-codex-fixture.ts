import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before } from 'node:test';

// Synthetic providers exercise the real credential and rollout paths.
// Give each test file its own home, including when run directly with node --test.
export function usePrivateCodexFixture(): void {
  const keys = ['CODEX_HOME', 'PAIRCOACH_CODEX_STATE'] as const;
  const previous = keys.map(key => process.env[key]);
  let directory: string | undefined;
  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'paircoach-codex-fixture-'));
    process.env.CODEX_HOME = path.join(directory, 'account');
    process.env.PAIRCOACH_CODEX_STATE = path.join(directory, 'managed');
  });
  after(async () => {
    for (const [index, key] of keys.entries()) {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });
}

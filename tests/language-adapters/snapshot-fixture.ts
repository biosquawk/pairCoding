import type { TestContext } from 'node:test';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as codec from '../../src/language/uriCodec';
import { LanguageShadowStore, type ShadowIdentity, type TrustedLanguageSnapshot } from '../../src/server/language/LanguageShadowStore';
import { sha256 } from '../../src/server/language/LanguageProcessJournal';
import { hash, stamp } from '../runtime-contract/fixtures';

export function snapshotFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'paircoach-copy-'));
  t.after(() => {
    if (process.platform === 'win32') {
      for (const entry of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
        const path = join(root, entry);
        if (lstatSync(path).isFile()) chmodSync(path, 0o600);
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const owned = dir('private'), projectRoot = dir('project'), dependencies = dir('deps');
  const store = new LanguageShadowStore(owned, codec);
  const model = stamp();
  const { projectId, sessionId, profileId, configurationGeneration, providerGeneration, shadowGeneration, connectionGeneration } = model;
  const identity: ShadowIdentity = {
    projectId, sessionId, profileId, configurationGeneration, providerGeneration, shadowGeneration, connectionGeneration,
    provider: 'pylsp', imageId: 'sha256:' + hash, toolchainSha256: hash, dependencyManifestSha256: hash, analysisSettingsSha256: hash,
  };
  const disk = join(projectRoot, model.path), content = 'x = "😀"\r\n';
  mkdirSync(join(projectRoot, 'src'));
  writeFileSync(disk, 'x = 0\n');
  writeFileSync(join(projectRoot, '.env'), 'private');
  writeFileSync(join(projectRoot, 'helper.py'), 'y = 1\n');
  writeFileSync(join(dependencies, 'shared.py'), 'pass');
  const overlay = { stamp: { ...model, contentSha256: codec.contentSha256(content) }, content };
  const lease: TrustedLanguageSnapshot = {
    projectRoot, identity, leaseId: 'v1', files: store.captureSource(projectRoot).files, overlays: [overlay],
    dependencies: { root: dependencies, files: [{ path: 'shared.py', sha256: sha256('pass'), bytes: 4 }] },
  };
  const authority = { capture: () => lease, isCurrent: (snapshot: TrustedLanguageSnapshot) => snapshot === lease };
  function rescan() {
    lease.files = store.captureSource(projectRoot).files;
    lease.leaseId += 'x';
  }
  return { root, owned, store, projectRoot, dependencies, overlay, disk, lease, authority, rescan };
}

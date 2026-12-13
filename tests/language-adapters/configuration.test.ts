import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, ftruncateSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash, profile } from '../runtime-contract/fixtures';
import { snapshotFixture } from './snapshot-fixture';
import { buildLanguageProviderConfiguration, readLanguageProviderConfiguration,
  type TrustedPreparedLanguageDependencies } from '../../src/server/language/LanguageProviderConfiguration';
import { LanguageBootPublisher } from '../../src/server/language/LanguageBootPublisher';

const prepared = (family: TrustedPreparedLanguageDependencies['family']): TrustedPreparedLanguageDependencies => ({
  family, workingDirectory: '.', toolchainSha256: hash, dependencySha256: hash,
  files: ['tools.json', 'dependencies-prepared.json',
    ...(family === 'python' ? ['site-packages/lib.py'] : ['effective-pom.xml', 'm2/a.jar'])]
    .map(path=>({path, bytes: 42, sha256: hash})),
});

test('legacy configuration reads only own fields under the matching workspace', () => {
  const config = buildLanguageProviderConfiguration(profile(), { ...prepared('python'), workingDirectory:'folder/example 1' });
  assert.equal(config.expectedProjectUri, 'file:///workspace/folder/example%201');
  assert.deepEqual(readLanguageProviderConfiguration(config, 'workspace/workspaceFolders', {}), [
    {uri:'file:///workspace', name:'PairCoach'}]);
  const read = (...items: unknown[]) => readLanguageProviderConfiguration(config, 'workspace/configuration', { items });
  const result = read({ section: 'pylsp.plugins.jedi.extra_paths', scopeUri: config.expectedProjectUri },
    { section: 'pylsp.plugins.pycodestyle.enabled' }, {section: 'toString'}, { section: 'pylsp..plugins' },
    { section: 'pylsp', scopeUri:'file:///elsewhere' }, {}, null, [], { section: 1 });
  assert.deepEqual(result, [['/workspace/folder/example 1','/workspace/.paircoach-dependencies/site-packages'],
    false,null,null,null,config.settings,null,null,null]);
  assert.throws(() => read(...Array(33)), /Invalid/);
  assert.throws(() => readLanguageProviderConfiguration(config, 'workspace/configuration', null), /Invalid/);
});

test('an inventory must be complete, unique and from the requested runtime family', () => {
  const deps=prepared('python');
  for (const files of [[], deps.files.slice(0,2), [...deps.files,deps.files[0]], [{...deps.files[0],bytes:-1}]]) {
    assert.throws(()=>buildLanguageProviderConfiguration(profile(), {...deps,files}));
  }
  assert.throws(()=>buildLanguageProviderConfiguration(profile(),prepared('java-maven')), /Invalid/);
  assert.throws(()=>buildLanguageProviderConfiguration(profile('java-maven'),{
    ...prepared('java-maven'),files:prepared('java-maven').files.slice(0,-1) }), /Maven/);
});

test('offline boot file publication binds a single immutable configuration to its copy', t => {
  const { lease, store, authority } = snapshotFixture(t);
  const config = buildLanguageProviderConfiguration(profile('java-maven'), prepared('java-maven'));
  Object.assign(lease.identity,{provider:config.provider,analysisSettingsSha256:config.analysisSettingsSha256});
  const copy = store.materialize('diagnostics',authority);
  const publisher = new LanguageBootPublisher(shadow=>store.assertIntegrity(shadow));
  const publication = publisher.publish(copy,config);
  assert.ok(Object.isFrozen(publication.files));
  publisher.assertPublished(copy, config, publication);
  const file=join(copy.bootDirectory,'maven-settings.xml');
  assert.match(readFileSync(file,'utf8'), /<offline>true<\/offline>/);
  assert.throws(()=>publisher.publish(copy,config), /already published/);
  assert.throws(()=>publisher.assertPublished(copy,config,structuredClone(publication)), /foreign/);
  assert.throws(()=>publisher.assertLaunchFiles({...config,argv:[]},publication), /foreign/);
  chmodSync(file,0o600);
  writeFileSync(file,'broken');
  assert.throws(()=>publisher.assertLaunchFiles(config,publication), /tampered/);
});

test('invalid file names or settings hashes poison only the failed publication', t => {
  const { lease, store, authority } = snapshotFixture(t);
  const config = buildLanguageProviderConfiguration(profile(),prepared('python'));
  lease.identity.analysisSettingsSha256=config.analysisSettingsSha256;
  const publisher = new LanguageBootPublisher(shadow=>store.assertIntegrity(shadow));
  const invalid: Partial<typeof config>[] = [{bootFiles:{'con.txt':'unused'}}, {argv:[]},
    {settings:{changed:true}}, {bootFiles:{'language-launch.json':''}}];
  for (const bad of invalid) {
    const copy=store.materialize('completion',authority);
    assert.throws(()=>publisher.publish(copy,{...config,...bad}), /configuration/);
    assert.deepEqual(readdirSync(copy.bootDirectory),[]);
    assert.throws(()=>publisher.publish(copy,config), /publication failed/);
  }
  const clean=store.materialize('completion',authority);
  const publication=publisher.publish(clean,config);
  chmodSync(publication.manifestPath,0o600);
  writeFileSync(publication.manifestPath,'changed');
  assert.throws(()=>publisher.assertLaunchFiles(config,publication),/tampered/);
});

test('publication detects a changed output both during file flush and after directory flush', t => {
  const { lease, store, authority } = snapshotFixture(t);
  const config = buildLanguageProviderConfiguration(profile(),prepared('python'));
  lease.identity.analysisSettingsSha256=config.analysisSettingsSha256;
  for (const stage of ['file', 'directory']) {
    const copy=store.materialize('completion',authority);
    const publisher = new LanguageBootPublisher(shadow=>store.assertIntegrity(shadow), {
      policy:'FILE_AND_DIRECTORY_FSYNC',
      file(fd) { if (stage === 'file') ftruncateSync(fd,0); },
      directory(path) {
        const output=join(path,'language-launch.json');
        chmodSync(output,0o600);
        writeFileSync(output,'changed');
      },
    });
    assert.throws(()=>publisher.publish(copy,config),stage === 'file' ? /during publication/ : /readback mismatch/);
    assert.throws(()=>publisher.publish(copy,config),/publication failed/);
  }
});

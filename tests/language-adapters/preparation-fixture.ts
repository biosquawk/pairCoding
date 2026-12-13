import type { TestContext } from 'node:test';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import pins from '../../runtimes/production-inputs.lock.json';
import type { ResolvedRuntime } from '../../src/server/runtime-config';
import { PreparedLanguageImageVerifier } from '../../src/server/language/PreparedLanguageImage';
import type { LanguageProjectScope } from '../../src/server/language/ports';
import type { RegistrySnapshot } from '../../src/server/language/LanguageFeatureRegistry';
import type { SelectedLanguageLease } from '../../src/server/language/SelectedCacheLanguageAuthority';
import type { VerifiedPreparedCache } from '../../src/server/runtime-coordinator/PreparedRuntimeResolver';
import { hash, profile, testsOnly } from '../runtime-contract/fixtures';
import { snapshotFixture } from './snapshot-fixture';

const imageId = 'sha256:' + hash;
const digest = 'sha256:' + 'b'.repeat(64);
const engine = { ID:'unit', ServerVersion:'1', OSType:'linux', Architecture:'x86_64' };
const javaProfiles = ([11,17,21,27] as const).map(compilerRelease => ({
  ...profile('java-maven'), compilerRelease, expectedTools:[{name:'javac', version:compilerRelease+'.0.1'}],
}));
const packages = Object.fromEntries(pins.language.artifacts.filter(a => a.kind === 'language-wheel').map(a => [a.name,a.version]));
const inventory = { python:pins.language.pylsp.pythonVersion, packages };
const javaTools = [{name:'java',version:'27.0.1'}, ...javaProfiles.map(p => ({
  name:'target-javac-'+p.compilerRelease, version:p.expectedTools[0].version,
}))];
const pythonTools = [{name:'python',version:inventory.python},
  ...['jedi','pyflakes','python-lsp-server'].map(name=>({name,version:packages[name]}))];

function probe(name: string, stdout: string, id: number) {
  return { name:'paircoach-stage09-language-'+name, stdout, stderr:'', status:'TOOL_PROBE_PASS_REMOVED',
    container:{Id:id.toString(16).padStart(64,'0'), State:{Running:false,ExitCode:0}, Config:{Image:imageId,
      Labels:{'paircoach.installation':'stage09-runtime-assets','paircoach.role':'language-tool-probe'}}} };
}

/** Archived producer data, synthetic IDs and a read-only in-memory CLI. */
export function preparationFixture(t: TestContext, java = false) {
  const copy = snapshotFixture(t);
  const { root, projectRoot, owned, lease:{ leaseId, files, overlays, dependencies } } = copy;
  const active = profile(java ? 'java-maven' : 'python');
  if (!dependencies || !active.language.imageLockKey) throw Error('Missing archived fixture data');
  const languageImage = { key:active.language.imageLockKey, image:'local:language', imageId, digest,
    tools:structuredClone(java ? javaTools : pythonTools) };
  const image = { ...languageImage, key:active.imageLockKey, image:'local:run', imageId:'sha256:'+'c'.repeat(64), tools:active.expectedTools };
  const runtime: ResolvedRuntime = {
    configurationGeneration:'cfg1', configPath:join(root,'runtime.json'), workspaceRoot:projectRoot, profile:active, image, languageImage,
    catalog:{schemaVersion:1, profiles:structuredClone(javaProfiles)}, imageLock:{schemaVersion:1,images:[image,languageImage]},
    config:{schemaVersion:1, activeProfile:active.id, workspaceRoot:projectRoot, runtimeCatalog:'catalog.json', imageLock:'lock.json',
      languageFeatures:{completion:true,diagnostics:true}, execution:{backend:'docker',pullPolicy:'never'}},
  };
  const tools = java ? javaTools.map(({name,version}, idx)=>({
    ...probe(idx ? name : 'jdt-server-java',idx ? 'javac '+version : 'openjdk version "'+version+'"',idx+1), version,
  })) : [{...probe('python-pylsp-inventory',JSON.stringify(inventory),1),inventory}];
  const receipt = {key:languageImage.key, imageTag:languageImage.image, engine, observedImage:{Id:imageId},
    status:'BUILT_TOOLS_CHECKED_NOT_LSP_FUNCTIONAL_ACCEPTANCE', tools};
  const path = join(root,'language.json');
  const save = (...language:unknown[])=>writeFileSync(path,JSON.stringify({language}));
  save(receipt);
  const inspected = { Id:imageId, Os:'linux', Architecture:'amd64', Config:{User:'10001:10001',Entrypoint:[]},
    RepoDigests:['local/language@'+digest] };
  const responses:unknown[] = [engine, [inspected], engine];
  const calls:string[][] = [];
  const verifier = new PreparedLanguageImageVerifier(path, {async run(args){
    calls.push([...args]);
    return { exitCode:0, stdout:JSON.stringify(responses.shift()), stderr:'' };
  }});
  const scope:LanguageProjectScope = {projectId:'p1',sessionId:'s1',profile:active,configurationGeneration:'cfg1',
    providerGeneration:'provider1',shadowGeneration:'shadow1',connectionGeneration:'c1',shadowDirectory:owned};
  const snapshot:RegistrySnapshot = {revision:leaseId, documents:overlays.map(d=>({...d, reason:'TYPING'}))};
  const lease:SelectedLanguageLease = {installationId:'unit',runtime,run:testsOnly(),
    source:{projectRoot,leaseId,files,overlays}, assertCurrent(){}, assertRetainedCurrent(){}};
  const cache:VerifiedPreparedCache = {
    outputRoot:root,preparationProjectRoot:join(root,'archived'),engineId:engine.ID,image,caches:[],
    cacheRoot:dependencies.root,family:java?'java-maven':'python',workingDirectory:'.',dependencySha256:hash,
    toolchainSha256:hash,files:dependencies.files,inventorySha256:hash,
  };
  return {...copy, runtime,receipt,save,inspected,responses,calls,verifier,scope,snapshot,lease,cache,
    verify:()=>verifier.verify(runtime,engine.ID,lease)};
}

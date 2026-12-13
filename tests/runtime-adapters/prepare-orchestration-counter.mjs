// UNIT phase orchestration only. Exact operator source, injected preparation/language producers,
// intercepted Docker calls and isolated real filesystem. Never real assets or runtime evidence.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import childProcess from 'node:child_process';
import {createRequire, syncBuiltinESMExports} from 'node:module';
import assert from 'node:assert/strict';
const repo=path.resolve('.'),tmp=fs.mkdtempSync(path.join(process.env.TMPDIR,'prepare-orchestration-')),fixture=path.join(tmp,'installed'),root=path.join(tmp,'operator');
// Use the checked-in producer validation and dispatcher identity. Supply only
// the two synthetic tool entries to the isolated process instead of copying
// scripts and replacing the validation, preparation and language modules.
process.on('exit',()=>fs.rmSync(tmp,{recursive:true,force:true}));
const lockPath=path.join(repo,'runtimes/production-inputs.lock.json');
const sha=b=>createHash('sha256').update(b).digest('hex'),lock=JSON.parse(fs.readFileSync(lockPath));
const mode = process.argv[2];
const parserModule = 'module.exports = require(' + JSON.stringify(createRequire(import.meta.url).resolve('fast-xml-parser')) + ');';
lock.artifacts = [
 {kind:'npm',name:'fixture',files:[{path:'index.js',sha256:sha('unit')}]},
 {kind:'npm',name:'fast-xml-parser',files:[{path:'index.js',sha256:sha(parserModule)}]},
];
fs.writeFileSync(fixture,JSON.stringify(lock));
for(const method of ['openSync','lstatSync']){
 const original=fs[method];
 fs[method]=(file,...args)=>original(file===lockPath?fixture:file,...args);
}
const image='sha256:'+'a'.repeat(64),calls=[],prepared=[],refs=new Set(),imageInspect={Id:'sha256:'+'a'.repeat(64),RepoDigests:[],Descriptor:{digest:'sha256:'+'d'.repeat(64),size:123,mediaType:'application/vnd.oci.image.manifest.v1+json'},Config:{User:'10001:10001',Entrypoint:null}};
const offline = new Map(), removed = [];
const unitPrepare=(r,execute,deadline,engine)=>{
 assert.equal(execute,true);assert.deepEqual(engine,lock.operatorLane);prepared.push(r);
 fs.mkdirSync(r.outputRoot);const result={engine,request:r,toolchainHash:resolvePreparedToolchainIdentity(r).toolchainHash,imageId:mode==='inconsistent-image'?'sha256:'+'5'.repeat(64):image,imageInspect,imageRetention:{pins:[]},status:'PREPARED_REQUIRES_OFFLINE_AND_TOOL_VALIDATION'};
 fs.writeFileSync(path.join(r.outputRoot,'receipt.json'),JSON.stringify(result));return result;
};
childProcess.spawnSync=(exe,args)=>{assert.equal(exe,'docker');assert.equal(args[0],'--host');assert.equal(args[2],'--config');assert.deepEqual(fs.readdirSync(args[3]),[]);args=args.slice(4);calls.push(args);let stdout;
 if(args[0]==='info')stdout=JSON.stringify(lock.operatorLane);
 else if(args[0]==='image'){assert.equal(args[1],'inspect');if(args[2]!==image&&!refs.has(args[2]))return {status:1,stdout:'[]',stderr:`Error: No such image: ${args[2]}`,signal:null};stdout=JSON.stringify([imageInspect]);}
 else if(args[0]==='tag'){assert.equal(args[1],image);refs.add(args[2]);stdout='';}
 else if(args[0]==='create') {
  const spec = JSON.parse(Buffer.from(args.at(-1), 'base64url').toString('utf8'));
  const mount = args.find(arg => arg.endsWith(',target=/artifacts'));
  assert.ok(mount?.startsWith('type=bind,source='));
  const artifacts = mount.slice('type=bind,source='.length, -',target=/artifacts'.length);
  const id = sha(spec.runId), name = args[args.indexOf('--name') + 1];
  const state = { Id:id, Name:'/' + name,
   Config:{Image:args.at(-4),Labels:{'paircoach.installation':'stage09-runtime-assets','paircoach.role':'offline-smoke'}},
   State:{Running:false,ExitCode:spec.runId.endsWith('--corrected') ? 0 : 1} };
  offline.set(id, { spec, state, artifacts });
  stdout = mode === 'offline-unconfirmed' ? '' : id + '\n';
 }
 else if(args[0]==='start') {
  const entry = offline.get(args[2]);
  assert.ok(entry, 'offline start must use the exact returned ID');
  fs.writeFileSync(path.join(entry.artifacts, 'runtime-input.json'), JSON.stringify(entry.spec));
  const failure = entry.state.State.ExitCode ? '<failure/>' : '';
  fs.writeFileSync(path.join(entry.artifacts, 'test.xml'), `<testsuite tests="1"><testcase name="offline">${failure}</testcase></testsuite>`);
  return {status:entry.state.State.ExitCode,stdout:'fixture execution',stderr:'',signal:null};
 }
 else if(args[0]==='inspect' || args[0]==='logs') {
  const entry = offline.get(args[1]);
  assert.ok(entry, 'offline read must use the exact returned ID');
  stdout = args[0] === 'inspect' ? JSON.stringify([entry.state]) : 'fixture logs';
 }
 else if(args[0]==='rm') {
  const entry = offline.get(args[1]);
  assert.ok(entry, 'offline cleanup must use the exact returned ID');
  const persisted = JSON.parse(fs.readFileSync(path.join(root, 'final-qa-session/receipt.json'), 'utf8'));
  const receipt = persisted.jobs.flatMap(job => job.offline).find(run => run.runId === entry.spec.runId);
  assert.equal(receipt?.status, 'COLLECTED_DURABLE');
  assert.equal(receipt?.containerId, args[1]);
  removed.push(args[1]);
  offline.delete(args[1]);
  stdout = args[1];
 }
 else assert.fail('unmodeled command '+JSON.stringify(args));
 return {status:0,stdout,stderr:'',signal:null};
};syncBuiltinESMExports();
fs.mkdirSync(root);fs.mkdirSync(path.join(root,'stage/tools/node_modules/fixture'),{recursive:true});fs.writeFileSync(path.join(root,'stage/tools/node_modules/fixture/index.js'),'unit');
fs.mkdirSync(path.join(root, 'stage/tools/node_modules/fast-xml-parser'));
fs.writeFileSync(path.join(root, 'stage/tools/node_modules/fast-xml-parser/index.js'), parserModule);
fs.mkdirSync(path.join(root,'download-journal'));fs.writeFileSync(path.join(root,'download-journal/receipt.json'),'{"status":"STAGED_NOT_PREPARED"}');
const {resolvePreparedToolchainIdentity}=await import('../../scripts/runtime-prepare.mjs');
const mod=await import('../../scripts/runtime-operator.mjs'),plan=mod.buildOperatorPlan(root);
if(mode==='inconsistent-image'){
 assert.throws(()=>mod.executeOperatorPlan(plan,{prepare:unitPrepare}),/Prepared image identity differs/);
 assert.equal(prepared.length,1);
 assert.equal(calls.some(args=>args[0]==='image' || args[0]==='create'),false);
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,'session/receipt.json'))).status,'FAILED_RETAIN_AND_RECONCILE');
 console.log(JSON.stringify({scope:'UNIT_CONFLICTING_IMAGE',removed:0}));
 process.exit(0);
}
if (mode === 'deadline') {
 const now = Date.now, started = now();
 let validations = 0, elapsed = 0;
 Date.now = () => started + elapsed;
 try {
  assert.throws(() => mod.executeOperatorPlan(plan, {
   buildPlan(operatorRoot, phase) {
    const rebuilt = mod.buildOperatorPlan(operatorRoot, phase);
    if (++validations === 2) elapsed = plan.maxElapsedMs;
    return rebuilt;
   },
  }), /Global preparation budget reached/);
 } finally { Date.now = now; }
 assert.deepEqual(calls, [], 'checking the plan can consume the remaining deadline before spawning Docker');
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,'session/receipt.json'))).commands.length, 0);
 console.log(JSON.stringify({ scope: 'UNIT_EXPIRED_PLAN_VALIDATION', dockerCommands: calls.length }));
 process.exit(0);
}
const offlineCheck = mode === 'offline' || mode === 'offline-unconfirmed';
const result=mod.executeOperatorPlan(plan,{prepare:unitPrepare});
assert.equal(result.phase,'PREPARE_ONLY');assert.equal(result.status,'PREPARE_ONLY_COMPLETE_OFFLINE_DEFERRED_NOT_PRODUCT_ACCEPTANCE');assert.equal(prepared.length,9);assert.equal(new Set(prepared.map(r=>r.key)).size,7);assert.equal(Object.hasOwn(result,'language'),false);
assert.equal(result.jobs.every(j=>j.offline.length===0 && j.status==='PREPARED_TOOLS_CHECKED_OFFLINE_DEFERRED'),true);
assert.equal(fs.existsSync(path.join(root,'offline')),false);assert.equal(fs.existsSync(path.join(root,'final-qa-session')),false);assert.equal(calls.some(a=>['create','start','rm'].includes(a[0])),false);
assert.equal(JSON.parse(fs.readFileSync(path.join(root,'session/receipt.json'))).status,result.status);
if (offlineCheck) {
 const finalPlan = mod.buildOperatorPlan(root, 'FINAL_QA_OFFLINE');
 if (mode === 'offline-unconfirmed') {
  assert.throws(() => mod.executeOperatorPlan(finalPlan), /container ID/);
  assert.equal(calls.some(args => ['start', 'logs', 'rm'].includes(args[0])), false);
  const receipt = JSON.parse(fs.readFileSync(path.join(root, 'final-qa-session/receipt.json'), 'utf8'));
  assert.equal(receipt.status, 'FAILED_RETAIN_AND_RECONCILE');
  assert.equal(receipt.jobs[0].offline[0].status, 'CREATE_INTENT');
  console.log(JSON.stringify({scope:'UNIT_OFFLINE_UNCONFIRMED_CREATE', removed:0}));
 } else {
  const final = mod.executeOperatorPlan(finalPlan);
  assert.equal(final.status, 'FINAL_OFFLINE_FIXTURES_COMPLETE_NOT_GUI_OR_PRODUCT_ACCEPTANCE');
  const receipts = final.jobs.flatMap(job => job.offline);
  assert.equal(receipts.length, 18);
  assert.equal(removed.length, 18);
  assert.ok(receipts.every(receipt => receipt.status === 'OFFLINE_FIXTURE_SMOKE_PASS_REMOVED'));
  assert.ok(receipts.every(receipt => receipt.junit.tests === 1 && receipt.junit.failures === Number(!receipt.corrected)));
  console.log(JSON.stringify({scope:'UNIT_OFFLINE_EXACT_ID', removed:removed.length}));
 }
 process.exit(0);
}
console.log(JSON.stringify({scope:'UNIT_INJECTED_PRODUCERS_NOT_DOCKER_PROOF',profiles:7,caches:9,languageImages:0,offlineContainers:0}));

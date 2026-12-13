// UNIT only: real isolated filesystem + synthetic lock/cache + intercepted child calls, never Docker.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import assert from 'node:assert/strict';
const source=path.resolve(process.argv[2]),repo=path.dirname(path.dirname(source)),root=fs.mkdtempSync(path.join(process.env.TMPDIR,'prepare-engine-'));
const fixture=path.join(root,'installed');fs.mkdirSync(fixture);fs.writeFileSync(path.join(fixture,'package.json'),'{"type":"module"}');
for(const dir of ['scripts','docker','runtimes']) {fs.mkdirSync(path.join(fixture,dir));for(const file of fs.readdirSync(path.join(repo,dir))) {const src=path.join(repo,dir,file);if(fs.statSync(src).isFile())fs.copyFileSync(src,path.join(fixture,dir,file));}}
const hash=b=>createHash('sha256').update(b).digest('hex'),pin='node@sha256:'+'a'.repeat(64),image='sha256:'+'b'.repeat(64),id='c'.repeat(64),tools=[{name:'node',version:'22.22.0',raw:'v22.22.0'}];
const engine={ID:'unit-engine',ServerVersion:'29.7.2',OSType:'linux',Architecture:'x86_64'};
const toolFiles=[{path:'node_modules/unit-tool/index.js',sha256:hash('unit')}],projectFiles=[{path:'main.js',sha256:hash('console.log(1)')}];
fs.writeFileSync(path.join(fixture,'runtimes/catalog.json'),JSON.stringify({profiles:[{id:'javascript-node',adapterFamily:'node',expectedTools:[{name:'node',version:'22.22.0'}]}]}));
fs.writeFileSync(path.join(fixture,'runtimes/production-inputs.lock.json'),JSON.stringify({images:{node:{reference:pin},maven:{reference:'maven@sha256:be898b0cf3929205778d61b2841aa36733513a79b0404f9cac67837863c8641f'}},artifacts:[{kind:'npm',name:'unit-tool',files:[{path:'index.js',sha256:hash('unit')}]}]}));
for(const [dir,files] of [['tools',toolFiles],['project',projectFiles]])for(const f of files){const p=path.join(root,dir,f.path);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,dir==='tools'?'unit':'console.log(1)');}
let scenario,calls,infoCount,request,built,refs;
childProcess.spawnSync=(exe,args)=>{
 assert.equal(exe,'docker');assert.equal(args[0],'--host');assert.equal(args[2],'--config');assert.deepEqual(fs.readdirSync(args[3]),[]);args=args.slice(4);calls.push(args);let stdout='';
 if(args[0]==='info'){infoCount++;stdout=JSON.stringify(scenario==='absent'?{...engine,ID:''}:scenario==='switch'&&infoCount>1?{...engine,ID:'other'}:engine);}
 else if(args[0]==='image'){
  if(!built || args[2]!==image&&!refs.has(args[2]))return {status:1,stdout:'[]',stderr:`Error: No such image: ${args[2]}`,signal:null};
  stdout=JSON.stringify([{Id:image,RepoDigests:[],Descriptor:scenario==='no-manifest'?undefined:{digest:'sha256:'+'d'.repeat(64),size:123,mediaType:'application/vnd.oci.image.manifest.v1+json'},Config:{User:'10001:10001',Entrypoint:[]}}]);
 }
 else if(args[0]==='build'){built=true;refs.add(request.imageTag);}
 else if(args[0]==='tag'){assert.equal(args[1],image);refs.add(args[2]);}
 else if(args[0]==='container')return {status:1,stdout:'[]',stderr:`Error: No such container: ${args[2]}`,signal:null};
 else if(args[0]==='create') {
  stdout=scenario==='missing-id'?'':id+'\n';
  const mount=args.find(a=>a.includes('target=/cache/0')),cache=mount.match(/source=([^,]+)/)[1];
  fs.writeFileSync(path.join(cache,'tools.json'),JSON.stringify(tools));
  fs.writeFileSync(path.join(cache,'dependencies-prepared.json'),JSON.stringify({family:'node',workingDirectory:'.',dependencySha256:scenario==='bad-cache'?'0'.repeat(64):request.dependencySha256,tools,preparedAt:new Date().toISOString()}));
 }
 else if(args[0]==='inspect')stdout=JSON.stringify([{Id:scenario==='swapped-id'?'f'.repeat(64):id,State:{Running:scenario==='missing-state'?undefined:false,ExitCode:0},Config:{Image:image,Labels:{'paircoach.installation':'unit','paircoach.role':'prepare'}}}]);
 return {status:0,stdout,stderr:'',signal:null};
};syncBuiltinESMExports();
// Exercise the installed producer directly. Only the two metadata files come
// from this subprocess's isolated unit fixture. The real checkout stays read-only.
const redirects=new Map(['catalog.json','production-inputs.lock.json'].map(name=>[
 path.join(repo,'runtimes',name),path.join(fixture,'runtimes',name),
]));
for(const method of ['lstatSync','openSync']){
 const original=fs[method];
 fs[method]=(file,...args)=>original(redirects.get(file)??file,...args);
}
syncBuiltinESMExports();
const mod=await import(pathToFileURL(source).href);
let success=0,negatives=0;
for(scenario of ['success','absent','switch','expected-mismatch','bad-cache','no-manifest','missing-id','swapped-id','missing-state']) {
 calls=[];infoCount=0;built=false;refs=new Set();request={schemaVersion:1,workingDirectory:'.',installationId:'unit',family:'node',key:'javascript-node',imageTag:'paircoach/runtime-node:unit',baseImage:pin,nodeImage:pin,tools:{root:path.join(root,'tools'),files:toolFiles},project:{root:path.join(root,'project'),files:projectFiles},expectedTools:[{name:'node',version:'22.22.0'}],dependencySha256:hash('[]'),outputRoot:path.join(root,scenario)};
 const expected=scenario==='expected-mismatch'?{...engine,ID:'wrong'}:engine;
 if(scenario==='success') {
  const result=mod.prepare(request,true,Infinity,expected);assert.deepEqual(result.engine,engine);assert.deepEqual(result.toolchainHash,mod.resolvePreparedToolchainIdentity(request).toolchainHash);assert.deepEqual(result.dispatcherFiles,mod.resolvePreparedToolchainIdentity(request).dispatcherFiles);
  assert.deepEqual(result.cacheEvidence.tools.actual,tools);assert.equal(result.cacheEvidence.dependencies.actual.dependencySha256,request.dependencySha256);assert.deepEqual(calls.find(c=>c[0]==='rm'),['rm',id]);
  const rmReceipt=JSON.parse(fs.readFileSync(path.join(request.outputRoot,'receipt.json')));assert.equal(rmReceipt.status,'PREPARED_REQUIRES_OFFLINE_AND_TOOL_VALIDATION');
  assert.deepEqual(calls.find(c=>c[0]==='start'),['start','--attach',id]);
  assert.deepEqual(calls.find(c=>c[0]==='inspect'),['inspect',id]);
  assert.deepEqual(calls.find(c=>c[0]==='logs'),['logs',id]);
  success++;
 } else {
  assert.throws(()=>mod.prepare(request,true,Infinity,expected),/engine|cache\/tool|manifest|container ID|ownership/);
  const receipt=JSON.parse(fs.readFileSync(path.join(request.outputRoot,'receipt.json')));assert.equal(receipt.status,'FAILED_RETAIN_AND_RECONCILE');assert.equal(calls.some(c=>c[0]==='rm'),false);
  if(!['bad-cache','no-manifest','missing-id','swapped-id','missing-state'].includes(scenario))assert.equal(calls.some(c=>c[0]!=='info'),false);
  if(scenario==='missing-id')assert.equal(calls.some(c=>c[0]==='start'),false);
  if(scenario==='swapped-id')assert.equal(calls.some(c=>c[0]==='logs'),false);
  negatives++;
 }
}
// Cancellation between create and start. The simulated inspect has incomplete
// ownership metadata, so even the exact ID cannot authorize a kill or removal.
scenario='cancel-after-create';
calls=[];infoCount=0;built=false;refs=new Set();
const clientState=mod.createDockerClientState(root);
const transport={endpoint:'unix:///var/run/docker.sock',configDirectory:clientState.configDirectory,clientState,
 spawnSync:childProcess.spawnSync,control:{progress:()=>{},cancelled:()=>calls.some(c=>c[0]==='create')}};
const draft={...request,outputRoot:path.join(root,'unpublished')};
for(const bad of [{endpoint:'invalid'},{configDirectory:null},{configDirectory:root},{control:{}},{spawnSync:false},{unknown:true}]){
 assert.throws(()=>mod.prepare(draft,true,Infinity,engine,{...transport,...bad}),/transport|control|alias/);
 assert.equal(fs.existsSync(draft.outputRoot),false);
}
assert.equal(mod.prepare(draft).status,'PLAN_ONLY_NOT_PREPARED');
assert.throws(()=>mod.prepare({...request,outputRoot:path.join(root,'expired')},true,Date.now()-1,engine,transport),/budget/);
assert.deepEqual(calls,[]);
const interrupted={...request,outputRoot:path.join(root,scenario)};
assert.throws(()=>mod.prepare(interrupted,true,Infinity,engine,transport),/cancelled/);
const progress=JSON.parse(fs.readFileSync(path.join(interrupted.outputRoot,'receipt.json')));
assert.equal(progress.status,'CANCELLED_RETAIN_AND_RECONCILE');
assert.equal(progress.createdContainerId,id);
assert.equal(progress.cancellation.status,'UNKNOWN_RETAIN_AND_RECONCILE');
assert.equal(calls.some(c=>['start','kill','rm'].includes(c[0])),false);
assert.deepEqual(calls.at(-1),['inspect',id]);
// Actual installed-source change, same request: producer helper must change without copied consumer formula.
const commandsBeforeIdentity=calls.length,before=mod.resolvePreparedToolchainIdentity(request);fs.appendFileSync(path.join(fixture,'scripts/runtime-task.mjs'),'\n// UNIT source identity counter\n');
const copied=await import(pathToFileURL(path.join(fixture,'scripts/runtime-prepare.mjs')).href);
const after=copied.resolvePreparedToolchainIdentity(request);assert.notEqual(before.toolchainHash,after.toolchainHash);assert.notDeepEqual(before.dispatcherFiles,after.dispatcherFiles);assert.equal(calls.length,commandsBeforeIdentity);
assert.deepEqual(mod.resolvePreparedToolchainIdentity(request),before);
fs.rmSync(root,{recursive:true,force:true});
console.log(JSON.stringify({success,negatives,scope:'UNIT_FAKE_DOCKER_NOT_RUNTIME_PROOF'}));

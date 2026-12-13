/** UNIT filesystem receipts and injected transport only; no ROOT fixture dependence or Docker. */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dockerModel, image, repo } from '../runtime-image-retention/fixture.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { artifactInventory, verifyPreparedReuse, buildRemainderPlan, executeRemainderPlan } from '../../scripts/runtime-operator-remainder.mjs';
import { buildOperatorPlan } from '../../scripts/runtime-operator.mjs';
import { resolvePreparedToolchainIdentity } from '../../scripts/runtime-prepare.mjs';
import { receiptWriter } from '../../scripts/runtime-files.mjs';
const hash = b => createHash('sha256').update(b).digest('hex');
const engine = { ID: 'UNIT-engine', ServerVersion: '29.7.2', OSType: 'linux', Architecture: 'x86_64' };
const put = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
function fixture(t) {
 const root=fs.mkdtempSync(path.join(process.env.TMPDIR??path.dirname(process.cwd()),'remainder-unit-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const original=path.join(root,'original'),next=path.join(root,'next');fs.mkdirSync(original);
 const template=buildOperatorPlan(original).jobs[0],request=template.request;
 fs.mkdirSync(path.join(original,'projects'));fs.mkdirSync(path.join(original,'jobs'));fs.mkdirSync(request.project.root);fs.writeFileSync(path.join(request.project.root,'main.js'),'unit');
 request.project.files=[{path:'main.js',sha256:hash('unit')}];request.dependencySha256=hash('[]');
 const receipt=preparedJob(request,engine);
 return {root,original,next,job:template,receipt,cache:receipt.cacheEvidence.root,file:path.join(request.outputRoot,'receipt.json')};
}
function preparedJob(request,engine,inspection=image(0)) {
 const identity=resolvePreparedToolchainIdentity(request),publish=receiptWriter(request.outputRoot),cache=path.join(request.outputRoot,'cache',request.family,identity.toolchainHash,request.dependencySha256);fs.mkdirSync(cache,{recursive:true,mode:0o700});
 const tools=request.expectedTools.map(t=>({...t,raw:'UNIT '+t.version})),dependencies={family:request.family,workingDirectory:request.workingDirectory,dependencySha256:request.dependencySha256,tools};
 put(path.join(cache,'tools.json'),tools);put(path.join(cache,'dependencies-prepared.json'),dependencies);
 const imageId=inspection.Id,container={Id:hash(request.outputRoot),State:{Running:false,ExitCode:0},Config:{Image:imageId,Labels:{'paircoach.installation':request.installationId,'paircoach.role':'prepare'}}};
 const receipt={status:'PREPARED_REQUIRES_OFFLINE_AND_TOOL_VALIDATION',request,...identity,engine,imageId,imageInspect:inspection,
  observedImage:{Id:imageId,Descriptor:inspection.Descriptor,RepoDigests:[]},container,createdContainerId:container.Id,
  commands:[{argv:['docker','rm',container.Id],exit:0}],imageRetention:{pins:[]},
  cacheEvidence:{root:cache,tools:{sha256:hash(JSON.stringify(tools)),actual:tools},dependencies:{sha256:hash(JSON.stringify(dependencies)),actual:dependencies}}};
 publish(receipt);
 return receipt;
}
test('reuse is exact real receipt/request/helper/engine/cache/project bytes, not status/path; mutation negatives',t=>{
 const f=fixture(t),valid=verifyPreparedReuse(f.job,engine);assert.equal(valid.cacheRoot,f.cache);assert.ok(valid.cacheInventory.length===2);assert.equal(valid.receipt.sha256,hash(fs.readFileSync(f.file)));
 const original=fs.readFileSync(f.file);
 for(const mutate of [r=>{r.request.workingDirectory='other';},r=>{r.toolchainHash='0'.repeat(64);},r=>{r.engine.ID='foreign';},r=>{r.commands=[];},r=>{r.observedImage.Descriptor=null;},r=>{r.container.State.Running=true;},r=>{r.imageId='sha256:'+'f'.repeat(64);},r=>{r.cacheEvidence.root=f.root;}]){const r=JSON.parse(original);mutate(r);put(f.file,r);assert.throws(()=>verifyPreparedReuse(f.job,engine));}
 fs.writeFileSync(f.file,original);
 fs.appendFileSync(path.join(f.cache,'tools.json'),' ');assert.throws(()=>verifyPreparedReuse(f.job,engine),/proof changed/);
});
test('artifact inventory preserves bytes/refuses links; original unknown plan/absent evidence no output',t=>{
 const f=fixture(t);fs.writeFileSync(path.join(f.cache,'extra'),'unit');assert.ok(artifactInventory(f.cache).some(f=>f.path==='extra'));
 fs.symlinkSync(path.join(f.cache,'extra'),path.join(f.cache,'link'));assert.throws(()=>artifactInventory(f.cache),/link/);
 const options={previousRoot:f.original,outputRoot:f.next,previousPlanFile:path.join(f.root,'old.json'),previousPlanSha256:'0'.repeat(64),failureEvidenceDirectory:f.root};put(options.previousPlanFile,{});
 assert.throws(()=>buildRemainderPlan(options),/SHA/);assert.equal(fs.existsSync(f.next),false);
});
test('UNIT frozen source tamper blocks before writes; exact old failure still present prevents any acquisition and retains error, never rm',t=>{
 const f=fixture(t);const plan={options:{outputRoot:f.next},phase:'PREPARE_ONLY_REMAINDER_AFTER_REVIEWED_FAILURE',engine,sourceInventory:[],maxElapsedMs:2700000,maxCommandMs:480000,reuse:[],failure:{exactContainerId:'c'.repeat(64)}};
 assert.throws(()=>executeRemainderPlan(plan,{buildPlan:()=>({...plan,phase:'tampered'})}),/Frozen/);assert.equal(fs.existsSync(f.next),false);
 const calls=[];
 assert.throws(()=>executeRemainderPlan(plan,{buildPlan:()=>structuredClone(plan),spawnSync:(exe,args,options)=>{
  calls.push(args);assert.equal(exe,'docker');assert.equal(options.shell,false);assert.deepEqual(args.slice(0,3),['--host',process.platform==='win32'?'npipe:////./pipe/docker_engine':'unix:///var/run/docker.sock','--config']);
  return {status:0,stdout:JSON.stringify(engine),stderr:''};
 },prepare:()=>assert.fail('old resource must block preparation'),prepareLanguageImages:()=>assert.fail('old resource must block language')}),/old failed resource/);
 assert.equal(calls.length,2);assert.ok(calls.every(a=>!a.includes('rm')));assert.equal(JSON.parse(fs.readFileSync(path.join(f.next,'receipt.json'))).status,'FAILED_RETAIN_AND_RECONCILE');
});

test('conflicting create ID and a cleanup reporting an error are not a completed preparation',t=>{
 const f=fixture(t);
 const exact=structuredClone(f.receipt);
 const configDirectory=path.join(f.root,'docker-config');
 exact.clientState={configDirectory};
 exact.commands[0].argv=['docker','--host','unix:///var/run/docker.sock','--config',path.join(configDirectory,'command-000002'),'rm',exact.container.Id];
 put(f.file,exact);
 assert.equal(verifyPreparedReuse(f.job,engine).collectedContainerId,exact.container.Id);
 for(const dir of [path.join(f.root,'command-000002'),path.join(configDirectory,'bad')]){
   exact.commands[0].argv[4]=dir;put(f.file,exact);
   assert.throws(()=>verifyPreparedReuse(f.job,engine),/cleanup/);
 }
 for(const change of [r=>r.createdContainerId='d'.repeat(64),r=>r.commands[0].error='uncertain',r=>r.commands[0].signal='SIGTERM',
   r=>{r.container.Id=[r.container.Id];r.commands[0].argv[2]=r.container.Id;delete r.createdContainerId;}]){
   const receipt=structuredClone(f.receipt);change(receipt);put(f.file,receipt);
   assert.throws(()=>verifyPreparedReuse(f.job,engine),/ownership|cleanup/);
 }
});

for(const [reason,output] of [
 ['a different container',{stdout:'[]',stderr:'Error: No such container: '+'d'.repeat(64)}],
 ['an unqualified message',{stdout:'',stderr:'No such container: '+'c'.repeat(64)}],
 ['conflicting inspect output',{stdout:'[{}]',stderr:'Error response from daemon: No such container: '+'c'.repeat(64)}],
 ['a second diagnostic',{stdout:'[]',stderr:'Error: No such container: '+'c'.repeat(64)+'\nconnection lost'}],
])test('remainder cannot establish absence from '+reason,t=>{
 const f=fixture(t);
 const plan={options:{outputRoot:f.next},engine,sourceInventory:[],maxElapsedMs:5000,maxCommandMs:2000,reuse:[],failure:{exactContainerId:'c'.repeat(64)}};
 const calls=[];
 assert.throws(()=>executeRemainderPlan(plan,{buildPlan:()=>structuredClone(plan),spawnSync:(_exe,argv)=>{
   calls.push(argv[4]);
   if(argv[4]==='info')return {status:0,stdout:JSON.stringify(engine),stderr:''};
   return {status:1,...output};
 }}),/old failed resource/);
 assert.deepEqual(calls,['info','container']);
});

test('remainder revalidates the six original jobs, then prepares only the three outstanding ones',t=>{
 const root=fs.mkdtempSync(path.join(process.env.TMPDIR,'remainder-sequence-'));
 const previousRoot=path.join(root,'previous'),outputRoot=path.join(root,'next');
 const failureEvidenceDirectory=path.join(root,'failure');
 const previousPlanFile=path.join(root,'old.json');
 const mkdir=dir=>fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const io={lstatSync:nodeFs.lstatSync,openSync:nodeFs.openSync};
 t.after(()=>{Object.assign(nodeFs,io);syncBuiltinESMExports();fs.rmSync(root,{recursive:true,force:true});});
 for(const dir of [failureEvidenceDirectory,'jobs','projects','session','stage/tools/node_modules/unit','stage/wheels','download-journal'])
   mkdir(path.resolve(previousRoot,dir));
 const packageLock=path.join(repo,'runtimes/production-inputs.lock.json'), unitLock=path.join(root,'unit.json');
 const lock=JSON.parse(fs.readFileSync(packageLock));
 lock.artifacts=[{kind:'npm',name:'unit',files:[{path:'index.js',sha256:hash('module')}]},
  {kind:'wheel',filename:'unit.whl',sha256:hash('wheel')}];
 put(unitLock,lock);
 fs.writeFileSync(path.join(previousRoot,'stage/tools/node_modules/unit/index.js'),'module');
 fs.writeFileSync(path.join(previousRoot,'stage/wheels/unit.whl'),'wheel');
 put(path.join(previousRoot,'download-journal/receipt.json'),{status:'STAGED_NOT_PREPARED'});
 // Substitute the small unit inventory for just this test. Never read or download tools.
 for(const method of ['lstatSync','openSync']){
   const original=nodeFs[method];
   nodeFs[method]=(file,...args)=>original(file===packageLock?unitLock:file,...args);
 }
 syncBuiltinESMExports();
 const old=buildOperatorPlan(previousRoot), model=dockerModel(old.operatorEngine);
 put(previousPlanFile,old);
 const previousPlanSha256=hash(fs.readFileSync(previousPlanFile));
 const options={previousRoot,outputRoot,previousPlanFile,previousPlanSha256,failureEvidenceDirectory};
 const status='FAILED_RETAIN_AND_RECONCILE';
 put(path.join(previousRoot,'session/receipt.json'),{status,engine:old.operatorEngine,planSha256:previousPlanSha256});
 for(const [index,job] of old.jobs.slice(0,6).entries()){
   for(const asset of job.assets){
     const file=path.join(job.request.project.root,asset.path);
     mkdir(path.dirname(file));fs.writeFileSync(file,Buffer.from(asset.bytes,'base64'));
   }
   preparedJob(job.request,old.operatorEngine,model.seed(job.request.imageTag,image(100+index%2)));
 }
 const request=old.jobs[6].request,imageId=image(25).Id,failedId='c'.repeat(64);
 mkdir(request.outputRoot);
 put(path.join(request.outputRoot,'receipt.json'),{status,request,engine:old.operatorEngine,imageId,createdContainerId:failedId});
 const versions=version=>['java','javac'].map(name=>({name,version}));
 put(path.join(failureEvidenceDirectory,'tool-mismatch.json'),{actual:versions('27.0.1.0.2'),expected:versions('27.0.1.0')});
 put(path.join(failureEvidenceDirectory,'collection-receipt.json'),{});
 const terminal={Id:failedId,State:{Running:false,ExitCode:1,OOMKilled:false},ConfigImage:imageId,
   Labels:{'paircoach.installation':request.installationId,'paircoach.role':'prepare'}};
 const inspect=path.join(failureEvidenceDirectory,'inspect-exact.stdout');
 put(inspect,{...terminal,Id:'e'.repeat(64)});
 assert.throws(()=>buildRemainderPlan(options),/terminal identity/);
 put(inspect,terminal);
 const before=artifactInventory(previousRoot);
 const plan=buildRemainderPlan(options);
 assert.equal(plan.reuse.length,6);
 assert.deepEqual(plan.jobs.map(j=>j.id),old.jobs.slice(6).map(j=>j.id));
 assert.equal(fs.existsSync(outputRoot),false);
 model.hook=args=>args[0]==='container'?{status:1,stdout:'[]\n',stderr:'Error: No such container: '+failedId}:undefined;
 const result=executeRemainderPlan(plan,{spawnSync:model.spawn,prepare:(r,_execute,_deadline,e)=>{
   return preparedJob(r,e,model.seed(r.imageTag,image(200)));
 }});
 assert.equal(result.status,'REMAINDER_PREPARE_ONLY_COMPLETE_OFFLINE_DEFERRED_NOT_PRODUCT_ACCEPTANCE');
 assert.deepEqual(result.jobs.map(x=>x.id),plan.jobs.map(x=>x.id));
 assert.equal(model.calls.some(c=>['pull','rm','kill'].includes(c[0])),false);
 assert.deepEqual(artifactInventory(previousRoot),before);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {gzipSync, gunzipSync} from 'node:zlib';
import {stageInputs,npmFiles} from '../../scripts/runtime-stage-inputs.mjs';
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
function fixture(name='package/package.json') {
 const content=Buffer.from('{}'),header=Buffer.alloc(512);header.write(name);header.write(content.length.toString(8).padStart(11,'0')+'\0',124);header[156]=48;header.fill(32,148,156);let sum=0;for(const x of header)sum+=x;header.write(sum.toString(8).padStart(6,'0')+'\0 ',148);
 const bytes=gzipSync(Buffer.concat([header,content,Buffer.alloc(512-content.length+1024)]));
 const a={kind:'npm',name:'fixture',url:'https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz',bytes:bytes.length,sha256:sha(bytes),integrity:'sha512-'+createHash('sha512').update(bytes).digest('base64'),files:[{path:'package.json',sha256:sha(content)}]};
 return {bytes,a,lock:{artifacts:[a],language:{artifacts:[]}}};
}
const root=()=>fs.mkdtempSync(path.join(process.env.TMPDIR!,'stage-unit-'));
test('UNIT staging exact bytes/inventory and exclusive output, synthetic download only (no network/tool/Docker)',async()=>{
 const {bytes,lock}=fixture(),out=path.join(root(),'out'),fetcher=async()=>new Response(bytes);
 const result=await stageInputs(out,{lock,fetcher});assert.equal(result.status,'STAGED_NOT_PREPARED');assert.equal(fs.readFileSync(path.join(out,'stage/tools/node_modules/fixture/package.json'),'utf8'),'{}');
 await assert.rejects(stageInputs(out,{lock,fetcher}),/EEXIST/);
});
test('UNIT staging rejects hash mismatch, nonofficial URL before fetch, archive traversal, duplicate inventory',async()=>{
 const f=fixture(),out=path.join(root(),'out');f.lock.artifacts[0].sha256='a'.repeat(64);
 await assert.rejects(stageInputs(out,{lock:f.lock,fetcher:async()=>new Response(f.bytes)}),/hash differ/);
 assert.equal(JSON.parse(fs.readFileSync(path.join(out,'download-journal/receipt.json'),'utf8')).status,'FAILED_NOT_PREPARED_RETAIN');
 const bad=fixture();bad.a.url='https://untrusted.invalid/file';await assert.rejects(stageInputs(path.join(root(),'out'),{lock:bad.lock,fetcher:async()=>{throw Error('Must not fetch');}}),/Unapproved/);
 const traversal=fixture('package/../escape');assert.throws(()=>npmFiles(traversal.bytes,traversal.a.files),/Unsafe/);
 assert.throws(()=>npmFiles(fixture().bytes,[]),/inventory differs/);
});

test('staging rejects a partial archive footer and conflicting metadata for an already fetched URL', async () => {
  const {bytes,a} = fixture();
  const tar = gunzipSync(bytes);
  for (const cut of [1024, 1025, 1536]) {
    assert.throws(() => npmFiles(gzipSync(tar.subarray(0,cut)), a.files), /Incomplete|footer/);
  }
  const lock = {artifacts:[a,{...a, name:'different-package'}]};
  const out = path.join(root(),'out');
  let requests = 0;
  await assert.rejects(stageInputs(out,{ lock, fetcher:async () => { ++requests; return new Response(bytes); }}), /Conflicting duplicate/);
  assert.equal(requests,1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out,'download-journal/receipt.json'),'utf8')).status,'FAILED_NOT_PREPARED_RETAIN');
});
test('staging accounts for an exact duplicate once and rejects invalid response shapes before publication', async () => {
  const {bytes,a} = fixture();
  const duplicate = {artifacts:[a,structuredClone(a)]};
  let requests = 0;
  const result = await stageInputs(path.join(root(),'out'), { lock:duplicate,fetcher:async () => { ++requests; return new Response(bytes); }});
  assert.equal(result.artifacts.length,1);
  assert.equal(requests,1);
  for (const response of [new Response(null,{status:503}),new Response(Buffer.concat([bytes,bytes])),new Response(bytes.subarray(1))]) {
    await assert.rejects(stageInputs(path.join(root(),'out'),{lock:{artifacts:[a]},fetcher:async () => response}));
  }
});

test('staging validates the destination for a nested npm package and a wheel before writing',async()=>{
  const {bytes,a}=fixture('package/lib/nested/package.json');
  a.files[0].path='lib/nested/package.json';
  const wheel = {kind:'wheel',name:'sample',filename:'sample.whl',url:'https://files.pythonhosted.org/sample.whl',sha256:sha(bytes),bytes:bytes.length};
  const fetcher = async()=> new Response(bytes);
  const target=path.join(root(),'out');
  await stageInputs(target,{lock:{artifacts:[a,wheel]},fetcher});
  assert.equal(fs.readFileSync(path.join(target,'stage/tools/node_modules/fixture/lib/nested/package.json'),'utf8'),'{}');
  assert.deepEqual(fs.readFileSync(path.join(target,'stage/wheels/sample.whl')),bytes);
  for (const bad of [{...wheel,filename:'../unsafe.whl'},{...wheel,kind:'other'},{...a,integrity:'broken'},{...a,name:'../unsafe'}]) {
    await assert.rejects(stageInputs(path.join(root(),'out'),{lock:{artifacts:[bad]},fetcher}),/Wheel path|Unknown artifact|Npm name/);
  }
});

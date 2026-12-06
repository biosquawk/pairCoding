import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {LiveBackend} from '../../src/services/LiveBackend';
import {createPairCoachServer} from '../../src/server/http';

async function until(predicate: () => boolean) {
  const deadline=Date.now()+10000;
  while(!predicate()) {
    if(Date.now()>deadline)throw Error('Client state did not settle');
    await delay(20);
  }
}

test('second tab explains the lease conflict without retrying or taking control; explicit reconnect works after owner closes', {timeout:30000}, async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paircoach-lease-conflict-'));
  fs.writeFileSync(path.join(root,'challenge.md'),'# Java exercise\n');
  const app=createPairCoachServer({rootPath:root,dataDir:path.join(root,'.paircoach'),port:0,devBootstrap:true});
  const port=await app.listen(),baseUrl=`http://127.0.0.1:${port}`;
  let reads=0;
  const first=new LiveBackend({baseUrl,clientId:'original-tab'});
  const second=new LiveBackend({baseUrl,clientId:'new-tab',fetch:((url,options)=>{
    if(new URL(String(url)).pathname==='/api/project')reads++;
    return fetch(url,options);
  }) as typeof fetch});
  t.after(async()=>{first.close();second.close();await app.close();fs.rmSync(root,{recursive:true,force:true});});
  await first.connect();await until(()=>!first.getState().isOffline);
  await second.connect();
  await until(()=>/LEASE_CONFLICT/.test(second.getState().connectionError??''));
  assert.match(second.getState().connectionError!,/karta|okno/i);
  assert.match(second.getState().connectionError!,/Połącz ponownie/);
  assert.equal(second.getState().isOffline,true);
  assert.equal(second.getState().writeOwner,'SYNCING');
  assert.equal(first.getState().isOffline,false,'the current owner is not evicted');
  await delay(1100);
  assert.equal(reads,1,'an authority conflict cannot be fixed by blind automatic retries');
  first.close();await delay(100);
  second.reconnect();await until(()=>!second.getState().isOffline);
  assert.equal(second.getState().connectionError,null);
  assert.ok(second.getState().files.some(file=>file.path==='challenge.md'));
  assert.equal(fs.readFileSync(path.join(root,'challenge.md'),'utf8'),'# Java exercise\n');
});

test('a tab reconnects after an HTTP project open is abandoned before HELLO', {timeout:20000}, async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paircoach-abandoned-open-'));
  const exercise=path.join(root,'exercise'),directory=path.join(root,'desk');
  fs.mkdirSync(exercise);fs.mkdirSync(directory);
  fs.writeFileSync(path.join(exercise,'challenge.md'),'# Exercise\n');
  const app=createPairCoachServer({port:0,devBootstrap:true,enableCoach:false});
  const port=await app.listen(),baseUrl=`http://127.0.0.1:${port}`;
  const token=(await (await fetch(baseUrl+'/dev/bootstrap')).json() as {token:string}).token;
  const tab=new LiveBackend({baseUrl,clientId:'new-tab'});
  t.after(async()=>{tab.close();await app.close();fs.rmSync(root,{recursive:true,force:true});});
  const post=(route:string,body:object)=>fetch(baseUrl+route,{
    method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
    body:JSON.stringify({requestId:randomUUID(),clientId:'abandoned-tab',...body}),
  });
  const created=await post('/api/durable-project/create',{projectId:null,sessionId:null,directory,name:'Training'});
  assert.equal(created.status,200,await created.text());
  const open=await post('/api/project/open',{
    rootPath:exercise,
    settings:{schemaVersion:2,taskFilePath:'challenge.md',taskMode:'IMPLEMENTATION',
      reviewNotesPath:'review.md',aiConsent:false,contextPatterns:[],runProfiles:[]},
  });
  assert.equal(open.status,201,await open.text());
  assert.equal(app.session.leaseClientId,'abandoned-tab');
  await tab.connect();
  assert.equal(tab.getState().isOffline,true);
  await until(()=>!tab.getState().isOffline);
  assert.equal(app.session.leaseClientId,'new-tab');
  assert.equal(tab.getState().connectionError,null);
  assert.equal(tab.getState().projectSettings.aiConsent,true);

  const settings=tab.getState().projectSettings.runtimeSettings!;
  await tab.saveRuntimeSettings({...settings,aiConsent:false},tab.getState().workspaceVersion);
  await until(()=>!tab.getState().projectSettings.aiConsent);
  tab.reconnect();
  await until(()=>!tab.getState().isOffline);
  assert.equal(tab.getState().projectSettings.aiConsent,false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(exercise,'.paircoach','settings.json'),'utf8')).aiConsent,false);
});

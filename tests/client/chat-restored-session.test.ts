import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createPairCoachServer} from '../../src/server/http';
import {LiveBackend} from '../../src/services/LiveBackend';

async function until(predicate:()=>boolean) {
  const deadline=Date.now()+5000;
  while(!predicate()){if(Date.now()>deadline)throw Error('Chat state did not settle');await delay(20);}
}
for (const paused of [false,true]) test(`restored RUNNING chat preserves manual pause=${paused}`,{timeout:15000},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paircoach-chat-restored-'));
  fs.mkdirSync(path.join(root,'.paircoach'),{mode:0o700});
  fs.writeFileSync(path.join(root,'challenge.md'),'# Exercise');
  fs.writeFileSync(path.join(root,'.paircoach/settings.json'),JSON.stringify({schemaVersion:2,taskMode:'IMPLEMENTATION',taskFilePath:'challenge.md',reviewNotesPath:'review.md',contextPatterns:['*.md'],runProfiles:[],aiConsent:true}),{mode:0o600});
  let calls=0;
  const app=createPairCoachServer({rootPath:root,port:0,enableCoach:true,runtimeEnvironment:{},runtimeArguments:['--runtime-config',path.join(root,'missing-runtime.json')],coachProvider:{name:'restored-test',mode:'INJECTED',decide:async context=>{calls++;assert.equal(context.trigger?.reason,'CHAT');return {kind:'REPLY',text:'Restored reply'};}}});
  const port=await app.listen();
  const saved=app.session.getSession();
  app.session.restoreProgress({lifecycle:'RUNNING',timer:{...saved.timer,elapsedMs:1234,manualPaused:paused,serverTime:'2020-01-01T00:00:00Z'},activeFilePath:saved.activeFilePath});
  await delay(30);
  assert.equal(app.session.getSession().timer.elapsedMs,1234,'offline time is not counted');
  assert.equal(app.session.canCoach(),false,'old lease is not restored');
  assert.equal(app.session.getSession().writeOwner,'STUDENT');
  const client=new LiveBackend({baseUrl:`http://127.0.0.1:${port}`});
  t.after(async()=>{client.close();await app.close();fs.rmSync(root,{recursive:true,force:true});});
  await client.connect();await until(()=>!client.getState().isOffline);client.sendWindowState('FOCUSED');
  await until(()=>app.session.leaseClientId!==null);
  assert.equal(app.session.getSession().timer.manualPaused,paused);
  assert.equal(await client.sendChatMessage('Question after reopen'),true);
  await until(()=>client.getState().chatEntries.some(entry=>entry.sender==='COACH'&&entry.message==='Restored reply'));
  assert.equal(calls,1);
  assert.equal(app.session.getSession().timer.manualPaused,paused);
  assert.equal(app.session.getSession().timer.status,paused?'PAUSED':'RUNNING');
});

test('reopening a stored draft commits its comment without invoking the coach', {timeout:15000}, async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paircoach-recovered-coach-'));
  const file=path.join(root,'main.py');
  fs.mkdirSync(path.join(root,'.paircoach'),{mode:0o700});
  fs.writeFileSync(file,'value = 0\n');
  fs.writeFileSync(path.join(root,'challenge.md'),'# Recovery');
  fs.writeFileSync(path.join(root,'.paircoach/settings.json'),JSON.stringify({
    schemaVersion:2,taskMode:'IMPLEMENTATION',taskFilePath:'challenge.md',reviewNotesPath:'review.md',
    contextPatterns:['*.py','*.md'],runProfiles:[],aiConsent:true,
  }),{mode:0o600});
  const calls:string[]=[];
  const app=createPairCoachServer({rootPath:root,port:0,enableCoach:true,runtimeEnvironment:{},
    runtimeArguments:['--runtime-config',path.join(root,'missing-runtime.json')],
    coachProvider:{name:'draft recovery fixture',mode:'CODEX',async decide(context){
      calls.push(context.editorRequest?.text??'');
      return {kind:'REPLY',text:'Answer to the new question'};
    }},
  });
  const baseUrl=`http://127.0.0.1:${await app.listen()}`;
  const recovered='value = 0\n# AI: Why was this value zero yesterday?\n';
  const stored=new Map([[`paircoach:draft:v3:${baseUrl}:legacy:${app.workspace.rootPath}`,
    JSON.stringify({'main.py':{content:recovered,baseVersion:app.workspace.getDocument('main.py').version}})]]);
  const client=new LiveBackend({baseUrl,storage:{
    getItem:key=>stored.get(key)??null,setItem:(key,value)=>{stored.set(key,value);},removeItem:key=>{stored.delete(key);},
  }});
  t.after(async()=>{client.close();await app.close();fs.rmSync(root,{recursive:true,force:true});});
  client.sendWindowState('FOCUSED');
  await client.connect();
  await until(()=>!client.getState().isOffline && fs.readFileSync(file,'utf8')===recovered && !client.getState().pendingPaths.length);
  await delay(1400);
  assert.deepEqual(calls,[],'committing an old draft on reopen must not dispatch its question');

  await client.selectFile('main.py');
  const question='# AI: Why is this value zero now?';
  client.saveFileContent('main.py',recovered+question+'\n');
  await until(()=>calls.length>0);
  assert.deepEqual(calls,[question.slice(2)]);
  assert.equal(fs.readFileSync(file,'utf8'),recovered+question+'\n');
});

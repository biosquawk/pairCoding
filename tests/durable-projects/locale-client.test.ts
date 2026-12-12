/** Real HTTP/client/WS with transport faults and a controlled coach response. */
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createPairCoachServer} from '../../src/server/http';
import {LiveBackend} from '../../src/services/LiveBackend';
import WebSocket from 'ws';

async function until(predicate:()=>boolean) {
  const deadline=Date.now()+5000;
  while(!predicate()){assert.ok(Date.now()<deadline,'client did not settle');await delay(5);}
}
async function fixture(t:TestContext, enableCoach = false) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'durable-locale-client-'));
  const project=path.join(root,'P'),exercise=path.join(root,'A');
  fs.mkdirSync(project);fs.mkdirSync(exercise);
  fs.writeFileSync(path.join(exercise,'challenge.md'),'# Exercise');
  const token = 'locale-test-token-0123456789', clientId = 'locale-fixture-tab';
  const coachLocales: (string | undefined)[] = [];
  const app=createPairCoachServer({port:0,token,runtimeEnvironment:{},enableCoach,coachProvider:{name:'locale fixture',mode:'CODEX',async decide(context) {
    coachLocales.push(context.locale);
    return { kind:'REPLY', text:context.locale === 'en' ? 'English reply.' : 'Polska odpowiedź.' };
  }}});
  const port=await app.listen();
  let fault:'none'|'reject'|'lost'|'unavailable'|'malformed'='none',posts=0,reads=0;
  let beforePost:(()=>Promise<void>)|undefined;
  let afterPost: ((response: Response) => Promise<Response>) | undefined;
  let beforeRead: (() => Promise<void>) | undefined;
  let afterRead: ((response: Response) => Promise<Response>) | undefined;
  const baseUrl = `http://127.0.0.1:${port}`;
  const client=new LiveBackend({baseUrl,token,clientId,socket:url=>new WebSocket(url) as any,fetch:async(url,options)=>{
    const route=new URL(String(url)).pathname;
    if(route==='/api/durable-project/locale' && options?.method==='POST') {
      posts++;await beforePost?.();
      if(fault==='reject')return Response.json({code:'INVALID_LOCALE',message:'Rejected by test transport'},{status:400});
      const response=await fetch(url,options);
      if(fault==='lost'||fault==='unavailable'||fault==='malformed') {
        assert.equal(response.status,200,'server committed before response was lost');
        throw new TypeError('Connection lost after server commit');
      }
      return afterPost ? afterPost(response) : response;
    }
    if(route==='/api/durable-project') {
      reads++;
      if(fault==='unavailable')throw new TypeError('Readback unavailable');
      if(fault==='malformed')return Response.json({locale:'unknown',durableProject:null,projectError:null});
      await beforeRead?.();
      const response = await fetch(url, options);
      return afterRead ? afterRead(response) : response;
    }
    return fetch(url,options);
  }});
  t.after(async()=>{client.close();await app.close();fs.rmSync(root,{recursive:true,force:true});});
  await client.connect();assert.equal(await client.createDurableProject(project,'Learning'),true);
  assert.equal(await client.openProject(exercise),true);
  await until(()=>!client.getState().isOffline);
  const setLocaleOnServer = async (locale: 'pl' | 'en') => {
    const response = await fetch(baseUrl + '/api/durable-project/locale', { method:'POST',
      headers:{ Authorization:`Bearer ${token}`, 'Content-Type':'application/json' },
      body:JSON.stringify({ requestId:crypto.randomUUID(), clientId, locale,
        projectId:client.getState().durableProject?.id, sessionId:app.session.state.sessionId }) });
    assert.equal(response.status, 200, await response.text());
  };
  return {client,app,coachLocales,setLocaleOnServer,get posts(){return posts;},get reads(){return reads;},set fault(value:typeof fault){fault=value;},
    set beforePost(value:typeof beforePost){beforePost=value;},set afterPost(value:typeof afterPost){afterPost=value;},
    set beforeRead(value:typeof beforeRead){beforeRead=value;},set afterRead(value:typeof afterRead){afterRead=value;}};
}

test('explicit locale rejection reads back prior language instead of leaving the optimistic flag',async t=>{
  const f=await fixture(t),reads=f.reads;f.fault='reject';
  assert.equal(await f.client.setLocale('en'),false);
  assert.ok(f.reads>reads,'failure must read authoritative durable state');
  assert.equal(f.client.getState().locale,'pl');
  assert.match(f.client.getState().projectError!,/INVALID_LOCALE/);
  assert.equal(await f.client.sendChatMessage('Still Polish'),true,'confirmed prior locale releases chat');
});

test('lost POST response AFTER commit reads back committed language without replaying the mutation',async t=>{
  const f=await fixture(t),posts=f.posts;f.fault='lost';
  assert.equal(await f.client.setLocale('en'),false,'do not invent a successful POST receipt');
  assert.equal(f.client.getState().locale,'en','readback, not rollback, determines the flag');
  assert.equal(f.posts,posts+1,'no repeated locale mutation');
  assert.equal(await f.client.sendChatMessage('English now'),true);
  assert.equal(f.client.getState().chatEntries.at(-1)?.locale,'en');
});

for(const fault of ['unavailable','malformed'] as const)test(`unknown POST plus ${fault} readback keeps coach blocked until reconnect`,async t=>{
  const f=await fixture(t);f.fault=fault;
  assert.equal(await f.client.setLocale('en'),false);
  assert.match(f.client.getState().projectError!,/LOCALE_SYNC_REQUIRED/);
  const count=f.client.getState().chatEntries.length,posts=f.posts;
  assert.equal(await f.client.sendChatMessage('Must not send under unknown locale'),false);
  assert.equal(f.client.getState().chatEntries.length,count,'blocked chat is not appended');
  assert.equal(await f.client.setLocale('pl'),false,'no second mutation before sync');
  assert.equal(f.posts,posts);
  await f.client.startTimer();assert.equal(f.app.session.getSession().lifecycle,'READY');
  f.fault='none';f.client.reconnect();
  await until(()=>!f.client.getState().isOffline && f.client.getState().locale==='en');
  assert.equal(await f.client.sendChatMessage('Confirmed English'),true);
});

test('locale POST is single-flight; chat cannot start while its response is pending',async t=>{
  const f=await fixture(t),posts=f.posts;
  let release!:()=>void;
  f.beforePost=()=>new Promise<void>(resolve=>{release=resolve;});
  const first=f.client.setLocale('en');await until(()=>!!release);
  try {
    assert.equal(await f.client.setLocale('pl'),false);
    assert.equal(await f.client.sendChatMessage('Wait for the language ACK'),false);
    assert.equal(f.posts,posts+1);
  }finally {release();}
  assert.equal(await first,true);assert.equal(f.client.getState().locale,'en');
  assert.equal(await f.client.sendChatMessage('Language confirmed'),true);
});

test('a late language confirmation keeps the current locale and the coach reply remains visible', { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  let announce!: () => void, release!: () => void;
  const arrived = new Promise<void>(resolve => { announce = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  f.afterPost = async response => {
    assert.equal(response.status, 200);
    assert.equal((await response.clone().json()).locale, 'en');
    announce();
    await resume;
    return response;
  };

  const changing = f.client.setLocale('en');
  await Promise.race([arrived, changing]);
  await f.setLocaleOnServer('pl');
  await until(() => f.client.getState().locale === 'pl');
  release();

  const applied = await changing;
  assert.equal(f.client.getState().locale, 'pl');
  f.client.sendWindowState('FOCUSED');
  assert.equal(await f.client.sendChatMessage('Jesteś?'), true);
  await until(() => f.client.getState().chatEntries.some(entry => entry.sender === 'COACH' && entry.message === 'Polska odpowiedź.'));
  assert.deepEqual(f.coachLocales, ['pl']);
  assert.equal(applied, false);
});

test('a late language readback cannot undo a second return to the original language', { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  let releasePost!: () => void, releaseGet!: () => void, releaseReply!: () => void;
  f.afterPost = async response => {
    await new Promise<void>(resolve => { releasePost = resolve; });
    return response;
  };
  f.beforeRead = () => new Promise<void>(resolve => { releaseGet = resolve; });
  let readLocale: string | undefined;
  f.afterRead = async response => {
    readLocale = (await response.clone().json()).locale;
    await new Promise<void>(resolve => { releaseReply = resolve; });
    return response;
  };
  t.after(() => { releasePost?.(); releaseGet?.(); releaseReply?.(); });

  const changing = f.client.setLocale('en');
  await until(() => !!releasePost);
  await f.setLocaleOnServer('pl');
  await until(() => f.client.getState().locale === 'pl');
  releasePost();
  await until(() => !!releaseGet);
  await f.setLocaleOnServer('en');
  await until(() => f.client.getState().locale === 'en');
  releaseGet();
  await until(() => !!releaseReply);
  assert.equal(readLocale, 'en');
  await f.setLocaleOnServer('pl');
  await until(() => f.client.getState().locale === 'pl');

  f.beforeRead = undefined;
  f.afterRead = undefined;
  releaseReply();
  assert.equal(await changing, false);
  assert.equal(f.client.getState().locale, 'pl');
  f.client.sendWindowState('FOCUSED');
  assert.equal(await f.client.sendChatMessage('Jesteś?'), true);
  await until(() => f.client.getState().chatEntries.some(entry => entry.sender === 'COACH' && entry.message === 'Polska odpowiedź.'));
  assert.deepEqual(f.coachLocales, ['pl']);
  assert.equal(f.posts, 1);
});

/** K integration tests: real listener/WS/adapter/WriteGate/disk; provider only is injected. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createPairCoachServer, type ReportAIFacts } from '../../src/server/http';
import { LocalFallbackProvider, type CoachProvider } from '../../src/server/coach/provider';
import type { CoachContext } from '../../src/server/coach/context';
import { fixtureRuntimeArguments, seedRuntimeSettings, workspaceFiles, Peer, id, settings } from '../qa/helpers';

const silent = {kind:'SILENT',reason:'Injected integration fixture only'};
const insertion = (textBlock:string) => ({range:{startLine:1,startColumn:1,endLine:1,endColumn:1},textBlock});
const edit = (c:Readonly<CoachContext>) => ({kind:'EDIT',purpose:'Injected two-step plan',path:'main.py',
  documentVersion:c.documents.find(d=>d.path==='main.py')!.version,workspaceVersion:c.workspaceVersion,
  steps:[insertion('a'),insertion('b')]});
const hint = (c:Readonly<CoachContext>) => ({kind:'HINT',severity:'NEUTRAL',text:'Injected integration hint',path:'main.py',
  documentVersion:c.documents.find(d=>d.path==='main.py')!.version,range:null,showPointer:true,evidenceIds:[]});
const inlineReplacement = (c: Readonly<CoachContext>) => {
  const document = c.documents.find(d => d.path === 'main.py')!;
  return { ...edit(c), steps: [{ range: { startLine: 1, startColumn: 1, endLine: 1,
    endColumn: document.content.split('\n')[0].length + 1 }, textBlock: 'value = 2' }] };
};

async function fixture(t:TestContext, provider:CoachProvider, consent=true, reportGenerate?: (facts:ReportAIFacts, signal:AbortSignal)=>Promise<string>) {
  const dirs=await workspaceFiles(t,{'main.py':'value = 0\n','.env.fixture':'SYNTHETIC_EXCLUDED_ONLY'});
  const token=`integration-sensitive-${id()}`;
  await seedRuntimeSettings(dirs.rootPath,{...settings,aiConsent:consent,contextPatterns:['**/*']});
  const runtimeArguments = reportGenerate ? await fixtureRuntimeArguments(dirs.base) : undefined;
  const app=createPairCoachServer({...dirs,port:0,token,enableCoach:true,coachProvider:provider,enableExecution:!!reportGenerate,reportGenerate,runtimeArguments});
  // These settings represent the user's approved input; provider cannot change them.
  const port=await app.listen(), baseURL=`http://127.0.0.1:${port}`;
  const clientId=id(),sessionId=app.session.getSession().sessionId;
  const peers=new Set<{close():void}>();
  t.after(async()=>{for(const p of peers)p.close();await app.close();await dirs.cleanup();});
  const http=async(method:string,url:string,body?:unknown)=>{
    const response=await fetch(baseURL+url,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
    return {status:response.status,body:await response.json()};
  };
  const f={...dirs,app,port,baseURL,clientId,sessionId,token,peers,http};
  const peer=new Peer(f as any);const initialSnapshot=await peer.connect();
  const command=()=>({requestId:id(),clientId,sessionId});
  const start=await http('POST','/api/session/start',{...command(),limitMs:null,pauseOnHidden:true});assert.equal(start.status,200);
  const chat=async(text:string)=>{const messageId=peer.send('CHAT_MESSAGE',{text,path:null,documentVersion:null,selection:null});
    assert.equal((await peer.ack(messageId)).payload.status,'OK');return messageId;};
  const write=async(content:string,editKind='TYPING')=>{
    const doc=(await http('GET','/api/file?path=main.py')).body,state=(await http('GET','/api/session')).body;
    const ack=(await peer.ack(peer.send('CODE_CHANGED',{path:'main.py',content,baseVersion:doc.version,controlEpoch:state.controlEpoch,editKind}))).payload;
    assert.equal(ack.status,'OK');assert.equal(await readFile(path.join(dirs.rootPath,'main.py'),'utf8'),content);return ack;
  };
  return {...f,peer,command,chat,write,initialSnapshot};
}

test('an oversized committed editor question emits a local bubble anchored to its save receipt', {timeout: 10000}, async t => {
  let calls = 0;
  const f = await fixture(t, {name:'oversized source fixture', mode:'CODEX', async decide() {
    calls++;
    return silent;
  }});
  const padded = 'value = 0\n'.repeat(7000);
  const ack = await f.write(padded + '# AI: How can I simplify this code?\n', 'PASTE');
  const reply = (await f.peer.take(message => message.type === 'CHAT_REPLY')).payload;
  assert.equal(reply.source, 'EDITOR_REQUEST');
  assert.match(reply.text, /limit kontekstu/);
  const bubble = f.peer.frames.find(message => message.type === 'COACH_HINT_BUBBLE')?.payload;
  assert.equal(bubble?.source, 'EDITOR_REQUEST');
  assert.equal(bubble.path, 'main.py');
  assert.equal(bubble.range.startLine, 7001);
  assert.equal(bubble.documentVersion, ack.documentVersion);
  assert.equal(calls, 0);
  f.peer.assertProtocol();
});

for (const intent of ['EDIT', 'COMMENT'] as const) {
  test('a committed editor ' + intent + ' uses the saved path and writes while visibly blurred', {timeout: 10000}, async t => {
    let active!: { context: Readonly<CoachContext>; signal: AbortSignal; resolve: (value: unknown) => void };
    const f = await fixture(t, {name:'explicit editor fixture', mode:'CODEX', decide(context, signal) {
      return new Promise(resolve => { active = { context, signal, resolve }; });
    }});
    await f.peer.ack(f.peer.send('VIEW_CHANGED', { path:null, documentVersion:null, cursor:null, selection:null }));
    assert.equal(f.app.session.state.activeFilePath, null);
    await f.write(intent === 'EDIT' ? '# popraw tę metodę\n' : '# dodaj komentarz\n');
    await f.peer.take(m => m.type === 'SESSION_STATE' && m.payload.aiStatus === 'THINKING');
    assert.equal(active.context.activeFilePath, 'main.py');
    assert.equal(active.context.editorRequest?.intent, intent);
    if (intent === 'EDIT') await f.peer.ack(f.peer.send('WINDOW_STATE', { presence:'BLURRED' }));
    assert.equal(active.signal.aborted, false);
    active.resolve(intent === 'EDIT' ? inlineReplacement(active.context) : { kind:'REPLY', text:'Wartość początkowa.' });
    const prepare = (await f.peer.take(m => m.type === 'CONTROL_PREPARE')).payload;
    if (intent === 'COMMENT') await f.peer.ack(f.peer.send('WINDOW_STATE', { presence:'BLURRED' }));
    await f.peer.ack(f.peer.send('CONTROL_READY', { requestId: prepare.requestId,
      workspaceVersion: prepare.basedOnWorkspaceVersion, ready:true }));
    const step = (await f.peer.take(m => m.type === 'COACH_STEP_EDIT')).payload;
    assert.equal(await readFile(path.join(f.rootPath, 'main.py'), 'utf8'),
      intent === 'EDIT' ? 'value = 2\n' : '# Wartość początkowa.\n');
    await f.peer.ack(f.peer.send('STEP_RENDERED', { stepId:step.stepId, interventionId:step.interventionId, documentVersion:step.version }));
    assert.equal(f.peer.frames.some(m => m.type === 'COACH_HINT_BUBBLE'), false);
    f.peer.assertProtocol();
  });
}

for (const origin of ['editor change', 'editor rejection', 'editor external', 'chat change', 'chat rejection', 'chat ready version'] as const) {
  test(origin + ' offers the edit in chat and an anchored explanation without writing', {timeout: 10000}, async t => {
    let active!: { context: Readonly<CoachContext>; resolve: (value: unknown) => void };
    const f = await fixture(t, {name:'stale plan fixture', mode:'CODEX', decide(context) {
      return new Promise(resolve => { active = { context, resolve }; });
    }});
    const editor = origin.startsWith('editor');
    if (editor) await f.write('# popraw tę metodę\n');
    else {
      const current = f.app.workspace.getDocument('main.py');
      await f.peer.ack(f.peer.send('VIEW_CHANGED', { path:'main.py', documentVersion:current.version, cursor:null, selection:null }));
      await f.chat('Popraw kod.');
    }
    await f.peer.take(m => m.type === 'SESSION_STATE' && m.payload.aiStatus === 'THINKING');
    const changed = origin.endsWith('change') || origin.endsWith('external') || origin.endsWith('version');
    if (origin.endsWith('change')) await f.write('value = 99\n');
    if (origin.endsWith('external')) {
      await writeFile(path.join(f.rootPath, 'main.py'), 'value = 99\n');
      f.app.workspace.scanExternal();
    }
    active.resolve(inlineReplacement(active.context));
    if (!changed || origin.endsWith('version')) {
      const prepare = (await f.peer.take(m => m.type === 'CONTROL_PREPARE')).payload;
      if (changed) await f.write('value = 99\n');
      await f.peer.ack(f.peer.send('CONTROL_READY', { requestId:prepare.requestId,
        workspaceVersion:f.app.workspace.workspaceVersion, ready:changed }));
    }
    const proposal = await f.peer.take(m => m.type === 'CHAT_REPLY' && m.payload.text.includes('value = 2'));
    assert.ok(proposal);
    const bubble = (await f.peer.take(m => m.type === 'COACH_HINT_BUBBLE')).payload;
    assert.match(bubble.text, changed ? /Kod zmienił się.*w czacie/ : /Edytor nie potwierdził.*w czacie/);
    assert.equal(bubble.range.startLine, 1);
    assert.equal(bubble.documentVersion, f.app.workspace.getDocument('main.py').version);
    assert.equal(f.peer.frames.some(m => m.type === 'COACH_STEP_EDIT'), false);
    assert.equal(await readFile(path.join(f.rootPath, 'main.py'), 'utf8'),
      changed ? 'value = 99\n' : editor ? '# popraw tę metodę\n' : 'value = 0\n');
    f.peer.assertProtocol();
  });
}

test('slash undo and redo use the existing history gate without a model call', {timeout: 10000}, async t => {
  let calls = 0;
  const f = await fixture(t, {name: 'history fixture', mode: 'CODEX', async decide() {
    calls++;
    return {kind: 'REPLY', text: 'Unexpected model call'};
  }});
  await f.write('value = 41\n');
  for (const [command, action, content] of [
    ['/undo', 'UNDO', 'value = 0\n'], ['/redo', 'REDO', 'value = 41\n'],
  ] as const) {
    const current = f.app.workspace.getDocument('main.py');
    await f.peer.ack(f.peer.send('VIEW_CHANGED', { path: 'main.py', documentVersion: current.version, cursor: null, selection: null }));
    const replyTo = await f.chat(command);
    const prepare = await f.peer.take(m => m.type === 'CONTROL_PREPARE' || m.type === 'CHAT_REPLY' && m.payload.replyTo === replyTo);
    assert.equal(prepare.type, 'CONTROL_PREPARE');
    await f.peer.ack(f.peer.send('CONTROL_READY', {requestId: prepare.payload.requestId,
      workspaceVersion: prepare.payload.basedOnWorkspaceVersion, ready: true}));
    await f.peer.take(m => m.type === 'EXTERNAL_FILE_SYNC' && m.payload.historyAction === action);
    await f.peer.take(m => m.type === 'CHAT_REPLY' && m.payload.replyTo === replyTo);
    assert.equal(await readFile(path.join(f.rootPath, 'main.py'), 'utf8'), content);
  }
  const replyTo = await f.chat('/redo');
  const empty = await f.peer.take(m => m.type === 'CHAT_REPLY' && m.payload.replyTo === replyTo);
  assert.match(empty.payload.text, /W historii aktywnego pliku nie ma zmiany/);
  assert.equal(calls, 0);
  f.peer.assertProtocol();
});

test('G2 real REST/WS: consent OFF means no provider call; enabling consent yields HINT without control',{timeout:12000},async t=>{
  const contexts:Readonly<CoachContext>[]=[];
  const f=await fixture(t,{name:'INJECTED',mode:'INJECTED',async decide(c){contexts.push(c);return hint(c);}},false);
  await f.chat('No consent');await f.write('manual without AI\n');await delay(400);assert.equal(contexts.length,0);
  const state=f.app.session.getSession();
  const reply=await f.http('PUT','/api/project/settings',{...f.command(),expectedWorkspaceVersion:state.workspaceVersion,
    settings:{...f.app.workspace.settings,schemaVersion:2,aiConsent:true}});assert.equal(reply.status,200);
  await f.chat('Now consented');const bubble=await f.peer.take(m=>m.type==='COACH_HINT_BUBBLE');
  assert.equal(bubble.payload.text,'Injected integration hint');assert.equal(contexts.length,1);
  assert.equal(contexts[0].documents.some(d=>d.path==='.env.fixture'),false);
  assert.equal(f.app.session.getSession().writeOwner,'STUDENT');f.peer.assertProtocol();
});

test('G2 real coordinator: CONTROL_READY and matching STEP_RENDERED gate each actual disk step',{timeout:12000},async t=>{
  const f=await fixture(t,{name:'INJECTED',mode:'INJECTED',async decide(c){return c.messages.length?edit(c):silent;}});
  await f.chat('Demonstrate');const prepare=(await f.peer.take(m=>m.type==='CONTROL_PREPARE')).payload;
  assert.equal(await readFile(path.join(f.rootPath,'main.py'),'utf8'),'value = 0\n');
  const readyId=f.peer.send('CONTROL_READY',{requestId:prepare.requestId,workspaceVersion:prepare.basedOnWorkspaceVersion,ready:true});
  assert.equal((await f.peer.ack(readyId)).payload.status,'OK');
  const first=(await f.peer.take(m=>m.type==='COACH_STEP_EDIT')).payload;
  assert.equal(await readFile(path.join(f.rootPath,'main.py'),'utf8'),'avalue = 0\n');
  const wrong=f.peer.send('STEP_RENDERED',{stepId:id(),interventionId:first.interventionId,documentVersion:first.version});
  assert.equal((await f.peer.ack(wrong)).payload.status,'OK');await delay(40);
  assert.equal(await readFile(path.join(f.rootPath,'main.py'),'utf8'),'avalue = 0\n');
  const rendered=f.peer.send('STEP_RENDERED',{stepId:first.stepId,interventionId:first.interventionId,documentVersion:first.version});
  assert.equal((await f.peer.ack(rendered)).payload.status,'OK');
  const second=(await f.peer.take(m=>m.type==='COACH_STEP_EDIT')).payload;assert.equal(second.baseVersion,first.version);
  assert.equal(await readFile(path.join(f.rootPath,'main.py'),'utf8'),'bavalue = 0\n');
  await f.peer.ack(f.peer.send('STEP_RENDERED',{stepId:second.stepId,interventionId:second.interventionId,documentVersion:second.version}));
  await f.peer.take(m=>m.type==='CONTROL_STATE'&&m.payload.writeOwner==='STUDENT'&&m.payload.controlEpoch>first.controlEpoch);
  f.peer.assertProtocol();
});

test('G2 real veto: abort provider/coordinator, late STEP_RENDERED cannot commit second step',{timeout:12000},async t=>{
  let signal:AbortSignal|undefined;
  const f=await fixture(t,{name:'INJECTED',mode:'INJECTED',async decide(c,s){signal=s;return c.messages.length?edit(c):silent;}});
  await f.chat('Demo');const prepare=(await f.peer.take(m=>m.type==='CONTROL_PREPARE')).payload;
  await f.peer.ack(f.peer.send('CONTROL_READY',{requestId:prepare.requestId,workspaceVersion:prepare.basedOnWorkspaceVersion,ready:true}));
  const first=(await f.peer.take(m=>m.type==='COACH_STEP_EDIT')).payload;
  const payload={controlEpoch:first.controlEpoch,activeInterventionId:first.interventionId,lastAppliedSeq:f.app.session.getSession().lastServerSeq};
  const vetoId=f.peer.send('VETO_ESCAPE',payload);assert.equal((await f.peer.ack(vetoId)).payload.status,'OK');
  assert.equal(signal?.aborted,true);assert.equal(f.app.session.getSession().cooldownAfterVeto,true);
  const duplicate=await f.http('POST','/api/session/veto',{...f.command(),requestId:vetoId,...payload});assert.equal(duplicate.status,200);
  await f.peer.ack(f.peer.send('STEP_RENDERED',{stepId:first.stepId,interventionId:first.interventionId,documentVersion:first.version}));
  await delay(60);assert.equal(await readFile(path.join(f.rootPath,'main.py'),'utf8'),'avalue = 0\n');
  await f.write('student draft after veto\n');assert.equal(f.app.session.getSession().writeOwner,'STUDENT');f.peer.assertProtocol();
});

test('G2 analysis does not block real autosave; stale output never acquires control and latest CHAT uses current context',{timeout:12000},async t=>{
  let resolveOld!:(value:unknown)=>void;let oldSignal:AbortSignal|undefined;const contexts:Readonly<CoachContext>[]=[];
  const f=await fixture(t,{name:'INJECTED',mode:'INJECTED',async decide(c,s){
    if(!c.messages.length)return silent;contexts.push(c);if(contexts.length===1){oldSignal=s;return new Promise(r=>{resolveOld=r;});}
    return {kind:'REPLY',text:'Latest context only'};
  }});
  await f.chat('Analyze');while(!resolveOld)await delay(1);
  await f.write('new user work while analysis waits\n');assert.equal(oldSignal?.aborted,true);
  resolveOld(edit(contexts[0]));const reply=await f.peer.take(m=>m.type==='CHAT_REPLY'&&m.payload.text==='Latest context only');
  assert(reply.payload.replyTo);assert.equal(contexts.length,2);
  assert.equal(contexts[1].documents.find(d=>d.path==='main.py')!.content,'new user work while analysis waits\n');
  assert.equal(f.peer.frames.some(m=>m.type==='CONTROL_PREPARE'||m.type==='COACH_STEP_EDIT'),false);f.peer.assertProtocol();
});

for (const action of ['blurred-reply', 'hidden-reply', 'edited-reply', 'stale-hint', 'stale-edit', 'stale-history', 'stale-proposal'] as const) {
  test('network coach completes an admitted chat without stale editor effects: '+action,{timeout:10000},async t=>{
    const calls: { context: Readonly<CoachContext>; signal: AbortSignal; resolve: (value: unknown) => void }[] = [];
    const f=await fixture(t,{name:'test Codex',mode:'CODEX', decide(context,signal) {
      return new Promise(resolve=>calls.push({context,signal,resolve}));
    }});
    if (action==='hidden-reply') await f.peer.ack(f.peer.send('TIMER_ACTION',{action:'SET_HIDDEN_POLICY',pauseOnHidden:false}));
    const id=await f.chat(action==='stale-history' ? 'cofnij zmiany' : 'Explain this code');
    assert.equal(calls.length,1);
    const call=calls[0];
    if (action==='blurred-reply' || action==='stale-edit') {
      await f.peer.ack(f.peer.send('WINDOW_STATE',{presence:'BLURRED'}));
      if (action==='stale-edit') await f.peer.ack(f.peer.send('WINDOW_STATE',{presence:'FOCUSED'}));
    } else if (action==='hidden-reply') await f.peer.ack(f.peer.send('WINDOW_STATE',{presence:'HIDDEN'}));
    else await f.write('value = 1\n');
    assert.equal(call.signal.aborted,false);
    const output = {
      'blurred-reply': {kind:'REPLY',text:'Admitted chat reply'},
      'hidden-reply': {kind:'REPLY',text:'Admitted chat reply'},
      'edited-reply': {kind:'REPLY',text:'Admitted chat reply'},
      'stale-hint': hint(call.context),
      'stale-edit': edit(call.context),
      'stale-history': {kind:'HISTORY_APPLY',action:'UNDO'},
      'stale-proposal': {kind:'PROPOSE',proposalKind:'FINISH_EXERCISE',questionText:'Finish?',snapshotId:null,paths:[],resetTimer:false},
    }[action];
    call.resolve(output);
    const reply=await f.peer.take(m=>m.type==='CHAT_REPLY'&&m.payload.replyTo===id);
    if (action.endsWith('-reply')) assert.equal(reply.payload.text,'Admitted chat reply');
    else if (action==='stale-hint') assert.equal(reply.payload.text,'Injected integration hint');
    else if (action==='stale-edit' || action==='stale-history') assert.match(reply.payload.text,/Nie zmodyfikowano pliku automatycznie/);
    else assert.match(reply.payload.text,/Nie wykonano automatycznej zmiany/);
    assert.equal(calls.length,1);
    assert.equal(f.app.session.getSession().writeOwner,'STUDENT');
    assert.equal(f.peer.frames.some(m=>['CONTROL_PREPARE','COACH_STEP_EDIT','COACH_HINT_BUBBLE','ACTION_PROPOSAL'].includes(m.type) ||
      m.type==='COACH_POINTER'&&!m.payload.clear),false);
    f.peer.assertProtocol();
  });
}

for (const cancel of ['PAUSE','HIDDEN','VETO','MUTE'] as const) {
  test('admitted network chat '+(cancel==='PAUSE'?'finishes during PAUSE':'still aborts on '+cancel),{timeout:10000},async t=>{
    let active!: { signal: AbortSignal; resolve: (value: unknown) => void };
    const f=await fixture(t,{name:'test Codex',mode:'CODEX', decide(_context,signal) {
      return new Promise(resolve=>{active={signal,resolve};});
    }});
    const id=await f.chat('Explain this');
    assert.ok(active);
    if (cancel==='PAUSE') {
      await f.peer.ack(f.peer.send('TIMER_ACTION',{action:'PAUSE',pauseOnHidden:null}));
      assert.equal(active.signal.aborted,false);
      active.resolve({kind:'REPLY',text:'Reply while paused'});
      const reply=await f.peer.take(m=>m.type==='CHAT_REPLY'&&m.payload.replyTo===id);
      assert.equal(reply.payload.text,'Reply while paused');
      assert.equal(f.app.session.getSession().timer.status,'PAUSED');
      return;
    }
    if (cancel==='HIDDEN') await f.peer.ack(f.peer.send('WINDOW_STATE',{presence:'HIDDEN'}));
    else if (cancel==='MUTE') f.app.session.mute(60);
    else {
      const { controlEpoch, lastServerSeq } = f.app.session.getSession();
      await f.peer.ack(f.peer.send('VETO_ESCAPE',{controlEpoch,activeInterventionId:null,lastAppliedSeq:lastServerSeq}));
    }
    assert.ok(active.signal.aborted);
    active.resolve({kind:'REPLY',text:'must not appear'});
    await delay(50);
    assert.equal(f.peer.frames.some(m=>m.type==='CHAT_REPLY'&&m.payload.replyTo===id),false);
  });
}

test('real CODE_CHANGED debounces one editor comment, cancels stale work and skips undo, redo and recovery',{timeout:15000},async t=>{
  const calls: { context: Readonly<CoachContext>; signal: AbortSignal; resolve: (value: unknown) => void }[] = [];
  const f=await fixture(t,{name:'test Codex',mode:'CODEX', decide(context,signal) {
    return new Promise(resolve=>calls.push({context,signal,resolve}));
  }});
  const {body:document}=await f.http('GET','/api/file?path=main.py');
  const view=f.peer.send('VIEW_CHANGED',{path:document.path,documentVersion:document.version,cursor:null,selection:null});
  assert.equal((await f.peer.ack(view)).payload.status,'OK');
  const base='value = 0\n';
  const save=(text:string,editKind?:string)=>f.write(base+'# Please give me a hint '+text+'\n',editKind);
  for (const editKind of ['UNDO','REDO','RECOVERY']) {
    await save('from '+editKind,editKind);
    await delay(1250);
    assert.equal(calls.length,0);
  }
  await save('for this line');
  await delay(550);
  assert.equal(calls.length,0);
  await save('for this line and its variable');
  await f.peer.take(m=>m.type==='SESSION_STATE'&&m.payload.aiStatus==='THINKING');
  assert.equal(calls.length,1);
  assert.match(calls[0].context.editorRequest?.text??'',/and its variable$/);
  await save('for this line and its current variable');
  assert.ok(calls[0].signal.aborted);
  await delay(1300);
  assert.equal(calls.length,1,'an aborted provider retains singleflight until cleanup');
  calls[0].resolve({kind:'REPLY',text:'stale'});
  const deadline=Date.now()+1500;
  while (calls.length<2 && Date.now()<deadline) await delay(10);
  assert.equal(calls.length,2);
  assert.match(calls[1].context.editorRequest?.text??'',/current variable$/);
  calls[1].resolve({kind:'REPLY',text:'latest useful hint'});
  const reply=await f.peer.take(m=>m.type==='COACH_HINT_BUBBLE');
  assert.equal(reply.payload.text,'latest useful hint');
  f.peer.assertProtocol();
});

test('G2 default factory exact token redaction and explicit local fallback preserve real editing',{timeout:12000},async t=>{
  const contexts:Readonly<CoachContext>[]=[];
  const f=await fixture(t,{name:'INJECTED',mode:'INJECTED',async decide(c){contexts.push(c);return silent;}});
  await f.chat(`Pasted sensitive value ${f.token}`);await delay(30);
  assert.equal(JSON.stringify(contexts).includes(f.token),false);assert(JSON.stringify(contexts).includes('[REDACTED]'));
  const fallback=await fixture(t,new LocalFallbackProvider());
  await fallback.chat('No AI configured');
  assert(fallback.initialSnapshot.payload.chat.some((entry:any)=>entry.text.includes('Sprawdź konfigurację dostawcy')) ||
    fallback.peer.frames.some(m=>m.type==='CHAT_REPLY'&&m.payload.text.includes('Sprawdź konfigurację dostawcy')),
    'Fallback reason is delivered as an actual WS event or retained initial session chat');
  assert.equal(fallback.app.session.getSession().aiStatus,'OFF');await fallback.write('manual work with fallback\n');
  f.peer.assertProtocol();fallback.peer.assertProtocol();
});


test('Finish includes actual hint bubbles in frozen AI report conversation',async t=>{
  let captured:ReportAIFacts|undefined;
  const f=await fixture(t,{name:'INJECTED',mode:'INJECTED',async decide(c){return c.trigger?.reason==='CHAT'?hint(c):silent;}},true,async facts=>{captured=facts;return '# Raport\nUwzględniono podpowiedź trenera.';});
  await f.chat('Pomóż mi zacząć.');
  await f.peer.take(m=>m.type==='COACH_HINT_BUBBLE');
  const result=await f.http('POST','/api/session/finish',{...f.command(),expectedWorkspaceVersion:f.app.workspace.workspaceVersion,reason:'COMPLETED'});
  assert.equal(result.status,202);
  await f.peer.take(m=>m.type==='SESSION_REPORT'&&m.payload.status==='READY');
  assert(captured);
  assert(captured.chat.some(m=>m.author==='STUDENT'&&m.text==='Pomóż mi zacząć.'));
  assert.equal(captured.chat.filter(m=>m.author==='COACH'&&m.text==='Injected integration hint').length,1);
});

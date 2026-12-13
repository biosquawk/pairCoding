/** Real HTTP/WS/WriteGate/files; injected AI and no Docker, NOT real-native/LIVE proof. */
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import WebSocket from 'ws';
import {createPairCoachServer} from '../../src/server/http';
import type {CoachProvider} from '../../src/server/CoachAdapter';
import {validateV2WireShape} from '../../src/shared/validation-v2';
const settings={schemaVersion:2,taskFilePath:'challenge.md',taskMode:'IMPLEMENTATION',reviewNotesPath:'review.md',aiConsent:true,contextPatterns:['**/*.js','**/*.md','**/*.java'],runProfiles:[]};
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function fixture(t:TestContext,provider?:CoachProvider,learningPackPath?:string) {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'durable-http-')),P=path.join(root,'P'),Q=path.join(root,'Q'),A=path.join(root,'A'),B=path.join(root,'B');
 for(const d of [P,Q,A,B])fs.mkdirSync(d,{mode:0o700});
 for(const [d,value] of [[A,'A'],[B,'B']]){fs.mkdirSync(path.join(d,'.paircoach'),{mode:0o700});fs.writeFileSync(path.join(d,'.paircoach','settings.json'),JSON.stringify(settings));fs.writeFileSync(path.join(d,'main.js'),`const identity = '${value}';\n`);fs.writeFileSync(path.join(d,'other.js'),`const other = '${value}';\n`);fs.writeFileSync(path.join(d,'challenge.md'),'# Exercise '+value);}
 let app:ReturnType<typeof createPairCoachServer>,port=0,ws:WebSocket|undefined,metadata:any,sessionId:string|null=null;const clientId='durable-tab',token='durable-local-token';let frames:any[]=[];
 const start=async()=>{app=createPairCoachServer({port:0,token,learningPackPath,enableCoach:!!provider,coachProvider:provider,runtimeEnvironment:{PAIRCOACH_WORKSPACE_DIR:A}});port=await app.listen();metadata=(await request('GET','/api/durable-project')).body;sessionId=null;};
 const request=async(method:string,url:string,body?:unknown,auth=true)=>{const r=await fetch(`http://127.0.0.1:${port}${url}`,{method,headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer '+token}:{})},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,body:await r.json() as any};};
 const command=async(action:string,extra:object={},expected=200)=>{const r=await request('POST','/api/durable-project/'+action,{requestId:randomUUID(),clientId,projectId:metadata.durableProject?.id??null,sessionId,...extra});assert.equal(r.status,expected,JSON.stringify(r.body));if(expected===200){metadata=r.body;if(!metadata.durableProject?.exercisePath)sessionId=null;}return r.body;};
 const wait=async(predicate:(m:any)=>boolean)=>{const until=Date.now()+4000;while(!frames.some(predicate)){assert.ok(Date.now()<until,'missing expected WS frame');await delay(5);}return frames.find(predicate);};
 const send=(type:string,payload:unknown,messageId:string=randomUUID())=>{ws!.send(JSON.stringify({protocolVersion:'3.0',messageId,sessionId,clientId,type,payload}));return messageId;};
 const connect=async()=>{ws?.terminate();frames=[];const s=await request('GET','/api/session');assert.equal(s.status,200,JSON.stringify(s.body));sessionId=s.body.sessionId;ws=new WebSocket(`ws://127.0.0.1:${port}/ws/session`);ws.on('message',raw=>frames.push(JSON.parse(String(raw))));await once(ws,'open');send('HELLO',{token,lastServerSeq:0});return wait(m=>m.type==='SESSION_SNAPSHOT');};
 const exercise=async(rootPath:string)=>{const r=await request('POST','/api/project/open',{requestId:randomUUID(),clientId,rootPath,settings});assert.equal(r.status,201,JSON.stringify(r.body));metadata=(await request('GET','/api/durable-project')).body;return connect();};
 const chat=async(text:string)=>{const id=send('CHAT_MESSAGE',{text,path:null,documentVersion:null,selection:null});const ack=await wait(m=>m.type==='ACK'&&m.payload.replyTo===id);assert.equal(ack.payload.status,'OK',JSON.stringify(ack));return id;};
 await start();
 t.after(async()=>{ws?.terminate();await app.close();fs.rmSync(root,{recursive:true,force:true});});
 return {root,P,Q,A,B,request,command,connect,exercise,send,wait,chat,start,get app(){return app;},get state(){return metadata;},get frames(){return frames;},async restart(){ws?.terminate();await app.close();await start();}};
}

test('cold authenticated shell ignores configured/env exercise; create→A ACK→B tabs→close→reopen→backend restart, then Q isolation',async t=>{
 const f=await fixture(t);
 assert.equal((await f.request('GET','/api/project')).body.code,'PROJECT_OPEN_REQUIRED');assert.equal(f.state.durableProject,null);
 assert.equal((await f.request('GET','/api/folders?path='+encodeURIComponent(f.root),undefined,false)).status,401);
 await f.command('create',{directory:f.P,name:'Training',locale:'en'});const file=f.state.durableProject.projectFile,id=f.state.durableProject.id;
 assert.equal(f.state.durableProject.exercisePath,null);assert.equal((await f.request('GET','/api/project')).status,409);
 let snapshot=await f.exercise(f.A);assert.ok(validateV2WireShape('ServerMessage',snapshot));
 await f.chat('/rule Use vanilla Java without streams.');
 const doc=(await f.request('GET','/api/file?path=main.js')).body;
 const write=f.send('CODE_CHANGED',{path:'main.js',baseVersion:doc.version,content:'const preserved = "A-edited";\n',editKind:'TYPING',controlEpoch:snapshot.payload.session.controlEpoch});
 assert.equal((await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===write)).payload.status,'OK');
 snapshot=await f.exercise(f.B);
 assert.match((await f.request('GET','/api/file?path=main.js')).body.content,/'B'/);
 const editorViews={'main.js':{position:{lineNumber:1,column:2},selection:{startLineNumber:1,startColumn:1,endLineNumber:1,endColumn:2},scrollTop:12,scrollLeft:0}};
 await f.command('workspace',{workspace:{openTabs:['main.js','other.js'],activePath:'main.js',sidebarTab:'chat',bottomTab:'console',editorViews}});
 await f.command('open',{projectFile:path.join(f.root,'missing.paircoding.json')},400);
 assert.equal(f.state.durableProject.id,id,'failed open leaves current project unchanged');
 await f.command('close');assert.equal(f.state.durableProject,null);assert.equal((await f.request('GET','/api/project')).status,409);
 await f.command('open',{projectFile:file});snapshot=await f.connect();
 assert.equal(f.state.durableProject.id,id);assert.equal(f.state.durableProject.exercisePath,f.B);assert.deepEqual(f.state.durableProject.workspace.openTabs,['main.js','other.js']);assert.deepEqual(f.state.durableProject.workspace.editorViews,editorViews);
 assert.match(snapshot.payload.chat[0].text,/vanilla Java/);const timestamp=snapshot.payload.chat[0].createdAt;
 await f.restart();assert.equal(f.state.durableProject,null,'backend cold start never auto-opens a project');
 await f.command('open',{projectFile:file});snapshot=await f.connect();assert.equal(snapshot.payload.chat[0].createdAt,timestamp);assert.equal(f.state.locale,'en');
 assert.equal(fs.readFileSync(path.join(f.A,'main.js'),'utf8'),'const preserved = "A-edited";\n');
 await f.command('close');await f.command('create',{directory:f.Q,name:'Other'});await f.exercise(f.A);
 assert.deepEqual(f.frames.find(m=>m.type==='SESSION_SNAPSHOT').payload.chat,[],'same exercise does not import P history into Q');
 await f.command('close');await f.command('open',{projectFile:file});snapshot=await f.connect();assert.match(snapshot.payload.chat[0].text,/vanilla Java/);
 assert.equal(snapshot.payload.project.rootPath,f.B);
});

test('locale change aborts/invalidate ignored-abort AI; only new-language reply appears, then restored rules/history reach next exercise',async t=>{
 let resolveFirst!:(value:unknown)=>void;const calls:any[]=[];
 const provider:CoachProvider={name:'controlled',mode:'INJECTED',decide(context,signal){calls.push({context,signal});if(calls.length===1)return new Promise(resolve=>{resolveFirst=resolve;});return Promise.resolve({kind:'REPLY',text:context.locale==='en'?'English reply':'Polska odpowiedź'});}};
 const f=await fixture(t,provider);await f.command('create',{directory:f.P,name:'Learning',locale:'pl'});await f.exercise(f.A);
 await f.chat('/rule Use Java 21.');const until=Date.now()+3000;while(calls.length<1){assert.ok(Date.now()<until);await delay(5);}
 await f.command('locale',{locale:'en'});assert.equal(calls[0].signal.aborted,true);
 resolveFirst({kind:'REPLY',text:'STALE POLISH REPLY'});await delay(30);assert.equal(f.frames.some(m=>m.type==='CHAT_REPLY'&&m.payload.text==='STALE POLISH REPLY'),false);
 await f.chat('Please explain the next step.');await f.wait(m=>m.type==='CHAT_REPLY'&&m.payload.text==='English reply');
 const output=f.frames.find(m=>m.type==='CHAT_REPLY'&&m.payload.text==='English reply');assert.equal(output.payload.locale,'en');assert.ok(validateV2WireShape('ServerMessage',output));
 assert.equal(calls.at(-1).context.locale,'en');assert.ok(calls.at(-1).context.durableProject.rules.includes('Use Java 21.'));
 await f.exercise(f.B);await f.chat('What project rule remains?');await f.wait(m=>m.type==='CHAT_REPLY'&&m.payload.text==='English reply');
 assert.deepEqual(calls.at(-1).context.durableProject.transitions,[]);
 assert.equal(JSON.parse(fs.readFileSync(path.join(f.P,'.pairCoding','codex','state.json'),'utf8')).transitions.length,2);
 assert.ok(calls.at(-1).context.messages.some((m:any)=>m.text.includes('Use Java 21')));
});


test('authenticated HTTP chat returns complete durable history across close and server restart',async t=>{
 const f=await fixture(t);await f.command('create',{directory:f.P,name:'History',locale:'en'});const file=f.state.durableProject.projectFile;await f.exercise(f.A);
 for(let i=0;i<105;i++)await f.chat(`history-${i}`);
 const read=async()=>{const r=await f.request('GET','/api/session/chat');assert.equal(r.status,200);assert.equal(r.body.length,105);assert.deepEqual(r.body.map((x:any)=>x.text),Array.from({length:105},(_,i)=>`history-${i}`));return r.body;};
 assert.equal((await f.request('GET','/api/session/chat',undefined,false)).status,401);const original=await read();
 await f.command('close');assert.equal((await f.request('GET','/api/session/chat')).status,409);await f.command('open',{projectFile:file});assert.deepEqual(await read(),original);
 await f.restart();assert.equal((await f.request('GET','/api/session/chat')).status,409);await f.command('open',{projectFile:file});assert.deepEqual(await read(),original);
});

const editReply=(m:any)=>m.type==='COACH_HINT_BUBBLE'&&m.payload.source==='EDITOR_REQUEST';
const noWriteEffect=(m:any)=>['CONTROL_PREPARE','COACH_STEP_EDIT','ACTION_PROPOSAL','COACH_POINTER'].includes(m.type);
async function saveEdit(f:Awaited<ReturnType<typeof fixture>>,content:string, path='main.js', baseVersion?:number, messageId?:string) {
 const doc=(await f.request('GET','/api/file?path='+path)).body;
 const payload={path,baseVersion:baseVersion??doc.version,content,editKind:'TYPING',controlEpoch:f.app.session.state.controlEpoch};
 const id=f.send('CODE_CHANGED',payload,messageId);
 return {id,payload,ack:await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===id)};
}
async function presence(f:Awaited<ReturnType<typeof fixture>>,mode:'FOCUSED'|'BLURRED'|'HIDDEN') {
 const id=f.send('WINDOW_STATE',{presence:mode});assert.equal((await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===id)).payload.status,'OK');
}
async function until(check:()=>boolean) {
 const end=Date.now()+4000;
 while(!check()&&Date.now()<end)await delay(5);
 assert.ok(check(),'provider state reached before deadline');
}

test('committed editor question survives another save and blur; the answer is saved once in durable chat',async t=>{
 const calls:Parameters<CoachProvider['decide']>[0][]=[];
 const f=await fixture(t,{name:'controlled',async decide(c){
  calls.push(c);
  if(c.editorRequest)return {kind:'REPLY',text:'Use a separate guard before indexing.'};
  if(c.trigger?.reason==='CHAT')return {kind:'REPLY',text:'This selection is a distinct string.'};
  return {kind:'SILENT',reason:'ordinary code'};
 }});
 await f.command('create',{directory:f.P,name:'Autosave help',locale:'en'});
 const projectFile=f.state.durableProject.projectFile;
 await f.exercise(f.A);
 f.app.session.start(null,true);
 const view=f.send('VIEW_CHANGED',{path:'main.js',documentVersion:1,cursor:null,selection:null});
 assert.equal((await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===view)).payload.status,'OK');
 const ordinary='const items = []; // TODO?\n';
 const normal=await saveEdit(f,ordinary); assert.equal(normal.ack.payload.status,'OK');
 await until(()=>calls.some(c=>c.trigger?.reason==='EDIT'));
 assert.equal(f.frames.some(editReply),false);
 const rejected=await saveEdit(f,ordinary+'// Explain why the first case fails.', 'main.js', 1);
 assert.equal(rejected.ack.payload.status,'REJECTED');
 await presence(f,'BLURRED');
 const first=await saveEdit(f,ordinary+'const ask = "Could you explain why lookup fails?";\n');
 assert.equal(first.ack.payload.status,'OK');
 const content=ordinary+'const ask = "Could you explain why lookup fails?";\nconst ready = true;\n';
 const later=await saveEdit(f,content);
 assert.equal(later.ack.payload.status,'OK');
 assert.ok(later.ack.payload.documentVersion>first.ack.payload.documentVersion);
 f.send('CODE_CHANGED',later.payload,later.id);
 const replay=await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===later.id&&m.payload.status==='DUPLICATE');
 assert.equal(replay.messageId,later.ack.messageId);
 assert.equal(calls.some(c=>c.editorRequest),false);
 const reply=await f.wait(editReply);assert.ok(validateV2WireShape('ServerMessage',reply));
 assert.ok(reply.seq>later.ack.seq);
 assert.equal(reply.payload.path,'main.js');
 assert.equal(reply.payload.range.startLine,2);
 assert.equal(reply.payload.text,'Use a separate guard before indexing.');
 const editorChat=await f.wait(m=>m.type==='CHAT_REPLY'&&m.payload.source==='EDITOR_REQUEST');
 assert.equal(editorChat.payload.text,reply.payload.text);
 assert.equal(f.frames.filter(m=>m.type==='CHAT_REPLY'&&m.payload.source==='EDITOR_REQUEST').length,1);
 const editor=calls.find(c=>c.editorRequest)!;
 assert.deepEqual(editor.editorRequest,{path:'main.js',documentVersion:later.ack.payload.documentVersion,text:'Could you explain why lookup fails?',line:2,intent:'HINT'});
 assert.deepEqual(editor.messages,[]);
 assert.deepEqual(editor.allowedProposalKinds,[]);
 assert.equal(editor.view,null,'the save invalidated stale editor coordinates');
 assert.equal(editor.documents.find(d=>d.path==='main.js')?.content,content);
 assert.equal(f.frames.some(noWriteEffect),false);
 const selected=f.send('VIEW_CHANGED',{path:'other.js',documentVersion:1,cursor:{line:1,column:6},selection:{startLine:1,startColumn:1,endLine:1,endColumn:6}});
 assert.equal((await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===selected)).payload.status,'OK');
 const chatId=await f.chat('Which word did I select?');
 const chat=await f.wait(m=>m.type==='CHAT_REPLY'&&m.payload.replyTo===chatId);
 assert.equal(chat.payload.source,undefined);assert.equal(chat.payload.text,'This selection is a distinct string.');
 assert.equal(calls.at(-1)?.view?.selectedText,'const');
 assert.equal(calls.at(-1)?.editorRequest,undefined);
 await f.command('close'); await f.command('open',{projectFile});
 const restored=(await f.connect()).payload.chat;
 assert.deepEqual(restored.map((m:any)=>[m.author,m.text]),[
  ['COACH',editorChat.payload.text],['STUDENT','Which word did I select?'],['COACH',chat.payload.text],
 ]);
 assert.equal(fs.readFileSync(path.join(f.A,'main.js'),'utf8'),content);
});

test('student request for a comment commits below the originating line through WriteGate and never sends chat',async t=>{
 const question='TODO? jestes???? napisz komentarz co dalej to napisz linia nizej!!';
 const comment='Sprawdź warunek dla pierwszej wartości.';
 const f=await fixture(t,{name:'controlled',async decide(c){
  if(c.editorRequest?.intent==='COMMENT')return {kind:'REPLY',text:comment};
  return {kind:'SILENT',reason:'ordinary'};
 }});
 await f.command('create',{directory:f.P,name:'Direct editor comment'});await f.exercise(f.A);
 const viewed=f.send('VIEW_CHANGED',{path:'main.js',documentVersion:1,cursor:{line:1,column:1},selection:null});
 assert.equal((await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===viewed)).payload.status,'OK');
 const content='function check() {\n    return "'+question+'";\n}\n';
 const save=await saveEdit(f,content);assert.equal(save.ack.payload.status,'OK');
 const prepare=await f.wait(m=>m.type==='CONTROL_PREPARE');
 assert.ok(prepare.seq>save.ack.seq);
 assert.equal(fs.readFileSync(path.join(f.A,'main.js'),'utf8'),content);
 f.send('CONTROL_READY',{requestId:prepare.payload.requestId,workspaceVersion:prepare.payload.basedOnWorkspaceVersion,ready:true});
 const step=await f.wait(m=>m.type==='COACH_STEP_EDIT');
 assert.ok(validateV2WireShape('ServerMessage',step));
 assert.equal(step.payload.baseVersion,save.ack.payload.documentVersion);
 assert.equal(step.payload.textBlock,'\n    // '+comment);
 assert.equal(step.payload.range.startLine,2);
 assert.equal(fs.readFileSync(path.join(f.A,'main.js'),'utf8'),content.replace(';\n',';\n    // '+comment+'\n'));
 f.send('STEP_RENDERED',{stepId:step.payload.stepId,interventionId:step.payload.interventionId,documentVersion:step.payload.version});
 await until(()=>f.app.session.state.writeOwner==='STUDENT');
 assert.equal(f.frames.some(m=>m.type==='CHAT_REPLY'),false);
 assert.deepEqual((await f.request('GET','/api/session/chat')).body,[]);
});

test('a committed Javadoc request edits the active Java test once through WriteGate', async t=>{
 const target='src/test/java/demo/ArrayProcessorTest.java';
 const body='class ArrayProcessorTest {\n    @Test void pusteWejscie() {}\n}\n';
 const first='//jestes? dopisz tuu prosze javadoc i skasuuj ten komentarz, nie w dymku udopisz w kodzie w klasie\n';
 const second='//TODO: dopisz tuu javadoc natycmiast nie w dymku!!!!!\n';
 const javadoc='/** Sprawdza puste wejście. */\n';
 const calls:Parameters<CoachProvider['decide']>[0][]=[];
 const f=await fixture(t,{name:'code-edit-fixture',mode:'CODEX',async decide(context){
   calls.push(context);
   const doc=context.documents.find(d=>d.path===target)!;
   assert.equal(context.editorRequest?.intent,'EDIT');
   assert.equal(context.editorRequest?.text,second.trim().slice(2));
   assert.equal(doc.content,first+second+'//wykonaj\n'+body);
   return {kind:'EDIT',purpose:'Dopisz Javadoc',path:target,documentVersion:doc.version,workspaceVersion:context.workspaceVersion,
     steps:[{range:{startLine:1,startColumn:1,endLine:4,endColumn:1},textBlock:javadoc}]};
 }});
 const disk=path.join(f.A,target);
 fs.mkdirSync(path.dirname(disk),{recursive:true});
 fs.writeFileSync(disk,body);
 fs.writeFileSync(path.join(f.A,'.paircoach','settings.json'),JSON.stringify({...settings,contextPatterns:['**/*.java']}));
 await f.command('create',{directory:f.P,name:'Javadoc in a test'});
 await f.exercise(f.A);
 const observed=(await f.request('GET','/api/file?path='+target)).body;
 const view=f.send('VIEW_CHANGED',{path:target,documentVersion:observed.version,cursor:null,selection:null});
 assert.equal((await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===view)).payload.status,'OK');
 for (const content of [first+body,first+second+body,first+second+'//wykonaj\n'+body])
   assert.equal((await saveEdit(f,content,target)).ack.payload.status,'OK');
 const prepare=await f.wait(m=>m.type==='CONTROL_PREPARE');
 assert.equal(calls.length,1);
 assert.equal(prepare.payload.path,target);
 f.send('CONTROL_READY',{requestId:prepare.payload.requestId,workspaceVersion:prepare.payload.basedOnWorkspaceVersion,ready:true});
 const step=await f.wait(m=>m.type==='COACH_STEP_EDIT');
 assert.equal(step.payload.path,target);
 f.send('STEP_RENDERED',{stepId:step.payload.stepId,interventionId:step.payload.interventionId,documentVersion:step.payload.version});
 await until(()=>f.app.session.state.writeOwner==='STUDENT');
 assert.equal(fs.readFileSync(disk,'utf8'),javadoc+body);
 assert.equal(f.frames.some(editReply),false);
});

for(const mode of ['CODEX','INJECTED'] as const)test(`explicit ${mode} coach works with stopped or paused clock and reanchors an in-flight reply after blur and typing`,async t=>{
 let reply!:(value:unknown)=>void;
 let signal!:AbortSignal;
 const calls:string[]=[];
 const f=await fixture(t,{name:'controlled-coach',mode,async decide(context,s){
  if(context.editorRequest){
   calls.push(context.editorRequest.text);signal=s;
   return new Promise(resolve=>{reply=resolve;});
  }
  const text=context.messages.at(-1)?.text;
  calls.push(text??'unidentified');
  if(text==='Mute.')return {kind:'MUTE',durationSeconds:null,sourceUserMessageId:context.trigger!.messageId};
  if(text==='Fail this turn.')throw Error('test-provider-failure');
  return {kind:'REPLY',text:'Explicit chat answered.'};
 }});
 await f.command('create',{directory:f.P,name:'Explicit help',locale:'en'});await f.exercise(f.A);
 const view=f.send('VIEW_CHANGED',{path:'main.js',documentVersion:1,cursor:null,selection:null});
 assert.equal((await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===view)).payload.status,'OK');
 assert.equal(f.app.session.getSession().timer.status,'STOPPED');
 await presence(f,'BLURRED');
 const question='// AI: Explain why this lookup fails.';
 await saveEdit(f,question+'\nconst a = 1;\n');
 await until(()=>calls.length===1);
 await presence(f,'FOCUSED');
 assert.equal(signal.aborted,false);
 await presence(f,'BLURRED');
 const typed=await saveEdit(f,'\nconst b = 2;\n'+question+'\nconst a = 1;\n');
 assert.equal(typed.ack.payload.status,'OK');
 assert.equal(signal.aborted,false);
 reply({kind:'REPLY',text:'Use a guard before reading the array.'});
 const hint=await f.wait(editReply);
 assert.equal(hint.payload.documentVersion,typed.ack.payload.documentVersion);
 assert.equal(hint.payload.range.startLine,3);
 assert.equal(calls.length,1);
 const stopped=await f.chat('Question with stopped timer.');
 await f.wait(m=>m.type==='CHAT_REPLY'&&m.payload.replyTo===stopped);
 assert.equal(f.app.session.getSession().timer.status,'STOPPED');

 f.app.session.start(null,true);f.app.session.timerAction('PAUSE');
 const paused=await f.chat('Question with paused timer.');
 await f.wait(m=>m.type==='CHAT_REPLY'&&m.payload.replyTo===paused);
 assert.equal(f.app.session.getSession().timer.status,'PAUSED');
 const failed=await f.chat('Fail this turn.');
 await f.wait(m=>m.type==='ERROR'&&m.payload.code==='COACH_RESPONSE_REJECTED');
 assert.equal(f.app.session.getSession().aiStatus,'FAILED');
 const recovered=await f.chat('Try again.');
 await f.wait(m=>m.type==='CHAT_REPLY'&&m.payload.replyTo===recovered);
 assert.equal(f.app.session.getSession().aiStatus,'READY');
 assert.ok(failed);

 await f.chat('Mute.');
 await until(()=>f.app.session.getSession().coachMode==='MUTED_MANUAL');
 const unmute=f.send('COACH_UNMUTE',{});
 assert.equal((await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===unmute)).payload.status,'OK');
 const pausedEditor='// AI: How should I explain this?';
 await saveEdit(f,pausedEditor+'\nconst a = 1;\n');
 await until(()=>calls.includes(pausedEditor.slice(3)));
 const away=f.send('VIEW_CHANGED',{path:'other.js',documentVersion:1,cursor:null,selection:null});
 await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===away);
 reply({kind:'REPLY',text:'Answer while viewing the other file.'});
 const fallback=await f.wait(m=>m.type==='CHAT_REPLY'&&m.payload.source==='EDITOR_REQUEST'&&m.payload.text==='Answer while viewing the other file.');
 assert.equal(fallback.payload.text,'Answer while viewing the other file.');
 assert.ok(validateV2WireShape('ServerMessage',fallback));
 assert.equal(f.app.session.getSession().timer.status,'PAUSED');
 assert.equal(calls.filter(item=>item===question.slice(3)).length,1);
});

test('a code edit request cannot redirect its plan to a different file',async t=>{
 const f=await fixture(t,{name:'controlled',async decide(c){
  if(c.editorRequest?.intent!=='EDIT')return {kind:'SILENT',reason:'ordinary'};
  return {kind:'EDIT',purpose:'attempt',path:'other.js',documentVersion:1,workspaceVersion:c.workspaceVersion,
   steps:[{range:{startLine:1,startColumn:1,endLine:1,endColumn:1},textBlock:'UNAUTHORIZED'}]};
 }});
 await f.command('create',{directory:f.P,name:'Scoped inline edit'});await f.exercise(f.A);
 const save=await saveEdit(f,'// Popraw operator porównania.\n');assert.equal(save.ack.payload.status,'OK');
 await f.wait(m=>m.type==='ERROR'&&m.payload.code==='COACH_RESPONSE_REJECTED');
 assert.equal(f.frames.some(noWriteEffect),false);
 assert.equal(fs.readFileSync(path.join(f.A,'other.js'),'utf8'),"const other = 'A';\n");
});

test('a bare English presence question in a Java test file reaches the coach once',async t=>{
 const java='src/test/java/demo/ArrayProcessorTest.java';
 const original='package demo;\n\nclass ArrayProcessorTest {}\n';
 const asked=original.replace('class ArrayProcessorTest','//are you there?\nclass ArrayProcessorTest');
 const calls:Parameters<CoachProvider['decide']>[0][]=[];
 const f=await fixture(t,{name:'presence-probe',mode:'CODEX',async decide(context){
  calls.push(context);
  return {kind:'REPLY',text:'Yes, I’m here.'};
 }});
 fs.mkdirSync(path.dirname(path.join(f.A,java)),{recursive:true});
 fs.writeFileSync(path.join(f.A,java),original);
 await f.command('create',{directory:f.P,name:'Presence test',locale:'en'});
 await f.exercise(f.A);
 const view=f.send('VIEW_CHANGED',{path:java,documentVersion:1,cursor:null,selection:null});
 await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===view&&m.payload.status==='OK');
 assert.equal(f.app.session.getSession().timer.status,'STOPPED');
 assert.equal((await saveEdit(f,asked,java)).ack.payload.status,'OK');
 const hint=await f.wait(editReply);
 const chat=await f.wait(m=>m.type==='CHAT_REPLY'&&m.payload.source==='EDITOR_REQUEST');
 assert.equal(hint.payload.path,java);
 assert.equal(hint.payload.range.startLine,3);
 assert.equal(hint.payload.text,chat.payload.text);
 assert.equal(calls.length,1);
 assert.equal(calls[0].editorRequest?.text,'are you there?');
 assert.equal(calls[0].editorRequest?.intent,'HINT');
 assert.equal(f.frames.some(noWriteEffect),false);
 assert.equal(fs.readFileSync(path.join(f.A,java),'utf8'),asked);
});

test('a stale explicit edit shares the proposed code in chat without writing',async t=>{
 let request: Parameters<CoachProvider['decide']>[0] | undefined;
 let finish!: (value:unknown)=>void;
 const f=await fixture(t,{name:'controlled',mode:'CODEX',async decide(context){
  request=context;
  return new Promise(resolve=>{finish=resolve;});
 }});
 await f.command('create',{directory:f.P,name:'Stale inline edit',locale:'en'});await f.exercise(f.A);
 const view=f.send('VIEW_CHANGED',{path:'main.js',documentVersion:1,cursor:null,selection:null});
 await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===view&&m.payload.status==='OK');
 const question='// Popraw operator porównania.';
 await saveEdit(f,question+'\nconst ready = x == y;\n');
 await until(()=>request?.editorRequest?.intent==='EDIT');
 const current='\n'+question+'\nconst ready = x == y;\n';
 assert.equal((await saveEdit(f,current)).ack.payload.status,'OK');
 finish({kind:'EDIT',purpose:'Use strict equality',path:'main.js',documentVersion:request!.editorRequest!.documentVersion,
  workspaceVersion:request!.workspaceVersion,steps:[{range:{startLine:2,startColumn:1,endLine:2,endColumn:1},textBlock:'const ready = x === y;'}]});
 const code=await f.wait(m=>m.type==='CHAT_REPLY'&&m.payload.text.includes('const ready = x === y;'));
 assert.ok(validateV2WireShape('ServerMessage',code));
 assert.equal(code.payload.source,'EDITOR_REQUEST');
 assert.ok(f.frames.some(m=>m.type==='CHAT_REPLY'&&m.payload.text.includes('Use strict equality')));
 assert.equal(f.frames.some(noWriteEffect),false);
 assert.equal(fs.readFileSync(path.join(f.A,'main.js'),'utf8'),current);
});

test('a new inline question releases veto immediately and preserves the full long answer',async t=>{
 const full='Check the bounds before indexing. '.repeat(22).trim();
 const f=await fixture(t,{name:'controlled',mode:'CODEX',async decide(context) {
   return context.editorRequest ? {kind:'REPLY',text:full} : {kind:'SILENT',reason:'ordinary'};
 }});
 await f.command('create',{directory:f.P,name:'Inline after veto'});await f.exercise(f.A);
 const view=f.send('VIEW_CHANGED',{path:'main.js',documentVersion:1,cursor:null,selection:null});
 assert.equal((await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===view)).payload.status,'OK');
 f.app.session.veto();
 assert.equal(f.app.session.state.cooldownAfterVeto,true);
 const saved=await saveEdit(f,'// AI: Explain the bounds.\nconst value = 2;\n');
 assert.equal(saved.ack.payload.status,'OK');
 assert.equal(f.app.session.state.cooldownAfterVeto,false);
 const bubble=await f.wait(editReply);
 assert.ok(bubble.payload.text.length<=400);
 assert.equal(bubble.payload.fullReplyInChat,true);
 assert.ok(validateV2WireShape('ServerMessage',bubble));
 const reply=await f.wait(m=>m.type==='CHAT_REPLY'&&m.payload.source==='EDITOR_REQUEST');
 assert.equal(reply.payload.text,full);
});

test('versioned file history is shared by HTTP and coach commands on the normal WriteGate', async t => {
  const before = "const identity = 'A';\n";
  const after = "const identity = 'edited';\n";
  const f = await fixture(t, {name: 'history-fixture', async decide(context) {
    if (context.trigger?.reason !== 'CHAT') return {kind:'SILENT', reason:'ordinary'};
    if (context.fileHistory?.preview) {
      assert.equal(context.fileHistory.preview.content, before);
      return {kind:'REPLY', text:'The previous file used A.'};
    }
    if (context.messages.at(-1)?.text === 'Pokaż poprzednią wersję.') {
      assert.equal(context.fileHistory?.undo, 1);
      return {kind:'HISTORY_READ', action:'UNDO', steps:1};
    }
    assert.equal(context.fileHistory?.redo, 1);
    return {kind:'HISTORY_APPLY', action:'REDO'};
  }});
  await f.command('create', {directory: f.P, name: 'File history'});
  await f.exercise(f.A);
  const save = await saveEdit(f, after);
  const disk = () => fs.readFileSync(path.join(f.A, 'main.js'), 'utf8');
  assert.equal(disk(), after);
  const viewId = f.send('VIEW_CHANGED', {path:'main.js', documentVersion:save.ack.payload.documentVersion, cursor:null, selection:null});
  assert.equal((await f.wait(m => m.type==='ACK' && m.payload.replyTo===viewId)).payload.status, 'OK');
  const readId = await f.chat('Pokaż poprzednią wersję.');
  assert.equal((await f.wait(m => m.type==='CHAT_REPLY' && m.payload.replyTo===readId)).payload.text, 'The previous file used A.');
  assert.equal(disk(), after);
  const state = f.app.session.state;
  const request = {requestId:randomUUID(), clientId:'durable-tab', sessionId:state.sessionId,
    controlEpoch:state.controlEpoch, path:'main.js', documentVersion:save.ack.payload.documentVersion, action:'UNDO'};
  const undone = await f.request('POST','/api/file-history',request);
  assert.equal(undone.status, 200, JSON.stringify(undone.body));
  assert.equal(undone.body.redo, 1);
  assert.equal(disk(), before);
  const frame = await f.wait(m => m.type==='EXTERNAL_FILE_SYNC' && m.payload.historyAction==='UNDO');
  assert.ok(validateV2WireShape('ServerMessage', frame));
  assert.deepEqual((await f.request('POST','/api/file-history',request)).body, undone.body, 'duplicate returns its original receipt');
  assert.equal((await f.request('POST','/api/file-history',{...request,requestId:randomUUID()})).status,409);
  const redoId = await f.chat('Ponów cofniętą zmianę.');
  const prepare = await f.wait(m => m.type==='CONTROL_PREPARE');
  const readyId = f.send('CONTROL_READY',{requestId:prepare.payload.requestId,workspaceVersion:prepare.payload.basedOnWorkspaceVersion,ready:true});
  await f.wait(m => m.type==='ACK' && m.payload.replyTo===readyId);
  const reply = await f.wait(m => m.type==='CHAT_REPLY' && m.payload.replyTo===redoId);
  assert.match(reply.payload.text, /Ponowiono/);
  assert.equal(disk(), after);
  const status = (await f.request('GET','/api/file-history?path=main.js')).body;
  assert.equal(status.undo, 1);
  assert.equal(status.redo, 0);
  assert.deepEqual((await f.request('GET','/api/file-history?path=other.js')).body.undo, 0);
});

test('focus refresh cannot publish a late editor reply, and same question can retry with current version',async t=>{
 let resolve!:(value:unknown)=>void;
 const signals:AbortSignal[]=[];
 const f=await fixture(t,{name:'controlled',async decide(c,s){
  if(!c.editorRequest)return {kind:'SILENT',reason:'ordinary'};
  signals.push(s);
  if(signals.length===1)return new Promise(r=>{resolve=r;});
  return {kind:'REPLY',text:'Use the actual numerator.'};
 }});
 await f.command('create',{directory:f.P,name:'Focus refresh'});await f.exercise(f.A);
 const view=f.send('VIEW_CHANGED',{path:'main.js',documentVersion:1,cursor:null,selection:null});
 assert.equal((await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===view)).payload.status,'OK');
 const text='// Proszę o małą wskazówkę.\n';
 await saveEdit(f,text);
 await until(()=>signals.length===1);
 await presence(f,'HIDDEN');assert.equal(signals[0].aborted,true);
 resolve({kind:'REPLY',text:'late result'});await presence(f,'FOCUSED');
 assert.equal((await f.wait(editReply)).payload.text,'Use the actual numerator.');
 await saveEdit(f,text+'const n = 4;\n');await delay(400);
 assert.equal(signals.length,2);assert.equal(f.frames.filter(editReply).length,1);
});

for(const cut of ['veto','opt-out','switch','remove'] as const)test('committed request revoked by '+cut+' never publishes or reloads stale help',async t=>{
 const pending:string[]=[];let resolve!:(value:unknown)=>void, signal!:AbortSignal;
 const f=await fixture(t,{name:'controlled',async decide(c,s){
  if(!c.editorRequest)return {kind:'SILENT',reason:'ordinary'};
  pending.push(c.editorRequest.text);signal=s;
  return new Promise(r=>{resolve=r;});
 }});
 await f.command('create',{directory:f.P,name:'Cutoff'});await f.exercise(f.A);
 const content='// Please add a comment for the loop.\n';
 await saveEdit(f,content);await until(()=>pending.length>0);
 if(cut==='veto'){
  const message=f.send('VETO_ESCAPE',{controlEpoch:f.app.session.state.controlEpoch,activeInterventionId:null,lastAppliedSeq:f.frames.at(-1).seq});
  assert.equal((await f.wait(m=>m.type==='ACK'&&m.payload.replyTo===message)).payload.status,'OK');
 }else if(cut==='opt-out'){
  const state=f.app.session.getSession();
  const response=await f.request('PUT','/api/project/settings',{requestId:randomUUID(),clientId:'durable-tab',sessionId:state.sessionId,
   expectedWorkspaceVersion:state.workspaceVersion,settings:{...settings,aiConsent:false}});
  assert.equal(response.status,200,JSON.stringify(response.body));
  assert.equal(f.app.session.state.aiStatus,'OFF');
 }else if(cut==='switch')await f.exercise(f.B);
 else await saveEdit(f,'const unasked = true;\n');
 assert.ok(signal.aborted);
 resolve({kind:'REPLY',text:'late result'});
 await presence(f,'BLURRED');await presence(f,'FOCUSED');await delay(400);
 assert.equal(pending.length,1);assert.equal(f.frames.some(editReply),false);assert.equal(f.frames.some(noWriteEffect),false);
});

for (const rejected of [
 {kind:'PROPOSE',proposalKind:'FINISH_EXERCISE',questionText:'finish?',snapshotId:null,paths:[],resetTimer:false},
 {kind:'MUTE',durationSeconds:60,sourceUserMessageId:'fake'},
 {kind:'EDIT',purpose:'attempt',path:'main.js',documentVersion:2,workspaceVersion:1,
  steps:[{range:{startLine:1,startColumn:1,endLine:1,endColumn:1},textBlock:'UNAUTHORIZED'}]},
 {kind:'REPLY',text:' '},
])test('editor rejects injected '+rejected.kind+' before side effects; explicit CHAT can still answer',async t=>{
 let sent:Parameters<CoachProvider['decide']>[0]|undefined;
 const f=await fixture(t,{name:'controlled',async decide(c){
  if(c.editorRequest) {sent=c;return rejected;}
  return {kind:'REPLY',text:'answer to the explicit question'};
 }});
 await f.command('create',{directory:f.P,name:'Read-only'});await f.exercise(f.A);
 const content='// Explain why this condition needs durable-local-token.\n';
 await saveEdit(f,content);
 await f.wait(m=>m.type==='ERROR'&&m.payload.code==='COACH_RESPONSE_REJECTED');
 assert.ok(sent);assert.match(sent.editorRequest!.text,/\[REDACTED\]/);
 assert.doesNotMatch(JSON.stringify(sent),/durable-local-token/);
 assert.equal(f.frames.some(editReply),false);assert.equal(f.frames.some(noWriteEffect),false);
 assert.equal(f.app.session.getSession().writeOwner,'STUDENT');assert.notEqual(f.app.session.getSession().coachMode,'MUTED_MANUAL');
 assert.equal(fs.readFileSync(path.join(f.A,'main.js'),'utf8'),content);
 const chat=await f.chat('Is the chat still available?');
 assert.equal((await f.wait(m=>m.type==='CHAT_REPLY'&&m.payload.replyTo===chat)).payload.text,'answer to the explicit question');
});

test('choosing the current language during a turn preserves the pending answer and does not ask twice',async t=>{
  let finish!:(decision:unknown)=>void;
  const calls:AbortSignal[]=[];
  const provider:CoachProvider={name:'pending',mode:'INJECTED',decide(_context,signal){
    calls.push(signal);
    return new Promise(resolve=>{finish=resolve;});
  }};
  const f=await fixture(t,provider);
  await f.command('create',{directory:f.P,name:'Current language',locale:'pl'});
  await f.exercise(f.A);
  await f.chat('Jak policzyć złożoność?');
  const until=Date.now()+3000;
  while(!calls.length){assert.ok(Date.now()<until);await delay(5);}
  await f.command('locale',{locale:'pl'});
  assert.equal(calls[0].aborted,false);
  finish({kind:'REPLY',text:'Zacznij od liczby operacji.'});
  await f.wait(m=>m.type==='CHAT_REPLY'&&m.payload.text==='Zacznij od liczby operacji.');
  assert.equal(calls.length,1);
});

test('open with no file and no active project cannot report success',async t=>{
  const f=await fixture(t);
  const result=await f.command('open',{},409);
  assert.equal(result.code,'INVALID_PROJECT_FILE');
  assert.equal(f.state.durableProject,null);
});

test('unavailable sprint assets do not silence chat in an ordinary project',async t=>{
  const pack=fs.mkdtempSync(path.join(os.tmpdir(),'unused-pack-'));
  t.after(()=>fs.rmSync(pack,{recursive:true,force:true}));
  let calls=0;
  const provider:CoachProvider={name:'ordinary',mode:'INJECTED',async decide(context){
    calls++;
    assert.equal(context.sprint,undefined);
    return {kind:'REPLY',text:'Porównaj wartości przed i po zmianie.'};
  }};
  const f=await fixture(t,provider,pack);
  await f.command('create',{directory:f.P,name:'Plain exercise'});
  await f.exercise(f.A);
  const id=await f.chat('Jak mogę to przetestować?');
  const reply=await f.wait(m=>(m.type==='CHAT_REPLY'&&m.payload.replyTo===id)||m.type==='ERROR');
  assert.equal(reply.payload.text,'Porównaj wartości przed i po zmianie.');
  assert.equal(calls,1);
  const sprint=await f.request('GET','/api/durable-project/sprint');
  assert.notEqual(sprint.status,200,'requesting the broken pack itself must still fail explicitly');
});

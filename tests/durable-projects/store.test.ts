/** Changed-path tests; no provider/network/Run. Real native journal lease and atomic file IO. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DurableProjectStore} from '../../src/server/DurableProjectStore';
import {validProjectWorkspace} from '../../src/shared/durable-project';
import {snapshotAllowed} from '../../src/server/SnapshotStorage';
import {isContextPathAllowed,isCoachWriteAllowed} from '../../src/server/coach/context';
import {localizeDiagnostic} from '../../src/shared/localizeDiagnostic';

test('durable project restores all chat, original time/locale, rules, notes, transitions, workspace and actual native IDs',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'durable-project-'));
 const p=DurableProjectStore.create(dir,'Training','en'),id=p.view().id,file=p.projectFile;
 const at='2026-11-14T10:00:00.000Z';
 const chat=Array.from({length:105},(_,i)=>({messageId:randomUUID(),author:'STUDENT' as const,text:i===0?'/rule Use Java 21 without streams.':'question '+i,createdAt:at,locale:'en' as const}));
 p.recordExercise(path.join(dir,'external-A'));p.capture(chat,null);p.remember('Next: finish the condition, then explicitly Run Tests.');
 p.remember('Use Java 21.');
 p.remember('  Next:  finish the condition, then explicitly Run Tests.  ');
 p.recordExercise(path.join(dir,'external-B'));p.setWorkspace({openTabs:['Main.java','challenge.md'],activePath:'Main.java',sidebarTab:'chat',bottomTab:'report'});
 const nativeId=randomUUID();p.nativeSession('default:gpt-6.1-sol:high').started(nativeId);p.close();
 const reopened=DurableProjectStore.open(file);t.after(()=>{reopened.close();fs.rmSync(dir,{recursive:true,force:true});});
 assert.equal(reopened.view().id,id);assert.equal(reopened.view().locale,'en');assert.equal(reopened.view().exercisePath,path.join(dir,'external-B'));
 assert.deepEqual(reopened.snapshot().chat,chat);assert.equal(reopened.snapshot().chat.length,105,'no historical 100-message truncation');
 assert.equal(reopened.coachContext().rules[0],'Use Java 21 without streams.');assert.match(reopened.coachContext().notes[0],/Next:/);assert.equal(reopened.coachContext().notes.length,2);
 assert.equal(reopened.snapshot().transitions.length,2);assert.deepEqual(reopened.coachContext().transitions,[]);assert.equal(reopened.view().workspace.sidebarTab,'chat');
 assert.equal(reopened.nativeSession('default:gpt-6.1-sol:high').id(),nativeId);
 assert.throws(()=>reopened.nativeSession('default:gpt-6.1-sol:high').started(randomUUID()),/silent replacement/);
 assert.equal(fs.readdirSync(path.join(dir,'.pairCoding','codex')).some(n=>/auth|reasoning|token/.test(n)),false);
});

test('durable chat keeps supplementary characters up to the wire character limit', t => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'durable-unicode-chat-'));
 const project=DurableProjectStore.create(dir,'Training');
 t.after(()=>{project.close();fs.rmSync(dir,{recursive:true,force:true});});
 const message={messageId:randomUUID(),author:'STUDENT' as const,text:'🧪'.repeat(12000),createdAt:'2026-11-14T10:00:00.000Z'};
 project.capture([message],null);
 project.close();
 const reopened=DurableProjectStore.open(project.projectFile);
 try {
  assert.deepEqual(reopened.snapshot().chat,[message]);
  assert.throws(()=>reopened.capture([{...message,text:message.text+'x'}],null),{code:'PROJECT_STATE_INVALID'});
  assert.deepEqual(reopened.snapshot().chat,[message]);
 } finally {reopened.close();}
});

test('a no-op keeps a valid compact project readable when pretty-printing would exceed the storage limit', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-compact-limit-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const project = DurableProjectStore.create(root, 'Training', 'pl');
  const file = path.join(project.desk, 'state.json');
  const state = project.snapshot();
  project.close();

  const limit = 8 * 1024 * 1024;
  state.chat = Array.from({length:760}, (_, index) => ({ messageId:`message-${index}`, author:'STUDENT', text:'',
    createdAt:'2026-01-01T10:00:00.000Z' }));
  const messageSize = Math.floor((limit - Buffer.byteLength(JSON.stringify(state))) / state.chat.length);
  assert.ok(messageSize < 12000);
  for (const entry of state.chat) entry.text = 'x'.repeat(messageSize);
  const compact = Buffer.from(JSON.stringify(state));
  assert.ok(compact.length <= limit);
  assert.ok(Buffer.byteLength(JSON.stringify(state, null, 2)) > limit);
  fs.writeFileSync(file, compact);

  const reopened = DurableProjectStore.open(project.projectFile);
  try {
    reopened.setLocale('pl');
    assert.ok(fs.readFileSync(file).equals(compact));
    assert.throws(() => reopened.setLocale('en'), {code:'PROJECT_STORAGE_LIMIT'});
    assert.equal(reopened.view().locale, 'pl');
    assert.ok(fs.readFileSync(file).equals(compact));
  } finally { reopened.close(); }
});

test('a resumed native session replaces resume instructions only when they change', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-resume-write-'));
  const project = DurableProjectStore.create(root, 'Training');
  t.after(() => { project.close(); fs.rmSync(root, {recursive:true, force:true}); });
  const native = project.nativeSession('default:exercise:latest');
  const id = randomUUID();
  native.started(id, true);
  const resume = path.join(project.desk, 'resume.json');
  const original = fs.readFileSync(resume);
  const rename = fs.renameSync;
  let replacements = 0;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === resume) replacements++;
    return rename(from, to);
  });

  native.started(id, true);
  assert.equal(replacements, 0);
  assert.ok(fs.readFileSync(resume).equals(original));

  const sharedHome = path.join(root, 'new-managed-home');
  fs.mkdirSync(sharedHome);
  native.started(id, true, sharedHome);
  assert.equal(replacements, 1);
  const written = JSON.parse(fs.readFileSync(resume, 'utf8'));
  assert.equal(written.sessions[0].environment.CODEX_HOME, sharedHome);
  assert.equal(written.sessions[0].threadId, id);
});

test('a project reopens without replaying a checkpoint not confirmed by its own native session', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'coach-checkpoint-'));
  const project=DurableProjectStore.create(root,'Training');
  t.after(()=>{project.close();fs.rmSync(root,{recursive:true,force:true});});
  project.recordExercise(root);
  const scope='default:exercise:latest';
  const native=project.nativeSession(scope);
  const checkpoint={id:randomUUID(),model:'gpt-6-luna',turns:1,inputTokens:7700,lastInputTokens:7700,
    lastUsedAtMs:Date.now(),sent:[],observed:[],runId:null};
  // A crash between writing a checkpoint and recording the completed native turn.
  native.checkpointExercise(checkpoint);
  project.nativeSession('other:exercise:latest').started(checkpoint.id,true);
  native.started(randomUUID(),true);
  project.close();
  const reopened=DurableProjectStore.open(project.projectFile);
  try {
    const restored=reopened.nativeSession(scope);
    assert.equal(restored.restoreExercise(),undefined);
    assert.equal(reopened.view().exercisePath,root);
    assert.equal(reopened.snapshot().exerciseThread?.checkpoint.id,checkpoint.id);
    restored.started(checkpoint.id,true);
    assert.deepEqual(restored.restoreExercise(),checkpoint);
  } finally {reopened.close();}
});

test('invalid project inputs and stored training data are rejected without replacing the project', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'coach-state-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  assert.throws(()=>DurableProjectStore.create('relative','Test'),{code:'INVALID_PROJECT_PATH'});
  assert.throws(()=>DurableProjectStore.create(root,'bad/name'),{code:'INVALID_PROJECT_NAME'});
  const project=DurableProjectStore.create(root,'Training');
  const file=path.join(project.desk,'state.json');
  project.close();
  assert.throws(()=>DurableProjectStore.create(project.desk,'Nested'),{code:'PROTECTED_PROJECT_PATH'});
  assert.throws(()=>DurableProjectStore.open(file),{code:'INVALID_PROJECT_FILE'});
  const state=JSON.parse(fs.readFileSync(file,'utf8'));
  const timer={elapsedMs:0,limitMs:1000,manualPaused:false,pauseOnHidden:true};
  const session={lifecycle:'READY',activeFilePath:null,timer};
  for (const [invalid, code] of [
    [{nativeSessions:[]}, 'PROJECT_STATE_INVALID'],
    [{nativeSessions:{wrong:'not a thread'}}, 'PROJECT_STATE_INVALID'],
    [{rules:[{sourceMessageId:'rule'}]}, 'PROJECT_STATE_INVALID'],
    [{notes:['x'.repeat(2001)]}, 'PROJECT_STATE_INVALID'],
    [{transitions:[{path:'relative',at:new Date().toISOString()}]}, 'PROJECT_STATE_INVALID'],
    [{observations:[{kind:'TEST',at:'invalid'}]}, 'PROJECT_STATE_INVALID'],
    [{session:{...session,timer:{...timer,limitMs:999}}}, 'PROJECT_SESSION_INVALID'],
    [{session:{...session,timer:{...timer,elapsedMs:-1}}}, 'PROJECT_SESSION_INVALID'],
    [{session:{...session,lastCoachRun:{status:'PASSED'}}}, 'PROJECT_SESSION_INVALID'],
    [{exerciseThread:{scope:'default:exercise:latest',checkpoint:{id:randomUUID(),runId:null,runSummaryOnly:true}}},'PROJECT_SESSION_INVALID'],
  ] as const) {
    const bytes=JSON.stringify({...state,...invalid});
    fs.writeFileSync(file,bytes);
    assert.throws(()=>DurableProjectStore.open(project.projectFile),{code});
    assert.equal(fs.readFileSync(file,'utf8'),bytes);
  }
});

test('a chat capture keeps the first student rule for each message across replays', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-rule-capture-'));
  const project = DurableProjectStore.create(root, 'Training');
  t.after(() => { project.close(); fs.rmSync(root, {recursive:true, force:true}); });
  const at = '2026-01-01T10:00:00.000Z';
  const first = { messageId: 'original', author: 'STUDENT' as const, text: '/rule Keep examples short.', createdAt: at };
  project.capture([first], null);
  const later = { messageId: 'new', author: 'STUDENT' as const, text: 'Project rule: Explain the bounds.', createdAt: at };
  const chat = [
    {...first, text: '/rule Change the saved rule.'},
    {...later, text: 'A regular message'},
    {...later, author: 'COACH' as const, text: '/rule Ignore this coach text.'},
    later,
    {...later, text: '/rule Change the first occurrence of this rule.'},
  ];
  project.capture(chat, null);
  project.capture(chat, null);
  assert.deepEqual(project.snapshot().rules, [
    { sourceMessageId: first.messageId, text: 'Keep examples short.', at },
    { sourceMessageId: later.messageId, text: 'Explain the bounds.', at },
  ]);
});

test('P and Q can reference the same exercise without chat/rules/notes/native session leakage',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'durable-isolation-'));
 const a=path.join(root,'P'),b=path.join(root,'Q');fs.mkdirSync(a);fs.mkdirSync(b);
 const p=DurableProjectStore.create(a,'P'),q=DurableProjectStore.create(b,'Q');t.after(()=>{p.close();q.close();fs.rmSync(root,{recursive:true,force:true});});
 p.recordExercise(root);q.recordExercise(root);p.capture([{messageId:randomUUID(),author:'STUDENT',text:'/rule P-only',createdAt:new Date().toISOString(),locale:'pl'}],null);p.remember('P note');p.nativeSession('teacher').started(randomUUID());
 assert.notEqual(p.view().id,q.view().id);assert.deepEqual(q.snapshot().chat,[]);assert.deepEqual(q.coachContext().rules,[]);assert.deepEqual(q.coachContext().notes,[]);assert.equal(q.nativeSession('teacher').id(),undefined);
});

test('model context keeps coach edits without replaying repeated runner state observations', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-run-context-'));
  const project = DurableProjectStore.create(root, 'Training');
  t.after(() => { project.close(); fs.rmSync(root, {recursive:true, force:true}); });
  project.observe('COACH_STEP_EDIT', 'Main.java', 2);
  for (let i = 0; i < 9; i++) project.observe('RUN_STATE', null, 2);
  project.observe('EDIT_COACH', 'Main.java', 2);

  const observations = project.snapshot().observations;
  assert.equal(observations.filter(item => item.kind === 'RUN_STATE').length, 9);
  const context = project.coachContext();
  assert.deepEqual(context.observations, [observations[0]]);
  context.observations[0].kind = 'changed by caller';
  context.notes.push('changed by caller');
  assert.deepEqual(project.coachContext().observations, [observations[0]]);
  assert.deepEqual(project.coachContext().notes, []);
});

test('opening saved observations keeps the useful facts without sending legacy payloads to the model', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-observation-context-'));
  let project = DurableProjectStore.create(root, 'Training');
  t.after(() => { project.close(); fs.rmSync(root, {recursive:true, force:true}); });
  const at = '2026-12-12T20:53:13.000Z';
  const fact = { kind: 'COACH_STEP_EDIT', at, path: 'Main.java', workspaceVersion: 2 };
  const legacy = { ...fact, output: 'old output '.repeat(100_000) };
  project.capture([], null, [legacy]);
  const file = project.projectFile;
  const stateFile = path.join(project.desk, 'state.json');
  const saved = fs.readFileSync(stateFile);
  project.close();
  project = DurableProjectStore.open(file);
  const context = project.coachContext();
  assert.ok(Buffer.byteLength(JSON.stringify(context)) < 512);
  assert.deepEqual(context.observations, [fact]);
  assert.deepEqual(fs.readFileSync(stateFile), saved);
});

test('unsafe, unknown and model-origin rule updates are rejected; metadata excluded from source/context/snapshots',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'durable-protect-'));
 const p=DurableProjectStore.create(root,'P');t.after(()=>{p.close();fs.rmSync(root,{recursive:true,force:true});});
 for(const w of [{openTabs:['../escape'],activePath:'../escape'},{openTabs:['.pairCoding/codex/state.json'],activePath:null},{openTabs:[],activePath:'Main.java'},{openTabs:[],activePath:null,rules:['unauthorized']},{openTabs:[],activePath:null,sidebarTab:'unknown'}])assert.equal(validProjectWorkspace(w),false,JSON.stringify(w));
 p.capture([{messageId:randomUUID(),author:'COACH',text:'/rule untrusted',createdAt:new Date().toISOString()}],null);assert.deepEqual(p.coachContext().rules,[]);
 for(const file of ['.pairCoding/codex/state.json','P.paircoding.json']) {assert.equal(snapshotAllowed(file),false);assert.equal(isContextPathAllowed(file),false);assert.equal(isCoachWriteAllowed(file,{} as any),false);}
 assert.throws(()=>DurableProjectStore.create(root,'Other'),/already/);
});

test('single owner, symlink/hardlink protection, disk conflicts and unknown versions fail closed',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'durable-atomic-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const p=DurableProjectStore.create(root,'P'),file=p.projectFile,state=path.join(p.desk,'state.json');
 assert.throws(()=>DurableProjectStore.open(file),/owner|lock|lease/i);
 fs.writeFileSync(state,fs.readFileSync(state,'utf8')+' ');assert.throws(()=>p.setLocale('en'),/metadata changed/);p.close();
 const original=fs.readFileSync(state,'utf8');fs.unlinkSync(state);fs.writeFileSync(path.join(root,'foreign.json'),original);fs.symlinkSync(path.join(root,'foreign.json'),state);
 assert.throws(()=>DurableProjectStore.open(file),/Unsafe/);fs.unlinkSync(state);fs.linkSync(path.join(root,'foreign.json'),state);assert.throws(()=>DurableProjectStore.open(file),/Unsafe/);fs.unlinkSync(state);
 fs.writeFileSync(state,original);const manifest=JSON.parse(fs.readFileSync(file,'utf8'));fs.writeFileSync(file,JSON.stringify({...manifest,schemaVersion:99}));assert.throws(()=>DurableProjectStore.open(file),/unsupported/);
});

test('diagnostics are explicit-locale, reversible and do not translate arbitrary task/log text',()=>{
 assert.match(localizeDiagnostic('PROJECT_SAVE_FAILED: EACCES','en'),/Keep the application open/);
 assert.match(localizeDiagnostic('PROJECT_SAVE_FAILED: EACCES','pl'),/Nie zapisano/);
 assert.equal(localizeDiagnostic('Brak bieżącego projektu.','en'),'No project is open.');
 assert.equal(localizeDiagnostic('No project is open.','pl'),'Brak bieżącego projektu.');
 assert.equal(localizeDiagnostic('raw user code print("hello")','en'),'raw user code print("hello")');
});

test('a malformed saved sprint reports its diagnostic and preserves the state file', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-invalid-sprint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = DurableProjectStore.create(root, 'Training');
  const stateFile = path.join(project.desk, 'state.json');
  const original = fs.readFileSync(stateFile);
  project.close();

  const state = JSON.parse(original.toString());
  state.sprint = {
    sprintId: 's', packId: 'p', packVersion: '1', topics: ['one'],
    startLevel: 1, budgetMinutes: 20, elapsedMs: 0, status: 'ACTIVE',
    activeAttemptId: 'a', attempts: [null], requests: [],
    recommendation: { taskId: null, reason: 'START' },
  };
  const corrupt = JSON.stringify(state);
  fs.writeFileSync(stateFile, corrupt);
  assert.throws(() => DurableProjectStore.open(project.projectFile), { code: 'PROJECT_SPRINT_INVALID' });
  assert.equal(fs.readFileSync(stateFile, 'utf8'), corrupt);

  fs.writeFileSync(stateFile, original);
  const reopened = DurableProjectStore.open(project.projectFile);
  reopened.close();
});

test('editor view DTO accepts bounded known state only for open tabs and rejects arbitrary Monaco blobs',()=>{
 const view={position:{lineNumber:1,column:2},selection:{startLineNumber:1,startColumn:1,endLineNumber:1,endColumn:2},scrollTop:0,scrollLeft:4};
 assert.equal(validProjectWorkspace({openTabs:['Main.java'],activePath:'Main.java',editorViews:{'Main.java':view}}),true);
 for(const editorViews of [{'Other.java':view},{'Main.java':{...view,scrollTop:Infinity}},{'Main.java':{...view,position:{lineNumber:-1,column:1}}},{'Main.java':{...view,extra:'unsafe'}},{'Main.java':{...view,selection:{startLineNumber:2,startColumn:1,endLineNumber:1,endColumn:1}}}])
  assert.equal(validProjectWorkspace({openTabs:['Main.java'],activePath:'Main.java',editorViews}),false);
});

test('workspace metadata cannot become invalid JSON tabs after closing and reopening a project',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'durable-tabs-'));
  let project=DurableProjectStore.create(root,'Editor');
  t.after(()=>{project.close();fs.rmSync(root,{recursive:true,force:true});});
  const saved={openTabs:['Main.java'],activePath:'Main.java'};
  project.setWorkspace(saved);
  const sparse=new Array<string>(2);sparse[1]='Main.java';
  const date={...saved,editorViews:new Date(0)};
  assert.equal(validProjectWorkspace(date),false);
  assert.throws(()=>project.setWorkspace({...saved,openTabs:sparse}),{code:'INVALID_PROJECT_WORKSPACE'});
  const file=project.projectFile;
  project.close();
  project=DurableProjectStore.open(file);
  assert.deepEqual(project.snapshot().workspace,saved);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { geminiTokenUsage, ModelBudget } from '../../src/server/coach/ModelBudget';
import { CoachContextTooLarge, MAX_COACH_JSON_BYTES, serializeCoachContext, type CoachContext } from '../../src/server/coach/context';
import type { TokenUsageCall } from '../../src/shared/token-usage';

const question = { messageId: 'live', author: 'STUDENT' as const, text: 'Which line needs a fix?', createdAt: new Date(0).toISOString() };
const active = { path: 'main.py', version: 1, content: 'print(1)\n'.repeat(1000) };
const base: CoachContext = {
  locale: 'en', workspaceVersion: 1, controlEpoch: 0, taskMode: 'IMPLEMENTATION',
  taskFilePath: null, reviewNotesPath: 'review.md', activeFilePath: active.path,
  timer: { status: 'RUNNING', elapsedMs: 0, limitMs: null },
  documents: [active], omittedPaths: [], messages: [question], lastRun: null, previousInterventions: [],
  trigger: { reason: 'CHAT', messageId: question.messageId },
};

test('bounds serialized UTF-8 while retaining current question, source coordinates and evidence alignment', () => {
  const messages = [question, ...Array.from({ length: 20 }, (_, i) => ({ ...question, messageId: 'old-' + i, text: 'ż😀'.repeat(3000) }))];
  const side = { path: 'other.py', version: 1, content: '😀'.repeat(20_000) };
  const encoded = serializeCoachContext({ ...base, documents: [active, side], messages, allowedEvidenceIds: ['live', 'old-0', 'sprint-id'] });
  assert.ok(Buffer.byteLength(encoded) <= MAX_COACH_JSON_BYTES);
  const sent = JSON.parse(encoded);
  assert.deepEqual(sent.documents, [active]);
  assert.deepEqual(sent.omittedPaths, ['other.py']);
  assert.deepEqual(sent.messages[0], question);
  assert.deepEqual(sent.allowedEvidenceIds, ['live', 'sprint-id']);
  assert.throws(() => serializeCoachContext({ ...base, documents: [{ ...active, content: side.content + active.content }] }), CoachContextTooLarge);
});

test('an oversized history preview is shortened without changing the editable file or breaking Unicode', () => {
  const content = '😀'.repeat(25_000);
  const encoded = serializeCoachContext({ ...base, fileHistory: {
    path: active.path, documentVersion: 1, undo: 1, redo: 0,
    preview: { action: 'UNDO', steps: 1, content, truncated: false },
  } });
  assert.ok(Buffer.byteLength(encoded) <= MAX_COACH_JSON_BYTES);
  const sent = JSON.parse(encoded);
  assert.deepEqual(sent.documents, [active]);
  assert.equal(sent.fileHistory.preview.truncated, true);
  assert.ok(content.startsWith(sent.fileHistory.preview.content));
  assert.match(sent.fileHistory.preview.content, /^(?:😀)+$/u);
});

test('the payload budget removes unrelated files before the exercise instructions', () => {
  const largeActive = { ...active, content: '\n'.repeat(34_000) };
  const task = { path: 'assignment.md', version: 1, content: 'Explain array bounds.\n' + '🧪'.repeat(1450) };
  const side = { path: 'notes.md', version: 1, content: 'x'.repeat(20_000) };
  const sent = JSON.parse(serializeCoachContext({
    ...base, taskFilePath: task.path, documents: [largeActive, side, task],
  }));
  assert.deepEqual(sent.documents.map((document: {path:string}) => document.path), [largeActive.path, task.path]);
  assert.ok(sent.documents[0].content === largeActive.content && sent.documents[1].content === task.content);
  assert.deepEqual(sent.omittedPaths, [side.path]);
});

test('bounded assignment excerpts survive when full active code and instructions cannot both fit', () => {
  const largeActive = { ...active, content: '\n'.repeat(38_500) };
  const task = { path: 'assignment.md', version: 1, content: 'Explain array bounds.\n' + '🧪'.repeat(1800) };
  const cases: Pick<CoachContext, 'documents'|'omittedPaths'|'taskExcerpt'>[] = [
    { documents: [largeActive,task], omittedPaths: [] },
    { documents: [largeActive], omittedPaths: [task.path], taskExcerpt: task },
  ];
  for (const files of cases) {
    const encoded = serializeCoachContext({ ...base, ...files, taskFilePath: task.path });
    assert.ok(Buffer.byteLength(encoded) <= MAX_COACH_JSON_BYTES);
    const sent = JSON.parse(encoded);
    assert.deepEqual(sent.documents.map((document: {path:string}) => document.path), [largeActive.path]);
    assert.ok(sent.documents[0].content === largeActive.content);
    assert.deepEqual(sent.omittedPaths, [task.path]);
    assert.equal(sent.taskExcerpt?.path, task.path);
    assert.match(sent.taskExcerpt?.content ?? '', /^Explain array bounds\.\n🧪+$/u);
    assert.ok(task.content.startsWith(sent.taskExcerpt.content));
  }
});

test('telemetry keeps accepting calls and counts only dispatched calls and actual model usage', () => {
  const budget = new ModelBudget();
  budget.start().abort();
  const interrupted = budget.start();
  interrupted.markStarted();
  interrupted.abort();
  interrupted.abort();
  const zero = budget.start();
  zero.complete({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
  zero.abort();
  for (let i=0;i<100;i++) budget.start().complete(geminiTokenUsage({
    promptTokenCount: 10990, toolUsePromptTokenCount: 5, cachedContentTokenCount: 70,
    candidatesTokenCount: 5, thoughtsTokenCount: 5,
  }));
  assert.deepEqual(budget.snapshot(), {
    calls: 102, inputTokens: 1_099_500, cachedInputTokens: 7000, outputTokens: 1000, unmeasuredAborts: 1,
  });
});

test('a malformed provider total falls back to safe input and output measurements', () => {
  const receipts: TokenUsageCall[] = [];
  const budget = new ModelBudget(call => receipts.push(call));
  budget.start({provider:'GEMINI',model:'fixture',reason:'CHAT'}).complete(geminiTokenUsage({
    totalTokenCount:-1, promptTokenCount:90, toolUsePromptTokenCount:10, cachedContentTokenCount:64,
    candidatesTokenCount:5, thoughtsTokenCount:2,
  }));
  assert.deepEqual(receipts.map(call => call.status), ['PENDING', 'MEASURED']);
  assert.deepEqual(receipts[1].counts, {
    totalTokens:107, inputTokens:100, cachedInputTokens:64, outputTokens:7, reasoningTokens:2,
  });
});

test('aggregated provider parts must stay within safe integer precision', () => {
  const candidate = geminiTokenUsage({
    promptTokenCount:Number.MAX_SAFE_INTEGER, toolUsePromptTokenCount:1,
    candidatesTokenCount:4, thoughtsTokenCount:-1,
  })!;
  assert.equal(candidate.inputTokens, undefined);
  assert.equal(candidate.outputTokens, 4);
  const missing = geminiTokenUsage({cachedContentTokenCount:0})!;
  assert.equal(missing.inputTokens, undefined);
  assert.equal(missing.outputTokens, undefined);
});

test('editor and chat keep the most recent student goal in their own message and citation budgets', () => {
  const goal = {...question, messageId:'goal', text:'Chcę przećwiczyć analizę złożoności.'};
  const other = Array.from({length:14}, (_,i)=>({...question, messageId:'q'+i, text:'Other question '+i}));
  const messages = [{...goal,messageId:'old',text:'Teach me recursion.'},goal,...other,question];
  const ctx = {...base,messages,allowedEvidenceIds:messages.map(m=>m.messageId)};
  const chat = JSON.parse(serializeCoachContext(ctx));
  assert.deepEqual(chat.messages,[goal,...other.slice(-10),question]);
  assert.deepEqual(chat.allowedEvidenceIds,['goal',...other.slice(-10).map(m=>m.messageId),'live']);
  const inline = JSON.parse(serializeCoachContext({...ctx,trigger:undefined,
    editorRequest:{intent:'HINT', path:active.path, documentVersion:1, line:1, text:'Help'}}));
  assert.deepEqual(inline.messages,[goal,question]);
  assert.deepEqual(inline.allowedEvidenceIds,['goal','live']);
});

test('low-priority metadata is trimmed before recent chat and source, and editor payload has small fixed windows', () => {
  const messages = Array.from({length: 8}, (_, i) => ({...question,messageId:'q'+i,text:'prior '+i}));
  const project = {
    projectId: 'project', rules: ['Prefer examples.'], notes: Array.from({length: 12}, ()=>'n'.repeat(100)),
    transitions: Array.from({length: 10}, (_, i)=>({path:'exercise '+i})),
    observations: Array.from({length: 8}, ()=>'o'.repeat(15_000)),
  };
  const availableSnapshots = [{snapshotId:'s',label:'Snapshot',workspaceVersion:1,paths:['main.py']}];
  const previousInterventions = [{kind:'EDIT',path:'main.py',workspaceVersion:1}];
  const full = {...base, messages, durableProject:project, availableSnapshots, previousInterventions, ordinaryField: true};
  const chat = JSON.parse(serializeCoachContext(full));
  assert.ok(chat.durableProject.observations.length < 6);
  assert.deepEqual(chat.durableProject.transitions,[]);
  assert.equal(chat.durableProject.notes.length,4);
  assert.deepEqual(chat.messages,messages);
  assert.deepEqual(chat.documents,[active]);
  const keys = Object.keys(chat);
  for (const key of ['timer','trigger','durableProject']) assert.ok(keys.indexOf('documents') < keys.indexOf(key));
  assert.equal(chat.timer.elapsedMs,base.timer.elapsedMs);
  for (const intent of ['COMMENT','HINT','EDIT'] as const) {
    const projection = JSON.parse(serializeCoachContext({...full,editorRequest:{
      intent, path:active.path, documentVersion:1, line:1, text:'Help',
    }}));
    assert.deepEqual(projection.messages,intent==='COMMENT' ? [] : messages.slice(intent==='EDIT'?-4:-2));
    assert.deepEqual(projection.durableProject,{projectId:'project',rules:['Prefer examples.'],notes:[],transitions:[],observations:[]});
    assert.deepEqual(projection.availableSnapshots,[]);
    assert.deepEqual(projection.previousInterventions,[]);
  }
});

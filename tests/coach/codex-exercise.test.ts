import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, rename, rm, stat, writeFile, readFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exerciseTurn } from '../../src/server/coach/exerciseContext';
import { projectCoachRunFacts, projectRunFacts, type CoachRunFacts } from '../../src/server/coach/runFacts';
import { redactSecrets, type CoachContext } from '../../src/server/coach/context';
import { readTurnUsage } from '../../src/server/coach/CodexUsage';
import { journalCodexCall, recoverCalls } from '../../src/server/coach/CodexCallJournal';
import { TokenUsageStore } from '../../src/server/coach/TokenUsageStore';
import { acquireCodexHome, sharedCodexHome } from '../../src/server/coach/CodexHome';
import { routeCodex } from '../../src/server/coach/codexConfig';
import { codexDecisionContract, coachResponseSchema } from '../../src/server/coach/schema';
import { applyTextEdit } from '../../src/server/coach/edits';
import { coachTurnRules } from '../../src/server/coach/prompt';

const failed: CoachRunFacts = {
  runId: 'failed-run', mode: 'RUN_TESTS', status: 'FAILED', exitCode: 1, workspaceVersionAtStart: 1,
  workspaceChangedDuringRun: false, testOutcome: 'FAILED', testCount: 1, startedAt: null, finishedAt: null,
  outputTail: 'x'.repeat(2600) + '\nexpected 2 got 3\nsecret-fixture',
  processProblem: { code: 'COMPILE', message: 'Compilation failed with secret-fixture', recovery: 'Fix line 2', retryable: false },
};

const context: CoachContext = {
  locale: 'en', taskMode: 'IMPLEMENTATION', taskFilePath: 'challenge.md', reviewNotesPath: 'notes.md',
  workspaceVersion: 1, controlEpoch: 0, activeFilePath: 'main.py', timer: {status:'STOPPED',elapsedMs:0,limitMs:null},
  documents: [
    { path: 'challenge.md', version: 1, content: 'ą'.repeat(4000) },
    { path: 'main.py', version: 1, content: 'print(1)\n' },
    { path: 'tests/test_main.py', version: 1, content: 'assert 2 == 3\n' },
  ], omittedPaths: [], messages: [], lastRun: null, previousInterventions: [],
};

test('explicit editor questions require an answer while background analysis can be silent', () => {
  const editorContext: CoachContext = { ...context, trigger: { reason: 'EDITOR_REQUEST', messageId: null },
    editorRequest: { intent: 'HINT', path: 'main.py', documentVersion: 1, line: 1, text: 'What does this print?' } };
  const silent = { kind: 'SILENT', reason: 'No unsolicited suggestion.' };
  const contract = codexDecisionContract(editorContext);
  assert.throws(() => contract.parse(silent), /COACH_INVALID_COMPACT_DECISION/);
  assert.deepEqual(contract.parse({kind:'REPLY',text:'It prints 1.'}), {kind:'REPLY',text:'It prints 1.'});
  assert.ok(!coachResponseSchema(editorContext).oneOf?.some(branch => branch.properties?.kind.const === 'SILENT'));
  assert.deepEqual(codexDecisionContract(context).parse(silent), silent);
  assert.ok(coachResponseSchema(context).oneOf?.some(branch => branch.properties?.kind.const === 'SILENT'));
});

test('Codex accepts only line patches for writable editor edits and refreshes the numbered file after a change', () => {
  const file = 'ArrayProcessorTest.java';
  const trigger = '//dodaj javadoc w tej klasie';
  const source = '\n'.repeat(7) + trigger + '\nclass ArrayProcessorTest {}\n';
  const editContext: CoachContext = { ...context, activeFilePath: file, documents: [{ path: file, version: 1, content: source }],
    editorRequest: { intent: 'EDIT', text: trigger.slice(2), line: 8, path: file, documentVersion: 1 } };
  const contract = codexDecisionContract(editContext);
  assert.deepEqual(contract.schema.oneOf.map(branch => branch.properties?.kind.const), ['EDIT']);
  const step = contract.schema.oneOf[0].properties?.steps;
  assert.equal(step?.maxItems, 10);
  assert.deepEqual(step?.items?.required, ['startLine', 'deleteLines', 'insertText']);
  for (const decision of [{ kind: 'SILENT', reason: 'skip' }, { kind: 'REPLY', text: 'code' },
    { kind: 'HINT', text: 'code', evidenceIndices: null },
    { kind: 'EDIT', steps: [{ startLine: 8, deleteLines: 0, insertText: '' }] },
    { kind: 'EDIT', steps: [{ startLine: 10, deleteLines: 2, insertText: '' }] }]) {
    assert.throws(() => contract.parse(decision));
  }
  const first = exerciseTurn(editContext);
  assert.equal(first.input.activeFileLines?.[7], '8: ' + trigger);
  assert.deepEqual((first.input as {documents?:object[]}).documents, []);
  assert.equal(first.state.sent.get(file)?.content, source);
  const resumedEdit = exerciseTurn(editContext, first.state).input;
  assert.equal(resumedEdit.activeFileLines, undefined);
  assert.equal(resumedEdit.activeFileLinesUnchanged, true);
  const updated = source + '\n// updated';
  const next = exerciseTurn({ ...editContext, documents: [{ path: file, version: 2, content: updated }] }, first.state);
  assert.equal(next.input.activeFileLines?.at(-1), '11: // updated');
  assert.deepEqual((next.input as {changes?:object[]}).changes, []);
  assert.equal(next.state.sent.get(file)?.content, updated);
  const chat = { ...editContext, editorRequest: undefined, trigger: { reason: 'CHAT', messageId: null } };
  const resumedChat = exerciseTurn(chat, first.state).input;
  assert.equal(resumedChat.activeFileLines, undefined);
  assert.equal(resumedChat.activeFileLinesUnchanged, true);
  assert.equal(exerciseTurn({ ...chat, taskMode: 'CODE_REVIEW' }, first.state).input.activeFileLines, undefined);
  assert.equal(codexDecisionContract({ ...editContext, taskFilePath: file }).schema.oneOf
    .some(branch => branch.properties?.kind.const === 'EDIT'), false);
  assert.deepEqual(codexDecisionContract({ ...editContext, editorRequest: { ...editContext.editorRequest!, intent: 'COMMENT' } })
    .schema.oneOf.map(branch => branch.properties?.kind.const), ['REPLY']);
});

test('a large source is sent once with a compact numbered excerpt starting at the request', () => {
  const path = 'main.py';
  const content = 'x = 0\n'.repeat(8000);
  const line = 3201;
  const edit = { ...context, documents:[{path,version:1,content}],
    editorRequest:{intent:'EDIT' as const,path,line,documentVersion:1,text:'Change the variable'} };
  const turn = exerciseTurn(edit);
  assert.ok(turn.input.activeFileLines?.includes(`${line}: x = 0`));
  const numberedBytes = Buffer.byteLength(JSON.stringify(turn.input.activeFileLines));
  assert.ok(numberedBytes <= 4096, `Duplicated source in the numbered excerpt: ${numberedBytes} B`);
  assert.deepEqual((turn.input as {documents?:object[]}).documents, edit.documents);
  const resumed = exerciseTurn(edit, turn.state).input;
  assert.equal(resumed.activeFileLines, undefined);
  assert.equal(resumed.activeFileLinesUnchanged, true);
  assert.deepEqual((resumed as {changes?:object[]}).changes, []);
  const moved = exerciseTurn({ ...edit, editorRequest: { ...edit.editorRequest, line: 4001 } }, turn.state);
  assert.ok(moved.input.activeFileLines?.includes('4001: x = 0'));
  assert.equal(moved.input.activeFileLinesUnchanged, undefined);
  const changedAwayFromView = [{ path, version: 2, content: 'y = 0\n' + content.slice(6) }];
  const changed = exerciseTurn({ ...edit, documents: changedAwayFromView,
    editorRequest: { ...edit.editorRequest, documentVersion: 2 } }, turn.state);
  assert.deepEqual(changed.input.activeFileLines, turn.input.activeFileLines);
  assert.equal(changed.input.activeFileLinesUnchanged, undefined);
  assert.ok('changes' in changed.input);
  assert.deepEqual(changed.input.changes, [{ path, version: 2, startLine: 1, deleteLines: 1, insertLines: ['y = 0'] }]);
});

test('a chat question can name a different source file without sharing unrelated files', () => {
  const implementation = { path: 'src/main/java/demo/ArrayProcessor.java', version: 1, content: 'class ArrayProcessor { int[] tree; }\n' };
  const nearby = { path: 'src/main/java/demo/Other.java', version: 1, content: 'class Other {}\n' };
  const documents = [...context.documents, implementation, nearby];
  const question = (text: string, extra: Partial<CoachContext> = {}): CoachContext => ({
    ...context, documents, activeFilePath: 'tests/test_main.py', trigger: { reason: 'CHAT', messageId: 'question' },
    messages: [{ messageId: 'question', text, author: 'STUDENT', createdAt: '2026-01-01T10:00:00Z' }],
    ...extra,
  });
  const fresh = exerciseTurn(question('Wyjaśnij strukturę w ArrayProcessor.java.'));
  assert.ok('documents' in fresh.input);
  assert.deepEqual(fresh.input.documents?.find(document => document.path === implementation.path), implementation);
  assert.ok(!fresh.state.sent.has(nearby.path));

  const ambiguous = question('Wyjaśnij ArrayProcessor.java.', { omittedPaths: ['other/ArrayProcessor.java'] });
  assert.ok(!exerciseTurn(ambiguous).state.sent.has(implementation.path));
  const pinned = { ...ambiguous, messages: [{ ...ambiguous.messages[0], text: 'Wyjaśnij `./' + implementation.path + '`.' }] };
  assert.equal(exerciseTurn(pinned).state.sent.get(implementation.path)?.content, implementation.content);
  assert.ok(!exerciseTurn({ ...pinned, documents: context.documents, omittedPaths: [implementation.path] }).state.sent.has(implementation.path));
  const resumed = exerciseTurn(pinned, fresh.state);
  assert.ok('changes' in resumed.input);
  assert.deepEqual(resumed.input.changes, [], 'the unchanged source is already in the thread');

  const revised = { ...implementation, version: 2, content: 'class ArrayProcessor { long[] tree; }\n' };
  const changed = exerciseTurn({ ...pinned, documents: [...context.documents, revised, nearby] }, resumed.state);
  assert.ok('changes' in changed.input);
  assert.deepEqual(changed.input.changes, [{
    path: revised.path, version: 2, startLine: 1, deleteLines: 1, insertLines: ['class ArrayProcessor { long[] tree; }'],
  }]);

  const tooLarge = { ...implementation, content: 'x'.repeat(10_000) };
  assert.ok(!exerciseTurn({ ...pinned, documents: [...context.documents, tooLarge] }).state.sent.has(implementation.path));
});

test('a failed Maven run sends the test named by Surefire before unrelated tests', () => {
  const first = { path: 'src/test/java/demo/AFirstTest.java', version: 1, content: 'class AFirstTest {}' };
  const other = { path: 'src/test/java/other/ArrayProcessorTest.java', version: 1, content: 'package other; class ArrayProcessorTest {}' };
  const failing = { path: 'src/test/java/demo/ArrayProcessorTest.java', version: 1, content: 'package demo; class ArrayProcessorTest {}' };
  const run = { ...failed, outputTail: '[ERROR]   demo.ArrayProcessorTest.qaOneBasedRemoval:21 expected: <[-1, -2]> but was: <[-1, -3]>' };
  const task = { ...context, lastRun: run, documents: [...context.documents, first, other, failing] };
  const selected = exerciseTurn(task);
  assert.equal(selected.state.sent.get(failing.path)?.content, failing.content);
  assert.equal(selected.state.sent.has(first.path), false);
  assert.equal(selected.state.sent.has(other.path), false);

  const shortName = exerciseTurn({ ...task, documents: task.documents.filter(document => document !== other),
    lastRun: { ...run, outputTail: run.outputTail.replace('demo.', '') } });
  assert.equal(shortName.state.sent.get(failing.path)?.content, failing.content);

  const alreadyOpen = exerciseTurn({ ...task, activeFilePath: failing.path });
  assert.equal(alreadyOpen.state.sent.get(failing.path)?.content, failing.content);
  assert.equal(alreadyOpen.state.sent.has(first.path), false);
  assert.equal(alreadyOpen.state.sent.has('tests/test_main.py'), false);
});

test('distinct chat questions reuse identical numbered source only for the same file', () => {
  const path = 'main.py';
  const content = 'current_value = 1\n'.repeat(1600);
  const documents = [{ path, content, version: 3 }, { path: 'other.py', content, version: 3 }];
  const question = (messageId: string, text: string, activeFilePath = path): CoachContext => ({
    ...context, documents, activeFilePath, trigger: { reason: 'CHAT', messageId },
    messages: [{ messageId, text, author: 'STUDENT', createdAt: '2026-01-01T10:00:00Z' }],
  });
  const first = exerciseTurn(question('first', 'Explain this file.'));
  assert.ok(Buffer.byteLength(JSON.stringify(first.input.activeFileLines)) > 30000);
  const second = exerciseTurn(question('second', 'What is the next line?'), first.state);
  assert.equal(second.input.activeFileLines?.length ?? 0, 0);
  assert.equal(second.input.activeFileLinesUnchanged, true);
  assert.equal(second.input.request?.text, 'What is the next line?');
  assert.ok(Buffer.byteLength(JSON.stringify(second.input)) < 1024);
  const third = exerciseTurn(question('third', 'Explain this other file.', 'other.py'), second.state);
  assert.deepEqual(third.input.activeFileLines, first.input.activeFileLines);
  assert.equal(third.input.activeFileLinesUnchanged, undefined);
});

test('a hint between chat requests keeps the known numbered source until the file changes', () => {
  const path = 'main.py';
  const content = 'current_value = 1\n'.repeat(1600);
  const chat: CoachContext = { ...context, documents: [{ path, content, version: 3 }],
    trigger: { reason: 'CHAT', messageId: 'question' },
    messages: [{ messageId: 'question', text: 'Explain this file.', author: 'STUDENT', createdAt: '2026-01-01T10:00:00Z' }] };
  const editorRequest = { intent: 'HINT' as const, path, documentVersion: 3, line: 1, text: 'What does this line do?' };
  const editorTurn: CoachContext = { ...chat, trigger: { reason: 'EDITOR_REQUEST', messageId: null }, editorRequest };
  const first = exerciseTurn(chat);
  assert.ok(Buffer.byteLength(JSON.stringify(first.input.activeFileLines)) > 30_000);

  const hint = exerciseTurn(editorTurn, first.state);
  assert.equal(hint.input.activeFileLines, undefined);
  const resumedChat = exerciseTurn(chat, hint.state);
  assert.equal(resumedChat.input.activeFileLines, undefined);
  assert.equal(resumedChat.input.activeFileLinesUnchanged, true);
  assert.ok(Buffer.byteLength(JSON.stringify(resumedChat.input)) < 1024);

  const updated = { path, content: content + '# End of source\n', version: 4 };
  const editDuringHint = exerciseTurn({ ...editorTurn, documents: [updated],
    editorRequest: { ...editorRequest, documentVersion: 4 } }, first.state);
  const afterEdit = exerciseTurn({ ...chat, documents: [updated] }, editDuringHint.state);
  assert.ok(afterEdit.input.activeFileLines?.length);
  assert.equal(afterEdit.input.activeFileLinesUnchanged, undefined);
});

test('history follow-up reuses the current source on resume and retains both versions on a fresh thread', () => {
  const path = 'main.py';
  const content = 'current_value = 1\n'.repeat(1600);
  const historical = 'previous_value = 0\n';
  const chat: CoachContext = {
    ...context, documents: [{ path, version: 2, content }],
    messages: [{ messageId: 'compare', author: 'STUDENT', text: 'Compare this file with its previous version.',
      createdAt: '2026-01-01T10:00:00Z' }],
    trigger: { reason: 'CHAT', messageId: 'compare' },
    fileHistory: { path, documentVersion: 2, undo: 1, redo: 0 },
  };
  const first = exerciseTurn(chat);
  assert.ok(first.input.activeFileLines?.length);
  assert.equal(first.state.sent.get(path)?.content, content);
  const history: CoachContext = { ...chat, fileHistory: { ...chat.fileHistory!,
    preview: { action: 'UNDO', steps: 1, content: historical, truncated: false },
  } };

  const resumed = exerciseTurn(history, first.state);
  assert.equal(resumed.input.activeFileLines?.length ?? 0, 0);
  assert.ok('changes' in resumed.input);
  assert.deepEqual(resumed.input.changes, []);
  assert.equal(resumed.input.request?.text, chat.messages[0].text);
  assert.equal(resumed.input.fileHistory?.preview?.content, historical);
  assert.ok(Buffer.byteLength(JSON.stringify(resumed.input)) < 1024);
  assert.equal(resumed.state.sent.get(path)?.content, content);

  const fresh = exerciseTurn(history);
  assert.equal(fresh.input.activeFileLines, undefined);
  assert.ok('documents' in fresh.input);
  assert.deepEqual(fresh.input.documents, history.documents);
  assert.equal(fresh.input.fileHistory?.preview?.content, historical);
  assert.equal(fresh.state.sent.get(path)?.content, content);
  assert.deepEqual(codexDecisionContract(history).schema.oneOf.map(branch => branch.properties?.kind.const), ['REPLY']);
  assert.match(coachTurnRules(history), /fileHistory\.preview.*aktualnego kodu/);
  assert.doesNotMatch(coachTurnRules(history), /HISTORY_READ|HISTORY_APPLY/);
});

test('questions about earlier tests and learning goals do not offer a second file history turn', () => {
  const contract = (text: string) => codexDecisionContract({...context,trigger:{reason:'CHAT',messageId:'q'},
    messages:[{messageId:'q',author:'STUDENT',text,createdAt:new Date(0).toISOString()}],
    fileHistory:{path:'main.py',documentVersion:1,undo:1,redo:1}});
  for (const text of ['Porównaj poprzedni wynik testów z obecnym.', 'What failed in the previous build?',
    'Compare arrays and lists.', 'Przypomnij poprzedni cel nauki.']) {
    assert.equal(contract(text).usesFileHistory,false,text);
    assert.throws(()=>contract(text).parse({kind:'HISTORY_READ', action:'UNDO', steps:1}));
  }
  for (const text of ['Show me the previous version.', 'Porównaj poprzedni kod z obecnym wynikiem testu.',
    'What did this file look like before?', 'Przejrzyj historię zmian.', 'Compare it with the previous version.']) {
    assert.equal(contract(text).usesFileHistory,true,text);
  }
});

test('a history preview sends a lossless short delta when the two file versions mostly match', () => {
  const path = 'main.py';
  const lines = Array.from({length:850},(_,index) => `row_${index} = ${index}`);
  const current = lines.join('\n') + '\n';
  const historical = current.replace('row_420 = 420\n','row_420 = 1\n');
  const chat: CoachContext = {
    ...context, documents:[{path,version:2,content:current}],
    fileHistory:{path,documentVersion:2,undo:1,redo:0},
    trigger:{reason:'CHAT',messageId:null},
  };
  const history: CoachContext = {...chat,fileHistory:{...chat.fileHistory!,
    preview:{action:'UNDO',steps:1,content:historical,truncated:false}}};
  const first = exerciseTurn(chat);
  for (const previous of [undefined,first.state]) {
    const turn = exerciseTurn(history,previous);
    const preview = turn.input.fileHistory?.preview;
    assert.ok(preview && 'currentToPrevious' in preview);
    assert.equal(preview.content,undefined);
    assert.deepEqual(preview.currentToPrevious,{startLine:421,deleteLines:1,insertLines:['row_420 = 1']});
    const reconstructed = current.split('\n');
    const delta = preview.currentToPrevious;
    reconstructed.splice(delta.startLine-1,delta.deleteLines,...delta.insertLines);
    assert.equal(reconstructed.join('\n'),historical);
    assert.ok(Buffer.byteLength(JSON.stringify(preview)) < Buffer.byteLength(historical)/20);
    assert.equal(turn.state.sent.get(path)?.content,current);
  }
  const truncated = exerciseTurn({...history,fileHistory:{...history.fileHistory!,
    preview:{...history.fileHistory!.preview!,truncated:true}}});
  assert.equal(truncated.input.fileHistory?.preview?.content,historical);
  assert.match(coachTurnRules(history,'lines'),/currentToPrevious/);
});

test('identical compact schemas still bind hints to the evidence of each turn', () => {
  const decision = { kind: 'HINT', text: 'Consider the previous result.', evidenceIndices: [0] };
  const first = codexDecisionContract({ ...context, allowedEvidenceIds: ['first'] });
  const second = codexDecisionContract({ ...context, allowedEvidenceIds: ['second'] });
  assert.deepEqual(first.schema, second.schema);
  assert.deepEqual(first.parse(decision), { kind: 'HINT', text: decision.text, severity: 'NEUTRAL', path: null,
    documentVersion: null, range: null, showPointer: false, evidenceIds: ['first'] });
  assert.deepEqual(second.parse(decision), { ...first.parse(decision), evidenceIds: ['second'] });
  assert.throws(() => codexDecisionContract(context).parse(decision), /COACH_INVALID_EVIDENCE/);
});

test('compact citations identify only facts supplied for this request or retained as current facts', () => {
  const messages = Array.from({length:7}, (_, index) => ({messageId:`message-${index}`, author:'STUDENT' as const,
    text:`Question ${index}`, createdAt:'2026-01-01T10:00:00Z'}));
  const chat: CoachContext = {...context, messages, lastRun:failed,
    trigger:{reason:'CHAT',messageId:'message-6'}, allowedEvidenceIds:[...messages.map(message => message.messageId),failed.runId]};
  const fresh = exerciseTurn(chat);
  assert.deepEqual(fresh.input.evidence, [
    {index:2, source:'recentChat', offset:0}, {index:3, source:'recentChat', offset:1},
    {index:4, source:'recentChat', offset:2}, {index:5, source:'recentChat', offset:3},
    {index:6, source:'request'}, {index:7, source:'lastRun'},
  ]);
  assert.deepEqual(exerciseTurn(chat,fresh.state).input.evidence,[{index:6,source:'request'}, {index:7,source:'lastRun'}]);

  const indices = new Set(fresh.input.evidence?.map(item => item.index));
  const decision = {kind:'HINT',text:'Question 2 and the last check.',evidenceIndices:[2,7]};
  const contract = codexDecisionContract(chat);
  assert.deepEqual(contract.parse(decision,indices), {kind:'HINT',severity:'NEUTRAL',text:decision.text,
    path:null,documentVersion:null,range:null,showPointer:false,evidenceIds:['message-2',failed.runId]});
  assert.throws(() => contract.parse({...decision,evidenceIndices:[0]},indices), /COACH_INVALID_EVIDENCE/);
});

test('a chat insertion uses exactly one line separator even if the model supplied it', () => {
  const source = '/** opis */\nclass ArrayProcessorTest {\n}\n';
  const marker = '// Pozycje liczymy od jedynki.';
  function apply(content: string, startLine: number, insertText: string) {
    const request = {...context, documents:[{path:'main.py',version:1,content}]};
    const decision = codexDecisionContract(request).parse({kind:'EDIT', steps:[{startLine,deleteLines:0,insertText}]});
    assert.equal(decision.kind,'EDIT');
    return applyTextEdit(content,decision.steps[0]);
  }
  for (const suffix of ['', '\n','\r\n']) {
    const patched = apply(source,2,marker+suffix);
    assert.equal(patched, '/** opis */\n'+marker+'\nclass ArrayProcessorTest {\n}\n');
    assert.equal(patched.replace(marker+'\n',''),source);
  }
  assert.equal(apply(source,2,marker+'\n\n'), '/** opis */\n'+marker+'\n\nclass ArrayProcessorTest {\n}\n');
  assert.equal(apply(source,2,'\n'), '/** opis */\n\nclass ArrayProcessorTest {\n}\n');
  assert.equal(apply('',1,marker+'\n'),marker+'\n');
  assert.equal(apply('class A {}',2,'\n'+marker),'class A {}\n'+marker);
  assert.equal(apply('class A {}',2,marker),'class A {}\n'+marker);
});

test('line patches insert and delete at document boundaries, including a UTF-16 end column', () => {
  const source = 'first\n😀last';
  const ctx = { ...context, documents: [{ path: 'main.py', version: 1, content: source }] };
  const decision = codexDecisionContract(ctx).parse({ kind: 'EDIT', steps: [
    { startLine: 3, deleteLines: 0, insertText: 'appended' },
    { startLine: 3, deleteLines: 1, insertText: '' },
    { startLine: 1, deleteLines: 1, insertText: '' },
    { startLine: 1, deleteLines: 1, insertText: '' },
    { startLine: 1, deleteLines: 0, insertText: 'fresh' },
  ] });
  assert.equal(decision.kind, 'EDIT');
  if (decision.kind !== 'EDIT') return;
  assert.deepEqual(decision.steps[1].range, { startLine: 2, startColumn: 7, endLine: 3, endColumn: 9 });
  assert.equal(decision.steps.reduce(applyTextEdit, source), 'fresh');
});

test('only failed runs supply redacted diagnostics and the next turn sends a run only once', () => {
  const clean = projectCoachRunFacts(failed, text => redactSecrets(text, ['secret-fixture']));
  assert.equal(clean.outputTail?.length, 2500);
  assert.match(clean.outputTail!, /expected 2 got 3/);
  assert.match(clean.processProblem!.message, /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(clean), /secret-fixture/);
  assert.equal(projectCoachRunFacts({ ...failed, status: 'SUCCEEDED', testOutcome: 'PASSED' }, redactSecrets).outputTail, undefined);
  assert.equal(Object.hasOwn(projectRunFacts(failed), 'outputTail'), false);
  const first = exerciseTurn({ ...context, lastRun: clean });
  assert.match(first.input.lastRun!.outputTail!, /expected 2 got 3/);
  assert.match(JSON.stringify(first.input), /assert 2 == 3/);
  assert.equal(Buffer.byteLength(first.state.sent.get('challenge.md')!.content), 6000);
  const second = exerciseTurn({ ...context, lastRun: clean, activeFilePath: 'tests/test_main.py' }, first.state);
  assert.equal(second.input.lastRun, undefined);
  assert.deepEqual((second.input as { changes?: object[] }).changes, []);
});

test('the compact coach context distinguishes a completed run from the workspace after another edit', () => {
  const completed = {...failed, finishedAt:'2026-12-12T20:53:13.000Z'};
  const original = exerciseTurn({...context, lastRun:completed});
  assert.equal(original.input.lastRunMatchesWorkspace, true);
  assert.equal(original.input.lastRun?.runId, completed.runId);

  const edited = exerciseTurn({...context, workspaceVersion:2, lastRun:completed}, original.state);
  assert.equal(edited.input.lastRunMatchesWorkspace, false);
  assert.equal(edited.input.lastRun, undefined, 'keep the prior result without resending its output');

  const changedDuringRun = exerciseTurn({...context, lastRun:{...completed,workspaceChangedDuringRun:true}});
  assert.equal(changedDuringRun.input.lastRunMatchesWorkspace, false);
  const newer = {...completed, runId:'new-run', workspaceVersionAtStart:2, status:'SUCCEEDED' as const, testOutcome:'PASSED' as const};
  const rerun = exerciseTurn({...context, workspaceVersion:2, lastRun:newer}, edited.state);
  assert.equal(rerun.input.lastRunMatchesWorkspace, true);
  assert.equal(rerun.input.lastRun?.runId, newer.runId);

  const cleared = exerciseTurn({...context, workspaceVersion:2, lastRun:null}, rerun.state);
  assert.equal(cleared.input.lastRun, null);
  assert.equal(cleared.input.lastRunMatchesWorkspace, undefined);
});

test('Maven failure context retains the test diagnostic and task frame ahead of generic runner output', () => {
  const diagnostic = '[ERROR]   ArrayProcessorTest.qaOneBasedRemoval:21 expected: <[-1, -2]> but was: <[-1, -3]>';
  const taskFrame = '\tat demo.ArrayProcessorTest.qaOneBasedRemoval(ArrayProcessorTest.java:21)';
  const reflectionFrame = '\tat java.base/java.lang.reflect.Method.invoke(Method.java:580)';
  const reflectionAdapter = '\tat java.base/jdk.internal.reflect.DirectMethodHandleAccessor.invoke(DirectMethodHandleAccessor.java:103)';
  const usageHelp = '[ERROR] To see the full stack trace of the errors, re-run Maven with the -e switch.';
  const outputTail = [
    diagnostic,
    taskFrame,
    ...Array(25).fill('\tat org.junit.jupiter.api.AssertEquals.failNotEqual(AssertEquals.java:197)'),
    ...Array(45).fill(reflectionFrame),
    reflectionAdapter,
    '[INFO] BUILD FAILURE',
    ...Array(25).fill(usageHelp),
  ].join('\n');
  const facts = projectCoachRunFacts({...failed, outputTail}, redactSecrets);
  assert.ok(facts.outputTail?.includes(diagnostic));
  assert.ok(facts.outputTail?.includes(taskFrame));
  assert.match(facts.outputTail!, /BUILD FAILURE/);
  assert.doesNotMatch(facts.outputTail!, /re-run Maven|org\.junit|java\.lang\.reflect|jdk\.internal\.reflect/);
  assert.ok(Buffer.byteLength(facts.outputTail!) < 300);
  const turn = exerciseTurn({...context, lastRun: facts});
  assert.equal(turn.input.lastRun?.outputTail, facts.outputTail);

  const otherRunner = ['FAIL custom-runner', taskFrame, reflectionFrame, usageHelp].join('\n');
  assert.equal(projectCoachRunFacts({...failed, outputTail: otherRunner}, redactSecrets).outputTail, otherRunner);
});

test('a Maven assertion failure leaves unrelated pre-test build output out of the model context', () => {
  const taskFailure = '[ERROR] ArrayProcessorTest.qaOneBasedRemoval:21 expected: <[-1, -2]> but was: <[-1, -3]>';
  const outputTail = [
    '[INFO] Scanning for projects...',
    'java.lang.UnsatisfiedLinkError: Jansi failed to load; plain output available',
    '[INFO] Compiling 1 source file with javac [debug release 11] to target/classes',
    '[INFO]  T E S T S',
    '[INFO] Running demo.ArrayProcessorTest',
    taskFailure,
    '[INFO] BUILD FAILURE',
    '[ERROR] To see the full stack trace of the errors, re-run Maven with the -e switch.',
  ].join('\n');
  const facts = projectCoachRunFacts({...failed, outputTail}, redactSecrets);
  assert.ok(facts.outputTail?.includes(taskFailure));
  assert.doesNotMatch(facts.outputTail!, /Jansi|Compiling|Scanning/);
  assert.match(facts.outputTail!, /Running demo\.ArrayProcessorTest/);

  const compiler = {...failed, mode:'RUN_MAIN' as const,
    outputTail:'[ERROR] /workspace/src/demo/Main.java:[5,9] cannot find symbol\n[INFO] BUILD FAILURE'};
  assert.match(projectCoachRunFacts(compiler, redactSecrets).outputTail!, /Main\.java:\[5,9\] cannot find symbol/);
});

test('a resumed exercise marks inaccessible source and refreshes it when the same file is readable again', () => {
  const first = exerciseTurn({ ...context, lastRun: failed });
  const testFile = 'tests/test_main.py';
  const changed = exerciseTurn({
    ...context, documents: context.documents.map(document => document.path === testFile
      ? { ...document, version: 2, content: 'assert 3 == 3\n' } : document),
  }, first.state);
  assert.ok('changes' in changed.input);
  assert.deepEqual(changed.input.changes, [
    { path: testFile, version: 2, startLine: 1, deleteLines: 1, insertLines: ['assert 3 == 3'] },
  ]);
  const documents = context.documents.filter(document => document.path !== testFile);
  const omitted = exerciseTurn({ ...context, documents, omittedPaths: [testFile] }, changed.state);
  assert.ok('changes' in omitted.input);
  assert.deepEqual(omitted.input.changes, [{path:testFile,unavailable:true}]);
  assert.equal(omitted.state.sent.get(testFile)?.version, 2);
  const stillOmitted = exerciseTurn({ ...context, documents, omittedPaths: [testFile] }, omitted.state);
  assert.ok('changes' in stillOmitted.input);
  assert.deepEqual(stillOmitted.input.changes, [{path:testFile,unavailable:true}]);

  const restoredTest = {path:testFile,version:3,content:'assert 4 == 4\n'};
  const restored = exerciseTurn({ ...context, documents:[...documents,restoredTest] }, stillOmitted.state);
  assert.ok('changes' in restored.input);
  assert.deepEqual(restored.input.changes, [
    {path:testFile,version:3,startLine:1,deleteLines:1,insertLines:['assert 4 == 4']},
  ]);
  assert.equal(restored.state.sent.get(testFile)?.content,restoredTest.content);

  const unchanged = exerciseTurn({ ...context, documents:[...documents,
    {path:testFile,version:4,content:'assert 3 == 3\n'}] }, stillOmitted.state);
  assert.ok('changes' in unchanged.input);
  assert.deepEqual(unchanged.input.changes, [{path:testFile,version:4,unavailable:false}]);
  const deleted = exerciseTurn({ ...context, documents }, omitted.state);
  assert.ok('changes' in deleted.input);
  assert.deepEqual(deleted.input.changes, [{ path: testFile, removed: true }]);
  assert.equal(deleted.state.sent.has(testFile), false);
});

test('ordinary chat after external edits keeps unseen files and omitted test suffixes out of the resumed input', () => {
  const helper = {path:'internal_helper.py',version:1,content:'print("old helper")\n'};
  const testFile = 'tests/test_main.py';
  const testSource = 'pass\n'.repeat(800);
  const documents = [...context.documents.map(document => document.path === testFile
    ? {...document,content:testSource} : document), helper];
  const first = exerciseTurn({...context,documents,lastRun:failed});
  assert.equal(first.state.sent.has(helper.path),false);
  assert.equal(Buffer.byteLength(first.state.sent.get(testFile)!.content),3000);
  const after = documents.map(document => document.path === helper.path
    ? {...document,content:'print("new helper")\n',version:2}
    : document.path === testFile ? {...document,content:testSource + 'print("new test suffix")\n',version:2} : document);
  const second = exerciseTurn({...context,documents:after},first.state);
  assert.ok('changes' in second.input);
  assert.deepEqual(second.input.changes,[]);
  assert.equal(second.state.sent.has(helper.path),false);
  assert.equal(second.state.sent.get(testFile)?.content,first.state.sent.get(testFile)?.content);
  const focused = exerciseTurn({...context,documents:after,activeFilePath:helper.path},second.state);
  assert.match(JSON.stringify(focused.input),/new helper/);
});

test('a chat with a full snapshot history sends small previews and keeps server-side restore indices', () => {
  const paths = Array.from({length: 999}, (_, i) => `fixtures/${i}/${'detail'.repeat(35)}.py`).concat('main.py');
  const snapshots = Array.from({length: 20}, (_, i) => ({snapshotId:`snapshot-${i}`, label:`Backup ${i}`,
    workspaceVersion:i + 1, paths}));
  const chat: CoachContext = {...context, availableSnapshots:snapshots, allowedProposalKinds:['RESTORE_SNAPSHOT'],
    trigger:{reason:'CHAT',messageId:null}};
  const input = exerciseTurn(chat).input;
  assert.ok(Buffer.byteLength(JSON.stringify(input)) < 16 * 1024);
  assert.equal(input.snapshots?.length, 20);
  assert.deepEqual(input.snapshots?.[19], {label:'Backup 19',pathCount:1000,paths:['main.py']});
  const restore = codexDecisionContract(chat).parse({
    kind:'PROPOSE',proposalKind:'RESTORE_SNAPSHOT',text:'Restore backup 19?',snapshotIndex:19,
  });
  assert.equal(restore.kind, 'PROPOSE');
  if (restore.kind === 'PROPOSE') {
    assert.equal(restore.snapshotId, 'snapshot-19');
    assert.deepEqual(restore.paths, paths);
  }
});

test('a compact proposal can restore only a known snapshot and cannot attach files to Finish', () => {
  const {parse} = codexDecisionContract({...context,trigger:{reason:'CHAT',messageId:null},
    allowedProposalKinds:['FINISH_EXERCISE','RESTORE_SNAPSHOT'],
    availableSnapshots:[{snapshotId:'s1',label:'before',workspaceVersion:1,paths:['main.py']}]});
  const decision = {kind:'PROPOSE',proposalKind:'FINISH_EXERCISE', text:'Finish?',snapshotIndex:null};
  assert.deepEqual(parse(decision), {kind:'PROPOSE',proposalKind:'FINISH_EXERCISE',questionText:'Finish?',
    snapshotId:null,paths:[],resetTimer:false});
  assert.throws(()=>parse({...decision,snapshotIndex:0}), /INVALID_SNAPSHOT/);
  for (const snapshotIndex of [null,1]) {
    assert.throws(()=>parse({...decision,proposalKind:'RESTORE_SNAPSHOT',snapshotIndex}),/INVALID_SNAPSHOT/);
  }
});

test('a resumed thread reuses identical backup choices and refreshes changed indices and empty lists', () => {
  const backups = Array.from({length:20}, (_, i) => ({
    snapshotId:`backup-${i}`, label:`Saved exercise state before checkpoint ${i}`,
    workspaceVersion:i + 1, paths:['main.py','tests/test_main.py'],
  }));
  const chat: CoachContext = {...context, allowedProposalKinds:['RESTORE_SNAPSHOT'], availableSnapshots:backups,
    trigger:{reason:'CHAT',messageId:null}};
  const fresh = exerciseTurn(chat);
  assert.equal(fresh.input.snapshots?.length, 20);
  const unchanged = exerciseTurn(chat, fresh.state);
  assert.equal(unchanged.input.snapshots, undefined);
  const editor = exerciseTurn({...chat, allowedProposalKinds:[], availableSnapshots:[]}, unchanged.state);
  assert.equal(editor.input.snapshots, undefined);
  assert.equal(exerciseTurn(chat, editor.state).input.snapshots, undefined);

  const reordered = exerciseTurn({...chat, availableSnapshots:[...backups].reverse()}, editor.state);
  assert.equal(reordered.input.snapshots?.[0].label, backups.at(-1)?.label);
  const replaced = exerciseTurn({...chat, availableSnapshots:backups.map((backup,i) =>
    i === 0 ? {...backup,snapshotId:'new-id'} : backup)}, fresh.state);
  assert.deepEqual(replaced.input.snapshots, fresh.input.snapshots);
  assert.deepEqual(exerciseTurn({...chat, availableSnapshots:[]}, reordered.state).input.snapshots, []);
});

test('a fresh thread keeps the latest student learning goal through chat, hints and edits within four history slots', () => {
  for (const goal of ['Chcę w tym zadaniu nauczyć się analizy amortyzowanej.', 'I want to practice amortized analysis.']) {
    const messages = ['Naucz mnie rekurencji.', goal, 'OK', '/undo', 'Cofnięto', '/redo', 'Przywrócono',
      'Naucz mnie sortowania.', 'Zgodnie z naszym celem'].map((text, index) => ({
        messageId: 'm'+index, text, author: index === 7 || [2,4,6].includes(index) ? 'COACH' as const : 'STUDENT' as const,
        createdAt: new Date(index).toISOString(),
      }));
    for (const intent of [undefined, 'HINT', 'EDIT'] as const) {
      const request: CoachContext = { ...context, messages: intent ? messages.slice(0, -1) : messages,
        allowedEvidenceIds: messages.map(m => m.messageId),
        trigger: intent ? {reason:'EDITOR_REQUEST', messageId:null} : {reason:'CHAT', messageId:'m8'},
        editorRequest: intent && {intent, path:'main.py', line:1, documentVersion:1, text:'Zgodnie z naszym celem'} };
      const turn = exerciseTurn(request);
      assert.ok('recentChat' in turn.input && turn.input.recentChat);
      assert.deepEqual(turn.input.recentChat.map(m=>m.text), [goal, ...messages.slice(5,8).map(m=>m.text)]);
      assert.deepEqual(turn.input.evidence?.filter(e=>e.source==='recentChat').map(e=>e.index), [1,5,6,7]);
      assert.equal(turn.input.request?.text, 'Zgodnie z naszym celem');
      assert.ok(!('recentChat' in exerciseTurn(request, turn.state).input));
    }
  }
});

test('a follow-up after rotation keeps the student example, goal and last exchange in four slots', () => {
  const messages = ['Chcę w tym zadaniu nauczyć się analizy przesunięć w ArrayList.', 'Porównaj początek i koniec.',
    'Co zwróci processArray([-9,-7,-5,2])?', '[-9,-5]', 'A zero zamiast 2?', '[-9,-7,-5]', 'A 4 zamiast zera?']
    .map((text, i) => ({ messageId: 'm'+i, author: i%2 ? 'COACH' as const : 'STUDENT' as const,
      createdAt: new Date(i).toISOString(), text }));
  for (const editor of [false, true]) {
    const input = exerciseTurn({ ...context, messages: editor ? messages.slice(0, -1) : messages,
      allowedEvidenceIds: messages.map(m=>m.messageId),
      editorRequest: editor ? {intent:'HINT', path:'main.py', line:1, documentVersion:1, text:messages[6].text} : undefined,
      trigger: editor ? {reason:'EDITOR_REQUEST',messageId:null} : {reason:'CHAT',messageId:'m6'} }).input;
    assert.ok('recentChat' in input && input.recentChat);
    assert.deepEqual(input.recentChat.map(m=>m.text), [0,2,4,5].map(i=>messages[i].text));
    assert.deepEqual(input.evidence?.filter(e=>e.source==='recentChat').map(e=>e.index), [0,2,4,5]);
    assert.equal(input.request?.text, messages[6].text);
  }
});

test('a fresh Codex thread clips inherited chat without clipping the current request', () => {
  const past = 'a' + '🧪'.repeat(2400) + ' archived tail';
  const request = 'Current request: ' + 'q'.repeat(1400);
  const messages: CoachContext['messages'] = [
    { messageId: 'old', author: 'COACH', text: 'outside the four recent entries', createdAt: '2026-01-01T10:00:00Z' },
    ...['one', 'two', 'three'].map(messageId => ({
      messageId, author: 'COACH' as const, text: messageId === 'two' ? '"\n\t'.repeat(2500) : past, createdAt: '2026-01-01T10:00:00Z',
    })),
    { messageId: 'short', author: 'STUDENT', text: 'Keep examples short', createdAt: '2026-01-01T10:00:00Z' },
    { messageId: 'current', author: 'STUDENT', text: request, createdAt: '2026-01-01T10:00:00Z' },
  ];
  const turn = exerciseTurn({ ...context, messages, trigger: { reason: 'CHAT', messageId: 'current' } }).input;
  assert.deepEqual(turn.request, { text: request });
  assert.ok('recentChat' in turn && turn.recentChat);
  assert.ok(Buffer.byteLength(JSON.stringify(turn.recentChat)) < 4500);
  assert.equal(turn.recentChat.length, 4);
  assert.deepEqual(turn.recentChat[3], { author: 'STUDENT', text: 'Keep examples short' });
  assert.deepEqual(turn.recentChat[0], { author: 'COACH', text: 'a' + '🧪'.repeat(255), truncated: true });
  assert.ok(Buffer.byteLength(JSON.stringify(turn.recentChat[1].text)) <= 1026);
  assert.equal(messages[1].text, past);
});

test('a simple comment replaces an old pass with the latest failure without resending unrelated output', () => {
  const editorRequest = { intent: 'COMMENT' as const, path: 'main.py', line: 1, documentVersion: 1,
    text: 'Add a short comment describing the return value' };
  const completed = { ...failed, finishedAt: '2026-12-12T20:53:13.000Z' };
  const exercise = { ...context, lastRun: completed, allowedEvidenceIds: ['question', completed.runId] };
  const passed = exerciseTurn({ ...context, lastRun: { ...completed, runId: 'old-pass',
    status: 'SUCCEEDED', testOutcome: 'PASSED', exitCode: 0 } });
  const comment = exerciseTurn({ ...exercise, editorRequest }, passed.state);
  assert.deepEqual(comment.input.lastRun, projectRunFacts(completed));
  assert.equal(comment.input.lastRunMatchesWorkspace, true);
  assert.equal(comment.state.sent.has('tests/test_main.py'), false);
  assert.deepEqual(comment.input.evidence, [{ index: 1, source: 'lastRun' }]);

  const repeated = exerciseTurn({ ...exercise, editorRequest, workspaceVersion: 2 }, comment.state);
  assert.equal(repeated.input.lastRun, undefined);
  assert.equal(repeated.input.lastRunMatchesWorkspace, false);

  const asksAboutTests = { ...editorRequest, text: 'Dodaj komentarz wyjaśniający wynik testu' };
  const followup = exerciseTurn({ ...exercise, editorRequest: asksAboutTests }, repeated.state);
  assert.match(followup.input.lastRun?.outputTail ?? '', /expected 2 got 3/);
  assert.equal(followup.state.sent.has('tests/test_main.py'), true);
  assert.deepEqual(followup.input.evidence, [{ index: 1, source: 'lastRun' }]);

  const chat = { ...exercise, trigger: { reason: 'CHAT', messageId: null } };
  assert.match(exerciseTurn(chat, comment.state).input.lastRun?.outputTail ?? '', /expected 2 got 3/);
  assert.equal(exerciseTurn(chat, followup.state).input.lastRun, undefined);
});

test('a large selection already available in the active source is sent once', () => {
  const path = 'main.py';
  const text = 'sample_🧪'.repeat(500);
  const content = `print(1)\n  ${text}\nprint(2)\n`;
  const editorRequest = { intent: 'COMMENT' as const, path, line: 2, documentVersion: 1, text: 'Add a short comment about this selection' };
  const view = { path, projectId: 'selection-fixture', documentVersion: 1, cursor: null,
    selection: { startLine: 2, startColumn: 3, endLine: 2, endColumn: text.length + 3 },
    selectedText: text, selectionTruncated: false };
  const current = { ...context, documents: [{ path, version: 1, content }], editorRequest, view };
  const fresh = exerciseTurn(current);
  assert.ok('documents' in fresh.input);
  assert.equal(fresh.input.documents[0].content, content);
  assert.equal(fresh.input.view?.selectedText, undefined);
  assert.equal(fresh.input.view?.selectionFromActiveFile, true);
  assert.equal(JSON.stringify(fresh.input).split(text).length, 2);
  const resumed = exerciseTurn(current, fresh.state);
  assert.equal(resumed.input.view?.selectionFromActiveFile, true);
  assert.equal(resumed.input.view?.selectedText, undefined);

  const shorterSource = content.replace(text, 'one short line');
  const redacted = exerciseTurn({ ...current, documents: [{path, version: 1, content: shorterSource}] });
  assert.equal(redacted.input.view?.selectedText, text);
  assert.equal(redacted.input.view?.selectionFromActiveFile, undefined);
  const truncated = exerciseTurn({ ...current, view: { ...view, selectionTruncated: true } });
  assert.equal(truncated.input.view?.selectedText, text);
  assert.equal(truncated.input.view?.selectionTruncated, true);
});

test('a fresh editor turn keeps a small useful file inventory even when saved paths are long', () => {
  const nested = Array.from({ length: 8 }, () => 'directory'.repeat(12)).join('/');
  const omittedPaths = Array.from({ length: 997 }, (_, index) => `old-${index}/${nested}/source.py`);
  const request = { intent: 'HINT' as const, path: 'main.py', line: 1, documentVersion: 1, text: 'What does this line print?' };
  const turn = exerciseTurn({ ...context, omittedPaths, editorRequest: request }).input;
  assert.deepEqual(turn.request, request);
  assert.ok('workspaceFiles' in turn && turn.workspaceFiles);
  assert.ok(Buffer.byteLength(JSON.stringify(turn.workspaceFiles)) <= 4096);
  assert.ok(turn.workspaceFiles.includes('main.py'));
  assert.ok(turn.workspaceFiles.includes('challenge.md'));
  assert.equal(turn.workspaceFileCount, 1000);
  const ordinary = exerciseTurn(context).input;
  assert.ok('workspaceFiles' in ordinary);
  assert.deepEqual(ordinary.workspaceFiles, context.documents.map(document => document.path));
  assert.equal(ordinary.workspaceFileCount, undefined);
  assert.equal(omittedPaths.length, 997);
});

test('resumed turns refresh stale file names without resending the unchanged inventory', () => {
  const first = exerciseTurn(context);
  const changedOrder = { ...context, documents: [...context.documents].reverse() };
  assert.deepEqual(exerciseTurn(changedOrder).input.workspaceFiles, first.input.workspaceFiles);
  const reordered = exerciseTurn(changedOrder, first.state);
  assert.equal(reordered.input.workspaceFiles, undefined);

  const renamed = { ...context, documents: context.documents.map(document => document.path === 'tests/test_main.py'
    ? { ...document, path: 'tests/test_array.py' } : document) };
  const second = exerciseTurn(renamed, reordered.state);
  assert.deepEqual(second.input.workspaceFiles, ['challenge.md', 'main.py', 'tests/test_array.py']);
  assert.ok(!second.state.sent.has('tests/test_array.py'), 'the unnamed test needs no source content');

  const emptied = exerciseTurn({ ...renamed, documents: [] }, second.state);
  assert.deepEqual(emptied.input.workspaceFiles, []);
});

test('resumed turns send only changed project memory fields, including explicitly cleared arrays', () => {
  const project = { projectId:'fixture', rules:['Keep examples short'],
    notes:['Arrays '.repeat(230), 'Bounds '.repeat(230), 'Indexes '.repeat(230)], transitions:[], observations:[] };
  const fresh = exerciseTurn({ ...context, durableProject: project });
  assert.deepEqual(fresh.input.durableProject, project);
  const repeated = exerciseTurn({ ...context, durableProject: structuredClone(project) }, fresh.state);
  assert.equal(repeated.input.durableProject, undefined);
  assert.equal(repeated.input.durableProjectChanges, undefined);
  const updated = { ...project, rules:['Explain bounds'] };
  const changed = exerciseTurn({ ...context, durableProject: updated }, repeated.state);
  assert.ok(!changed.input.durableProject, 'the resumed prompt should not repeat unchanged project memory');
  assert.deepEqual(changed.input.durableProjectChanges, {rules:updated.rules});
  assert.ok(Buffer.byteLength(JSON.stringify(changed.input)) < 1000);
  const clearedRules = exerciseTurn({ ...context, durableProject:{...updated,rules:[]} }, changed.state);
  assert.deepEqual(clearedRules.input.durableProjectChanges, {rules:[]});
  assert.equal(exerciseTurn(context, changed.state).input.durableProject, null);
  assert.deepEqual(exerciseTurn({ ...context, durableProject:{...updated,projectId:'another-project'} }, changed.state)
    .input.durableProject?.projectId,'another-project');
  assert.deepEqual(exerciseTurn({ ...context, durableProject: updated }).input.durableProject, updated);
  const legacyState = { ...changed.state, projectMemoryFingerprints:undefined, projectFingerprint:'a'.repeat(64) };
  assert.deepEqual(exerciseTurn({ ...context, durableProject: updated }, legacyState).input.durableProject, updated);
  assert.equal(exerciseTurn(context, legacyState).input.durableProject, null);
});

test('automatic routing selects fast comments, normal teaching and failed-run debugging', () => {
  const config = { tier: 'auto', model: 'gpt-6.1-terra', reasoning_effort: 'low' } as const;
  assert.deepEqual(routeCodex(config, context), {model:'gpt-6.1-terra',reasoning_effort:'low'});
  const comment = { path: 'main.py', documentVersion: 1, line: 1, text: 'Add a comment', intent: 'COMMENT' as const };
  assert.equal(routeCodex(config, { ...context, editorRequest: comment }).reasoning_effort, 'none');
  assert.deepEqual(routeCodex(config, { ...context, lastRun: failed, trigger:{reason:'RUN',messageId:null} }),
    {model:'gpt-6.1-sol',reasoning_effort:'medium'});
  assert.equal(routeCodex(config, undefined, 'sol').reasoning_effort, 'medium');
});

test('rollout sums unique current-turn receipts and ignores replayed totals regardless of their field order', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-rollout-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const file = path.join(root,'rollout.jsonl');
  const line = (payload: object) => JSON.stringify({type:'event_msg',payload}) + '\n';
  const receipt = (total: number, inputTokens = 111, reordered = false) => line({type:'token_count',info:{
    total_token_usage:reordered ? {output_tokens:9,input_tokens:total} : {input_tokens:total,output_tokens:9},
    last_token_usage:{input_tokens:inputTokens,input_tokens_details:{cached_tokens:64},
      output_tokens:9,output_tokens_details:{reasoning_tokens:2}},
  }});
  const earlier = line({type:'task_started'}) + receipt(111) + line({type:'task_complete'});
  await writeFile(file, earlier + line({type:'task_started'}) + receipt(222) + receipt(222) + receipt(333) + receipt(222, 111, true));
  const { size, dev, ino } = await stat(file);
  const captured = { file, size, dev, ino };
  await appendFile(file, line({type:'task_started'}) + receipt(22000, 21778));
  assert.deepEqual(await readTurnUsage(captured, Buffer.byteLength(earlier)), {
    total:{inputTokens:222,cachedInputTokens:128,outputTokens:18,reasoningTokens:4},
    last:{inputTokens:111,cachedInputTokens:64,outputTokens:9,reasoningTokens:2},
  });
  await rename(file, path.join(root, 'rotated.jsonl'));
  await writeFile(file, line({type:'task_started'}) + receipt(250000, 250000).repeat(10));
  assert.equal(await readTurnUsage(captured, Buffer.byteLength(earlier)), undefined);
});

test('a resumed invocation excludes earlier receipts and keeps charges across a second task marker', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-rollout-reconnect-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const file = path.join(root,'rollout.jsonl');
  const event = (payload: object) => JSON.stringify({type:'event_msg',payload}) + '\n';
  const started = event({type:'task_started'});
  const receipt = (total: number, input: number, cached: number) => event({type:'token_count',info:{
    total_token_usage:{input_tokens:total,output_tokens:total / 10},
    last_token_usage:{input_tokens:input,cached_input_tokens:cached,output_tokens:input / 10},
  }});
  const old = receipt(1000, 1000, 0);
  const previous = started + old;
  const newReceipt = receipt(1100, 100, 25);
  await writeFile(file, previous + started + old + newReceipt + started + old + receipt(1300, 200, 50));
  const {size,dev,ino} = await stat(file);
  assert.deepEqual(await readTurnUsage({file,size,dev,ino},Buffer.byteLength(previous)), {
    total:{inputTokens:300,cachedInputTokens:75,outputTokens:30,reasoningTokens:undefined},
    last:{inputTokens:200,cachedInputTokens:50,outputTokens:20,reasoningTokens:undefined},
  });
});

test('startup recovers measured Codex calls and retains subtotals across missing cache receipts', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),'codex-audit-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const projectId = randomUUID(), measurementId = randomUUID();
  for (const cache of [null, 50]) {
    const audit = journalCodexCall(root, { provider:'CODEX', model:'gpt-6.1-terra', reason:'EDITOR', callId:randomUUID(),
      startedAt:new Date().toISOString(),measurementId });
    audit.started();
    audit.measured({totalTokens:110,inputTokens:100,cachedInputTokens:cache,outputTokens:10,
      ...(cache!==null && {reasoningTokens:2})});
    assert.equal(recoverCalls(root).some(({call})=>call.counts?.cachedInputTokens===cache),false);
    audit.close(0, 100);
  }
  const read = () => new TokenUsageStore(root,projectId).snapshot(measurementId).session;
  const first = read();
  assert.equal(first.totalTokens,220);
  assert.equal(first.cachedInputTokens,null);
  assert.equal(first.observedSubtotal?.cachedInputTokens,50);
  assert.equal(first.freshInputTokens,50);
  assert.equal(first.reasoningTokens,2);
  assert.equal(first.missingCacheCalls,1);
  assert.equal(first.missingReasoningCalls,1);
  assert.ok(first.estimatedCredits! > 0);
  assert.deepEqual(read(),first);

  const [settled, other] = recoverCalls(root).map(({ call }) => call.callId);
  assert.deepEqual(recoverCalls(root, new Set([settled])).map(({ call }) => call.callId), [other]);
  const late = journalCodexCall(root, { provider:'CODEX', model:'gpt-6.1-terra', reason:'EDITOR', callId:randomUUID(),
    startedAt:new Date().toISOString(),measurementId });
  late.started();
  late.measured({totalTokens:25,inputTokens:24,cachedInputTokens:10,outputTokens:1});
  late.close(0, 100);
  assert.equal(read().totalTokens, 245);
  assert.equal(read().calls, 3);
});

test('shared auth waits for the lease and preserves the synthetic CLI refresh', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),'codex-auth-'));
  const env = { CODEX_HOME: process.env.CODEX_HOME, PAIRCOACH_CODEX_STATE: process.env.PAIRCOACH_CODEX_STATE };
  t.after(async () => {
    for (const [k,v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await rm(root,{recursive:true,force:true});
  });
  process.env.CODEX_HOME = path.join(root,'host');
  process.env.PAIRCOACH_CODEX_STATE = path.join(root,'managed');
  await mkdir(process.env.CODEX_HOME);
  const host = path.join(process.env.CODEX_HOME,'auth.json');
  await writeFile(host,'{"fixture":"initial"}',{mode:0o600});
  const first = await acquireCodexHome(new AbortController().signal);
  const waiting = acquireCodexHome(new AbortController().signal);
  const managed = path.join(sharedCodexHome(),'auth.json');
  assert.match(await readFile(managed,'utf8'), /initial/);
  await writeFile(managed,'{"fixture":"refreshed"}',{mode:0o600});
  await first.close();
  const second = await waiting;
  assert.ok(second.authWaitMs >= 25);
  await second.close();
  assert.match(await readFile(host,'utf8'), /refreshed/);
  assert.match(await readFile(managed,'utf8'), /refreshed/);
});

test('exercise authoring keeps conclusions for the learner without adding rules to ordinary turns',()=>{
  const edit={...context,taskEditPath:'challenge.md'};
  for (const format of ['lines','range'] as const) {
    const rules=coachTurnRules(edit,format);
    assert.match(rules,/EDIT on taskFilePath/);
    assert.match(rules,/learner to derive the result/);
    assert.match(rules,/Keep answers out.*complexity bounds.*solution code/);
    assert.doesNotMatch(coachTurnRules(context,format),/Set an unsolved problem/);
  }
});

test('annotation of a test can only add comments and remove the standalone request', () => {
  const path = 'src/test/java/course/ExerciseTest.java';
  const text = 'dodaj do kazdej lini komentarz w pliku o co chozdi';
  const original = 'class ExerciseTest {\n  void check() {\n    assertTrue(ok);\n  }\n}\n';
  const content = original.replace('  void', '  //' + text + '\n  void');
  const contract = codexDecisionContract({ ...context, activeFilePath: path, documents: [{ path, version: 1, content }],
    editorRequest: { path, line: 2, documentVersion: 1, text, intent: 'EDIT' } });
  assert.throws(() => contract.parse({ kind: 'EDIT', steps: [{ startLine: 2, deleteLines: 1, insertText: original }] }));
  const result = contract.parse({ kind: 'EDIT', comments: [{ line: 4, text: 'Sprawdza wynik.\nassertFalse(ok);' }, { line: 3, text: 'Test' }] });
  assert.ok(result.kind === 'EDIT');
  const changed = applyTextEdit(content, result.steps[0]);
  assert.match(changed, /    \/\/ Sprawdza wynik\./);
  assert.equal(changed.replace(/^ *\/\/.*\n/gm, ''), original);
});

test('inline questions point at the code before the comment, including on resume', () => {
  const text = 'ja kto latwiej zapisac?';
  const turn: CoachContext = { ...context, documents: [{ path: 'main.py', version: 1, content: 'print(1) # ' + text }],
    editorRequest: { path: 'main.py', line: 1, documentVersion: 1, text, intent: 'HINT' } };
  const initial = exerciseTurn(turn);
  for (const { input } of [initial, exerciseTurn(turn, initial.state)])
    assert.deepEqual(input.request, { ...turn.editorRequest, codeToExplain: 'print(1)' });
});

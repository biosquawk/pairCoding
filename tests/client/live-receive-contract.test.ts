/** Public LiveBackend state and wire behavior; synthetic transport, not LIVE. */
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setImmediate} from 'node:timers/promises';
import {LiveBackend, type LiveOptions} from '../../src/services/LiveBackend';
import type {ServerMessage, ServerPayloads} from '../../src/services/liveTypes';
import type {SessionBundleV2} from '../../src/shared/runtime-v2';
import {validateV2WireShape} from '../../src/shared/validation-v2';
import {bundle} from '../frontend-cutover/fixtures';
import {run} from '../client-v2/fixtures';

const createdAt = '2026-11-20T15:00:00Z';
type Sent = {type: string; messageId: string; payload: Record<string, unknown>};

async function fixture(t: TestContext) {
  const b = bundle() as SessionBundleV2;
  assert.ok(validateV2WireShape('SessionBundle', b), 'fixture starts in V2');
  const sent: Sent[] = [];
  const ws = {
    readyState: 1 as WebSocket['readyState'], onopen: null, onclose: null, onerror: null,
    onmessage: null as ((event: MessageEvent) => void) | null,
    send(raw: string) { sent.push(JSON.parse(raw)); },
    close() { ws.readyState = 3; },
  } satisfies ReturnType<NonNullable<LiveOptions['socket']>>;
  let resolveLocale!: (response: Response) => void;
  const localePost = new Promise<Response>(resolve => { resolveLocale = resolve; });
  const durable = {locale: 'pl', durableProject: null, projectError: null};
  const client = new LiveBackend({token: 'local-fixture-token', clientId: 'c1', socket: () => ws,
    fetch: async request => {
      switch (new URL(String(request)).pathname) {
        case '/api/durable-project': return Response.json(durable);
        case '/api/durable-project/locale': return localePost;
        case '/api/project': return Response.json(b.project);
        case '/api/session': return Response.json(b.session);
        case '/api/snapshots': return Response.json([]);
        case '/api/file': return Response.json(b.activeDocument);
        default: throw Error(`unexpected fixture call: ${request}`);
      }
    },
  });
  t.after(() => { resolveLocale(Response.json(durable)); client.close(); });
  await client.connect();
  function frame<T extends keyof ServerPayloads>(seq: number, type: T, payload: ServerPayloads[T], overrides: Partial<Pick<ServerMessage, 'sessionId' | 'messageId'>> = {}) {
    return {protocolVersion: '3.0', messageId: randomUUID(), sessionId: b.session.sessionId, seq, type, payload, ...overrides} as ServerMessage;
  }
  function receive<T extends keyof ServerPayloads>(seq: number, type: T, payload: ServerPayloads[T]) {
    const message = frame(seq, type, payload);
    client.receive(message);
    return message;
  }
  receive(5, 'SESSION_SNAPSHOT', b); // A fresh snapshot bridges a sequence gap.
  await setImmediate();
  assert.equal(client.getState().isOffline, false);
  return {client, ws, b, sent, frame, receive, finishLocale: () => resolveLocale(Response.json({...durable, locale: 'en'}))};
}

const reply: ServerPayloads['CHAT_REPLY'] = {replyTo: 'fresh-chat', text: 'Ordinary reply', createdAt, locale: 'pl'};
const range = {startLine: 1, startColumn: 1, endLine: 1, endColumn: 2};

test('foreign envelopes are rejected before replay; new replies append once, a gap disconnects', async t => {
  const f = await fixture(t);
  assert.throws(() => f.client.receive(f.frame(5, 'CHAT_REPLY', reply, {sessionId: 'other-exercise'})), /Niepoprawna koperta/);
  assert.throws(() => f.client.receive(f.frame(NaN, 'CHAT_REPLY', reply)), /Niepoprawna koperta/);
  assert.throws(() => f.client.receive(f.frame(6, 'CHAT_REPLY', reply, {sessionId: 'other-exercise'})), /Niepoprawna koperta/);
  const good = f.receive(6, 'CHAT_REPLY', reply);
  const editor = f.receive(7, 'CHAT_REPLY', {...reply, replyTo: null, source: 'EDITOR_REQUEST', text: 'Editor reply'});
  f.receive(7, 'CHAT_REPLY', {...reply, text: 'Duplicate'});
  f.receive(6, 'CHAT_REPLY', {...reply, text: 'Old'});
  f.receive(5, 'SESSION_SNAPSHOT', {...f.b, languageBootstrap: undefined} as unknown as SessionBundleV2);
  assert.deepEqual(f.client.getState().chatEntries, [
    {id: good.messageId, sender: 'COACH', message: 'Ordinary reply', timestamp: Date.parse(createdAt), locale: 'pl'},
    {id: editor.messageId, sender: 'COACH', message: 'Editor reply', timestamp: Date.parse(createdAt), locale: 'pl'},
  ]);
  f.receive(9, 'CHAT_REPLY', {...reply, text: 'Gap'});
  assert.equal(f.client.getState().chatEntries.length, 2);
  assert.equal(f.client.getState().isOffline, true);
  assert.equal(f.ws.readyState, 3);
});

test('new V2 snapshot without its bootstrap fails closed without replacing the conversation', async t => {
  const f = await fixture(t);
  f.receive(6, 'CHAT_REPLY', reply);
  const {languageBootstrap, ...missing} = f.b;
  assert.ok(validateV2WireShape('Project', missing.project));
  assert.ok(!validateV2WireShape('SessionBundle', missing));
  const invalid = f.frame(7, 'SESSION_SNAPSHOT', missing as unknown as SessionBundleV2);
  f.ws.onmessage!({data: JSON.stringify(invalid)} as MessageEvent);
  assert.equal(f.client.getState().writeOwner, 'SYNCING');
  assert.equal(f.ws.readyState, 3);
  assert.match(f.client.getState().connectionError ?? '', /SESSION_SNAPSHOT V2/);
  assert.deepEqual(f.client.getState().chatEntries.map(e => e.message), [reply.text]);
});

test('old-locale and in-transition coach output consume sequence without blocking Veto ACK', async t => {
  const f = await fixture(t);
  f.receive(6, 'CONTROL_STATE', {writeOwner: 'COACH', controlEpoch: 1, coachMode: 'INTERVENING',
    cooldownAfterVeto: false, interventionId: 'previous-intervention', purpose: 'demo'});
  f.receive(7, 'CHAT_REPLY', {...reply, locale: 'en', text: 'Wrong locale'});
  const switching = f.client.setLocale('en');
  f.receive(8, 'CHAT_REPLY', {...reply, locale: 'en', text: 'Not yet synchronized'});
  assert.deepEqual(f.client.getState().chatEntries, []);
  f.client.triggerVeto();
  const veto = f.sent.find(e => e.type === 'VETO_ESCAPE');
  assert.ok(veto);
  assert.equal(veto.payload.lastAppliedSeq, 8);
  const ack: ServerPayloads['ACK'] = {replyTo: veto.messageId, status: 'OK', workspaceVersion: 1, documentVersion: null, controlEpoch: 2, error: null};
  const wrongAck = f.frame(9, 'ACK', ack, {sessionId: 'previous-session'});
  assert.throws(() => f.client.receive(wrongAck), /Niepoprawna koperta/);
  assert.equal(f.client.getState().controlEpoch, 1);
  const ownAck = f.frame(9, 'ACK', ack);
  assert.ok(validateV2WireShape('ServerMessage', ownAck));
  f.client.receive(ownAck);
  f.receive(9, 'ACK', {...ack, controlEpoch: 99});
  assert.equal(f.client.getState().controlEpoch, 2);
  assert.equal(f.client.getState().writeOwner, 'STUDENT');
  f.finishLocale();
  assert.equal(await switching, true);
  f.receive(10, 'CHAT_REPLY', {...reply, locale: 'en', text: 'In the confirmed locale'});
  assert.deepEqual(f.client.getState().chatEntries.map(e => e.message), ['In the confirmed locale']);
  assert.equal(f.ws.readyState, 1);
});

test('coach presentation shares the anchor fence but an editor bubble never appends another reply', async t => {
  const f = await fixture(t);
  const pointer: ServerPayloads['COACH_POINTER'] = {id: 'p', path: 'main.txt', documentVersion: 1, range, clear: false};
  const hint: ServerPayloads['COACH_HINT_BUBBLE'] = {id: 'h', text: 'ordinary hint', path: 'main.txt', documentVersion: 1,
    range, severity: 'NEUTRAL', evidenceIds: [], createdAt};
  f.receive(6, 'COACH_POINTER', pointer);
  assert.equal(f.client.getState().activePointer?.path, 'main.txt');
  f.receive(7, 'COACH_HINT_BUBBLE', hint);
  f.receive(8, 'COACH_HINT_BUBBLE', {...hint, id: 'stale', documentVersion: 2});
  assert.equal(f.client.getState().activeHintBubble?.id, 'h');
  f.receive(9, 'COACH_HINT_BUBBLE', {...hint, id: 'editor', source: 'EDITOR_REQUEST'});
  assert.equal(f.client.getState().activeHintBubble?.id, 'editor');
  const proposal: ServerPayloads['ACTION_PROPOSAL'] = {proposalId: 'prop', kind: 'GENERATE_TESTS', questionText: 'Generate tests?',
    yesLabel: 'Yes', noLabel: 'No', basedOnWorkspaceVersion: 1, expiresAt: createdAt, paths: [], snapshotId: null, resetTimer: false};
  f.receive(10, 'ACTION_PROPOSAL', proposal);
  assert.equal(f.client.getState().activeProposal?.id, 'prop');
  f.client.saveFileContent('main.txt', 'local draft');
  f.receive(11, 'COACH_HINT_BUBBLE', {...hint, id: 'against-draft'});
  f.receive(12, 'COACH_POINTER', pointer);
  assert.notEqual(f.client.getState().activeHintBubble?.id, 'against-draft');
  assert.equal(f.client.getState().activePointer, null);
  assert.deepEqual(f.client.getState().chatEntries.map(e => e.id), ['h', 'prop']);
});


test('a stale editor hint still attaches to the active file and never duplicates chat', async t => {
  const f = await fixture(t);
  const text = 'Use the current index. '.repeat(22).trim();
  f.client.saveFileContent('main.txt', 'local draft');
  f.receive(6, 'CHAT_REPLY', {...reply, text, source:'EDITOR_REQUEST', replyTo:null});
  f.receive(7, 'COACH_HINT_BUBBLE', {id:'old-anchor', text:text.slice(0,400), path:'main.txt', documentVersion:99,
    range, severity:'NEUTRAL', evidenceIds:[], source:'EDITOR_REQUEST', fullReplyInChat:true});
  assert.equal(f.client.getState().activeHintBubble?.id,'old-anchor');
  assert.match(f.client.getState().activeHintBubble!.text,/Pełna odpowiedź w czacie/);
  assert.deepEqual(f.client.getState().chatEntries.map(entry=>entry.message),[text]);
});

test('a local test cue uses the workspace version acknowledged after the session snapshot and never fills chat', async t => {
  const f = await fixture(t);
  const snapshot: SessionBundleV2 = structuredClone(f.b);
  snapshot.project.settings.aiConsent = true;
  Object.assign(snapshot.session, {aiStatus:'READY', lifecycle:'RUNNING', coachMode:'ACTIVE_WATCHING'});
  snapshot.session.timer.status = 'RUNNING';
  f.receive(6, 'SESSION_SNAPSHOT', snapshot);
  await setImmediate();
  f.receive(7, 'ACK', { replyTo:'saved', status:'OK', workspaceVersion:2, documentVersion:2, controlEpoch:0, error:null });
  const failed = { ...run(), status:'FAILED', workspaceVersionAtStart:2, testOutcome:'FAILED', finishedAt:createdAt,
    outputTail:'[ERROR]   ParserTest.remove:3 expected: <42> but was: <0>', exitCode:1, testCount:3 } as const;
  f.receive(8, 'RUN_STATE', failed);
  assert.equal(f.client.getState().workspaceVersion, 2);
  assert.match(f.client.getState().activeHintBubble?.text ?? '', /remove.*42.*0/);
  f.client.dismissHintBubble();
  f.receive(9, 'RUN_STATE', { ...failed, runId:'repeat' });
  assert.equal(f.client.getState().activeHintBubble, null);
  f.receive(10, 'RUN_STATE', { ...failed, status:'SUCCEEDED', runId:'passed', testOutcome:'PASSED', exitCode:0 });
  f.receive(11, 'RUN_STATE', { ...failed, runId:'again' });
  assert.ok(f.client.getState().activeHintBubble);
  f.client.saveFileContent('main.txt', 'new draft');
  assert.equal(f.client.getState().activeHintBubble, null);
  f.receive(12, 'RUN_STATE', { ...failed, runId:'unsaved', outputTail:'' });
  assert.equal(f.client.getState().activeHintBubble, null);
  assert.deepEqual(f.client.getState().chatEntries, []);
});

test('V2 snapshots and updates accept incomplete telemetry and sanitized failure diagnostics', async t => {
  const f = await fixture(t);
  const total = {totalTokens:20, inputTokens:16, outputTokens:4, cachedInputTokens:null, reasoningTokens:2,
    calls:1, pending:0, unmeasured:0, missingCacheCalls:1, missingCreditCalls:1, estimatedCredits:0,
    observedSubtotal:{inputTokens:16,cachedInputTokens:0,outputTokens:4,reasoningTokens:2}};
  const tokenUsage={measurementId:randomUUID(),startedAt:createdAt,revision:1,storageError:false,session:total,project:total,recent:[]};
  const coachFailure={code:'COACH_CODEX_MODEL_UNAVAILABLE',exitCode:1} as const;
  const snapshot={...f.b, session:{...f.b.session, aiStatus:'FAILED' as const, coachFailure}, tokenUsage};
  assert.ok(validateV2WireShape('SessionBundle',snapshot));
  assert.ok(!validateV2WireShape('SessionBundle',{...snapshot,session:{...snapshot.session,coachFailure:{...coachFailure,raw:'private'}}}));
  f.receive(6,'SESSION_SNAPSHOT',snapshot);
  await setImmediate();
  f.receive(7,'TOKEN_USAGE_UPDATED',{...tokenUsage,revision:2});
  assert.deepEqual(f.client.getState().coachFailure,coachFailure);
  assert.equal(f.client.getState().tokenUsage?.revision,2);
  assert.equal(f.client.getState().tokenUsageAtOpen?.session.totalTokens,20);
  const session = { ...total, totalTokens:40, inputTokens:36, calls:2 };
  const newer = { ...tokenUsage, revision:3, session, project:session };
  f.receive(8, 'TOKEN_USAGE_UPDATED', newer);
  f.receive(9, 'SESSION_SNAPSHOT', { ...snapshot, tokenUsage:newer });
  await setImmediate();
  assert.equal(f.client.getState().tokenUsageAtOpen?.session.totalTokens,20,'resync preserves the first reading');
  f.receive(10, 'SESSION_SNAPSHOT', { ...snapshot, tokenUsage:{ ...newer, measurementId:randomUUID() } });
  await setImmediate();
  assert.equal(f.client.getState().tokenUsageAtOpen?.session.totalTokens,40,'a different session takes a new baseline');
  assert.equal(f.client.getState().isOffline,false);
  assert.equal(f.ws.readyState,1);
});

test('a recovered coach clears its prior diagnostic without clearing other errors', async t => {
  const f = await fixture(t);
  const failed = {...f.b.session, aiStatus:'FAILED' as const, aiStatusReason:'PROVIDER_FAILURE' as const,
    coachFailure:{code:'COACH_CODEX_AUTH_REQUIRED' as const}};
  const error = (code:string,message:string) => ({code,message,retryable:false,requestId:null,currentVersion:null});
  f.receive(6,'SESSION_STATE',failed);
  f.receive(7,'ERROR',error('COACH_CODEX_AUTH_REQUIRED','Codex authentication failed.'));
  assert.match(f.client.getState().connectionError ?? '',/COACH_CODEX_AUTH_REQUIRED/);
  f.receive(8,'SESSION_STATE',{...f.b.session,aiStatus:'THINKING'});
  f.receive(9,'SESSION_STATE',{...f.b.session,aiStatus:'READY'});
  assert.equal(f.client.getState().connectionError,null);
  assert.equal(f.client.getState().coachFailure,undefined);

  f.receive(10,'SESSION_STATE',failed);
  f.receive(11,'ERROR',error('RUN_NOT_READY','Run configuration is unavailable.'));
  f.receive(12,'SESSION_STATE',{...f.b.session,aiStatus:'READY'});
  assert.match(f.client.getState().connectionError ?? '',/RUN_NOT_READY/);
  assert.equal(f.client.getState().isOffline,false);
});

async function unfocusedResult(t: TestContext, presence: 'BLURRED' | 'HIDDEN') {
  const f = await fixture(t);
  const snapshot = structuredClone(f.b);
  snapshot.project.settings.aiConsent = true;
  Object.assign(snapshot.session, { aiStatus:'READY', lifecycle:'RUNNING', coachMode:'ACTIVE_WATCHING', presence });
  snapshot.session.timer.status = 'RUNNING';
  f.receive(6, 'SESSION_SNAPSHOT', snapshot);
  await setImmediate();
  const failed = { ...run(), status:'FAILED', workspaceVersionAtStart:snapshot.session.workspaceVersion,
    testOutcome:'FAILED', finishedAt:createdAt, exitCode:1, testCount:3,
    outputTail:'[ERROR]   ParserTest.remove:3 expected: <42> but was: <0>' } as const;
  f.receive(7, 'RUN_STATE', failed);
  assert.equal(f.client.getState().activeHintBubble, null);
  const focused = { ...snapshot.session, presence:'FOCUSED' as const };
  return { ...f, failed, focused, snapshot };
}

test('returning to the editor shows the latest local failure once without a coach request', async t => {
  const f = await unfocusedResult(t, 'BLURRED');
  f.receive(8, 'SESSION_STATE', f.focused);
  assert.match(f.client.getState().activeHintBubble?.text ?? '', /remove.*42.*0/);
  f.client.dismissHintBubble();
  f.receive(9, 'SESSION_STATE', f.snapshot.session);
  f.receive(10, 'SESSION_STATE', f.focused);
  assert.equal(f.client.getState().activeHintBubble, null);
  assert.deepEqual(f.client.getState().chatEntries, []);
  assert.ok(!f.sent.some(frame => frame.type === 'CHAT_MESSAGE'));
});

test('a later test, edit, mute or reconnection retires any deferred local hint', async t => {
  const f = await unfocusedResult(t, 'HIDDEN');
  f.receive(8, 'RUN_STATE', { ...f.failed, status:'SUCCEEDED', runId:'passed', testOutcome:'PASSED', exitCode:0 });
  f.receive(9, 'SESSION_STATE', f.focused);
  assert.equal(f.client.getState().activeHintBubble, null);
  f.receive(10, 'SESSION_STATE', f.snapshot.session);
  f.receive(11, 'RUN_STATE', { ...f.failed, runId:'before-mute' });
  f.receive(12, 'SESSION_STATE', { ...f.snapshot.session, coachMode:'MUTED_MANUAL' });
  f.receive(13, 'SESSION_STATE', f.focused);
  assert.equal(f.client.getState().activeHintBubble, null);
  f.receive(14, 'SESSION_STATE', f.snapshot.session);
  f.receive(15, 'RUN_STATE', { ...f.failed, runId:'before-reconnect' });
  f.receive(16, 'SESSION_SNAPSHOT', f.snapshot);
  await setImmediate();
  f.receive(17, 'SESSION_STATE', f.focused);
  assert.equal(f.client.getState().activeHintBubble, null);
  f.receive(18, 'SESSION_STATE', f.snapshot.session);
  f.receive(19, 'RUN_STATE', { ...f.failed, runId:'before-edit' });
  f.receive(20, 'SESSION_STATE', { ...f.focused, workspaceVersion:f.focused.workspaceVersion + 1 });
  assert.equal(f.client.getState().activeHintBubble, null);
});

test('a live failure waits for the current chat response and uses no extra coach turn', async t => {
  const f = await unfocusedResult(t,'BLURRED');
  const thinking = {...f.focused,aiStatus:'THINKING' as const};
  f.receive(8,'SESSION_STATE',thinking);
  f.receive(9,'RUN_STATE',{...f.failed,runId:'during-chat'});
  assert.equal(f.client.getState().activeHintBubble,null);
  f.receive(10,'SESSION_STATE',{...thinking,presence:'BLURRED'});
  f.receive(11,'SESSION_STATE',{...f.snapshot.session,aiStatus:'READY'});
  assert.equal(f.client.getState().activeHintBubble,null);
  f.receive(12,'SESSION_STATE',f.focused);
  assert.equal(f.client.getState().activeHintBubble?.id,'test-during-chat');
  assert.match(f.client.getState().activeHintBubble?.text ?? '',/remove.*42.*0/);
  assert.ok(!f.sent.some(frame=>frame.type==='CHAT_MESSAGE'));
});
test('a queued local failure never covers the answer to an editor question', async t => {
  const f = await unfocusedResult(t,'HIDDEN');
  f.receive(8,'SESSION_STATE',{...f.focused,aiStatus:'THINKING'});
  f.receive(9,'RUN_STATE',{...f.failed,runId:'during-editor'});
  f.receive(10,'COACH_HINT_BUBBLE',{id:'direct-reply',text:'My answer',source:'EDITOR_REQUEST',
    path:'main.txt',range,evidenceIds:[],documentVersion:1,severity:'NEUTRAL',createdAt});
  f.receive(11,'SESSION_STATE',f.focused);
  assert.equal(f.client.getState().activeHintBubble?.id,'direct-reply');
  f.client.dismissHintBubble();
  f.receive(12,'SESSION_STATE',f.focused);
  assert.equal(f.client.getState().activeHintBubble,null);
});

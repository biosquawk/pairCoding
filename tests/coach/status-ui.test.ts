import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HeaderBar } from '../../src/components/HeaderBar';
import { coachFailureDetails, coachStatusDetails, type CoachStatusContext } from '../../src/components/CoachStatusBadge';
import { ProjectSettingsModal } from '../../src/components/ProjectSettingsModal';
import { setUiLocale } from '../../src/i18n';
import { testFailureHint } from '../../src/services/testFailureHint';
import type { RunV2 } from '../../src/shared/runtime-v2';
import type { Document, Session } from '../../src/shared/protocol';

test('local failure hint connects the current JUnit assertion to the open file without repeating raw output', () => {
  const file = {path:'src/test/java/example/ListTest.java', version:7, content:'class ListTest {\n  // test\n}'} as Document;
  const run = { runId:'run', finishedAt:'now', mode:'RUN_TESTS', testOutcome:'FAILED', status:'FAILED',
    workspaceChangedDuringRun:false, workspaceVersionAtStart:10,
    outputTail:'private output\n[ERROR]   example.ListTest.remove:2 expected: <[-1, -2]> but was: <[-1, -3]>\n' } as RunV2;
  const session = {sessionId:'s', workspaceVersion:10, coachMode:'ACTIVE_WATCHING', aiStatus:'READY',
    writeOwner:'STUDENT', presence:'FOCUSED', lifecycle:'RUNNING', timer:{manualPaused:false}} as Session;
  const hint = testFailureHint(run,session,file,'pl')!;
  assert.equal(hint.line,2);
  assert.equal(hint.documentVersion,7);
  assert.ok(testFailureHint(run,{...session,timer:{...session.timer,manualPaused:true,status:'PAUSED'}},file,'pl'));
  assert.ok(testFailureHint(run,{...session,lifecycle:'READY',timer:{...session.timer,status:'STOPPED'}},file,'pl'));
  assert.match(hint.text,/remove.*\[-1, -2\].*\[-1, -3\]/);
  assert.doesNotMatch(hint.text,/private/);
  assert.equal(testFailureHint(run,session,{...file,path:'src/Main.java'},'en')?.line,1);
  for (const locale of ['en','pl']) {
    const generic = testFailureHint({...run,outputTail:'[ERROR]   ListTest.remove:2 expected: <private> but was: <secret>'},session,file,locale);
    assert.ok(generic);
    assert.doesNotMatch(generic.text,/private|secret/);
  }
  for (const change of [{testOutcome:'PASSED'}, {finishedAt:null}, {mode:'RUN_MAIN'}, {status:'CANCELLED'},
      {workspaceChangedDuringRun:true},{workspaceVersionAtStart:9}] as Partial<RunV2>[])
    assert.equal(testFailureHint({...run,...change},session,file,'pl'),null);
  for (const change of [{coachMode:'MUTED_MANUAL'}, {aiStatus:'THINKING'}, {presence:'BLURRED'}, {lifecycle:'FINISHED'},
      {writeOwner:'COACH'}, {presence:'HIDDEN'}, {coachMode:'COOLDOWN_AFTER_VETO'}, {aiStatus:'OFF'}] as Partial<Session>[])
    assert.equal(testFailureHint(run,{...session,...change},file,'pl'),null);
});

test('local JUnit feedback prioritizes a usable line in the open class and its nested tests', () => {
  const file = {path:'src/test/java/example/ListTest.java', version:7, content:'class ListTest {\n  // test\n}'} as Document;
  const session = {workspaceVersion:10, coachMode:'ACTIVE_WATCHING', aiStatus:'READY',
    writeOwner:'STUDENT', presence:'FOCUSED', lifecycle:'READY'} as Session;
  const run = { runId:'run', finishedAt:'now', mode:'RUN_TESTS', testOutcome:'FAILED', status:'FAILED',
    workspaceChangedDuringRun:false, workspaceVersionAtStart:10,
    outputTail:'[ERROR]   other.ListTest.missing:2 expected: <9> but was: <0>\n' +
      '[ERROR]   example.ListTest.oldLine:123 expected: <7> but was: <15>\n' +
      '[ERROR]   example.ListTest$Cases.remove:2 expected: <[-1, -2]> but was: <[-1, -3]>\n' } as RunV2;
  for (const locale of ['pl','en']) {
    const hint = testFailureHint(run,session,file,locale)!;
    assert.equal(hint.line,2);
    assert.match(hint.text,/remove/);
    assert.match(hint.text,locale==='pl' ? /indeksie 1\b/ : /index 1\b/);
    assert.doesNotMatch(hint.text,/missing|oldLine/);
  }
  const single={...run,outputTail:'[ERROR] ListTest.empty:3 expected: <[]> but was: <[5]>'};
  const empty=testFailureHint(single,session,file,'en')!;
  assert.equal(empty.line,3);
  assert.match(empty.text,/length/);
  assert.doesNotMatch(empty.text,/index 0\b/);
  const other=testFailureHint(run,session,{...file,path:'src/Main.java'},'en')!;
  assert.equal(other.line,1);
  assert.match(other.text,/missing/);
});

test('local compiler guidance follows the active Java file without displaying paths or source text', () => {
  const file = {path:'src/demo/Example.java', version:7, content:'class Example {\n  int x\n}'} as Document;
  const session = {workspaceVersion:10, coachMode:'ACTIVE_WATCHING', aiStatus:'READY',
    writeOwner:'STUDENT', presence:'FOCUSED', lifecycle:'READY'} as Session;
  const diagnostic = (row:number, message:string) => '[ERROR] /workspace/private/' + file.path + ':[' + row + ',8] ' + message;
  const run = { runId:'run', finishedAt:'now', mode:'RUN_TESTS', testOutcome:'UNKNOWN', status:'FAILED',
    workspaceChangedDuringRun:false, workspaceVersionAtStart:10,
    outputTail:'[ERROR] /workspace/other/Example.java:[1,1] cannot find symbol\r\n' + diagnostic(2, "';' expected") } as RunV2;
  const hint = testFailureHint(run, session, file, 'pl')!;
  assert.equal(hint.line,2);
  assert.equal(hint.documentVersion,7);
  assert.match(hint.text,/wiersz 2.*średnika/);
  assert.doesNotMatch(hint.text,/workspace|private|Example/);
  for (const [message, advice] of [
    ['cannot find symbol', /scope/], ['missing return statement', /return/], ['incompatible types', /type/],
    ['reached end of file while parsing', /braces/], ['private compiler output', /preceding/],
  ] as const) {
    const main = {...run, mode:'RUN_MAIN', testOutcome:'NOT_APPLICABLE', outputTail:diagnostic(2, message)} as RunV2;
    const result = testFailureHint(main, session, file, 'en')!;
    assert.match(result.text,advice);
    assert.doesNotMatch(result.text,/private/);
  }
  for (const outputTail of [diagnostic(0,'wrong'), diagnostic(4,'wrong'), 'plain output',
    '[ERROR] /workspace/fakesrc/demo/Example.java:[2,8] cannot find symbol']) {
    assert.equal(testFailureHint({...run,outputTail}, session, file, 'pl'),null);
  }
  assert.equal(testFailureHint({...run,workspaceChangedDuringRun:true}, session, file, 'pl'),null);
  assert.equal(testFailureHint(run,{...session,coachMode:'MUTED_MANUAL'},file,'pl'),null);
});

import { TokenUsageMeter } from '../../src/components/TokenUsageMeter';
import { estimateTokenCredits, type TokenUsageCall, type TokenUsageTotals } from '../../src/shared/token-usage';
const context: CoachStatusContext = { consent: true, offline: false, exerciseOpen: true, presence: 'FOCUSED' };
const header = { writeOwner: 'STUDENT', coachMode: 'UNAVAILABLE', aiStatus: 'OFF', sessionStatus: 'RUNNING', elapsedMs: 0,
  limitMs: 0, pauseOnHidden: true, taskMode: 'IMPLEMENTATION', capabilities: {}, executionStatus: 'IDLE',
  isDevSimulatorOpen: false } as ComponentProps<typeof HeaderBar>;

test('a running test disables both launch buttons but manual mute and stop remain independent actions', () => {
  const markup = renderToStaticMarkup(createElement(HeaderBar, { ...header, coachStatusContext:context,
    aiStatus:'READY', coachMode:'MUTED_MANUAL', executionStatus:'RUNNING', onUnmuteCoach:()=>{},
    capabilities:{...header.capabilities, canRunMain:true, canRunTests:true} }));
  const buttons = markup.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
  for (const label of ['Uruchom testy', 'Uruchom program główny']) {
    assert.match(buttons.find(button=>button.includes(label)) ?? '', /disabled=""/);
  }
  for (const label of ['Włącz trenera', 'Zatrzymaj']) {
    const action = buttons.find(button=>button.includes(label));
    assert.ok(action);
    assert.doesNotMatch(action,/disabled=/);
  }
});

test('both status badges are keyboard-focusable and expose consent instructions plus an explicit settings action in PL and EN', () => {
  try {
    for (const locale of ['pl','en'] as const) {
      setUiLocale(locale);
      const expected = locale === 'pl' ? /Projekt nie ma zgody na AI.*Zapisz Ustawienia/ : /AI consent is off.*Save settings/;
      const markup = renderToStaticMarkup(createElement(HeaderBar, { ...header, theme:'vampire',
        coachStatusContext:{...context,consent:false}, onOpenCoachSettings:()=>{},onSelectVampire:()=>{} }));
      const ids = [...markup.matchAll(/tabindex="0" aria-describedby="([^"]+)"/g)].map(m=>m[1]);
      assert.equal(ids.length,2);
      assert.notEqual(ids[0],ids[1]);
      for (const id of ids) {
        const detail = markup.split(`id="${id}" role="tooltip" hidden=""`)[1]?.split('</span>')[0] ?? '';
        assert.match(detail,expected);
      }
      assert.match(markup,locale==='pl' ? /<button[^>]*>Ustawienia AI<\/button>/ : /<button[^>]*>AI settings<\/button>/);
      assert.match(markup, /aria-pressed="true"/);
      const modal = renderToStaticMarkup(createElement(ProjectSettingsModal, {isOpen:true,
        settings:{aiConsent:false,taskMode:'IMPLEMENTATION',taskFilePath:'challenge.md',reviewNotesPath:'review.md',runProfiles:[]},
        onClose:()=>{},onSave:()=>{}}));
      assert.match(modal, /<input[^>]*id="ai-consent"[^>]*type="checkbox"[^>]*aria-describedby="ai-consent-details"/);
      assert.doesNotMatch(modal, /<input[^>]*id="ai-consent"[^>]* checked/);
      assert.match(modal, locale==='pl' ? /Odznacz i zapisz, aby cofnąć zgodę/ : /Uncheck and save to withdraw consent/);
      assert.match(modal, /type="submit"/);
    }
  } finally { setUiLocale('pl'); }
});

test('safe status copy distinguishes provider setup/failure and actual coach blockers', () => {
  const details = (ai: Parameters<typeof coachStatusDetails>[1], patch: Partial<CoachStatusContext>={},
    mode: Parameters<typeof coachStatusDetails>[2]='UNAVAILABLE', timer: Parameters<typeof coachStatusDetails>[3]='RUNNING') =>
    coachStatusDetails({...context,...patch},ai,mode,timer);
  setUiLocale('en');
  try {
    assert.match(details('OFF').engine,/No AI provider is configured/);
    assert.match(details('THINKING').engine,/keep typing or change focus/);
    assert.match(details('FAILED',{reason:'PROVIDER_UNAVAILABLE'}).engine,/executable is unavailable/);
    assert.match(details('FAILED',{reason:'PROVIDER_FAILURE'}).coach,/check sign-in/);
    assert.match(details('READY',{offline:true}).engine,/Reconnect/);
    assert.match(details('READY',{offline:true,leaseConflict:true}).coach,/Another tab owns the session lease/);
    assert.match(details('READY',{presence:'BLURRED'},'ACTIVE_WATCHING').coach,/watching/);
    assert.match(details('READY',{},'MUTED_MANUAL','PAUSED').coach,/Choose Unmute coach/);
    assert.match(details('READY',{},'MUTED_MANUAL').coach,/manually muted/);
    assert.match(details('READY',{},'COOLDOWN_AFTER_VETO').coach,/respecting a veto/);
    assert.match(details('READY',{lifecycle:'FINISHED'},'UNAVAILABLE','STOPPED').coach,/ended/);
    assert.match(details('READY',{},'UNAVAILABLE','STOPPED').coach,/answer explicit chat and editor requests/);
    setUiLocale('pl');
    assert.match(details('THINKING').engine,/Możesz dalej pisać i przełączyć fokus/);
  } finally { setUiLocale('pl'); }
});


test('coach failure badge shows the safe code, status and credential guidance', () => {
  const markup = renderToStaticMarkup(createElement(HeaderBar, { ...header, aiStatus:'FAILED',
    coachStatusContext:{...context,reason:'PROVIDER_FAILURE',diagnostic:{code:'COACH_CONNECTOR_AUTH_REQUIRED',exitCode:9}} }));
  assert.match(markup,/COACH_CONNECTOR_AUTH_REQUIRED/);
  assert.match(markup,/Kod wyjścia 9/);
  assert.match(markup,/Sprawdź poświadczenia wybranego połączenia/);
});

test('session blockers take precedence over a previously failed provider turn', () => {
  const failed = { ...context, reason: 'ANALYSIS_TIMEOUT' as const };
  const storedError = { ...failed, offline: true, leaseConflict: true, exerciseOpen: false, consent: false };
  assert.match(coachStatusDetails(storedError, 'FAILED', 'UNAVAILABLE', 'STOPPED').coach, /Inna karta/);
  const closed = coachStatusDetails({ ...failed, exerciseOpen: false, consent: false }, 'FAILED', 'UNAVAILABLE', 'STOPPED');
  assert.equal(closed.off, true);
  assert.match(closed.engine, /Nie otwarto ćwiczenia/);
  assert.equal(closed.coach, closed.engine);
  const available = coachStatusDetails(failed, 'FAILED', 'UNAVAILABLE', 'STOPPED');
  assert.equal(available.off, false);
  assert.match(available.engine, /przekroczyła limit czasu/);
  assert.equal(available.coach, available.engine);
});

test('a finished session keeps its elapsed time and exposes no timer actions or ready coach', () => {
  const finished = {...context,lifecycle:'FINISHED' as const};
  for (const ai of ['READY','OFF'] as const) {
    const details = coachStatusDetails(finished,ai,'UNAVAILABLE','STOPPED');
    assert.equal(details.off,true);
    assert.match(details.engine,/Sesja została zakończona/);
    assert.equal(details.coach,details.engine);
  }
  const markup = renderToStaticMarkup(createElement(HeaderBar,{...header,aiStatus:'READY',sessionStatus:'STOPPED',
    elapsedMs:73000,coachStatusContext:finished}));
  assert.match(markup,/01:13/);
  assert.match(markup,/AI: [^<]*\(OFF\)/);
  assert.doesNotMatch(markup,/AI: [^<]*\(READY\)/);
  assert.doesNotMatch(markup,/title="(?:Start sesji|Wznów czas|Pauza czasu)"|Pauzuj przy ukryciu/);
  const next = renderToStaticMarkup(createElement(HeaderBar,{...header,sessionStatus:'STOPPED',
    coachStatusContext:{...context,lifecycle:'READY'}}));
  assert.match(next,/title="Start sesji"/);
  assert.match(next,/Pauzuj przy ukryciu/);
});

test('provider diagnostics choose safe recovery copy in the requested language', () => {
  assert.match(coachFailureDetails(undefined, { code: 'COACH_CONNECTOR_MODEL_UNAVAILABLE' }, 'en'), /paircoach\.config\.json/);
  assert.match(coachFailureDetails(undefined, { code: 'COACH_CONNECTOR_START_FAILED', exitCode: 0 }, 'en'),
    /COACH_CONNECTOR_START_FAILED · Exit status 0\n.*configuration and availability of the selected connection/);
  assert.match(coachFailureDetails(undefined, { code: 'COACH_CONNECTOR_CLEANUP_FAILED' }, 'en'),
    /COACH_CONNECTOR_CLEANUP_FAILED\n.*state files and available disk space/);
  assert.match(coachFailureDetails('CONTEXT_UNAVAILABLE', { code: 'COACH_CONTEXT_UNAVAILABLE' }, 'pl'), /bieżącego kontekstu/);
});

test('opening an archive distinguishes new usage from previous calls and cache, even when the opening sample is large', () => {
  const session = { totalTokens:1400,inputTokens:1300,cachedInputTokens:500,outputTokens:100,calls:98,pending:0,unmeasured:0 };
  const usage = {measurementId:'session',revision:2,startedAt:'2026-12-01T10:00:00Z',storageError:false,session,project:session,recent:[]};
  const initial = {...session,totalTokens:1200,inputTokens:1150,cachedInputTokens:400,outputTokens:50,calls:97};
  const render = (before: TokenUsageTotals, measurementId='session') => renderToStaticMarkup(createElement(TokenUsageMeter, {
    locale:'en',exerciseOpen:true,offline:false,usage,atOpen:{measurementId, session:before,storageError:false} }));
  assert.match(render(initial),/Since opening · 100 fresh \+ output · 100 cached/);
  assert.match(render(session),/Since opening · 0 fresh \+ output · 0 cached/);
  assert.doesNotMatch(render(initial,'other'),/Since opening/);
  assert.doesNotMatch(render({...session,calls:99}),/Since opening/);
  const historical = {...session,unmeasured:1,missingCacheCalls:1,cachedInputTokens:null,
    observedSubtotal:{inputTokens:1300,cachedInputTokens:500,outputTokens:100,reasoningTokens:0},freshInputTokens:800};
  const restored = renderToStaticMarkup(createElement(TokenUsageMeter, {
    locale:'en',exerciseOpen:true,offline:false,usage:{...usage,session:historical},atOpen:{...usage,session:historical} }));
  assert.match(restored,/Since opening · 0 fresh \+ output · 0 cached/);
  assert.match(restored,/≥ 900 fresh \+ output/);
  assert.match(restored.split('</button>')[0],/1 unmeasured in session/);
});

test('opening credit estimate excludes archived usage and explains delayed measurements after reload', () => {
  const baseline = {totalTokens:9000,inputTokens:8900,cachedInputTokens:3000,outputTokens:100,calls:8,
    pending:1,unmeasured:0,missingCreditCalls:1,estimatedCredits:12.5};
  const atOpen = {measurementId:'session',session:baseline,storageError:false};
  const settled = {...baseline,totalTokens:9600,inputTokens:9400,cachedInputTokens:3100,outputTokens:200,
    pending:0,missingCreditCalls:0,estimatedCredits:12.5123};
  const render = (session: TokenUsageTotals, first:TokenUsageTotals=baseline) => renderToStaticMarkup(createElement(TokenUsageMeter, {
    locale:'en',exerciseOpen:true,offline:false,atOpen:{...atOpen,session:first},
    usage:{...atOpen,revision:4,startedAt:'2026-12-01T10:00:00Z',session,project:session,recent:[]}
  })).split('This session')[0];
  assert.match(render(settled),/Since opening · 500 fresh \+ output · 100 cached/);
  assert.match(render(settled),/0 new calls/);
  assert.match(render(settled),/Estimated credits 0\.0123/);
  assert.match(render(settled),/already in progress/);
  assert.doesNotMatch(render(settled,settled),/already in progress/);
  assert.match(render({...settled,calls:9,missingCreditCalls:1},settled),/Estimated credits ≥ 0/);
  assert.match(render({...settled,calls:9,missingCreditCalls:1},baseline),/Estimated credits ≥ 0\.0123/);
  assert.match(render({...settled,calls:9,missingCacheCalls:1,freshInputTokens:6300},settled),/Since opening · ≥ 0 fresh/);
  assert.match(render({...settled,calls:9,pending:1},settled),/Estimated credits ≥ 0/);
  assert.match(render({...settled,calls:9,unmeasured:1},settled),/Since opening · ≥ 0 fresh/);
  assert.doesNotMatch(render({...settled,estimatedCredits:undefined}),/Estimated credits/);
  assert.doesNotMatch(render({...settled,estimatedCredits:1}),/Estimated credits/);
});

test('the meter preserves partial subtotals and labels recent reasoning and credits', () => {
  const counts = {totalTokens:1500,inputTokens:1000,cachedInputTokens:200,outputTokens:500,reasoningTokens:40};
  const call:TokenUsageCall = {callId:'partial-call',reason:'CHAT',provider:'CODEX',model:'gpt-6-luna',
    startedAt:'2026-12-01T10:00:00Z',status:'MEASURED',counts};
  const aggregate:TokenUsageTotals = {...counts,calls:2,pending:1,unmeasured:0,cachedInputTokens:null,missingCacheCalls:1,
    observedSubtotal:counts,freshInputTokens:800,estimatedCredits:estimateTokenCredits(call)};
  const html = renderToStaticMarkup(createElement(TokenUsageMeter,{locale:'en',exerciseOpen:true,offline:false,
    usage:{measurementId:'measurement',revision:2,startedAt:call.startedAt,storageError:false,session:aggregate,project:aggregate,recent:[call]}}));
  assert.match(html,/≥ 1,300 fresh \+ output · ≥ 200 cached/);
  assert.match(html,/fresh input ≥ 800.*including reasoning 40/);
  assert.match(html,/fresh input 800.*including reasoning 40/);
  const recent = html.split('Recent project calls')[1];
  assert.match(recent,/1,300 fresh \+ output · 200 cached/);
  assert.match(recent,/Total 1,500/);
  assert.equal((html.match(/Estimated credits/g)??[]).length,3);
  assert.doesNotMatch(html,/uncached/);
});

test('one historical receipt without cache counts never advertises its full input as fresh usage', () => {
  const counts = {totalTokens:1500,inputTokens:1000,cachedInputTokens:null,outputTokens:500};
  const call: TokenUsageCall = {callId:'partial-call',reason:'EDITOR',provider:'CODEX',model:'gpt-6-luna',
    startedAt:'2026-12-01T10:00:00Z',status:'MEASURED',counts};
  const aggregate = {...counts,calls:1,pending:0,unmeasured:0,missingCacheCalls:1};
  const html = renderToStaticMarkup(createElement(TokenUsageMeter,{locale:'pl',exerciseOpen:true,offline:false,
    usage:{measurementId:'measurement',revision:2,startedAt:call.startedAt,storageError:false,
      session:aggregate,project:aggregate,recent:[call]}}));
  const recent = html.split('Ostatnie wywołania w projekcie')[1];
  assert.match(recent,/≥ 500 świeże \+ wyjście · — cache/);
  assert.match(recent,/Razem 1\s?500/);
  assert.doesNotMatch(recent,/1\s?500 świeże/);
});

test('a token total without cache attribution shows only the verified lower bound', () => {
  const aggregate:TokenUsageTotals = {totalTokens:1500,inputTokens:1000,cachedInputTokens:null,
    outputTokens:500,calls:1,pending:0,unmeasured:0};
  const render = (session: TokenUsageTotals) => renderToStaticMarkup(createElement(TokenUsageMeter,{
    locale:'en',exerciseOpen:true,offline:false,
    usage:{measurementId:'measurement',revision:2,startedAt:'2026-12-01T10:00:00Z',storageError:false,
      session,project:session,recent:[]},
  }));
  const incomplete = render(aggregate);
  assert.match(incomplete,/≥ 500 fresh \+ output · ≥ 0 cached/);
  assert.match(incomplete,/fresh input —/);
  const partial = render({...aggregate,cachedInputTokens:200,missingCacheCalls:1,observedSubtotal:{
    inputTokens:1000,cachedInputTokens:200,outputTokens:500,reasoningTokens:0,
  }});
  assert.match(partial,/≥ 500 fresh \+ output · ≥ 200 cached/);
  assert.match(partial,/fresh input —/);
  const complete = render({...aggregate,cachedInputTokens:200});
  assert.match(complete,/1,300 fresh \+ output · 200 cached/);
  assert.match(complete,/fresh input 800/);
  const missingInput = render({...aggregate,inputTokens:null,cachedInputTokens:200,freshInputTokens:0});
  assert.match(missingInput,/≥ 500 fresh \+ output · ≥ 200 cached/);
  assert.match(missingInput,/fresh input ≥ 0/);
});

test('the offline meter distinguishes the last received total from live usage', () => {
  const startedAt = '2026-12-01T10:00:00Z';
  const totals: TokenUsageTotals = { totalTokens: 110, inputTokens: 100, cachedInputTokens: 60,
    outputTokens: 10, calls: 2, pending: 1, unmeasured: 0 };
  const call: TokenUsageCall = { callId: 'pending', reason: 'EDITOR', provider: 'CODEX', model: 'gpt-6-luna',
    startedAt, status: 'PENDING', counts: null };
  const render = (offline: boolean) => renderToStaticMarkup(createElement(TokenUsageMeter, {
    locale: 'en', exerciseOpen: true, offline, receivedAt: Date.parse(startedAt),
    usage: { measurementId: 'measurement', revision: 3, startedAt, storageError: false,
      session: totals, project: totals, recent: [call] },
  })).split('</button>')[0];

  assert.match(render(false), /aria-label="[^"]*In progress · Editor request"/);
  const offline = render(true);
  assert.match(offline, /aria-label="[^"]*50 fresh \+ output · ≥ 60 cached, Last reading"/);
  assert.match(offline, />Last reading<\/span>/);
  assert.doesNotMatch(offline, /In progress/);
});

test('the session meter does not attach a different session’s pending report to the current call', () => {
  const startedAt = '2026-12-01T10:00:00Z';
  const session: TokenUsageTotals = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0,
    outputTokens: 0, calls: 1, pending: 1, unmeasured: 0 };
  const current: TokenUsageCall = { callId: 'editor', reason: 'EDITOR', provider: 'CODEX', model: 'gpt-6-luna',
    startedAt, status: 'PENDING', counts: null };
  const report: TokenUsageCall = { ...current, callId: 'old-report', reason: 'REPORT_RETRY' };
  const html = renderToStaticMarkup(createElement(TokenUsageMeter, {
    locale: 'en', exerciseOpen: true, offline: false,
    usage: { measurementId: 'measurement', revision: 3, startedAt, storageError: false,
      session, project: { ...session, calls: 2, pending: 2 }, recent: [report, current] },
  }));
  const [button, details] = html.split('</button>');
  assert.match(button, /aria-label="[^"]*, In progress"/);
  assert.match(details, /Report retry/);
});

test('the meter labels credits as incomplete when storage failed and shows pending usage without a recent call', () => {
  const totals: TokenUsageTotals = { totalTokens: 110, inputTokens: 100, cachedInputTokens: 60,
    outputTokens: 10, calls: 2, pending: 1, unmeasured: 0, estimatedCredits: 1.25, missingCreditCalls: 0 };
  const html = renderToStaticMarkup(createElement(TokenUsageMeter, {
    locale: 'en', exerciseOpen: true, offline: false,
    usage: { measurementId: 'measurement', revision: 3, startedAt: '2026-12-01T10:00:00Z', storageError: true,
      session: totals, project: { ...totals, calls: 1, pending: 0 }, recent: [] },
  }));
  assert.match(html.split('</button>')[0], /aria-label="[^"]*, In progress"/);
  assert.equal((html.match(/Estimated credits ≥ 1\.25/g) ?? []).length, 2);
  assert.match(html, /Usage storage error/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ReportService, REPORT_SYSTEM_PROMPT, type FrozenFacts } from '../../src/server/ReportService';
import { LanguageFeatureRegistry } from '../../src/server/LanguageFeatureRegistry';

function facts(): FrozenFacts {
  return {
    aiConsent: true,
    session: { sessionId: 'session:test', projectId: 'project1', lifecycle: 'FINISHED', workspaceVersion: 7,
      controlEpoch: 5, writeOwner: 'STUDENT', coachMode: 'UNAVAILABLE', cooldownAfterVeto: false,
      presence: 'FOCUSED', aiStatus: 'OFF', activeFilePath: 'main.js', interventionId: null,
      lastServerSeq: 30, timer: { status: 'STOPPED', elapsedMs: 12345, limitMs: null, manualPaused: false,
        pauseOnHidden: false, serverTime: new Date().toISOString() } },
    snapshot: { snapshotId: 'snapshot1', projectId: 'project1', createdAt: new Date().toISOString(),
      label: 'final', workspaceVersion: 7, paths: ['main.js'] },
    runs: [], chat: [], events: [],
  };
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Condition timeout'); await new Promise(r => setTimeout(r, 5)); }
}
function fixture(t: any) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'paircoach-report-'));
  const services: ReportService[] = [];
  const events: any[] = [];
  const service = (generate?: (f: FrozenFacts, signal: AbortSignal) => Promise<string>) => {
    const s = new ReportService({ dataDir: root, emit: (type, payload) => events.push({ type, payload }), generate });
    services.push(s); return s;
  };
  t.after(() => { services.forEach(s => s.close()); rmSync(root, { recursive: true, force: true }); });
  const materialPath = () => path.join(root, 'reports', readdirSync(path.join(root, 'reports'))[0], 'facts.json');
  return { root, events, service, materialPath };
}

test('TEST-023 finish persists immutable facts before PENDING; later caller edits never change report material', async t => {
  const { service, materialPath } = fixture(t);
  let resolve!: (s: string) => void;
  let received: FrozenFacts | undefined;
  const s = service(async f => { received = f; return new Promise<string>(r => { resolve = r; }); });
  const f = facts();
  const pending = s.finish('COMPLETED', f);
  assert.equal(pending.status, 'PENDING');
  assert.ok(existsSync(materialPath()));
  const before = readFileSync(materialPath(), 'utf8');
  f.session.workspaceVersion = 99; f.events.push({ type: 'later workspace edit' });
  await until(() => !!received);
  assert.equal(received!.session.workspaceVersion, 7);
  assert.ok(Object.isFrozen(received)); assert.ok(Object.isFrozen(received!.session));
  assert.throws(() => { received!.session.workspaceVersion = 100; }, TypeError);
  resolve('## Fakty\nUtrwalono snapshot.\n## Ocena\nBrak wystarczających danych.');
  await until(() => s.get(f.session.sessionId).status !== 'PENDING');
  const report = s.get(f.session.sessionId);
  assert.equal(report.status, 'READY'); assert.equal(report.sourceWorkspaceVersion, 7);
  assert.equal(readFileSync(materialPath(), 'utf8'), before);
  report.markdown = 'mutation'; assert.notEqual(s.get(f.session.sessionId).markdown, 'mutation');
});

test('TEST-024 provider failure retains material, error redacts raw secret, retry reuses identical facts', async t => {
  const { service, materialPath } = fixture(t);
  let calls = 0;
  const received: string[] = [];
  const s = service(async f => { received.push(JSON.stringify(f)); if (++calls === 1) throw new Error('secret-api-token-fixture'); return 'Raport po ponowieniu.'; });
  const f = facts();
  s.finish('ABANDONED', f);
  await until(() => s.get(f.session.sessionId).status === 'FAILED');
  assert.doesNotMatch(JSON.stringify(s.get(f.session.sessionId)), /secret-api-token-fixture/);
  const before = readFileSync(materialPath(), 'utf8');
  assert.equal(s.retry(f.session.sessionId).status, 'PENDING');
  assert.equal(s.retry(f.session.sessionId).status, 'PENDING'); // no second concurrent generator
  await until(() => s.get(f.session.sessionId).status === 'READY');
  assert.equal(calls, 2); assert.equal(received[0], received[1]);
  assert.equal(readFileSync(materialPath(), 'utf8'), before);
});

test('TEST-023 no-key fallback is honest; no consent calls no external provider', async t => {
  const { service } = fixture(t);
  let calls = 0;
  const s = service(async () => { calls++; return 'should not be used'; });
  const f = facts(); f.aiConsent = false;
  s.finish('COMPLETED', f);
  await until(() => s.get(f.session.sessionId).status === 'READY');
  const markdown = s.get(f.session.sessionId).markdown!;
  assert.equal(calls, 0);
  assert.match(markdown, /lokalne fakty, bez oceny AI/);
  assert.match(markdown, /Brak zarejestrowanych uruchomień/);
  assert.ok(markdown.split(/\s+/u).length <= 800);
});

test('TEST-024 restart sees interrupted PENDING as FAILED; explicit retry can recover without mutable workspace', async t => {
  const { service, materialPath } = fixture(t);
  const f = facts();
  const s = service(() => new Promise(() => {}));
  s.finish('TIME_LIMIT_REVIEW', f);
  await new Promise(r => setImmediate(r));
  const before = readFileSync(materialPath(), 'utf8');
  // A second service models process restart, reading the durable PENDING not first instance memory.
  const recovered = service();
  assert.equal(recovered.get(f.session.sessionId).status, 'FAILED');
  assert.equal(recovered.get(f.session.sessionId).error?.code, 'REPORT_INTERRUPTED');
  s.close();
  assert.equal(recovered.retry(f.session.sessionId).status, 'PENDING');
  await until(() => recovered.get(f.session.sessionId).status === 'READY');
  assert.equal(readFileSync(materialPath(), 'utf8'), before);
});

test('Report close aborts a hanging provider; bad facts and oversized output do not become READY', async t => {
  const { service } = fixture(t);
  let signal: AbortSignal | undefined;
  const s = service(async (_, a) => { signal = a; return new Promise(() => {}); });
  const f = facts();
  const notFinal = structuredClone(f); notFinal.session.lifecycle = 'RUNNING';
  assert.throws(() => s.finish('COMPLETED', notFinal), /zatrzymaj Run/);
  s.finish('COMPLETED', f);
  await until(() => !!signal);
  s.close(); assert.equal(signal!.aborted, true);
  assert.equal(s.get(f.session.sessionId).status, 'FAILED');
  assert.throws(() => s.retry(f.session.sessionId), /zamknięta/);
  const oversized = facts(); oversized.session.sessionId = 'long-output';
  const other = service(async () => 'word '.repeat(801));
  other.finish('COMPLETED', oversized);
  await until(() => other.get('long-output').status !== 'PENDING');
  assert.equal(other.get('long-output').status, 'FAILED');
});

test('Immutable facts conflict and corrupted persisted material are rejected', async t => {
  const { service, materialPath } = fixture(t);
  const f = facts();
  const s = service(); s.finish('COMPLETED', f);
  await until(() => s.get(f.session.sessionId).status === 'READY');
  const changed = structuredClone(f); changed.chat.push({ messageId: 'new', author: 'STUDENT', text: 'late edit', createdAt: new Date().toISOString() });
  assert.throws(() => s.finish('COMPLETED', changed), /niezmienny/);
  const stored = JSON.parse(readFileSync(materialPath(), 'utf8'));
  stored.serialized += ' ';
  writeFileSync(materialPath(), JSON.stringify(stored));
  assert.throws(() => service().get(f.session.sessionId), /Integralność/);
});

test('malformed report records are isolated from the remaining report history', async t => {
  const { root, service } = fixture(t);
  const damagedFacts = facts();
  const healthyFacts = facts();
  healthyFacts.session.sessionId = 'healthy';
  const writer = service();
  writer.finish('COMPLETED', damagedFacts);
  writer.finish('COMPLETED', healthyFacts);
  await until(() => writer.get(damagedFacts.session.sessionId).status === 'READY' &&
    writer.get(healthyFacts.session.sessionId).status === 'READY');

  const reports = path.join(root, 'reports');
  const damagedPath = readdirSync(reports).map(name => path.join(reports, name)).find(dir =>
    JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8')).sessionId === damagedFacts.session.sessionId);
  assert.ok(damagedPath);
  for (const [file, invalid] of [
    ['report.json', 'null'], ['report.json', '{'], ['facts.json', 'null'], ['facts.json', '{'],
  ] as const) {
    const filePath = path.join(damagedPath, file);
    const original = readFileSync(filePath, 'utf8');
    writeFileSync(filePath, invalid);
    const reader = service();
    assert.throws(() => reader.get(damagedFacts.session.sessionId), { code: 'REPORT_FACTS_CORRUPTED' });
    assert.deepEqual(reader.list().map(report => report.sessionId), ['healthy']);
    assert.equal(readFileSync(filePath, 'utf8'), invalid);
    writeFileSync(filePath, original);
  }
});

test('Separate report system instruction is exact; optional plugins never pretend installation', () => {
  assert.equal(REPORT_SYSTEM_PROMPT, 'Podsumuj utrwaloną próbę według DATA-007. Oddziel fakty od oceny. Uwzględnij pomoc AI i granice dostępnych dowodów. Nie dopisuj nieprzeprowadzonych testów, diagnoz psychologicznych ani wyniku samodzielności bez danych. Maksymalnie 800 słów, jedna rekomendacja dalszej nauki.');
  const registry = new LanguageFeatureRegistry();
  assert.deepEqual(registry.getCapabilities(), { canRunMain: false, canRunTests: false, docs: 'NOT_INSTALLED', autocomplete: 'NOT_INSTALLED' });
});

test('TEST-024 real process crash leaves durable facts and interrupted PENDING recoverable', async t => {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { service, root, materialPath } = fixture(t);
  const source = new URL('../../src/server/ReportService.ts', import.meta.url).href;
  const f = facts();
  const childSource = `import {ReportService} from ${JSON.stringify(source)}; const s=new ReportService({dataDir:${JSON.stringify(root)},emit:()=>{},generate:()=>new Promise(()=>{})}); s.finish('COMPLETED',${JSON.stringify(f)}); console.log('PERSISTED'); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childSource],
    { cwd: fileURLToPath(new URL('../../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', error = '';
  child.stdout.on('data', d => { output += d.toString(); });
  child.stderr.on('data', d => { error += d.toString(); });
  t.after(() => child.kill('SIGKILL'));
  await until(() => { if (child.exitCode !== null) throw new Error('Crash fixture failed to start: ' + error); return output.includes('PERSISTED'); });
  const before = readFileSync(materialPath(), 'utf8');
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.kill('SIGKILL'); await closed;
  const restored = service();
  assert.equal(restored.get(f.session.sessionId).error?.code, 'REPORT_INTERRUPTED');
  restored.retry(f.session.sessionId);
  await until(() => restored.get(f.session.sessionId).status === 'READY');
  assert.equal(readFileSync(materialPath(), 'utf8'), before);
});

test('local report uses readable Run numbers and time while structured evidence retains IDs',async t=>{
  const {service}=fixture(t);const s=service();const f=facts();
  f.runs=[{runId:'fd6ee950-44ab-4ec0-961b-b9621d6395d0',mode:'RUN_TESTS',status:'SUCCEEDED',exitCode:0,testOutcome:'PASSED',testCount:3,finishedAt:'2026-11-11T10:00:00Z'} as any];
  s.finish('COMPLETED',f);await until(()=>s.get(f.session.sessionId).status==='READY');
  const report=s.get(f.session.sessionId);
  assert.match(report.markdown!,/Uruchomienie 1 \(testy\): testy zaliczone; liczba testów: 3/);
  assert.match(report.markdown!,/0 min 12 s/);
  assert.doesNotMatch(report.markdown!,/fd6ee950|snapshot1|12345 ms/);
  assert(report.evidenceIds.includes(f.runs[0].runId));
});

for(const locale of ['pl','en'])test('local report keeps the final correction after the first 30 attempts in '+locale,async t=>{
  const {service}=fixture(t),s=service(),f=facts();
  f.locale=locale;
  f.runs=Array.from({length:31},(_,i)=>({
    runId:'fd6ee950-44ab-4ec0-961b-'+String(i).padStart(12,'0'),
    mode:'RUN_TESTS',status:i===30?'SUCCEEDED':'FAILED',testOutcome:i===30?'PASSED':'FAILED',
    testCount:i===30?3:null,workspaceChangedDuringRun:i===29,
  } as FrozenFacts['runs'][number]));
  s.finish('COMPLETED',f);
  await until(()=>s.get(f.session.sessionId).status!=='PENDING');
  const current=s.get(f.session.sessionId);
  assert.equal(current.status,'READY');
  assert.match(current.markdown!,locale==='en'?/Run 31 \(tests\): tests passed; test count: 3/:/Uruchomienie 31 \(testy\): testy zaliczone; liczba testów: 3/);
  assert.match(current.markdown!,locale==='en'?/source changed during execution/:/kod zmieniono podczas wykonania/);
  assert.doesNotMatch(current.markdown!,/^(?:- Run|- Uruchomienie) 1 /m);
  assert.ok(current.evidenceIds.includes(f.runs[30].runId));
  assert.ok(current.evidenceIds.includes(f.runs[0].runId));
});

test('a report at the evidence cap retains its snapshot, final run and last chat without changing the saved facts',async t=>{
  const {service,materialPath}=fixture(t),s=service(),f=facts();
  f.aiConsent=false;
  f.runs=Array.from({length:1001},(_,i)=>({runId:'run-'+i,status:'SUCCEEDED',mode:'RUN_MAIN',exitCode:0,
    testOutcome:'NOT_APPLICABLE',testCount:null,workspaceVersionAtStart:i,workspaceChangedDuringRun:false,
    outputTail:'',outputTruncated:false,startedAt:null,finishedAt:null}));
  f.events=[{type:'COACH_STEP_EDIT',payload:{path:'main.js',interventionId:'one'}},{type:'VETO_EXECUTED'}];
  f.chat=[{messageId:'last-chat'} as FrozenFacts['chat'][number]];
  const report=s.finish('COMPLETED',f);
  assert.equal(report.evidenceIds.length,1000);
  assert.equal(report.evidenceIds[0],f.snapshot.snapshotId);
  assert.ok(report.evidenceIds.includes('run-1000'));
  assert.ok(report.evidenceIds.includes('last-chat'));
  const all=JSON.parse(JSON.parse(readFileSync(materialPath(),'utf8')).serialized);
  assert.equal(all.runs.length,1001);
  await until(()=>s.get(f.session.sessionId).status==='READY');
  assert.match(s.get(f.session.sessionId).markdown!,/main\.js/);
});

test('changing the report language cancels one pending provider turn without automatically spending another',async t=>{
  const {service}=fixture(t),f=facts();
  const signals:AbortSignal[]=[];
  const s=service(async(_,signal)=>{
    signals.push(signal);
    return new Promise<string>(resolve=>signal.addEventListener('abort',()=>resolve('stale')));
  });
  const first=s.finish('COMPLETED',f);
  await until(()=>signals.length===1);
  s.cancelLocale();s.cancelLocale();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(signals[0].aborted,true);
  assert.equal(s.finish('COMPLETED',f).reportId,first.reportId);
  assert.equal(s.get(f.session.sessionId).error?.code,'REPORT_LANGUAGE_CHANGED');
  assert.equal(signals.length,1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildContext, contextFingerprint, isContextPathAllowed, matchesContextPattern, isCoachWriteAllowed, redactSecrets } from '../../src/server/coach/context';
import { parseCoachDecision } from '../../src/server/coach/schema';
import { applyTextEdit } from '../../src/server/coach/edits';
import { LocalFallbackProvider } from '../../src/server/coach/provider';
import { COACH_SYSTEM_PROMPT } from '../../src/server/coach/prompt';
import type { Document, Session, Settings } from '../../src/shared/protocol';

const settings: Settings = { aiConsent: true, contextPatterns: ['**/*'], taskFilePath: 'challenge.md', taskMode: 'IMPLEMENTATION', reviewNotesPath: 'review.md', runProfiles: [] };
const range = { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 };
const edit = { kind: 'EDIT', purpose: 'example', path: 'main.py', workspaceVersion: 1, documentVersion: 1, steps: [{ range, textBlock: 'x' }] };

test('TEST-025/026 schema rejects extra powers, bad steps, ranges, null anchors and malformed JSON', () => {
  assert.deepEqual(parseCoachDecision(edit), edit);
  for (const bad of [
    { ...edit, shell: 'rm -rf' }, { ...edit, steps: [] }, { ...edit, steps: Array(61).fill(edit.steps[0]) },
    { ...edit, documentVersion: 0 }, { ...edit, workspaceVersion: NaN }, { ...edit, path: '../x' },
    { ...edit, steps: [{ range: { ...range, endColumn: 0 }, textBlock: 'x' }] },
    { ...edit, steps: [{ range, textBlock: '' }] }, { ...edit, steps: [{ range, textBlock: 'x'.repeat(4097) }] },
    { kind: 'MUTE', durationSeconds: 0, sourceUserMessageId: 'x' },
    { kind: 'HINT', severity: 'WARNING', text: 'x', path: null, documentVersion: 1, range: null, showPointer: true, evidenceIds: [] },
    { kind: 'PROPOSE', proposalKind: 'RESTORE_SNAPSHOT', questionText: 'restore?', paths: [], snapshotId: null, resetTimer: false },
    'not JSON', [], null,
  ]) assert.throws(() => parseCoachDecision(bad));
});

test('TEST-008 sequential UTF16 edits use explicit ranges, reject out-of-bounds and surrogate split', () => {
  const initial = '😀a\nb';
  const changed = applyTextEdit(initial, { range: { ...range, startColumn: 3, endColumn: 4 }, textBlock: 'z' });
  assert.equal(changed, '😀z\nb');
  assert.equal(applyTextEdit(changed, { range: { ...range, startLine: 2, endLine: 2, endColumn: 2 }, textBlock: 'c\r\nd' }), '😀z\nc\nd');
  assert.throws(() => applyTextEdit(initial, { range: { ...range, startColumn: 2, endColumn: 2 }, textBlock: 'x' }));
  assert.throws(() => applyTextEdit(initial, { range: { ...range, endLine: 3 }, textBlock: 'x' }));
  assert.throws(() => applyTextEdit(initial, { range: { ...range, endColumn: 9 }, textBlock: 'x' }));
});

test('passive input budgets escaped JSON and interactive context keeps a large selected source intact', () => {
  const documents = [
    {path: 'main.py', version: 1, content: 'print("source")\n'.repeat(6500)},
    {path: 'other.py', version: 1, content: '\\'.repeat(28000)},
    {path: 'challenge.md', version: 1, content: 'Explain the algorithm'},
  ];
  const workspace = {settings, workspaceVersion: 1,
    listFiles: () => documents.map(doc => ({path: doc.path, kind: 'FILE'})),
    getDocument: (path: string) => documents.find(doc => doc.path === path)! as Document};
  const session = {activeFilePath: 'main.py', controlEpoch: 1,
    timer: {status: 'RUNNING', elapsedMs: 1, limitMs: null}} as Session;
  const passive = buildContext(workspace, session, [], null, [], [], null, undefined, true);
  assert.deepEqual(passive.documents.map(doc => doc.path), ['challenge.md']);
  assert.ok(passive.omittedPaths.includes('other.py'), 'JSON escaping counts against the wire budget');
  assert.ok(Buffer.byteLength(JSON.stringify(passive.documents)) <= 32 * 1024);
  const recent = [{messageId: 'old', text: 'x'.repeat(32000), author: 'STUDENT' as const, createdAt: '2026-01-01T00:00:00Z'},
    {messageId: 'new', text: 'Read main.py', author: 'STUDENT' as const, createdAt: '2026-01-01T00:01:00Z'}];
  const interactive = buildContext(workspace, session, recent, null, []);
  assert.equal(interactive.documents[0].content, documents[0].content);
  assert.deepEqual(interactive.messages.map(message => message.messageId), ['new']);
  assert.deepEqual(interactive.allowedEvidenceIds, ['new']);
});

test('TEST-025 sensitive files denied before read even under **/* and case variations', () => {
  const denied = ['.env', '.ENV.local', 'src/.env', '.git/config', '.paircoach/snapshot', '.ssh/id_rsa', '.aws/credentials', 'keys/private.pem', 'x.key', 'x.pfx', 'x.p12', 'credentials.json', 'secrets.txt', 'tokens.txt', 'src/../x', 'CON.txt', 'x:y', 'x\\y', 'src/NUL', 'config.'];
  denied.forEach(path => assert.equal(isContextPathAllowed(path), false, path));
  assert.equal(isContextPathAllowed('src/main.ts'), true);
  assert.equal(matchesContextPattern('main.py', '**/*.py'), true);
  assert.equal(matchesContextPattern('src/a.py', '**/*.py'), true);
  assert.equal(matchesContextPattern('src/main.py', '*.py'), false);
  assert.equal(matchesContextPattern('src/main.py', 'src/ma?n.py'), true);
  assert.equal(matchesContextPattern('src/main.py', '../**'), false);
});

test('TEST-025 context consent, allowlist, exact token redaction and stable fingerprints', () => {
  const reads: string[] = [];
  const source = ['main.py', 'challenge.md', '.env', '.git/config', 'secret.key', 'ignored.txt'];
  const workspace = { workspaceVersion: 1, settings: { ...settings, contextPatterns: ['*.py', '*.md', '.env', '**/*.key', '.git/*'] },
    listFiles: () => source.map(path => ({ path, kind: 'FILE' })),
    getDocument: (path: string) => { reads.push(path); return { path, version: 1, content: 'print("API-TOKEN-EXACT")\napi_key="sensitive-value"\nAuthorization: Bearer abcdefghijk', readOnly: false } as Document; } };
  const session = { controlEpoch: 1, activeFilePath: 'main.py', timer: { status: 'RUNNING', elapsedMs: 100, limitMs: null } } as Session;
  const context = buildContext(workspace, session, [], null, [], ['API-TOKEN-EXACT']);
  assert.deepEqual(reads.sort(), ['challenge.md', 'main.py']);
  const serialized = JSON.stringify(context);
  for (const secret of ['API-TOKEN-EXACT', 'sensitive-value', 'abcdefghijk']) assert.equal(serialized.includes(secret), false);
  assert.equal(contextFingerprint(context), contextFingerprint({ ...context, controlEpoch: 5, timer: { ...context.timer, elapsedMs: 999 } }));
  workspace.settings.aiConsent = false;
  reads.length = 0;
  assert.throws(() => buildContext(workspace, session, [], null, []), /AI_CONSENT_REQUIRED/);
  assert.deepEqual(reads, []);
  assert.equal(redactSecrets('Bearer abcd'), 'Bearer [REDACTED]');
});

test('TEST-021 immutable task/tests/config; CODE_REVIEW notes only', () => {
  for (const path of ['challenge.md', 'tests/a.py', 'src/a.test.ts', 'src/a.spec.ts', 'config.py', 'package.json', 'foo.config.ts', 'AGENTS.md', 'Dockerfile', 'test_main.py', '.env']) {
    assert.equal(isCoachWriteAllowed(path, settings), false, path);
  }
  assert.equal(isCoachWriteAllowed('main.py', settings), true);
  assert.equal(isCoachWriteAllowed('main.py', { ...settings, taskMode: 'CODE_REVIEW' }), false);
  assert.equal(isCoachWriteAllowed('review.md', { ...settings, taskMode: 'CODE_REVIEW' }), true);
});

test('missing key local fallback is honestly named, silent and has no model execution', async () => {
  const provider = new LocalFallbackProvider();
  assert.equal(provider.mode, 'LOCAL_FALLBACK');
  assert.equal(provider.name, 'LOCAL_FALLBACK_NO_GEMINI_KEY');
  assert.equal(parseCoachDecision(await provider.decide()).kind, 'SILENT');
});

test('teacher character lives in AGENTS while the runtime prompt retains only the protocol boundary', () => {
  const character = readFileSync(new URL('../../characters/default/AGENTS.md', import.meta.url), 'utf8');
  assert.ok(COACH_SYSTEM_PROMPT.includes('AGENTS.md'));
  assert.ok(COACH_SYSTEM_PROMPT.includes('weto'));
  assert.ok(!COACH_SYSTEM_PROMPT.startsWith('„Jesteś trenerem'));
  assert.match(character, /wecie|weto/i);
  assert.match(character, /Nie zmieniaj testów/i);
  assert.ok(!character.includes('na żywo z jednym użytkownikiem w jednym edytorze'));
});


test('regression: valid HINT and PROPOSE enums have no implicit length constraint', () => {
  for (const decision of [
    { kind: 'SILENT', reason: 'wait' },
    { kind: 'HINT', severity: 'POSITIVE', text: 'good', path: null, documentVersion: null, range: null, showPointer: false, evidenceIds: [] },
    { kind: 'PROPOSE', proposalKind: 'FINISH_EXERCISE', questionText: 'finish?', snapshotId: null, paths: [], resetTimer: false },
    { kind: 'REPLY', text: 'reply' },
    { kind: 'MUTE', durationSeconds: null, sourceUserMessageId: 'message1' },
  ]) assert.deepEqual(parseCoachDecision(decision), decision);
});


test('TEST-025 exact token redaction also covers metadata (path/message ID), not just body', () => {
  const path = 'TOKENFIXTURE.py';
  const workspace = { workspaceVersion: 1, settings, listFiles: () => [{ path, kind: 'FILE' }],
    getDocument: () => ({ path, version: 1, content: 'safe' } as Document) };
  const session = { controlEpoch: 1, activeFilePath: path, timer: { status: 'RUNNING', elapsedMs: 0, limitMs: null } } as Session;
  const context = buildContext(workspace, session, [{ messageId: 'TOKENFIXTURE', author: 'STUDENT', text: 'safe', createdAt: '2026-11-10T00:00:00Z' }], null, [], ['TOKENFIXTURE']);
  assert.equal(JSON.stringify(context).includes('TOKENFIXTURE'), false);
});

test('regression: Docker/Kube stores are excluded before getDocument, even explicit allowlists and case variants', () => {
  const denied = ['.docker/config.json', '.DOCKER/CONFIG.JSON', 'nested/.DoCkEr/auth.json',
    '.kube/config', '.KUBE/CONFIG', 'nested/.KuBe/cache/data'];
  for (const patterns of [['**/*'], denied]) {
    const reads: string[] = [];
    const workspace = { workspaceVersion: 1, settings: { ...settings, contextPatterns: patterns },
      listFiles: () => [...denied, 'main.py'].map(path => ({ path, kind: 'FILE' })),
      getDocument: (path: string) => {
        reads.push(path);
        assert.equal(denied.includes(path), false, 'credential store must never be read');
        return { path, version: 1, content: 'safe' } as Document;
      } };
    const session = { controlEpoch: 1, activeFilePath: '.DOCKER/CONFIG.JSON',
      timer: { status: 'RUNNING', elapsedMs: 0, limitMs: null } } as Session;
    const context = buildContext(workspace, session, [], null, []);
    denied.forEach(path => assert.equal(isContextPathAllowed(path), false, path));
    assert.deepEqual(reads, patterns[0] === '**/*' ? ['main.py'] : []);
    assert.equal(context.activeFilePath, null);
    assert.equal(context.documents.some(doc => denied.includes(doc.path)), false);
  }
  assert.equal(isContextPathAllowed('docker-example.py'), true);
  assert.equal(isContextPathAllowed('kube-example.py'), true);
});

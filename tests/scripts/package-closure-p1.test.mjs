import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { requiredFiles, allowedSource } from '../../scripts/verify-source-revision.mjs';
import { runPackageWindows } from '../../scripts/package-windows.mjs';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hash = b => createHash('sha256').update(b).digest('hex');
function write(root, name, content) { const target = path.join(root, name); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content); }
function git(root, ...args) { const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); }
function fixture(t) {
  const base = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'p1-package-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo'); fs.mkdirSync(root);
  for (const name of requiredFiles) write(root, name, name.startsWith('src/') ? '// synthetic\n' : fs.readFileSync(path.join(repo, name)));
  for (const name of ['tests/scripts/package-closure-p1.test.mjs', 'tests/scripts/revision-verifier-p1.test.mjs']) write(root, name, fs.readFileSync(path.join(repo, name)));
  write(root, 'tests/execution/synthetic.test.ts', '// source test, never run by packaging\n');
  for (const name of ['.env', 'src/secret.key', 'tests/qa/raw.log', 'tests/qa/artifacts/raw.txt', 'docs/qa/raw.md', 'scripts/arbitrary.mjs']) write(root, name, 'MUST_NOT_BE_PACKAGED\n');
  git(root, 'init', '--quiet'); git(root, 'config', 'core.autocrlf', 'false');
  const commit = () => { git(root, 'add', '-A'); git(root, '-c', 'user.name=P1-test', '-c', 'user.email=p1-test@invalid.local', 'commit', '--quiet', '--allow-empty', '-m', 'synthetic package fixture'); return git(root, 'rev-parse', 'HEAD'); };
  return { base, root, commit, revision: commit() };
}
function pack(f, mode, expected = 0) {
  const r = spawnSync(process.execPath, [path.join(f.root, 'scripts/package-windows.mjs'), '--commit', f.revision, ...mode], { cwd: f.root, encoding: 'utf8' });
  assert.equal(r.status, expected, r.stderr); return r;
}
function zipFiles(zip) {
  // Independent central-directory STORE reader (no Git/package module reuse).
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); --i) if (zip.readUInt32LE(i) === 0x06054b50 && i + 22 + zip.readUInt16LE(i + 20) === zip.length) { end = i; break; }
  assert.notEqual(end, -1);
  let pos = zip.readUInt32LE(end + 16); const out = new Map();
  for (let n = 0; n < zip.readUInt16LE(end + 10); n++) {
    assert.equal(zip.readUInt32LE(pos), 0x02014b50);
    const method = zip.readUInt16LE(pos + 10), size = zip.readUInt32LE(pos + 24), length = zip.readUInt16LE(pos + 28);
    const name = zip.subarray(pos + 46, pos + 46 + length).toString('utf8'), local = zip.readUInt32LE(pos + 42);
    pos += 46 + length + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
    if (name.endsWith('/')) continue;
    assert.equal(method, 0); assert.equal(out.has(name), false);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    out.set(name, zip.subarray(start, start + size));
  }
  return out;
}

test('real synthetic Git -> ZIP exact closure -> trusted archive -> verified disposable bytes', t => {
  const f = fixture(t), output = path.join(f.base, 'package');
  // Measure the real source module with a disposable Git repository. The CLI
  // path below independently exercises its stdout and script-commit checks.
  const run = (...args) => runPackageWindows(['--commit', f.revision, ...args], f.root);
  const list = run('--list').trim().split('\n');
  assert.equal(pack(f, ['--list']).stdout, run('--list'));
  const tracked = git(f.root, 'ls-tree', '-r', '--name-only', f.revision).split('\n');
  assert.deepEqual(list, tracked.filter(allowedSource).sort(), 'packager/helper selection agree');
  for (const name of [...requiredFiles, 'tests/scripts/revision-verifier-p1.test.mjs', 'tests/scripts/package-closure-p1.test.mjs']) assert.ok(list.includes(name), name);
  assert.ok(!list.some(p => /raw\.|secret\.key|^\.env|scripts\/arbitrary/.test(p)));
  const plan = JSON.parse(run('--dry-run'));
  assert.deepEqual(plan.files.map(file => file.path), list);
  assert.equal(fs.existsSync(output), false);
  assert.equal(JSON.parse(run('--output', output)).sourceCommit, f.revision);
  const manifestPath = path.join(output, 'manifest.json'), rawManifest = fs.readFileSync(manifestPath), manifest = JSON.parse(rawManifest);
  assert.equal(manifest.sourceCommit, f.revision); assert.equal(manifest.sourceVerification.execution, 'NOT_RUN_BY_PACKAGER');
  // Coverage task 2026-11-13 adds two bounded commands to the existing eleven.
  assert.equal(manifest.commands.length, 14);
  assert.deepEqual(manifest.commands.map(({ name, command }) => [name, command]).sort(), [
    ['build', 'vite build'],
    ['clean', 'node scripts/clean.mjs'],
    ['coverage', 'node scripts/coverage.mjs'],
    ['dev', 'vite --port 3000 --host 127.0.0.1'],
    ['dev:full', 'concurrently --kill-others "npm run server" "npm run dev"'],
    ['lint', 'tsc --noEmit'],
    ['preview', 'vite preview'],
    ['runtime:prepare', 'node scripts/runtime-prepare-cli.mjs'],
    ['server', 'tsx src/server/index.ts'],
    ['start', 'tsx src/server/index.ts'],
    ['test', 'node scripts/runtime-test.mjs'],
    ['test:coverage', 'node scripts/coverage.mjs --tests'],
    ['test:smoke', 'node scripts/runtime-test.mjs --smoke'],
    ['typecheck', 'tsc --noEmit'],
  ]);
  assert.deepEqual(manifest.sourceVerification.recoveryTests, ['tests/snapshots/snapshot-crash.test.ts']);
  for (const name of recoveryFiles) assert.ok(manifest.sourceVerification.requiredFiles.includes(name), name);
  for (const cmd of manifest.commands) for (const name of cmd.requiredFiles) assert.ok(list.includes(name));
  for (const name of manifest.sourceVerification.requiredFiles) assert.ok(list.includes(name));
  const zip = fs.readFileSync(path.join(output, manifest.archive.name)), entries = zipFiles(zip);
  assert.equal(hash(zip), manifest.archive.sha256); assert.equal(zip.length, manifest.archive.bytes);
  assert.deepEqual([...entries.keys()].sort(), manifest.files.map(f => manifest.prefix + f.path).sort());
  const extracted = path.join(f.base, 'extracted'); fs.mkdirSync(extracted);
  for (const file of manifest.files) {
    const bytes = entries.get(manifest.prefix + file.path);
    assert.equal(bytes.length, file.bytes); assert.equal(hash(bytes), file.sha256);
    const blob = spawnSync('git', ['show', `${f.revision}:${file.path}`], { cwd: f.root });
    assert.equal(blob.status, 0); assert.deepEqual(bytes, blob.stdout);
    write(extracted, file.path, bytes);
  }
  const args = [path.join(f.root, 'scripts/verify-source-revision.mjs'), '--source', extracted, '--revision', f.revision,
    '--destination', path.join(f.base, 'verified'), '--evidence', path.join(f.base, 'identity.json'),
    '--trusted-manifest', manifestPath, '--manifest-sha256', hash(rawManifest)];
  const verified = spawnSync(process.execPath, args, { cwd: f.base, encoding: 'utf8' });
  assert.equal(verified.status, 0, verified.stderr);
  const identity = JSON.parse(fs.readFileSync(path.join(f.base, 'identity.json')));
  assert.equal(identity.byteVerification, 'PASS'); assert.equal(identity.manifestDigest, hash(rawManifest));
  for (const file of manifest.files) assert.equal(hash(fs.readFileSync(path.join(f.base, 'verified', file.path))), file.sha256);
  // No overwrites, no install/build/test side effects.
  const before = hash(fs.readFileSync(manifestPath));
  pack(f, ['--output', output], 1); assert.equal(hash(fs.readFileSync(manifestPath)), before);
  assert.equal(fs.existsSync(path.join(f.root, 'node_modules')), false); assert.equal(fs.existsSync(path.join(f.root, 'dist')), false);
});
for (const [name, mutate] of [
  ['missing new required docs', f => fs.unlinkSync(path.join(f.root, 'docs/WINDOWS.md'))],
  ['missing verifier helper', f => fs.unlinkSync(path.join(f.root, 'scripts/verify-source-revision.mjs'))],
  ['missing clean closure', f => fs.unlinkSync(path.join(f.root, 'scripts/clean.mjs'))],
  ['unknown lifecycle script', f => { const p = path.join(f.root, 'package.json'), pkg = JSON.parse(fs.readFileSync(p)); pkg.scripts.postinstall = 'echo do-not-run'; fs.writeFileSync(p, JSON.stringify(pkg)); }],
  ['changed build command', f => { const p = path.join(f.root, 'package.json'), pkg = JSON.parse(fs.readFileSync(p)); pkg.scripts.build += ' && echo do-not-run'; fs.writeFileSync(p, JSON.stringify(pkg)); }],
  ['missing tsx dependency', f => { const p = path.join(f.root, 'package.json'), pkg = JSON.parse(fs.readFileSync(p)); delete pkg.devDependencies.tsx; fs.writeFileSync(p, JSON.stringify(pkg)); }],
  ['whitespace-only tsx dependency', f => { const p=path.join(f.root,'package.json'),pkg=JSON.parse(fs.readFileSync(p));pkg.devDependencies.tsx='  ';fs.writeFileSync(p,JSON.stringify(pkg)); }],
  ['non-object scripts', f => { const p=path.join(f.root,'package.json'),pkg=JSON.parse(fs.readFileSync(p));pkg.scripts=[];fs.writeFileSync(p,JSON.stringify(pkg)); }],
  ['missing mandatory start script', f => { const p=path.join(f.root,'package.json'),pkg=JSON.parse(fs.readFileSync(p));delete pkg.scripts.start;fs.writeFileSync(p,JSON.stringify(pkg)); }],
  ['broken dev:full command dependency', f => { const p=path.join(f.root,'package.json'),pkg=JSON.parse(fs.readFileSync(p));delete pkg.scripts.server;fs.writeFileSync(p,JSON.stringify(pkg)); }],
  ['Windows device path', f => write(f.root, 'src/CON.ts', '// invalid Windows path\n')],
  ['Windows case alias', f => { write(f.root, 'src/alias.ts', '// lowercase\n'); write(f.root, 'src/ALIAS.ts', '// uppercase\n'); }],
  ['Windows directory case alias', f => { write(f.root, 'src/Views/a.ts', '// upper\n'); write(f.root, 'src/views/b.ts', '// lower\n'); }],
  ['Windows file and directory case alias', f => { write(f.root, 'src/Views.ts', '// file\n'); write(f.root, 'src/views.ts/b.ts', '// directory\n'); }],
  ['symlink source', f => fs.symlinkSync('server/index.ts', path.join(f.root, 'src/link.ts'))],
  ['export-ignore strips helper', f => write(f.root, '.gitattributes', 'scripts/verify-source-revision.mjs export-ignore\n')],
  ['export-subst changes bytes', f => { write(f.root, '.gitattributes', 'README.md export-subst\n'); fs.appendFileSync(path.join(f.root, 'README.md'), '\n$Format:%H$\n'); }],
]) test(`packager refuses ${name} before output is created`, t => {
  const f = fixture(t); mutate(f); f.revision = f.commit(); const output = path.join(f.base, 'rejected');
  assert.throws(() => runPackageWindows(['--commit', f.revision, '--output', output], f.root));
  assert.equal(fs.existsSync(output), false);
});
test('packager rejects wrong SHA and source policy script mismatch', t => {
  const f = fixture(t); pack({ ...f, revision: '0'.repeat(40) }, ['--dry-run'], 1);
  fs.appendFileSync(path.join(f.root, 'scripts/package-windows.mjs'), '\n// dirty policy\n'); pack(f, ['--dry-run'], 1);
});
test('dry-run keeps byte hashes for binary members and an individually large blob', t => {
  const f = fixture(t);
  const binary = Buffer.from([0, 10, 255, 13, 10, 0, 17]);
  const large = Buffer.alloc(8 * 1024 * 1024 + 1, 0x78);
  write(f.root, 'src/binary.dat', binary);
  write(f.root, 'src/large.ts', large);
  const revision = f.commit();
  const { files } = JSON.parse(runPackageWindows(['--commit', revision, '--dry-run'], f.root));
  for (const [member, content] of [['src/binary.dat', binary], ['src/large.ts', large]]) {
    assert.deepEqual(files.find(file => file.path === member),
      {path:member, bytes:content.length, sha256:hash(content)});
  }
});
test('a large source closure stays within the Windows Git argument limit', t => {
  const f = fixture(t);
  const members = Array.from({ length: 420 }, (_, index) =>
    `src/bulk/${String(index).padStart(3, '0')}-${'entry'.repeat(16)}.ts`);
  assert.ok(members.reduce((length, member) => length + member.length + 1, 0) > 32767);
  for (const member of members) write(f.root, member, '// included\n');
  write(f.root, 'src/bulk/.env', 'excluded\n');
  const revision = f.commit(), output = path.join(f.base, 'windows-size');
  const trace = path.join(f.base, 'archive.trace');
  const archive = spawnSync(process.execPath, [path.join(f.root, 'scripts/package-windows.mjs'), '--commit', revision, '--output', output],
    { cwd: f.root, encoding: 'utf8', env: { ...process.env, GIT_TRACE: trace } });
  assert.equal(archive.status, 0, archive.stderr);
  const command = fs.readFileSync(trace, 'utf8').split('\n').find(line => line.includes('built-in: git') && line.includes(' archive --format=zip'));
  assert.ok(command);
  assert.ok(command.length < 32767, `git archive invocation used ${command.length} characters`);
  const manifest = JSON.parse(fs.readFileSync(path.join(output, 'manifest.json'), 'utf8'));
  const entries = zipFiles(fs.readFileSync(path.join(output, manifest.archive.name)));
  for (const member of members) assert.equal(entries.get(manifest.prefix + member)?.toString(), '// included\n');
  assert.equal(entries.has(manifest.prefix + 'src/bulk/.env'), false);
});
test('current docs agree on Codex trainer/report, model/effort, ephemeral, ComputerUse and pending QA', () => {
  for (const name of ['README.md', 'docs/windows-start.md', 'docs/windows-coach-report-solarized.md']) {
    const body = fs.readFileSync(path.join(repo, name), 'utf8');
    for (const value of ['gpt-6.1-sol', 'medium', '--ephemeral', 'ChatGPT', 'ComputerUse', 'PENDING_FINAL_QA']) assert.ok(body.includes(value), `${name}: ${value}`);
    assert.match(body, /bez (dodatkowego |nowego )?klucza|nie wymaga klucza/i);
    assert.doesNotMatch(body, /Codex jako CoachProvider nie oznacza Codex do raportu/);
  }
});

const recoveryFiles = ['tests/snapshots/snapshot-crash.test.ts', 'tests/snapshots/snapshot-child.ts', 'tests/snapshots/helpers.ts'];
test('Windows recovery selection resolves existing suite and mandatory package/copy closure', () => {
  const ps = fs.readFileSync(path.join(repo, 'scripts/windows-verify.ps1'), 'utf8');
  const selected = /\$RecoveryTests = @\(([^)]+)\)/.exec(ps);
  assert.ok(selected, 'explicit mandatory recovery selection');
  assert.deepEqual([...selected[1].matchAll(/'([^']+)'/g)].map(m => m[1]), [recoveryFiles[0]]);
  assert.match(ps, /Invoke-NodeCheck 'snapshot-recovery' \(@\('--import','tsx','--test'\) \+ \$Recovery\)/);
  assert.doesNotMatch(ps, /tests\/core\/recovery\.test\.ts/);
  assert.match(ps, /if \(\$env:OS -ne 'Windows_NT'\)/, 'Windows-only guard unchanged');
  for (const name of recoveryFiles) {
    assert.ok(fs.statSync(path.join(repo, name)).isFile(), name);
    assert.ok(requiredFiles.includes(name), `mandatory verifier input: ${name}`);
    assert.ok(allowedSource(name), `finite allowlist: ${name}`);
  }
  // Existing suite's local support references, not a replacement or dummy recovery test.
  const suite = fs.readFileSync(path.join(repo, recoveryFiles[0]), 'utf8');
  assert.match(suite, /from '\.\/helpers'/); assert.match(suite, /new URL\('\.\/snapshot-child\.ts'/);
});
for (const name of recoveryFiles) test(`packager refuses missing mandatory recovery input ${name}`, t => {
  const f = fixture(t); fs.unlinkSync(path.join(f.root, name)); f.revision = f.commit();
  const output = path.join(f.base, 'rejected'); pack(f, ['--output', output], 1);
  assert.equal(fs.existsSync(output), false);
});

test('operator configuration nested inside sources cannot leak into the Windows source ZIP',t=>{
  const f=fixture(t);
  const local=['src/.codex/auth.json','src/.npmrc','tests/.CODEX/private.json','examples/nested/.codex/config.json'];
  for(const name of local) write(f.root,name,'synthetic local configuration');
  const revision=f.commit();
  const list=runPackageWindows(['--commit',revision,'--list'],f.root).trim().split('\n');
  for(const name of local){
    assert.equal(list.includes(name),false,name);
    assert.equal(allowedSource(name),false,name);
  }
});

const nativeLeaseFiles = ['tests/journal-lease-native/lease.test.ts', 'tests/journal-lease-native/lease-child.ts'];
test('Windows native lease regression is mandatory with exact suite and child closure (static wiring only)', () => {
  const ps = fs.readFileSync(path.join(repo, 'scripts/windows-verify.ps1'), 'utf8');
  const selected = /\$LeaseTests = @\(([^)]+)\)/.exec(ps);
  assert.ok(selected, 'explicit mandatory native lease selection');
  assert.deepEqual([...selected[1].matchAll(/'([^']+)'/g)].map(m => m[1]), [nativeLeaseFiles[0]]);
  assert.match(ps, /if \(-not \(Test-Path -LiteralPath \$File -PathType Leaf\)\) \{ throw 'Missing required native lease test; cannot claim Windows PASS\.'/);
  assert.match(ps, /Invoke-NodeCheck 'journal-lease-native' \(@\('--import','tsx','--test'\) \+ \$Lease\)/);
  for (const name of nativeLeaseFiles) {
    assert.ok(fs.statSync(path.join(repo, name)).isFile(), name);
    assert.ok(requiredFiles.includes(name), `mandatory verifier input: ${name}`);
    assert.ok(allowedSource(name), `finite allowlist: ${name}`);
  }
  const suite = fs.readFileSync(path.join(repo, nativeLeaseFiles[0]), 'utf8');
  assert.match(suite, /new URL\('\.\/lease-child\.ts'/);
  // The original six checks stay required; this is an additive seventh check.
  for (const name of ['node-version', 'npm-ci', 'tsc', 'build', 'execution', 'snapshot-recovery']) {
    assert.ok(ps.includes(`Invoke-NodeCheck '${name}'`), name);
  }
});
for (const name of nativeLeaseFiles) test(`packager refuses missing mandatory native lease input ${name}`, t => {
  assert.ok(requiredFiles.includes(name), name);
  const f = fixture(t); fs.unlinkSync(path.join(f.root, name)); f.revision = f.commit();
  const output = path.join(f.base, 'rejected'); pack(f, ['--output', output], 1);
  assert.equal(fs.existsSync(output), false);
});

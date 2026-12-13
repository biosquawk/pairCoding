import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { boundedSelection, boundedFiles, sourceInventory, sourceRoots, assertLcovInventory } from '../../scripts/coverage-policy.mjs';
import { selectTests, testArguments } from '../../scripts/runtime-test.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const json = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
const write = (dir, name, body) => { const file = path.join(dir, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); };

test('coverage preserves the full inventory partition independently of the daily selection', () => {
  const canonical = selectTests(root), selection = boundedSelection(root);
  assert.equal(json('package.json').scripts.test, 'node scripts/runtime-test.mjs');
  assert.equal(new Set(boundedFiles).size, boundedFiles.length);
  assert.ok(selection.notRun.length > 0);
  assert.deepEqual(new Set([...selection.active, ...selection.notRun]), new Set([...canonical.active,...canonical.notRun]));
  assert.ok(selection.active.includes('tests/runtime-prepare-cli/public.test.mjs'));
  assert.ok(canonical.notRun.includes('tests/runtime-prepare-cli/public.test.mjs'));
  for (const group of testArguments(selection, 2)) {
    assert.ok(group.args.some(arg => /^--test-concurrency=[12]$/.test(arg)));
    if (group.lane === 'tsx') assert.deepEqual(group.args.slice(0, 2), ['--import', 'tsx']);
    else assert.ok(!group.args.includes('tsx'));
    assert.ok(!group.args.includes('--test-skip-pattern'));
  }
});
test('long Windows command lines split without losing or repeating any test file', () => {
  const tsx = Array.from({length: 300}, (_, i) => `tests/with spaces/${'x'.repeat(90)}/case ${i}.test.ts`);
  const groups = testArguments({ tsx, nativeMjs: [] });
  assert.ok(groups.length > 1);
  assert.deepEqual(groups.flatMap(g => g.args.filter(arg => arg.endsWith('.ts'))), tsx);
  for (const group of groups) {
    assert.ok(group.args.includes('--import'));
    assert.ok(group.args.map(arg => JSON.stringify(arg)).join(' ').length < 23000);
  }
});
test('QG and c8 cover identical production roots including tooling, no complexity exclusions', () => {
  const config = json('.c8rc.json'), runner = json('.quality-runner.json');
  assert.equal(config.all, true);
  assert.equal(config['exclude-after-remap'], true);
  assert.deepEqual(json('.quality-policy.json').source_roots, sourceRoots);
  assert.deepEqual(config.include, sourceRoots.map(r => ['src', 'scripts'].includes(r) ? r + '/**' : r));
  assert.deepEqual(config.exclude, ['**/*.d.ts', '**/*.d.mts', '**/*.d.cts', '**/*.test.*', '**/*.spec.*']);
  const scripts = json('package.json').scripts;
  assert.equal(scripts.coverage, 'node scripts/coverage.mjs');
  assert.equal(scripts['test:coverage'], scripts.coverage + ' --tests');
  for (const lang of ['javascript', 'typescript']) {
    assert.equal(runner[lang].coverage_command, undefined, 'use the shared Node coverage runner');
    assert.deepEqual(runner[lang].test_command, ['node', 'scripts/coverage.mjs', '--tests']);
    assert.deepEqual(runner[lang].coverage_reports, ['coverage/lcov.info']);
  }
  const inventory = sourceInventory(root);
  for (const file of ['src/App.tsx', 'src/server/index.ts', 'scripts/package-windows.mjs', 'vite.config.ts', 'java-puzzlers/prepare-tasks.mjs']) assert.ok(inventory.included.includes(file));
  assert.ok(inventory.included.length > 150);
});
test('inventory rejects missing/extra/duplicate LCOV and unknown production sources', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-boundary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  write(dir, 'src/new.ts', 'export const uncovered = 1;\n');
  write(dir, 'examples/task/main.ts', 'export const task = 1;\n');
  const inventory = sourceInventory(dir);
  assert.deepEqual(inventory.included, ['src/new.ts']);
  assert.equal(inventory.excluded.length, 1);
  assert.throws(() => assertLcovInventory('', inventory, dir), /missing/);
  assert.throws(() => assertLcovInventory('SF:src/new.ts\nSF:other.ts\n', inventory, dir), /unexpected/);
  assert.throws(() => assertLcovInventory('SF:src/new.ts\nSF:src/new.ts\n', inventory, dir), /duplicates/);
  assert.equal(assertLcovInventory('SF:src/new.ts\n', inventory, dir).sourceFiles, 1);
  write(dir, 'unclassified.ts', 'export const platform = 1;\n');
  assert.throws(() => sourceInventory(dir), /Unclassified source/);
});
test('real c8 maps TS/TSX lines and retains a never-imported production TSX at measured zero', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-maps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  write(dir, 'package.json', '{"type":"module"}');
  write(dir, 'tsconfig.json', '{"compilerOptions":{"jsx":"react"}}');
  write(dir, 'src/branch.ts', 'export function choose(n: number) {\n  if (n > 0) return "positive";\n  return "other";\n}\n');
  write(dir, 'src/view.tsx', 'const React = { createElement: (tag: string) => ({tag}) };\nexport const View = () => <main/>;\n');
  write(dir, 'src/never.tsx', 'export const Never = () => <aside/>;\n');
  write(dir, 'run.test.ts', 'import test from "node:test"; import assert from "node:assert/strict"; import {choose} from "./src/branch.ts"; import {View} from "./src/view.tsx"; test("mapped", () => { assert.equal(choose(1), "positive"); assert.equal(View().tag, "main"); });');
  write(dir, '.c8rc.json', JSON.stringify({ ...json('.c8rc.json'), include: ['src/**'] }));
  // This fixture launches an independent test runner, not a nested Node test context.
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [path.join(root, 'node_modules/c8/bin/c8.js'), '--config', '.c8rc.json',
    process.execPath, '--import', pathToFileURL(path.join(root, 'node_modules/tsx/dist/loader.mjs')).href,
    '--test', 'run.test.ts'], { cwd: dir, encoding: 'utf8', timeout: 20_000, env });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lcov = fs.readFileSync(path.join(dir, 'coverage/lcov.info'), 'utf8');
  assert.equal(assertLcovInventory(lcov, sourceInventory(dir), dir).sourceFiles, 3);
  const summary = JSON.parse(fs.readFileSync(path.join(dir, 'coverage/coverage-summary.json'), 'utf8'));
  assert.equal(summary[path.join(dir, 'src/never.tsx')].lines.pct, 0);
  assert.equal(summary[path.join(dir, 'src/view.tsx')].lines.pct, 100);
  const records = lcov.split('end_of_record');
  // V8 ranges on tsx's compact output may mark a whole line as executed.
  // The unexecuted branch must still map to its ORIGINAL TS line, not generated JS.
  assert.match(records.find(r => r.includes('SF:src/branch.ts')), /BRDA:3,\d+,\d+,0/);
  assert.ok(!lcov.includes('node_modules') && !lcov.includes('run.test.ts'));
});

test('independent test runner removes inherited NODE_TEST_CONTEXT, failures are not swallowed', async t => {
  const { runBounded } = await import('../../scripts/coverage.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-context-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  write(dir, 'independent.test.mjs', 'import test from "node:test"; import assert from "node:assert/strict"; test("intentional negative control", () => assert.equal(1, 2));');
  const env = { ...process.env, NODE_TEST_CONTEXT: 'child-v8' };
  delete env.NODE_TEST_CONTEXT;
  await assert.rejects(runBounded(process.execPath, ['--test', 'independent.test.mjs'], {
    cwd: dir, env, stdio: 'ignore', timeout: 3000,
  }), /"status":1/);
  await assert.rejects(runBounded(path.join(dir, 'missing-executable'), [], {
    cwd: dir, stdio: 'ignore', timeout: 3000,
  }), /ENOENT/);
  await assert.rejects(runBounded(process.execPath, [], { timeout: 0 }), /Positive execution timeout/);
});

test('a failed c8 start preserves its cause and removes reports from the previous coverage run', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-failed-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const script of ['coverage.mjs', 'coverage-policy.mjs', 'runtime-test.mjs', 'runtime-test-policy.mjs']) {
    write(dir, 'scripts/' + script, fs.readFileSync(path.join(root, 'scripts', script)));
  }
  write(dir, '.quality-policy.json', '{"test_timeout":5}');
  for (const file of boundedFiles) write(dir, file, '');
  const stale = ['coverage/lcov.info', 'coverage/inventory.json', 'coverage/selection.json', 'coverage/measurement.json',
    'target/surefire-reports/paircoach-coverage/surefire-reports/TEST-paircoach-tsx.xml'];
  for (const file of [...stale, 'target/surefire-reports/TEST-java.xml']) write(dir, file, 'previous report');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ['scripts/coverage.mjs'], { cwd: dir, encoding: 'utf8', env, timeout: 10_000 });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /Coverage\/baseline execution failed:.*"status":1/);
  assert.match(run.stderr, /Cannot find module .*node_modules.*c8/);
  for (const file of stale) assert.equal(fs.existsSync(path.join(dir, file)), false, file);
  assert.equal(fs.readFileSync(path.join(dir, 'target/surefire-reports/TEST-java.xml'), 'utf8'), 'previous report');
});

for (const failing of [false,true]) test('coverage cleanup propagates failure without hiding '+(failing?'a failed case':'the successful test outcome'), async t => {
  const {runCoverageGroups} = await import('../../scripts/coverage.mjs');
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-cleanup-'));
  const remove = fs.rmSync.bind(fs);
  t.after(() => remove(checkout, {recursive:true,force:true}));
  const groups = ['tsx','nativeMjs'].map(lane => {
    const file = 'tests/'+lane+'.test.mjs';
    const body = failing && lane === 'tsx' ? "throw Error('independent test fault')" : '';
    write(checkout, file, "import test from 'node:test';test('real case',()=>{"+body+"});");
    return {lane,args:['--test',file]};
  });
  let removed = false;
  t.mock.method(fs,'rmSync',(file,options)=>{
    remove(file,options);
    if (path.basename(file).startsWith('coverage-witness-')) {
      removed = true;
      throw Object.assign(Error('cleanup acknowledgement lost'),{code:'EIO'});
    }
  });
  const notes=[];
  t.mock.method(console,'error',message=>notes.push(message));
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    await assert.rejects(runCoverageGroups(checkout,groups), failing ? /Coverage test failure in tsx[\s\S]*real case/ : /cleanup acknowledgement lost/);
  } finally {
    if (context !== undefined) process.env.NODE_TEST_CONTEXT=context;
  }
  assert.equal(removed,true);
  if (failing) assert.match(notes.join(' '),/cleanup acknowledgement lost/);
});

test('a malformed JUnit event invalidates the witness while leaving the shared test stream draining', async t => {
  const { writeJunitWitness } = await import('../../scripts/coverage.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-invalid-reporter-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const invalid of [null, { type: 'test:start', data: null }, { type: 'test:summary', data: { file: 42 } }]) {
    let drained = false;
    async function* events() {
      yield invalid;
      yield { type: 'test:diagnostic', data: { message: 'after malformed event' } };
      drained = true;
    }
    for await (const _ of writeJunitWitness(events(), {
      lane: 'invalid', files: [path.join(dir, 'fixture.test.mjs')], output: path.join(dir, 'witness'),
    })) { assert.fail('The witness must not write to the test stream'); }
    assert.equal(drained, true);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('JUnit also records the real programmatic Node test stream in the instrumented process', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-programmatic-reporter-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const file = path.join(dir,'sample.test.mjs'), output = path.join(dir,'witness');
  const reporter = pathToFileURL(path.join(root,'scripts/coverage.mjs')).href;
  write(dir,'sample.test.mjs',`
    import test from 'node:test';
    import assert from 'node:assert/strict';
    test.describe('nested results',()=>{
      test('works',()=>assert.equal(1,1));
      test('nested failure',()=>assert.equal(2,3));
    });
    test('skipped', {skip:true},()=>{});
    test('deferred requirement', {todo:'pending requirement'},()=>{ throw new Error('incomplete'); });
    test('fails',()=>assert.equal(1,2));
    test('errors',()=>{throw new Error('test failure');});
    test('times out', {timeout:10}, async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });
  `);
  write(dir,'run.mjs',`
    import {run} from 'node:test';
    import {writeJunitWitness} from ${JSON.stringify(reporter)};
    const files=[${JSON.stringify(file)}];
    for await(const unused of writeJunitWitness(run({files}),{
      lane:'programmatic',files,output:${JSON.stringify(output)}
    })) {}
  `);
  const env = {...process.env};
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath,['run.mjs'],{cwd:dir,env,encoding:'utf8',timeout:10_000});
  assert.equal(result.status,0,result.stdout+result.stderr);
  const xml = fs.readFileSync(output+'.fail','utf8');
  assert.match(xml,/tests="7" failures="2" errors="2" skipped="2"/);
  assert.match(xml,/name="nested results &gt; works"/);
  assert.match(xml,/name="nested results &gt; nested failure".*<failure /);
  assert.match(xml, /name="deferred requirement"[^\n]*<skipped message="TODO: pending requirement"\/>/);
  assert.match(xml, /name="times out"[^\n]*<error[^\n]*test timed out/);
  for (const name of ['skipped','fails','errors']) assert.match(xml,new RegExp(`name="${name}"`));
  assert.equal(fs.existsSync(output+'.pass'),false);
});

test('bounded coverage starts both lanes with temporary fixtures outside the checkout', async t => {
  const { runCoverageGroups } = await import('../../scripts/coverage.mjs');
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-checkout-'));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  const internal = path.join(checkout, 'target', 'quality-tmp');
  fs.mkdirSync(internal, { recursive: true });
  const existing = new Map(['TMPDIR', 'TMP', 'TEMP', 'NODE_TEST_CONTEXT'].map(name => [name, process.env[name]]));
  Object.assign(process.env, { TMPDIR: internal, TMP: internal, TEMP: internal });
  delete process.env.NODE_TEST_CONTEXT;
  try {
    const groups = ['tsx', 'nativeMjs'].map(lane => {
      const file = `tests/${lane}.test.mjs`;
      const peer = lane === 'tsx' ? 'nativeMjs' : 'tsx';
      write(checkout, file, `import test from 'node:test';
        import {existsSync, writeFileSync, realpathSync} from 'node:fs';
        import {isAbsolute, relative, sep} from 'node:path';
        import {tmpdir} from 'node:os';
        import {setTimeout as delay} from 'node:timers/promises';
        import assert from 'node:assert/strict';
        test('fixture directory outside the package', async () => {
          const dir = realpathSync(tmpdir());
          const path = relative(realpathSync(process.cwd()), dir);
          assert.ok(isAbsolute(path) || path.startsWith('..' + sep));
          writeFileSync(${JSON.stringify(lane + '.tmp')}, dir);
          const deadline = Date.now() + 5000;
          while (!existsSync(${JSON.stringify(peer + '.tmp')})) {
            assert.ok(Date.now() < deadline, 'peer lane did not start');
            await delay(20);
          }
        });`);
      return { lane, args: ['--test', file] };
    });
    await runCoverageGroups(checkout, groups);
    for (const { lane } of groups) assert.equal(fs.existsSync(fs.readFileSync(path.join(checkout, lane + '.tmp'), 'utf8')), false);
  } finally {
    for (const [name, value] of existing) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('bounded coverage removes owned immutable inputs without following directory symlinks', { skip: process.platform === 'win32' }, async t => {
  const { runCoverageGroups } = await import('../../scripts/coverage.mjs');
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-immutable-'));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  const external = path.join(checkout, 'external');
  fs.mkdirSync(external, { mode: 0o500 });
  const lanes = ['tsx', 'nativeMjs'].map(lane => {
    const file = `tests/${lane}.test.mjs`;
    write(checkout, file, `import test from 'node:test';
      import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
      test('leave an immutable input like the executor after a premature exit', () => {
        const dir=fs.mkdtempSync(path.join(os.tmpdir(),'${lane}-'));
        fs.writeFileSync(path.join(dir,'source'), 'read-only input');
        fs.symlinkSync(${JSON.stringify(external)}, path.join(dir,'external'), 'dir');
        fs.chmodSync(dir, 0o500);
        fs.writeFileSync(${JSON.stringify(lane + '.tmp')}, dir);
      });`);
    return { lane, args: ['--test', file] };
  });
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try { await runCoverageGroups(checkout, lanes); }
  finally { if (context !== undefined) process.env.NODE_TEST_CONTEXT = context; }
  for (const { lane } of lanes) {
    const dir = fs.readFileSync(path.join(checkout, lane + '.tmp'), 'utf8');
    assert.equal(fs.existsSync(dir), false, dir);
  }
  assert.equal(fs.statSync(external).mode & 0o777, 0o500);
});

test('bounded coverage publishes an additional batch without dropping its lane or test filter', async t => {
  const { runCoverageGroups } = await import('../../scripts/coverage.mjs');
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-batches-'));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  const files = ['tests/ordinary.test.mjs', 'tests/filtered.test.mjs', 'tests/native.test.mjs'];
  for (const file of files) write(checkout, file, "import test from 'node:test'; test('active case', () => {});");
  fs.appendFileSync(path.join(checkout, files[1]), "\ntest('retired case', () => { throw Error('unexpected execution'); });\n");
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    await runCoverageGroups(checkout, [
      { lane: 'tsx', args: ['--test', files[0]] },
      { lane: 'tsx', args: ['--test', '--test-skip-pattern', '^retired case$', files[1]] },
      { lane: 'nativeMjs', args: ['--test', files[2]] },
    ]);
  } finally {
    if (context !== undefined) process.env.NODE_TEST_CONTEXT = context;
  }
  const directory = path.join(checkout, 'target/surefire-reports/paircoach-coverage/surefire-reports');
  assert.deepEqual(fs.readdirSync(directory).sort(), [
    'TEST-paircoach-nativeMjs.xml', 'TEST-paircoach-tsx-2.xml', 'TEST-paircoach-tsx.xml',
  ]);
  const additional = fs.readFileSync(path.join(directory, 'TEST-paircoach-tsx-2.xml'), 'utf8');
  assert.match(additional, /tests="1" failures="0" errors="0" skipped="0"/);
  assert.match(additional, /name="active case" classname="tests\/filtered.test.mjs"/);
  assert.doesNotMatch(additional, /retired case/);
});

test('bounded coverage reports the failed case alongside its preserved JUnit evidence', async t => {
  const { runCoverageGroups } = await import('../../scripts/coverage.mjs');
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-failure-'));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  const groups = ['tsx', 'nativeMjs'].map(lane => {
    const file = `tests/${lane}.test.mjs`;
    const body = lane === 'tsx' ? '' : `
      test('asserted & failed', () => assert.equal(1, 2));
      test('internal error', () => { throw Error('internal failure detail'); });
      test('skip', { skip: 'wait <1' }, () => {});
      test('todo', { todo: 'later' }, () => {});
    `;
    write(checkout, file, `import { describe, test } from 'node:test';
      import assert from 'node:assert/strict';
      describe('coverage fixture ${lane}', () => { ${body} });`);
    if (lane === 'tsx') fs.appendFileSync(path.join(checkout, file), '\ntest("passing control", () => {});');
    return { lane, args: ['--test', file] };
  });
  const oldContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    await assert.rejects(runCoverageGroups(checkout, groups), error => {
      assert.match(error.message, /tests\/nativeMjs\.test\.mjs: coverage fixture nativeMjs/);
      assert.doesNotMatch(error.message, /internal failure detail/);
      return true;
    });
    const witness = path.join(checkout, 'target/surefire-reports/paircoach-coverage/surefire-reports/TEST-paircoach-nativeMjs.xml');
    const xml = fs.readFileSync(witness, 'utf8');
    assert.match(xml, /tests="4" failures="1" errors="1" skipped="2"/);
    assert.match(xml, /coverage fixture nativeMjs &gt; asserted &amp; failed.*<failure /);
    assert.match(xml, /coverage fixture nativeMjs &gt; internal error.*<error /);
    assert.match(xml, /<skipped message="wait &lt;1"/);
    assert.match(xml, /<skipped message="TODO: later"/);
  } finally {
    if (oldContext !== undefined) process.env.NODE_TEST_CONTEXT = oldContext;
  }
});

test('timeout kills the owned SIGTERM-resistant child and grandchild; success also cleans orphan', { skip: process.platform === 'win32' }, async t => {
  const { runBounded } = await import('../../scripts/coverage.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-timeout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const alive = pid => {
    try {
      process.kill(pid, 0);
      // A zombie is terminated, pending reaping by the container's PID 1.
      if (process.platform === 'linux' && /\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))) return false;
      return true;
    } catch (error) { if (error.code === 'ESRCH' || error.code === 'ENOENT') return false; throw error; }
  };
  write(dir, 'tree.mjs', `import fs from 'node:fs'; import {spawn} from 'node:child_process';
    process.on('SIGTERM', () => {});
    fs.writeFileSync('parent.pid', String(process.pid));
    const child = spawn(process.execPath, ['-e', "require('node:fs').writeFileSync('grandchild.pid', String(process.pid)); process.on('SIGTERM', () => {}); setInterval(()=>{}, 100)"], {stdio:'ignore'});
    if (process.argv[2] === 'orphan') { child.unref(); setTimeout(() => process.exit(0), 300); }
    else setInterval(()=>{}, 100);`);
  const start = Date.now();
  await assert.rejects(runBounded(process.execPath, ['tree.mjs'], { cwd: dir, timeout: 1000, stdio: 'ignore' }), error => error.timedOut === true);
  assert.ok(Date.now() - start < 4000, 'deadline must not wait for SIGTERM-resistant descendants');
  for (const file of ['parent.pid', 'grandchild.pid']) assert.equal(alive(Number(fs.readFileSync(path.join(dir, file)))), false, file);
  await runBounded(process.execPath, ['tree.mjs', 'orphan'], { cwd: dir, timeout: 3000, stdio: 'ignore' });
  assert.equal(alive(Number(fs.readFileSync(path.join(dir, 'grandchild.pid')))), false, 'normal-exit orphan');
});

test('outer coverage timeout also kills a nested lane and its descendants in the owner group', { skip: process.platform === 'win32' }, async t => {
  const { runBounded } = await import('../../scripts/coverage.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-nested-timeout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const moduleUrl = pathToFileURL(path.join(root, 'scripts/coverage.mjs')).href;
  write(dir, 'nested.mjs', `import {runBounded} from ${JSON.stringify(moduleUrl)};
    await runBounded(process.execPath, ['-e', "require('node:fs').writeFileSync('nested.pid', String(process.pid)); process.on('SIGTERM',()=>{}); const c=require('node:child_process').spawn(process.execPath,['-e',\\\"require('node:fs').writeFileSync('leaf.pid', String(process.pid)); process.on('SIGTERM',()=>{}); setInterval(()=>{},100)\\\"],{stdio:'ignore'}); setInterval(()=>{},100)"], {cwd:process.cwd(), timeout:5000, inheritGroup:true, stdio:'ignore'});`);
  await assert.rejects(runBounded(process.execPath, ['nested.mjs'], { cwd: dir, timeout: 1000, stdio: 'ignore' }), error => error.timedOut === true);
  for (const name of ['nested.pid', 'leaf.pid']) {
    const pid = Number(fs.readFileSync(path.join(dir, name)));
    try {
      process.kill(pid, 0);
      assert.ok(process.platform === 'linux' && /\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')), `${name} still running`);
    } catch (error) { if (error.code !== 'ESRCH' && error.code !== 'ENOENT') throw error; }
  }
});

test('cleanup waits for termination after signalling and rejects an unconfirmed cleanup', { skip: process.platform === 'win32' }, async t => {
  const { runBounded } = await import('../../scripts/coverage.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-cleanup-confirmation-'));
  const kill = process.kill.bind(process);
  const groups = new Set(), pending = new Set();
  t.after(() => {
    t.mock.restoreAll();
    for (const timer of pending) clearTimeout(timer);
    for (const group of groups) {
      try { kill(group, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  write(dir, 'orphan.mjs', `import fs from 'node:fs'; import {spawn} from 'node:child_process';
    const child = spawn(process.execPath, ['-e', "require('node:fs').writeFileSync('leaf.pid', String(process.pid)); setInterval(()=>{},100)"], {stdio:'ignore'});
    child.unref();
    const timer = setInterval(() => { if (fs.existsSync('leaf.pid')) { clearInterval(timer); process.exit(0); } }, 5);`);
  let suppress = false, signals = 0;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid < 0 && signal === 'SIGKILL') {
      groups.add(pid); signals++;
      // Deterministically model asynchronous signal completion, not a test-side
      // grace period. The immediate postcondition below must still hold.
      if (!suppress) {
        const timer = setTimeout(() => { pending.delete(timer); kill(pid, signal); }, 50);
        pending.add(timer);
      }
      return true;
    }
    return kill(pid, signal);
  });
  await runBounded(process.execPath, ['orphan.mjs'], { cwd: dir, timeout: 3000, stdio: 'ignore' });
  assert.equal(signals, 1);
  const pid = Number(fs.readFileSync(path.join(dir, 'leaf.pid')));
  let running = true;
  try {
    kill(pid, 0);
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      running = !['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]);
    }
  } catch (error) { if (error.code === 'ESRCH' || error.code === 'ENOENT') running = false; else throw error; }
  assert.equal(running, false, 'no grace period after runBounded resolves');

  fs.rmSync(path.join(dir, 'leaf.pid'));
  suppress = true;
  const start = Date.now();
  await assert.rejects(runBounded(process.execPath, ['orphan.mjs'], { cwd: dir, timeout: 3000, stdio: 'ignore' }), /cleanup did not complete/);
  assert.ok(Date.now() - start < 4000, 'unconfirmed cleanup must fail within its bounded budget');
  assert.equal(signals, 2);

  // A cleanup failure during timeout must reject even if the direct child has
  // not emitted exit; timedOut must remain true so no further test lane starts.
  let watchdog;
  try {
    await assert.rejects(Promise.race([
      runBounded(process.execPath, ['-e', 'setInterval(()=>{},100)'], { timeout: 100, stdio: 'ignore' }),
      new Promise((_, reject) => { watchdog = setTimeout(() => reject(Error('cleanup test watchdog expired')), 4000); }),
    ]), error => /cleanup did not complete/.test(error.message) && error.timedOut === true);
  } finally { clearTimeout(watchdog); }
  assert.equal(signals, 3);
});

/** Bounded c8/V8 coverage with TS/TSX source maps; never invokes full npm test. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { testArguments } from './runtime-test.mjs';
import { boundedSelection, sourceInventory, assertLcovInventory } from './coverage-policy.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const report = value => console.log(JSON.stringify(value));
// Reserve time to finish coverage and publish the witness before the MCP deadline.
const policy = JSON.parse(fs.readFileSync(path.join(root, '.quality-policy.json'), 'utf8'));
const deadlineMs = (policy.test_timeout ?? 300) * 1000;
const boundedCoverageMs = deadlineMs - Math.min(10_000, deadlineMs / 10);
const boundedTestMs = boundedCoverageMs - Math.min(20_000, boundedCoverageMs / 10);

// Inspect only membership of our owned group/PID; never signal unrelated processes.
function ownedProcessRunning(pid, inheritGroup) {
  if (process.platform === 'linux') {
    // kill(..., 0) also sees zombies. They have terminated; PID 1 may reap later.
    const entries = inheritGroup ? [String(pid)] : fs.readdirSync('/proc').filter(name => /^\d+$/.test(name));
    return entries.some(entry => {
      try {
        const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        return (inheritGroup || Number(fields[2]) === pid) && !['Z', 'X'].includes(fields[0]);
      } catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return false; throw error; }
    });
  }
  try { process.kill(inheritGroup ? pid : -pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function waitOwnedTermination(pid, inheritGroup) {
  const deadline = performance.now() + 2000;
  while (ownedProcessRunning(pid, inheritGroup)) {
    if (performance.now() >= deadline) throw Error('Owned process cleanup did not complete within 2000 ms');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function killOwnedTree(child, inheritGroup) {
  if (!child.pid) return;
  if (process.platform !== 'win32') {
    // Nested lanes remain in the c8 owner group; the outer runner reaps that
    // group on every exit. A lane timeout first terminates its direct runner.
    try { if (inheritGroup) child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
    await waitOwnedTermination(child.pid, inheritGroup);
    return;
  }
  await new Promise(resolve => {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', shell: false });
    const timer = setTimeout(() => { killer.kill(); child.kill('SIGKILL'); resolve(); }, 2000);
    const done = () => { clearTimeout(timer); child.kill('SIGKILL'); resolve(); };
    killer.once('error', done);
    killer.once('exit', done);
  });
}

export async function runBounded(command, args, { timeout, cwd = root, env = process.env, stdio = 'inherit', inheritGroup = false }) {
  if (!Number.isFinite(timeout) || timeout <= 0) throw Error('Positive execution timeout required');
  const child = spawn(command, args, { cwd, stdio, shell: false, env, detached: process.platform !== 'win32' && !inheritGroup });
  let timedOut = false, cleanup;
  const clean = () => cleanup ??= killOwnedTree(child, inheritGroup).catch(error => { error.timedOut = timedOut; throw error; });
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { timedOut = true; void clean().catch(reject); }, timeout);
    const done = result => { clearTimeout(timer); resolve(result); };
    child.once('error', error => done({ error: error.message }));
    child.once('exit', (status, signal) => done({ status, signal }));
  });
  // Also remove an orphaned descendant after a successful direct child exit.
  await clean();
  if (timedOut || result.error || result.signal || result.status !== 0) {
    const error = Error('Coverage/baseline execution failed: ' + JSON.stringify({ command, args, ...result, timedOut }));
    error.timedOut = timedOut;
    error.testExitCode = result.status;
    throw error;
  }
}
const witnessOptions = 'PAIRCOACH_COVERAGE_JUNIT';
// This module is also preloaded by the runner that enabled the reporter. Node
// has already read NODE_OPTIONS; restore the original environment before it
// spawns test files or any of those files launch their own test runners.
let witnessConfig;
if (process.env[witnessOptions]) {
  witnessConfig = JSON.parse(process.env[witnessOptions]);
  if (witnessConfig.originalNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = witnessConfig.originalNodeOptions;
  delete process.env[witnessOptions];
}
const xmlEscape = value => String(value).toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '�')
  .replace(/[&<>"'\t\n\r]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
    '\t': '&#x9;', '\n': '&#xA;', '\r': '&#xD;' })[char]);
const seconds = ms => (ms / 1000).toFixed(6);
const cancelled = new Set(['cancelledByParent', 'testAborted', 'testTimeoutFailure']);

// Native Node 22 JUnit leaves flat test cases outside counted suites. Use the
// same Node test events, including the single *global* summary, not TAP text.
function caseResult(type, data) {
  if (data.skip) return 'skipped';
  if (data.todo) return 'todo';
  if (type === 'test:pass') return 'passed';
  const failure = data.details.error;
  return cancelled.has(failure?.failureType) ? 'cancelled' : 'failed';
}
// Keep the display path readable without conflating a literal separator with
// a parent/child boundary (including separators that touch a name's edge).
const caseName = ancestry => ancestry.map(({ name }) => name.replace(/\\|(?<=^| )>(?= |$)/g, '\\$&')).join(' > ');
const failureTag = (result, error) =>
  result === 'failed' && error?.cause?.code === 'ERR_ASSERTION' ? 'failure' : 'error';

function caseXml(data, result, name, tag) {
  const error = data.details.error;
  const attrs = `name="${xmlEscape(name)}" classname="${xmlEscape(path.relative(process.cwd(), data.file))}" time="${seconds(data.details.duration_ms)}"`;
  if (result === 'passed') return `  <testcase ${attrs}/>`;
  if (result === 'skipped' || result === 'todo') {
    const note = result === 'todo' ? `TODO: ${data.todo}` : data.skip;
    return `  <testcase ${attrs}><skipped message="${xmlEscape(note)}"/></testcase>`;
  }
  const kind = error?.cause?.name ?? error?.failureType ?? error?.name ?? 'Error';
  return `  <testcase ${attrs}><${tag} type="${xmlEscape(kind)}" message="${xmlEscape(error?.message ?? result)}"/></testcase>`;
}

function recordSummary(state, data) {
  if (data.file !== undefined) return typeof data.file === 'string' && state.missing.delete(path.resolve(data.file));
  state.summary = data;
  return true;
}

function recordTestStart(ancestry, data) {
  if (data.nesting !== ancestry.length || typeof data.name !== 'string') return false;
  ancestry.push(data);
  return true;
}

function matchingTestEnd(data, started, nesting) {
  return !!data.details && data.nesting === nesting && !!started &&
    ['name', 'file', 'line', 'column'].every(key => started[key] === data[key]);
}

function recordTestEnd({ ancestry, counts, cases, problems }, type, data) {
  const started = ancestry.pop();
  if (!matchingTestEnd(data, started, ancestry.length)) return false;
  if (data.nesting === 0) counts.topLevel++;
  if (data.details.type === 'suite') {
    counts.suites++;
    // A descendant failure has its own testcase. An independent suite-level
    // fault cannot be counted without inventing a test.
    return type !== 'test:fail' || !!data.skip || !!data.todo ||
      data.details.error?.failureType === 'subtestsFailed';
  }
  if (data.details.type !== 'test' || typeof data.file !== 'string') return false;
  const result = caseResult(type, data);
  const tag = failureTag(result, data.details.error);
  counts.tests++;
  counts[result]++;
  if (result === 'failed' || result === 'cancelled') problems[tag]++;
  cases.push(caseXml(data, result, caseName([...ancestry, started]), tag));
  return true;
}

function matchingSummary({ missing, ancestry, summary, counts, problems }) {
  if (missing.size || ancestry.length || !summary || counts.tests === counts.skipped + counts.todo) return false;
  return Object.keys(counts).every(key => counts[key] === summary.counts[key]) &&
    summary.success === (problems.failure + problems.error === 0);
}

const witnessEventTypes = new Set(['test:summary', 'test:start', 'test:pass', 'test:fail']);

function recordWitnessEvent(state, event) {
  if (!event || typeof event !== 'object') return false;
  const { type, data } = event;
  if (!witnessEventTypes.has(type)) return true;
  if (state.summary || !data || typeof data !== 'object') return false;
  if (type === 'test:summary') return recordSummary(state, data);
  if (type === 'test:start') return recordTestStart(state.ancestry, data);
  return recordTestEnd(state, type, data);
}

// The CLI loads this secondary native reporter alongside the built-in TAP.
// No output goes to TAP; the parent rejects incomplete/missing staging files.
export default async function* junitWitness(events) {
  yield* writeJunitWitness(events, witnessConfig);
}

export async function* writeJunitWitness(events, config) {
  try {
    const { lane, files = [], output } = config ?? {};
    const missing = new Set(files.map(file => path.resolve(file)));
    const counts = { tests: 0, suites: 0, topLevel: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
    const state = { missing, counts, cases: [], ancestry: [], summary: undefined, problems: { failure: 0, error: 0 } };
    let valid = missing.size > 0 && missing.size === files.length;
    for await (const event of events) {
      // Drain even an invalid stream: returning early would abort Node's shared TAP stream.
      // Node's reporting order (test:start, descendants, test:pass/fail)
      // is depth-first even when tests execute concurrently. Execution-order
      // events such as test:enqueue/complete aren't suitable for this stack.
      if (valid) valid = recordWitnessEvent(state, event);
    }
    if (!valid || !matchingSummary(state)) return;
    const { summary, cases, problems } = state;
    const xml = ['<?xml version="1.0" encoding="UTF-8"?>',
      `<testsuite name="PairCoach coverage ${lane}" tests="${counts.tests}" failures="${problems.failure}" errors="${problems.error}" skipped="${counts.skipped + counts.todo}" time="${seconds(summary.duration_ms)}">`,
      ...cases, '</testsuite>', ''].join('\n');
    fs.writeFileSync(output + '.writing', xml, { flag: 'wx' });
    fs.renameSync(output + '.writing', output + (summary.success ? '.pass' : '.fail'));
  } catch { /* A reporter fault must not replace the Node test result. Parent fails closed. */ }
}

function createFixtureDirectory(root) {
  const checkout = fs.realpathSync(root);
  const temporary = fs.realpathSync(os.tmpdir());
  const relative = path.relative(checkout, temporary);
  const outside = path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
  // Prepare tests reject outputs inside the installed package. The coverage
  // launcher may itself inherit TMPDIR from the checkout's ignored target/.
  return fs.mkdtempSync(path.join(outside ? temporary : path.dirname(checkout), 'paircoach-fixtures-'));
}

function makeOwnedFixtureDirectoriesWritable(directory) {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.()) return;
  if ((stat.mode & 0o700) !== 0o700) fs.chmodSync(directory, 0o700);
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }))
    if (entry.isDirectory()) makeOwnedFixtureDirectoriesWritable(path.join(directory, entry.name));
}

function removeFixtureDirectory(directory) {
  const remove = () => fs.rmSync(directory, { recursive: true, force: true });
  try { remove(); }
  catch (error) {
    if (!['EACCES', 'EPERM'].includes(error.code)) throw error;
    makeOwnedFixtureDirectoriesWritable(directory);
    remove();
  }
}

function summarizeCoverageFailure(file, lane) {
  // The witness emits one testcase per line with escaped attributes. Keep the
  // case identity short enough to survive a later lane and c8's output summary.
  const failed = /^  <testcase name="([^"]*)" classname="([^"]*)" time="[^"]*"><(?:failure|error)\b/gm;
  const cases = Array.from(fs.readFileSync(file, 'utf8').matchAll(failed), ([, name, testFile]) =>
    `${testFile}: ${name}`.slice(0, 240));
  return [`Coverage test failure in ${lane}`, ...cases.slice(0, 6)].join('\n');
}

// Reporting and cleanup can both fail after a test. Keep the primary cause
// and still attempt every remaining cleanup, including the witness directory.
function finishStep(primary, label, action) {
  try { action(); }
  catch (error) {
    if (!primary) return error;
    console.error(label + ': ' + error.message);
  }
  return primary;
}

export async function runCoverageGroups(root, groups, parentFixtureDirectory) {
  const target = path.join(root, 'target');
  const surefire = path.join(target, 'surefire-reports');
  const published = path.join(surefire, 'paircoach-coverage');
  fs.mkdirSync(surefire, { recursive: true });
  fs.rmSync(published, { recursive: true, force: true });
  if (new Set(groups.map(group => group.lane)).size !== 2 ||
      !groups.every(group => ['tsx', 'nativeMjs'].includes(group.lane))) throw Error('Expected both bounded coverage lanes');
  const stage = fs.mkdtempSync(path.join(target, 'coverage-witness-'));
  const reports = path.join(stage, 'paircoach-coverage', 'surefire-reports');
  let tmp, failure;
  try {
    tmp = parentFixtureDirectory ?? createFixtureDirectory(root);
    fs.mkdirSync(reports, { recursive: true });
    // Run the two lanes together but keep batches within each lane sequential.
    // Case filters and command-line length limits can split a lane into batches.
    const originalNodeOptions = process.env.NODE_OPTIONS;
    const nodeOptions = [originalNodeOptions, `--import=${import.meta.url} --test-reporter=tap --test-reporter=${import.meta.url}`,
      '--test-reporter-destination=stdout --test-reporter-destination=stderr'].filter(Boolean).join(' ');
    const deadline = performance.now() + boundedTestMs;
    const runGroup = async (group, witness) => {
      const args = [...group.args];
      args.splice(args.indexOf('--test') + 1, 0, '--test-timeout=150000');
      const files = group.args.filter(arg => /^tests\/.*\.test\.(?:mjs|ts)$/.test(arg));
      const output = path.join(stage, witness);
      let status = 0;
      let failure;
      try {
        await runBounded(process.execPath, args, { cwd: root, timeout: deadline - performance.now(),
          inheritGroup: process.env.PAIRCOACH_COVERAGE_OWNED_GROUP === '1', env: { ...process.env,
            TMPDIR: tmp, TMP: tmp, TEMP: tmp, NODE_OPTIONS: nodeOptions,
            [witnessOptions]: JSON.stringify({ lane: witness, files, output, originalNodeOptions }) } });
      } catch (error) {
        status = error.testExitCode;
        failure = error;
      }
      const completed = output + (status === 0 ? '.pass' : '.fail');
      if (![0, 1].includes(status) || !fs.existsSync(completed))
        throw Error('Incomplete native JUnit witness: ' + witness, { cause: failure });
      const summary = failure ? summarizeCoverageFailure(completed, witness) : undefined;
      fs.renameSync(completed, path.join(reports, `TEST-paircoach-${witness}.xml`));
      return summary;
    };
    const laneTails = new Map();
    const batchCounts = new Map();
    const results = await Promise.allSettled(groups.map(group => {
      const { lane } = group;
      const index = (batchCounts.get(lane) ?? 0) + 1;
      batchCounts.set(lane, index);
      const witness = index === 1 ? lane : `${lane}-${index}`;
      const run = () => runGroup(group, witness);
      const previous = laneTails.get(lane);
      const result = previous ? previous.then(run, run) : run();
      laneTails.set(lane, result);
      return result;
    }));
    const failures = results.flatMap(result => {
      if (result.status === 'fulfilled') return result.value ? [result.value] : [];
      return [result.reason.message, ...(result.reason.cause ? [result.reason.cause.message] : [])];
    });
    // Publish all completed batches in one rename. Existing Java reports in
    // surefire stay untouched, and Surefire readers can discover each witness.
    if (results.every(result => result.status === 'fulfilled')) fs.renameSync(path.dirname(reports), published);
    if (failures.length) throw Error(failures.join('\n'));
  } catch (error) { failure = error; }
  if (tmp && !parentFixtureDirectory)
    failure = finishStep(failure, 'Coverage fixture cleanup also failed', () => removeFixtureDirectory(tmp));
  failure = finishStep(failure, 'Coverage witness cleanup also failed', () => fs.rmSync(stage, { recursive: true, force: true }));
  if (failure) throw failure;
}
async function tests() {
  const selection = boundedSelection(root);
  report(selection);
  // Unlike npm test, coverage executes the TS and native lanes simultaneously.
  await runCoverageGroups(root, testArguments(selection, 2), process.env.PAIRCOACH_COVERAGE_FIXTURES);
}
function clearCoverageReports(directory) {
  fs.mkdirSync(directory, { recursive: true });
  for (const name of ['lcov.info', 'coverage-summary.json', 'coverage-final.json',
    'inventory.json', 'selection.json', 'measurement.json']) {
    fs.rmSync(path.join(directory, name), { force: true });
  }
  // The c8 child may fail before its runner can clear the previous test witness.
  fs.rmSync(path.join(root, 'target/surefire-reports/paircoach-coverage'), { recursive: true, force: true });
}

async function collectCoverage() {
  // The c8 owner terminates its full process group before removing fixtures.
  // Inner lanes may time out while their test children still hold immutable inputs.
  const fixtures = createFixtureDirectory(root);
  let failure;
  try {
    await runBounded(process.execPath, [path.join(root, 'node_modules/c8/bin/c8.js'), '--config', '.c8rc.json',
      process.execPath, 'scripts/coverage.mjs', '--tests'], { timeout: boundedCoverageMs,
      env: { ...process.env, PAIRCOACH_COVERAGE_OWNED_GROUP: '1', PAIRCOACH_COVERAGE_FIXTURES: fixtures } });
  } catch (error) { failure = error; }
  return finishStep(failure, 'Coverage fixture cleanup also failed', () => removeFixtureDirectory(fixtures));
}

function publishCoverageReport(directory, inventory, selection, failure) {
  const lcov = fs.readFileSync(path.join(directory, 'lcov.info'), 'utf8');
  const match = assertLcovInventory(lcov, inventory, root);
  fs.writeFileSync(path.join(directory, 'inventory.json'), JSON.stringify(inventory, null, 2) + '\n');
  fs.writeFileSync(path.join(directory, 'selection.json'), JSON.stringify(selection, null, 2) + '\n');
  fs.writeFileSync(path.join(directory, 'measurement.json'), JSON.stringify({ ...match,
    status: failure ? 'MEASURED_WITH_TEST_FAILURE_NOT_PASS' : 'MEASURED_BOUNDED_SUBSET_NOT_FULL_SUITE', node: process.version,
    platform: process.platform, arch: process.arch, measuredAt: new Date().toISOString(),
    command: 'npm run coverage', selectedTestFiles: selection.active.length, unselectedActiveFiles: selection.notRun.length,
    maps: 'Node via tsx and Chromium via Vite; c8 remaps V8 functions to the original source. Unexecuted source retained by all:true.' }, null, 2) + '\n');
  report(match);
}

async function coverage() {
  const directory = path.join(root, 'coverage');
  clearCoverageReports(directory);
  // Fail before measurement for an unclassified/missing source, never silently shrink scope.
  const inventory = sourceInventory(root);
  const selection = boundedSelection(root);
  const measured = await collectCoverage();
  const failure = finishStep(measured, 'Coverage report unavailable after failed execution',
    () => publishCoverageReport(directory, inventory, selection, measured));
  if (failure) throw failure;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === '--tests') await tests();
    else if (!args.length) await coverage();
    else throw Error('Usage: node scripts/coverage.mjs [--tests]');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

/** Two suites. Discover every standard test and reject an incomplete smoke checkout. */
import fs from 'node:fs';
import path from 'node:path';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isolatedFiles, isStandard, smokeFiles } from './runtime-test-policy.mjs';

function discover(directory, relative, files) {
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const name = relative + '/' + item.name;
    if (item.isSymbolicLink()) throw Error('Symlink in test sources: ' + name);
    if (item.isDirectory()) discover(path.join(directory, item.name), name, files);
    else if (item.isFile() && /\.test\.(ts|mjs)$/.test(item.name)) files.push(name);
  }
}

export function testInventory(root = process.cwd()) {
  const files = [];
  discover(path.join(root, 'tests'), 'tests', files);
  return files.sort();
}

export function selectTests(root = process.cwd(), smoke = false) {
  const files = testInventory(root);
  const active = smoke ? [...smokeFiles] : files.filter(isStandard);
  if (smoke) {
    for (const file of active) if (!files.includes(file)) throw Error('Missing smoke test: ' + file);
  }
  return { ...testLanes(active, smoke), notRun: files.filter(file => !active.includes(file)) };
}

export function testLanes(active, smoke = false) {
  // The selector exercises the TypeScript consumer. Native CLI tests must not inherit tsx.
  const needsTsx = file => file.endsWith('.ts') || file === 'tests/runtime-prepare-cli/prepared-selector.test.mjs';
  const tsx = active.filter(needsTsx);
  const nativeMjs = active.filter(file => !needsTsx(file));
  if (!tsx.length) throw Error('No active ts test sources');
  if (!smoke && !nativeMjs.length) throw Error('No active mjs test sources');
  return { active, tsx, nativeMjs, status: 'SELECTION_ONLY_NOT_TEST_RESULTS' };
}

function batches(lane, files, workers) {
  const parallel = Math.min(availableParallelism(), workers);
  const flags = [...(lane === 'tsx' ? ['--import', 'tsx'] : []), '--test', '--test-concurrency=' + parallel];
  const groups = [];
  let batch = [], length = 0;
  // Stay below the Windows command line limit even when paths require quotes.
  for (const file of files) {
    if (isolatedFiles.has(file)) continue;
    if (length + file.length + 3 > 22000 && batch.length) {
      groups.push({ lane, args: [...flags, ...batch] });
      batch = [];
      length = 0;
    }
    batch.push(file);
    length += file.length + 3;
  }
  if (batch.length) groups.push({ lane, args: [...flags, ...batch] });
  for (const file of files) {
    if (isolatedFiles.has(file)) groups.push({ lane, args: [...flags, file] });
  }
  return groups;
}

export function testArguments(selection, tsWorkers = 5) {
  return [...batches('tsx', selection.tsx, tsWorkers), ...batches('nativeMjs', selection.nativeMjs, 2)];
}

export function runTests(root = process.cwd(), smoke = false) {
  const selection = selectTests(root, smoke);
  const suite = smoke ? 'smoke' : 'standard';
  const start = performance.now();
  console.log(suite + ': ' + selection.active.length + ' files, ' + selection.notRun.length + ' outside this run (see --list)');
  let failed = false;
  for (const group of testArguments(selection)) {
    const result = spawnSync(process.execPath, group.args, { cwd: root, stdio: 'inherit', shell: false });
    if (result.error || result.signal || result.status !== 0) failed = true;
  }
  console.log(suite + ': ' + ((performance.now() - start) / 1000).toFixed(1) + ' s');
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = new Set(process.argv.slice(2));
  for (const arg of options) {
    if (arg !== '--list' && arg !== '--smoke') throw Error('Usage: node scripts/runtime-test.mjs [--smoke] [--list]');
  }
  const smoke = options.has('--smoke');
  if (options.has('--list')) console.log(JSON.stringify(selectTests(process.cwd(), smoke), null, 2));
  else process.exitCode = runTests(process.cwd(), smoke);
}

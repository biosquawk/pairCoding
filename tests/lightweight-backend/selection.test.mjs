import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {selectTests,testArguments,testInventory,testLanes} from '../../scripts/runtime-test.mjs';

test('standard runs every selected product file once and reports all unscheduled files',()=>{
  const selection=selectTests();
  for(const file of ['tests/coach/adapter.test.ts','tests/editor-language/bridge.test.ts','tests/frontend-cutover/live.test.ts','tests/coach/token-usage.test.ts','tests/client/proposal-sync-reconciliation.test.ts','tests/snapshots/snapshot.test.ts'])assert.ok(selection.active.includes(file),file);
  assert.deepEqual([...selection.active,...selection.notRun].sort(),testInventory());
  assert.ok(selection.notRun.includes('tests/runtime-prepare-cli/public.test.mjs'));
  const scheduled=testArguments(selection).flatMap(g=>g.args.filter(arg=>arg.startsWith('tests/')));
  assert.deepEqual(scheduled.sort(),[...selection.active].sort());
});

test('native CLI, TypeScript and isolated process tests use the correct flags',()=>{
  const selection=testLanes(testInventory());
  assert.ok(selection.nativeMjs.includes('tests/runtime-prepare-cli/public.test.mjs'));
  assert.ok(selection.tsx.includes('tests/runtime-prepare-cli/prepared-selector.test.mjs'));
  const groups=testArguments(selection),mixed=groups.find(g=>g.args.includes('tests/runtime-prepare-cli/public.test.mjs'));
  const scheduled=groups.flatMap(g=>g.args.filter(arg=>arg.startsWith('tests/')));
  assert.deepEqual(scheduled.sort(),[...selection.active].sort(),'all active files scheduled exactly once');
  for(const file of ['tests/backend-cutover/execution-composition.test.ts','tests/backend-cutover/http-run-recovery.test.ts','tests/backend-cutover/http-run-report.test.ts',
    'tests/executor-short-process-output/output.test.ts']) {
    const group=groups.find(g=>g.args.includes(file));
    assert.equal(group.args.filter(arg=>arg.startsWith('tests/')).length,1,`${file} must run in its own Node test process`);
    assert.equal(group.args.includes('--test-skip-pattern'),false);
    assert.equal(group.args.some(arg=>arg.startsWith('--test-timeout')),false);
  }
  assert.equal(mixed.args.includes('--import'),false);
  assert.ok(groups.every(g=>!g.args.includes('--test-skip-pattern')));
});

test('smoke covers a real editor, saves, chat and coach activation within the standard suite',t=>{
  const standard=selectTests(),smoke=selectTests(process.cwd(),true);
  assert.ok(smoke.active.length < standard.active.length);
  for(const name of ['client/editor-panel-browser','save-confirmation/autosave-ack','client/chat-ready-session','client/coach-activation']){
    assert.ok(smoke.active.includes('tests/'+name+'.test.ts'),name);
  }
  const scheduled=testArguments(smoke).flatMap(g=>g.args.filter(arg=>arg.startsWith('tests/')));
  assert.deepEqual(scheduled,smoke.active);
  assert.equal(new Set(scheduled).size,scheduled.length);
  assert.ok(scheduled.every(file=>standard.active.includes(file)));
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'smoke-missing-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'tests'));
  assert.throws(()=>selectTests(root,true),/Missing smoke test/);
});

test('an active TS or MJS failure makes the standard command exit nonzero',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'light-selection-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'tests'),{recursive:true});fs.writeFileSync(path.join(root,'package.json'),'{"type":"module"}');
  fs.symlinkSync(fs.realpathSync('node_modules'),path.join(root,'node_modules'),process.platform==='win32'?'junction':'dir');
  fs.writeFileSync(path.join(root,'tests/current.test.ts'),`import test from 'node:test';test("TS",()=>{throw Error('ACTIVE_TS_EXECUTED')});`);
  fs.writeFileSync(path.join(root,'tests/current.test.mjs'),"import test from 'node:test';test('active MJS failure',()=>{throw Error('ACTIVE_MJS_EXECUTED')});");
  // Exact same exported runTests used by npm; worker marker removed for this nested fixture only.
  const env={...process.env};delete env.NODE_TEST_CONTEXT;
  const child=spawnSync(process.execPath,['--input-type=module','-e',`import {runTests} from ${JSON.stringify(new URL('../../scripts/runtime-test.mjs',import.meta.url).href)};process.exitCode=runTests(${JSON.stringify(root)});`],{cwd:root,env,encoding:'utf8'});
  assert.equal(child.status,1,child.stderr);assert.match(child.stdout,/ACTIVE_TS_EXECUTED/);assert.match(child.stdout,/ACTIVE_MJS_EXECUTED/);
  fs.unlinkSync(path.join(root,'tests/current.test.mjs'));assert.throws(()=>selectTests(root),/No active mjs/);
});

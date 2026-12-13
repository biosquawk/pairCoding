import assert from 'node:assert/strict';
import test from 'node:test';
import { MOCK_SCENARIOS } from '../../src/data/mockScenarios';
import { MockBackendSimulator } from '../../src/services/simulator';
import type { CoachEditStep } from '../../src/types/paircoach';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DevSimulatorBar } from '../../src/components/DevSimulatorBar';

test('changing one demo exercise preserves the original and the other open demo', () => {
  const template = structuredClone(MOCK_SCENARIOS[0]);
  const initial = structuredClone(template);
  const first = new MockBackendSimulator();
  const second = new MockBackendSimulator();
  first.loadScenario(template);
  second.loadScenario(template);

  const firstBefore = first.getFullState();
  first.updateProjectSettings({
    ...firstBefore.projectSettings, taskMode: 'CODE_REVIEW',
    taskFilePath: 'review-challenge.md', reviewNotesPath: 'my-notes.md',
  });

  assert.equal(first.getFullState().scenario.taskMode, 'CODE_REVIEW');
  assert.equal(first.getFullState().scenario.capabilities.canRunTests, false);
  assert.deepEqual(second.getFullState().scenario, initial);
  assert.deepEqual(template, initial);

  first.loadScenario(template);
  assert.deepEqual(first.getFullState().scenario, initial);
  assert.equal(first.getFullState().projectSettings.taskMode, initial.taskMode);
  assert.equal(first.getFullState().projectSettings.taskFilePath, initial.taskFilePath);
  assert.equal(first.getFullState().projectSettings.reviewNotesPath, initial.reviewNotesPath);
  assert.ok(first.getFile(initial.taskFilePath));
  assert.throws(() => first.deleteFile(initial.taskFilePath), /pliku systemowego/);
});

test('switching a demo exercise retires the previous run, report, and coach demonstration', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const simulator = new MockBackendSimulator();
  const steps: unknown[] = [];
  t.after(simulator.subscribe('COACH_STEP', (_, step) => steps.push(step)));
  const demo = simulator.startCoachDemonstration([{
    path: simulator.getFullState().activePath, interventionId: 'original-demo', stepIndex: 1, totalSteps: 1,
    range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 }, text: '// Old demo', explanation: '', delayMs: 5,
  }]);
  simulator.runProgram(true);
  simulator.finishExercise('COMPLETED');
  assert.equal(simulator.getFullState().activeRun?.status, 'QUEUED');
  assert.equal(simulator.getFullState().report?.status, 'PENDING');

  simulator.loadScenario(MOCK_SCENARIOS[1]);
  t.mock.timers.tick(5000);
  await demo;
  const current = simulator.getFullState();
  assert.equal(current.scenario.id, MOCK_SCENARIOS[1].id);
  assert.equal(current.activeRun, null);
  assert.equal(current.report, null);
  assert.equal(current.activeProposal, null);
  assert.equal(current.writeOwner, 'STUDENT');
  assert.deepEqual(current.stats, { coachInterventionsCount: 0, userVetoCount: 0, testRunsCount: 0 });
  assert.equal(current.chatEntries.length, 1);
  assert.deepEqual(steps, []);
});

test('a queued demo run remains cancelled after its start callback', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const simulator = new MockBackendSimulator();
  simulator.runProgram(false);
  assert.equal(simulator.getFullState().activeRun?.status, 'QUEUED');
  simulator.stopExecution();
  t.mock.timers.tick(400);
  assert.equal(simulator.getFullState().activeRun?.status, 'CANCELLED');
});

test('a demo run reports on the solution present when it was queued', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const simulator = new MockBackendSimulator();
  const file = 'src/solution.ts';
  simulator.updateFileContent(file, 'for (let j = i + 1; j < length; j++) {}');
  simulator.runProgram(true);
  t.mock.timers.tick(400);
  simulator.updateFileContent(file, 'const index = new Map();');
  t.mock.timers.tick(1800);
  assert.equal(simulator.getFullState().activeRun?.testOutcome, 'FAILED');
  assert.equal(simulator.getFullState().activeRun?.workspaceChangedDuringRun, true);

  simulator.runProgram(true);
  t.mock.timers.tick(400);
  t.mock.timers.tick(1800);
  assert.equal(simulator.getFullState().activeRun?.testOutcome, 'PASSED');
  assert.equal(simulator.getFullState().activeRun?.workspaceChangedDuringRun, false);
  simulator.renameFile(file, 'src/solution-draft.ts');
  t.mock.timers.tick(1000);
  assert.equal(simulator.getFullState().activeProposal, null);
});

test('switching demo exercises discards a pending suggestion to finish the previous one', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const simulator = new MockBackendSimulator();
  simulator.updateFileContent('src/solution.ts', 'const result = new Map();');
  simulator.runProgram(true);
  t.mock.timers.tick(400);
  t.mock.timers.tick(1800);
  assert.equal(simulator.getFullState().activeRun?.testOutcome, 'PASSED');
  simulator.loadScenario(MOCK_SCENARIOS[1]);
  t.mock.timers.tick(1000);
  assert.equal(simulator.getFullState().activeProposal, null);
});

test('the default review demonstration selects the notes and releases the editor after both steps', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const simulator = new MockBackendSimulator();
  const scenario = MOCK_SCENARIOS[1];
  simulator.loadScenario(scenario);
  simulator.setActivePath(scenario.taskFilePath);
  const steps: CoachEditStep[] = [];
  t.after(simulator.subscribe('COACH_STEP', (_, step) => steps.push(step)));

  const demo = simulator.startCoachDemonstration();
  assert.equal(simulator.getFullState().activePath, scenario.reviewNotesPath);
  assert.equal(simulator.getFullState().writeOwner, 'COACH');
  t.mock.timers.tick(1400);
  await Promise.resolve();
  t.mock.timers.tick(1600);
  await demo;

  assert.deepEqual(steps.map(step => [step.path, step.stepIndex]), [
    [scenario.reviewNotesPath, 1],
    [scenario.reviewNotesPath, 2],
  ]);
  assert.equal(simulator.getFullState().writeOwner, 'STUDENT');
});

test('a demo opened from the task uses the renamed implementation file', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const simulator = new MockBackendSimulator();
  const renamed = 'src/working-solution.ts';
  simulator.renameFile('src/solution.ts', renamed);
  simulator.setActivePath(simulator.getFullState().projectSettings.taskFilePath);
  const paths: string[] = [];
  t.after(simulator.subscribe('COACH_STEP', (_, step: CoachEditStep) => paths.push(step.path)));

  const demo = simulator.startCoachDemonstration();
  assert.equal(simulator.getFullState().activePath, renamed);
  for (const delay of [1400, 1600, 1200]) {
    t.mock.timers.tick(delay);
    await Promise.resolve();
  }
  await demo;
  assert.deepEqual(paths, [renamed, renamed, renamed]);
  assert.equal(simulator.getFullState().writeOwner, 'STUDENT');
});

test('a demo restore uses the file in the proposal after switching tabs', () => {
  const simulator = new MockBackendSimulator();
  const original = 'src/solution.ts';
  const other = 'src/solution.test.ts';
  const baseline = simulator.getFile(original)!.content;
  simulator.updateFileContent(original, '// Draft in the proposed file');
  simulator.updateFileContent(other, '// Keep this draft');
  simulator.setActivePath(original);
  simulator.triggerProposal('RESTORE_SNAPSHOT');
  const proposal = simulator.getFullState().activeProposal!;
  assert.deepEqual(proposal.paths, [original]);

  simulator.setActivePath(other);
  simulator.answerProposal(proposal.id, true);

  assert.equal(simulator.getFile(original)?.content, baseline);
  assert.equal(simulator.getFile(other)?.content, '// Keep this draft');
  assert.equal(simulator.getFullState().activePath, other);
});

test('undoing the demo edit during the veto cooldown keeps the coach paused', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const simulator = new MockBackendSimulator();
  const demo = simulator.startCoachDemonstration();
  const path = simulator.getFullState().activePath;
  const baseline = simulator.getFile(path)!.content;
  simulator.triggerVeto();
  simulator.updateFileContent(path, baseline + '\nconst newValue = 1;');
  t.mock.timers.tick(1000);
  simulator.updateFileContent(path, baseline);
  t.mock.timers.tick(1100);
  await demo;
  assert.equal(simulator.getFullState().coachMode, 'COOLDOWN_AFTER_VETO');

  simulator.updateFileContent(path, baseline + '\nconst nextValue = 2;');
  t.mock.timers.tick(2000);
  assert.equal(simulator.getFullState().coachMode, 'ACTIVE_WATCHING');
});

test('a demo report keeps the test count captured at the end of the exercise', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const simulator = new MockBackendSimulator();
  simulator.finishExercise('COMPLETED');
  simulator.runProgram(true);
  assert.equal(simulator.getFullState().stats.testRunsCount, 1);
  t.mock.timers.tick(1500);

  const report = simulator.getFullState().report;
  assert.equal(report?.status, 'READY');
  assert.equal(report.metrics?.testRunsCount, 0);
  assert.match(report.markdown ?? '', /Uruchomienia testów\*\* \| 0 \|/);
  simulator.stopExecution();
});

test('only an automatic demo timer pause is released when the tab becomes visible', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const simulator = new MockBackendSimulator();
  t.after(() => simulator.stopTimer());
  simulator.setPauseOnHidden(true);
  simulator.startTimer();
  simulator.setWindowPresence('HIDDEN');
  t.mock.timers.tick(2000);
  assert.equal(simulator.getFullState().sessionStatus, 'PAUSED');
  assert.equal(simulator.getFullState().elapsedMs, 0);

  simulator.setWindowPresence('BLURRED');
  assert.equal(simulator.getFullState().sessionStatus, 'RUNNING');
  t.mock.timers.tick(1000);
  assert.equal(simulator.getFullState().elapsedMs, 1000);

  simulator.pauseTimer();
  simulator.setWindowPresence('HIDDEN');
  simulator.setWindowPresence('FOCUSED');
  assert.equal(simulator.getFullState().sessionStatus, 'PAUSED');

  simulator.setWindowPresence('HIDDEN');
  simulator.resumeTimer();
  assert.equal(simulator.getFullState().sessionStatus, 'PAUSED');
  simulator.setPauseOnHidden(false);
  assert.equal(simulator.getFullState().sessionStatus, 'RUNNING');

  simulator.setPauseOnHidden(true);
  simulator.pauseTimer();
  simulator.setWindowPresence('FOCUSED');
  assert.equal(simulator.getFullState().sessionStatus, 'PAUSED');
});

test('reselecting the demo file keeps coach control and switching to another file vetoes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const simulator = new MockBackendSimulator();
  const otherPath = 'scratch.txt';
  const original = simulator.getFullState().activePath;
  simulator.createFile(otherPath);
  simulator.setActivePath(original);
  const demo = simulator.startCoachDemonstration();
  const demoPath = simulator.getFullState().activePath;
  assert.notEqual(demoPath, otherPath);
  assert.equal(simulator.getFullState().writeOwner, 'COACH');

  simulator.setActivePath(demoPath);
  assert.equal(simulator.getFullState().writeOwner, 'COACH');
  assert.equal(simulator.getFullState().stats.userVetoCount, 0);

  simulator.setActivePath(otherPath);
  assert.equal(simulator.getFullState().activePath, otherPath);
  assert.equal(simulator.getFullState().writeOwner, 'STUDENT');
  assert.equal(simulator.getFullState().stats.userVetoCount, 1);
  t.mock.timers.tick(1500);
  await demo;
});

test('a long demo hint keeps the last whole character and publishes it once', t => {
  const simulator = new MockBackendSimulator();
  let stateUpdates = 0;
  t.after(simulator.subscribe('STATE_CHANGED', () => { stateUpdates++; }));
  const retained = 'a'.repeat(396) + '😀';

  simulator.showCoachHintBubble(1, retained + ' more text', 'NEUTRAL');

  const state = simulator.getFullState();
  assert.equal(state.activeHintBubble?.text, retained + '...');
  assert.equal(Array.from(state.activeHintBubble!.text).length, 400);
  assert.ok(state.chatEntries.at(-1)?.message.endsWith(retained + '...'));
  assert.equal(stateUpdates, 1);
});

test('a demo conflict compares the current draft until the user resolves it', () => {
  const simulator = new MockBackendSimulator();
  const path = simulator.getFullState().activePath;
  simulator.updateFileContent(path, 'first draft');
  simulator.toggleOffline(true);
  simulator.simulateExternalFileSync();
  const disk = simulator.getFullState().fileConflict?.diskContent;
  assert.ok(disk);

  simulator.updateFileContent(path, 'continued draft');
  assert.deepEqual(simulator.getFullState().fileConflict, {path, localDraftContent: 'continued draft', diskContent: disk});
  simulator.toggleOffline(false);
  assert.match(simulator.getFullState().chatEntries.at(-1)?.message ?? '', /Rozstrzygnij konflikt/);
  simulator.resolveConflict('KEEP_LOCAL');
  assert.equal(simulator.getFullState().fileConflict, null);
  assert.equal(simulator.getFile(path)?.content, 'continued draft');
});

test('switching demo projects during snapshot delivery keeps the newly opened files', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const simulator = new MockBackendSimulator();
  const demo = simulator.startCoachDemonstration();
  const snapshot = simulator.getSnapshots()[0];
  simulator.triggerVeto();
  t.mock.timers.tick(2000);
  await demo;

  const next = structuredClone(MOCK_SCENARIOS[0]);
  next.id = 'replacement-demo';
  const source = next.files.find(file => file.path === 'src/solution.ts')!;
  source.content = '// Newly opened solution';
  let opened = false;
  t.after(simulator.subscribe('FILE_UPDATED', () => {
    if (opened) return;
    opened = true;
    simulator.loadScenario(next);
  }));
  simulator.restoreSnapshotById(snapshot.id);

  assert.equal(opened, true);
  assert.equal(simulator.getFullState().scenario.id, next.id);
  assert.equal(simulator.getFile(source.path)?.content, source.content);
  assert.equal(simulator.getFullState().workspaceVersion, 1);
});

test('live mode never advertises a simulated coach demonstration or a simulated solution',()=>{
  const props:ComponentProps<typeof DevSimulatorBar>={
    transportMode:'LIVE_BACKEND',currentScenarioId:MOCK_SCENARIOS[0].id,isOffline:false,
    onTransportMode:()=>{},onSelectScenario:()=>{},onStartCoachDemo:()=>{},onShowBubble:()=>{},
    onShowPointer:()=>{},onTriggerProposal:()=>{},onExternalFileSync:()=>{},onToggleOffline:()=>{},onSimulateReportFailure:()=>{},
  };
  const live=renderToStaticMarkup(createElement(DevSimulatorBar,props));
  assert.doesNotMatch(live,/Live Typing|ACTION_PROPOSAL/);
  assert.ok(!live.includes(props.currentScenarioId));
  for (const isOffline of [false,true]) {
    const demo=renderToStaticMarkup(createElement(DevSimulatorBar,{...props,transportMode:'MOCK_SIMULATOR',isOffline}));
    assert.match(demo,/Live Typing/);
    assert.ok(demo.includes(props.currentScenarioId));
    assert.match(demo,isOffline?/Offline/:/Online/);
  }
});

for (const interruption of ['offline','consent'] as const) {
  test('demo returns control immediately and never resumes old steps after '+interruption,async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const simulator=new MockBackendSimulator();
    const settings=simulator.getFullState().projectSettings;
    const steps: CoachEditStep[]=[];
    t.after(simulator.subscribe('COACH_STEP',(_,step)=>steps.push(step)));
    const demo=simulator.startCoachDemonstration();
    const epoch=simulator.getFullState().controlEpoch;
    assert.equal(simulator.getFullState().writeOwner,'COACH');
    if(interruption==='offline') simulator.toggleOffline(true);
    else simulator.updateProjectSettings({...settings,aiConsent:false});
    assert.notEqual(simulator.getFullState().writeOwner,'COACH');
    assert.ok(simulator.getFullState().controlEpoch>epoch);
    const snapshots=simulator.getSnapshots().length;
    const denied=simulator.startCoachDemonstration();
    assert.equal(simulator.getSnapshots().length,snapshots);
    if(interruption==='offline') simulator.toggleOffline(false);
    else simulator.updateProjectSettings(settings);
    assert.equal(simulator.getFullState().writeOwner,'STUDENT');
    assert.equal(simulator.getFullState().stats.userVetoCount,0);
    t.mock.timers.tick(5000);
    await Promise.all([demo,denied]);
    assert.deepEqual(steps,[]);
  });
}

test('switching scenarios during the opening chat never announces a demonstration in the next exercise',async t=>{
  const simulator=new MockBackendSimulator();
  const started:string[]=[];
  t.after(simulator.subscribe('COACH_DEMO_STARTED',(_,event)=>started.push(event.path)));
  t.after(simulator.subscribe('CHAT_UPDATED',()=>simulator.loadScenario(MOCK_SCENARIOS[1])));
  await simulator.startCoachDemonstration();
  assert.deepEqual(started,[]);
  assert.equal(simulator.getFullState().writeOwner,'STUDENT');
  assert.equal(simulator.getFullState().scenario.id,MOCK_SCENARIOS[1].id);
});

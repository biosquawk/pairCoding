import assert from 'node:assert/strict';
import test from 'node:test';
import { MOCK_SCENARIOS } from '../../src/data/mockScenarios';
import { MockBackendSimulator } from '../../src/services/simulator';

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

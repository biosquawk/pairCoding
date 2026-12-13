import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseContextPatterns, parseRunProfiles } from '../../src/services/settingsValidation';
const profile = { kind: 'RUN_MAIN', executable: 'node', args: ['main.js'], cwd: '.', timeoutMs: 1000, testReportFormat: 'NONE', testReportGlob: null };
test('structured profiles preserve separate executable/args and explicit no-profile choice', () => {
  assert.deepEqual(parseRunProfiles(JSON.stringify([profile])), [profile]);
  assert.doesNotThrow(() => parseRunProfiles(JSON.stringify([{ ...profile, testReportFormat: 'JUNIT_XML', testReportGlob: null }]))); // nullable in wire; runner determines outcome
  assert.deepEqual(parseRunProfiles('[]'), []);
  assert.deepEqual(parseContextPatterns('["**/*.ts","**/*.md"]'), ['**/*.ts', '**/*.md']); assert.deepEqual(parseContextPatterns('[]'), []);
});
test('settings validation rejects malformed/shell-string profiles, duplicates, bad timeouts and report formats', () => {
  for (const value of ['bad json', 'null', '{}', '["node main.js"]', JSON.stringify([{ ...profile, args: 'main.js' }]), JSON.stringify([{ ...profile, timeoutMs: true }]), JSON.stringify([{ ...profile, timeoutMs: 999 }]), JSON.stringify([{ ...profile, timeoutMs: 300001 }]), JSON.stringify([{ ...profile, testReportFormat: 'XML' }]), JSON.stringify([profile, profile]), JSON.stringify([{ ...profile, shell: true }])]) assert.throws(() => parseRunProfiles(value));
  for (const value of ['null', '[1]', '[""]', '"**/*.ts"', '[', JSON.stringify(Array(101).fill('*.ts'))]) assert.throws(() => parseContextPatterns(value));
});

test('legacy settings reject command fields that the workspace cannot accept', () => {
  for (const command of [
    { executable: 'node\u0000' }, { executable: 'node\n' }, { executable: 'node\r' },
    { cwd: 'project\u0000' }, { args: ['--option=\u0000'] },
  ]) assert.throws(() => parseRunProfiles(JSON.stringify([{ ...profile, ...command }])));

  const command = { ...profile, executable: '/opt/Node Tools/bin/node', cwd: 'project folder', args: ['', 'line 1\nline 2'] };
  assert.deepEqual(parseRunProfiles(JSON.stringify([command])), [command]);
});

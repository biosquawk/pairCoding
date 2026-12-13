// These files also run in the standard suite. Smoke never calls a paid provider.
export const smokeFiles = [
  'tests/client/editor-panel-browser.test.ts',
  'tests/client/chat-ready-session.test.ts',
  'tests/client/coach-activation.test.ts',
  'tests/client/editor-view-p2-chat.test.ts',
  'tests/coach/editor-request.test.ts',
  'tests/coach/codex-context-budget.test.ts',
  'tests/qa/g1-writegate.test.ts',
  'tests/save-confirmation/autosave-ack.test.ts',
];

// Keep real process and recovery tests away from competing deadline-sensitive fixtures.
export const isolatedFiles = new Set([
  'tests/backend-cutover/execution-composition.test.ts',
  'tests/backend-cutover/http-run-recovery.test.ts',
  'tests/backend-cutover/http-run-report.test.ts',
  'tests/executor-short-process-output/output.test.ts',
]);

// Standard follows the learner's workflow. Keep tooling, packaging, transport
// internals and fault-injection probes available for changes to those modules.
// New directories and new files in product directories are included by default.
const specialistAreas = new Set([
  'backend-cutover', 'execution', 'executor-adapter-handoff', 'executor-short-process-output',
  'executor-unstarted-recovery', 'integration', 'journal-lease-native', 'language-adapters',
  'native-timeout-reason', 'platform-coverage', 'public-start', 'qa', 'readiness-capture-interleaving',
  'run-dispatch-recovery', 'runner-facade', 'runtime-adapters', 'runtime-architecture',
  'runtime-authority-contract', 'runtime-config', 'runtime-contract', 'runtime-executor',
  'runtime-identity', 'runtime-image-retention', 'runtime-packaging', 'runtime-prepare-cli',
  'runtime-prepare-ownedparents', 'runtime-remainder-image-equality', 'scripts',
  'service-network-prepare', 'service-prepare', 'snapshots', 'sprint', 'stop-http-response-budget',
  'triage', 'workspace-identity-reboot',
]);

// Product-facing checks in directories that also contain subsystem tests.
const productChecks = new Set([
  'backend-cutover/http-code-ack',
  'backend-cutover/http-run-report', 'backend-cutover/startup-cleanup-errors',
  'backend-cutover/runner', 'backend-cutover/http-coach-context-admission', 'backend-cutover/http-save-reconcile',
  'backend-cutover/http-run-start-uncertainty', 'execution/runner', 'execution/report',
  'execution/report-history-p1', 'integration/coach-http', 'integration/g3-async-public',
  'integration/g3-public', 'integration/ledger-http-p1', 'integration/liveRoundTrip',
  'integration/run-event-order', 'integration/transition-controls', 'integration/transport',
  'integration/ledger-retention-public', 'integration/ledger-retention-budget', 'integration/ledger-retention',
  'qa/g1-transport', 'qa/g1-writegate', 'qa/presence', 'qa/coach-contract-p1',
  'runtime-adapters/adapters', 'runtime-adapters/java27-exact', 'runtime-adapters/dispatcher',
  'runtime-executor/spring-tests-command',
  'service-prepare/client', 'service-prepare/semantic-currentness', 'public-start/browser-origin',
  'snapshots/snapshot', 'snapshots/signed-boundary', 'snapshots/native-inprocess',
  'runtime-architecture/repository',
  'sprint/selector', 'sprint/pack-panel',
  'sprint/provider', 'sprint/material-helper',
]);

// These broad matrices run as part of the coverage audit. Daily tests still
// exercise finish, restoration, reconnect and admission via the product flows.
const auditChecks = new Set([
  'client/finish-snapshot-cache', 'client/proposal-unknown', 'lightweight-backend/staging',
  'lightweight-backend/handshake-readiness', 'lightweight-live-run-admission/http-budget',
]);

export function isStandard(file) {
  const name = file.slice('tests/'.length).replace(/\.test\.(ts|mjs)$/, '');
  if (auditChecks.has(name)) return false;
  return !specialistAreas.has(name.split('/')[0]) || productChecks.has(name);
}

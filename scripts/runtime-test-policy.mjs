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
  'tests/execution/runner.test.ts',
  'tests/executor-short-process-output/output.test.ts',
  'tests/integration/g3-public.test.ts',
]);

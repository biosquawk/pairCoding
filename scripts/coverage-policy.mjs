/** Explicit bounded measurement, NOT the full npm test campaign. */
import fs from 'node:fs';
import path from 'node:path';
import { selectTests } from './runtime-test.mjs';

export const sourceRoots = ['src', 'scripts', 'vite.config.ts', 'java-puzzlers/prepare-tasks.mjs'];
export const boundedFiles = [
  'tests/platform-coverage/coverage.test.mjs',
  'tests/public-start/browser-origin.test.ts',
  'tests/sprint/app-panels.test.ts',
  'tests/sprint/app-workspace-view.test.ts',
  'tests/sprint/http.test.ts',
  'tests/sprint/late-snapshots.test.ts',
  'tests/sprint/material-helper.test.mjs',
  'tests/sprint/provider.test.ts',
  'tests/sprint/selector.test.ts',
  'tests/snapshots/snapshot.test.ts',
  'tests/core/core.test.ts',
  'tests/core/cooperative-topology.test.ts',
  'tests/core/ledger-failure-projection.test.ts',
  'tests/core/rename-http.test.ts',
  'tests/core/rename-lossless.test.ts',
  'tests/core/rename.test.ts',
  'tests/backend-cutover/accepted-input-seam.test.ts',
  'tests/backend-cutover/execution-composition.test.ts',
  'tests/backend-cutover/gate-capture.test.ts',
  'tests/backend-cutover/http-coach-context-admission.test.ts',
  'tests/backend-cutover/http-execution-defaults.test.ts',
  'tests/backend-cutover/http-network-prepare.test.ts',
  'tests/backend-cutover/http-run-recovery.test.ts',
  'tests/backend-cutover/http-startup.test.ts',
  'tests/backend-cutover/mutation-journal.test.ts',
  'tests/backend-cutover/prepared-runtime.test.ts',
  'tests/backend-cutover/run-stage.test.ts',
  'tests/backend-cutover/runner.test.ts',
  'tests/backend-cutover/settings-authority.test.ts',
  'tests/backend-cutover/startup-options.test.ts',
  'tests/backend-cutover/startup-cleanup-errors.test.ts',
  'tests/backend-cutover/workspace-startup.test.ts',
  'tests/coach/adapter.test.ts',
  'tests/coach/character.test.ts',
  'tests/coach/coach-contract-p1.test.ts',
  'tests/coach/codex-config.test.ts',
  'tests/coach/codex-context-budget.test.ts',
  'tests/coach/codex-exercise.test.ts',
  'tests/coach/codex-provider.test.ts',
  'tests/coach/edit-history.test.ts',
  'tests/coach/editor-request.test.ts',
  'tests/coach/editor-view-p1-codex.test.ts',
  'tests/coach/editor-view-p1.test.ts',
  'tests/coach/finish-admission-p1.test.ts',
  'tests/coach/report-budget-p1.test.ts',
  'tests/coach/status-ui.test.ts',
  'tests/coach/token-usage.test.ts',
  'tests/coach/unit.test.ts',
  'tests/qa/g1-writegate.test.ts',
  'tests/runner-facade/public-runner.test.ts',
  'tests/client/safe-markdown-p2.test.ts',
  'tests/client/hint-bubble-p2.test.ts',
  'tests/client/ac011-keep-local.test.ts',
  'tests/client/chat-ready-session.test.ts',
  'tests/client/chat-restored-session.test.ts',
  'tests/client/coach-activation.test.ts',
  'tests/client/editor-panel-browser.test.ts',
  'tests/client/editor-view-p2.test.ts',
  'tests/client/editor-view-p2-chat.test.ts',
  'tests/client/finish-network-unknown.test.ts',
  'tests/client/finish-snapshot-cache.test.ts',
  'tests/client/lease-conflict.test.ts',
  'tests/client/live.test.ts',
  'tests/client/live-receive-contract.test.ts',
  'tests/client/open-folder.test.ts',
  'tests/client/proposal-sync-reconciliation.test.ts',
  'tests/client/proposal-unknown.test.ts',
  'tests/client/real.test.ts',
  'tests/client/report-history-p2.test.ts',
  'tests/client/settings.test.ts',
  'tests/client/selection-publication-p2-2.test.ts',
  'tests/client/simulator.test.ts',
  'tests/client-v2/components.test.ts',
  'tests/client-v2/migration-form-warning.test.ts',
  'tests/client-v2/own-run-readiness.test.ts',
  'tests/client-v2/pending-run-readiness.test.ts',
  'tests/client-v2/retained-reconcile.test.ts',
  'tests/client-v2/runtime.test.ts',
  'tests/client-v2/unknown-mutation.test.ts',
  'tests/durable-projects/http.test.ts',
  'tests/durable-projects/project-open-reconcile.test.ts',
  'tests/durable-projects/recent-projects.test.ts',
  'tests/durable-projects/locale-client.test.ts',
  'tests/durable-projects/native-args.test.ts',
  'tests/durable-projects/store.test.ts',
  'tests/editor-language/acceptance.test.ts',
  'tests/editor-language/bridge.test.ts',
  'tests/editor-language/builtin.test.ts',
  'tests/editor-language/codec.test.ts',
  'tests/editor-language/native.test.ts',
  'tests/execution/report.test.ts',
  'tests/execution/report-attempt-p1.test.ts',
  'tests/execution/report-temp-cleanup-p1.test.ts',
  'tests/integration/coach-http.test.ts',
  'tests/integration/static-stream.test.ts',
  'tests/integration/g3-corrections.test.ts',
  'tests/integration/ledger-budget-p1.test.ts',
  'tests/integration/ledger-http-p1.test.ts',
  'tests/journal-lease-native/lease.test.ts',
  'tests/journal-lease-native/win32-contract.test.ts',
  'tests/language-adapters/livebackend-neutral-local-request.test.ts',
  'tests/language-adapters/response-projection.test.ts',
  'tests/language-adapters/transport-streams.test.ts',
  'tests/language-adapters/ack-ledger.test.ts',
  'tests/language-adapters/snapshot-copy.test.ts',
  'tests/language-adapters/artifact-journal.test.ts',
  'tests/language-adapters/configuration.test.ts',
  'tests/language-adapters/registry.test.ts',
  'tests/language-adapters/registry-factory.test.ts',
  'tests/language-adapters/disabled-runtime.test.ts',
  'tests/language-adapters/offline-source.test.ts',
  'tests/language-adapters/session-wire.test.ts',
  'tests/language-adapters/cli-streams.test.ts',
  'tests/language-adapters/preparation.test.ts',
  'tests/language-adapters/process-ownership.test.ts',
  'tests/executor-unstarted-recovery/absent-admission.test.ts',
  'tests/executor-unstarted-recovery/absent-intent.test.ts',
  'tests/frontend-cutover/live.test.ts',
  'tests/frontend-cutover/mutation-retention.test.ts',
  'tests/fix-sprint-coach/training-controls.test.ts',
  'tests/lightweight-backend/handshake-readiness.test.ts',
  'tests/lightweight-backend/http.test.ts',
  'tests/lightweight-backend/staging.test.mjs',
  'tests/lightweight-editor/currentness.test.ts',
  'tests/lightweight-editor/words.test.ts',
  'tests/lightweight-live-run-admission/capture-stop.test.ts',
  'tests/lightweight-live-run-admission/client-stop.test.ts',
  'tests/lightweight-live-run-admission/http-budget.test.ts',
  'tests/run-dispatch-recovery/journal.test.ts',
  'tests/runtime-adapters/adapters.test.ts',
  'tests/runtime-adapters/descriptors.test.ts',
  'tests/runtime-adapters/dispatcher.test.mjs',
  'tests/runtime-adapters/prepare-phase.test.ts',
  'tests/runtime-adapters/prepare-portability.test.ts',
  'tests/runtime-adapters/production-assets.test.ts',
  'tests/runtime-adapters/staging.test.ts',
  'tests/runtime-authority-contract/wire.test.ts',
  'tests/runtime-contract/runtime.test.ts',
  'tests/runtime-contract/language.test.ts',
  'tests/runtime-contract/ports.test.ts',
  'tests/runtime-contract/profile-provider.test.ts',
  'tests/runtime-architecture/repository.test.ts',
  'tests/runtime-architecture/detector.test.ts',
  'tests/runtime-executor/command.test.ts',
  'tests/runtime-executor/executor.test.ts',
  'tests/runtime-executor/image-identity.test.ts',
  'tests/runtime-executor/journal-lock.test.ts',
  'tests/runtime-executor/journal-lock-native.test.ts',
  'tests/runtime-executor/policy.test.ts',
  'tests/runtime-executor/portability.test.ts',
  'tests/runtime-executor/python-profile-id.test.ts',
  'tests/runtime-executor/raw-inventory.test.ts',
  'tests/runtime-image-retention/identity.test.mjs',
  'tests/runtime-packaging/source-closure.test.mjs',
  'tests/runtime-packaging/test-selection.test.mjs',
  'tests/runtime-packaging/test-support-closure.test.mjs',
  'tests/runtime-prepare-cli/c53fc-offline-provider.test.mjs',
  'tests/runtime-prepare-cli/docker-client-metadata.test.mjs',
  'tests/runtime-prepare-cli/public.test.mjs',
  'tests/runtime-prepare-cli/control.test.mjs',
  'tests/runtime-prepare-cli/remainder.test.mjs',
  'tests/runtime-prepare-cli/staging-mode.test.mjs',
  'tests/runtime-prepare-cli/tree-control.test.mjs',
  'tests/save-confirmation/autosave-ack.test.ts',
  'tests/save-confirmation/post-veto-authority.test.ts',
  'tests/service-network-prepare/network.test.ts',
  'tests/service-prepare/client.test.ts',
  'tests/scripts/package-closure-p1.test.mjs',
  'tests/scripts/revision-verifier-p1.test.mjs',
  'tests/settings-v2/file-identity.test.ts',
  'tests/settings-v2/persistence.test.ts',
];
export function boundedSelection(root) {
  const canonical = selectTests(root);
  for (const file of boundedFiles) {
    if (!canonical.active.includes(file)) throw Error('Bounded coverage test is not ACTIVE: ' + file);
  }
  const selected = new Set(boundedFiles);
  return { ...canonical, active: [...boundedFiles],
    tsx: canonical.tsx.filter(f => selected.has(f)),
    nativeMjs: canonical.nativeMjs.filter(f => selected.has(f)),
    notRun: canonical.active.filter(f => !selected.has(f)),
    status: 'BOUNDED_SUBSET_NOT_FULL_SUITE' };
}
const extension = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/;
const declarations = /\.d\.(?:ts|mts|cts)$/;
const ignored = new Set(['node_modules', '.git', '.metrics', 'coverage', 'target', 'build', 'dist',
  'artifacts', 'test-results', 'playwright-report', '.paircoach', '.paircoach-runtime']);
export function sourceInventory(root) {
  const included = [], excluded = [];
  function visit(relative) {
    for (const item of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      if (ignored.has(item.name) || item.name.startsWith('.paircoach-')) continue;
      const file = path.posix.join(relative, item.name);
      if (item.isSymbolicLink()) throw Error('Symlink in source inventory: ' + file);
      if (item.isDirectory()) { visit(file); continue; }
      if (!item.isFile() || !extension.test(file)) continue;
      const production = sourceRoots.some(r => file === r || file.startsWith(r + '/'));
      let reason;
      if (declarations.test(file)) reason = 'Type declarations; no executable code';
      else if (file.startsWith('tests/') || /\.(test|spec)\./.test(file) || file === 'playwright.config.ts') reason = 'Test source/support or test-only runner configuration';
      else if (production) { included.push(file); continue; }
      else if (file.startsWith('examples/') || file.startsWith('java-puzzlers/')) reason = 'Exercise input, executed in task runtime, not the platform (prepare-tasks.mjs is included)';
      else if (file.startsWith('docs/') || file.startsWith('investigations/')) reason = 'Historical QA/research source, not shipped platform runtime';
      else throw Error('Unclassified source; review product boundary: ' + file);
      excluded.push({ file, reason });
    }
  }
  visit('');
  return { sourceRoots, included: included.sort(), excluded: excluded.sort((a, b) => a.file.localeCompare(b.file)),
    generatedExclusions: [...ignored],
    note: 'All src files retained, including dormant/retired implementations. Types-only .ts retained conservatively; only .d.ts declarations excluded.' };
}
export function assertLcovInventory(lcov, inventory, root) {
  const files = lcov.split(/\r?\n/).filter(l => l.startsWith('SF:')).map(l => {
    const name = l.slice(3);
    return (path.isAbsolute(name) ? path.relative(root, name) : name).split(path.sep).join('/');
  });
  const actual = new Set(files), expected = new Set(inventory.included);
  const missing = [...expected].filter(f => !actual.has(f));
  const unexpected = [...actual].filter(f => !expected.has(f));
  if (actual.size !== files.length || missing.length || unexpected.length) {
    throw Error('LCOV source mismatch: ' + JSON.stringify({ missing, unexpected, duplicates: files.length - actual.size }));
  }
  return { status: 'EXACT_INVENTORY_MATCH', sourceFiles: files.length };
}

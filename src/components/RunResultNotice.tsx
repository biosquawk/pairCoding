import React from 'react';
import { t } from '../i18n';
import type { ExecutionRun } from '../types/paircoach';

type RunResult = Pick<ExecutionRun, 'status' | 'mode' | 'workspaceVersionAtStart' | 'workspaceChangedDuringRun'>;

export function RunResultNotice({ run, workspaceVersion }: { run: RunResult | null; workspaceVersion?: number }) {
  // A change during execution already has its own warning. The runner stops
  // updating that flag after exit, even if a student or coach then edits a file.
  if (!run?.mode || run.workspaceChangedDuringRun || run.workspaceVersionAtStart === undefined ||
      workspaceVersion === undefined || run.workspaceVersionAtStart === workspaceVersion ||
      !['SUCCEEDED', 'FAILED', 'TIMED_OUT'].includes(run.status)) return null;
  const message = run.mode === 'RUN_TESTS'
    ? t('Po zmianach uruchom testy ponownie. Ten wynik dotyczy poprzedniej wersji.')
    : t('Po zmianach uruchom program ponownie. Ten wynik dotyczy poprzedniej wersji.');
  return <p className="shrink-0 px-3 py-1 text-xs text-amber-300" role="status">{message}</p>;
}

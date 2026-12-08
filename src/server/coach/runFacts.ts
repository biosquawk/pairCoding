import type {RunV2} from '../../shared/runtime-v2';

/** Report facts exclude process diagnostics. */
export type RunFacts = Pick<RunV2, 'runId'|'mode'|'status'|'exitCode'|'workspaceVersionAtStart'|
  'workspaceChangedDuringRun'|'testOutcome'|'testCount'|'startedAt'|'finishedAt'> & Partial<Pick<RunV2,'profileId'|'configurationGeneration'>>;
export function projectRunFacts(run:RunFacts):RunFacts {
  return {...(typeof run.profileId==='string'?{profileId:run.profileId}:{}),
    ...(typeof run.configurationGeneration==='string'?{configurationGeneration:run.configurationGeneration}:{}),runId:run.runId,mode:run.mode,status:run.status,exitCode:run.exitCode,
    workspaceVersionAtStart:run.workspaceVersionAtStart,workspaceChangedDuringRun:run.workspaceChangedDuringRun,
    testOutcome:run.testOutcome,testCount:run.testCount,startedAt:run.startedAt,finishedAt:run.finishedAt};
}

export type CoachRunFacts = RunFacts & Partial<Pick<RunV2, 'processProblem' | 'outputTail'>>;

export function projectCoachRunFacts(run: CoachRunFacts, redact: (text: string) => string): CoachRunFacts {
  const facts: CoachRunFacts = projectRunFacts(run);
  if (run.status === 'SUCCEEDED' && run.testOutcome !== 'FAILED') return facts;
  if (typeof run.outputTail === 'string') facts.outputTail = Array.from(redact(run.outputTail)).slice(-2500).join('');
  if (run.processProblem) {
    const { code, message, recovery, retryable } = run.processProblem;
    facts.processProblem = {
      code: redact(code).slice(0, 100),
      message: redact(message).slice(0, 1000),
      recovery: redact(recovery).slice(0, 500),
      retryable,
    };
  }
  return facts;
}

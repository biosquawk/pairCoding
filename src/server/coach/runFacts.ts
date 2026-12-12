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

const routineMavenInfo = /^\[INFO\]\s*(?:-+|T E S T S|Results:|Total time:.*|Finished at:.*)?$/;
const routineMavenHelp = /^\[ERROR\]\s*(?:(?:-> )?\[Help \d+\]|To see the full stack trace of the errors, re-run Maven|Re-run Maven using .+ to enable full debug logging|For more information about the errors and possible solutions|See .*surefire-reports for the individual test results|See dump files \(if any exist\))/;
const mavenTestFrameworkFrame = /^\s+at (?:org\.junit\.(?:jupiter|platform)\.|org\.apache\.maven\.surefire\.)/;

function coachOutputTail(output: string): string {
  // Keep the build outcome, assertion messages and task frames in the same order.
  const relevant = /^\[INFO\] BUILD FAILURE\s*$/m.test(output) ? output.split(/\r?\n/)
    .filter(line => !routineMavenInfo.test(line) && !routineMavenHelp.test(line) && !mavenTestFrameworkFrame.test(line))
    .join('\n') : output;
  return Array.from(relevant).slice(-2500).join('');
}

export function projectCoachRunFacts(run: CoachRunFacts, redact: (text: string) => string): CoachRunFacts {
  const facts: CoachRunFacts = projectRunFacts(run);
  if (run.status === 'SUCCEEDED' && run.testOutcome !== 'FAILED') return facts;
  if (typeof run.outputTail === 'string') facts.outputTail = coachOutputTail(redact(run.outputTail));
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

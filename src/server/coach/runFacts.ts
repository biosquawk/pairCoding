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

export type CoachRunFacts = RunFacts & Partial<Pick<RunV2, 'processProblem' | 'outputTail'>> & { previousSession?: true };

const routineMavenInfo = /^\[INFO\]\s*(?:-+|T E S T S|Results:|Total time:.*|Finished at:.*)?$/;
const routineMavenHelp = /^\[ERROR\]\s*(?:$|(?:-> )?\[Help \d+\]|To see the full stack trace of the errors, re-run Maven|Re-run Maven using .+ to enable full debug logging|For more information about the errors and possible solutions|See .*surefire-reports for the individual test results|See dump files \(if any exist\))/;
const mavenTestFrameworkFrame = /^\s+at (?:org\.junit\.(?:jupiter|platform)\.|org\.apache\.maven\.surefire\.)/;
const javaReflectionFrame = /^\s+at (?:java\.base\/)?(?:java\.lang\.reflect\.Method\.invoke\(|jdk\.internal\.reflect\.)/;

function mavenDiagnostics(output: string, testsFailed: boolean): string {
  if (!/^\[INFO\] BUILD FAILURE\s*$/m.test(output)) return output;
  // An executed test suite already distinguishes an assertion failure from
  // compilation or tool setup. Keep earlier output for failures outside a suite.
  const suiteStart = testsFailed ? output.search(/^\[INFO\][ \t]+(?:T E S T S|Running \S)/m) : -1;
  return output.slice(Math.max(0, suiteStart)).split(/\r?\n/)
    .filter(line => !routineMavenInfo.test(line) && !routineMavenHelp.test(line) &&
      !mavenTestFrameworkFrame.test(line) && !(testsFailed && javaReflectionFrame.test(line)))
    .join('\n');
}

export function projectCoachRunFacts(run: CoachRunFacts, redact: (text: string) => string): CoachRunFacts {
  const facts: CoachRunFacts = { ...projectRunFacts(run), ...(run.previousSession && { previousSession: true }) };
  if (run.status === 'SUCCEEDED' && run.testOutcome !== 'FAILED') return facts;
  if (typeof run.outputTail === 'string') {
    const diagnostics = mavenDiagnostics(redact(run.outputTail), run.testOutcome === 'FAILED');
    facts.outputTail = Array.from(diagnostics).slice(-2500).join('');
  }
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

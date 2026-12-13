import type { Document, Session } from '../shared/protocol';
import type { RunV2 } from '../shared/runtime-v2';
import type { CoachHintBubble } from '../types/paircoach';

// Only display bounded identifiers and numbers. Console output can contain private text.
const assertion = /^\[ERROR\][ \t]+([\p{L}\p{N}_$.]{1,160})\.([\p{L}\p{N}_$]{1,80}):(\d{1,7})[ \t]+expected: <([0-9., +[\]-]{1,64})> but was: <([0-9., +[\]-]{1,64})>/mu;

function failureDetail(run: RunV2, file: Document, en: boolean) {
  const match = assertion.exec(run.outputTail);
  if (!match) return {
    line: 1,
    text: en ? 'Start with the first failed test in the console. Trace its input with the smallest example that still fails.'
      : 'Znajdź w konsoli pierwszy nieudany test. Prześledź jego dane na najmniejszym przykładzie, który nadal nie przechodzi.',
  };
  const [, owner, method, row, expected, actual] = match;
  const test = owner.replaceAll('.', '/') + '.java';
  const sameFile = file.path === test || file.path.endsWith('/' + test);
  const line = sameFile && Number(row) <= file.content.split('\n').length ? Math.max(1, Number(row)) : 1;
  return { line, text: en
    ? method + ' expected ' + expected + ' but got ' + actual + '. Trace the input by hand. At which step do the results first differ?'
    : 'Test ' + method + ' oczekiwał ' + expected + ', a dostał ' + actual + '. Prześledź dane ręcznie. W którym kroku wyniki zaczynają się różnić?' };
}

/** A local, dismissible cue from a live test result. Never append it to the AI conversation. */
export function testFailureHint(run: RunV2, session: Session, file: Document, locale: string): CoachHintBubble | null {
  if (!run.finishedAt || run.mode !== 'RUN_TESTS' || run.testOutcome !== 'FAILED' || run.status !== 'FAILED' ||
      run.workspaceChangedDuringRun || run.workspaceVersionAtStart !== session.workspaceVersion) return null;
  // The learner ran tests explicitly. Pausing the clock does not mute local feedback.
  if (session.coachMode !== 'ACTIVE_WATCHING' || session.aiStatus !== 'READY' || session.writeOwner !== 'STUDENT' ||
      session.presence !== 'FOCUSED' || session.lifecycle === 'FINISHED') return null;
  const en = locale === 'en';
  const { line, text } = failureDetail(run, file, en);
  return { id: 'test-' + run.runId, severity: 'NEUTRAL', path: file.path, documentVersion: file.version, line,
    createdAt: Date.now(), text: (en ? 'Local test result · ' : 'Lokalny wynik testów · ') + text };
}

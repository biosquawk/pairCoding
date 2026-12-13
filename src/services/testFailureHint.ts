import type { Document, Session } from '../shared/protocol';
import type { RunV2 } from '../shared/runtime-v2';
import type { CoachHintBubble } from '../types/paircoach';

// Only display bounded identifiers and numbers. Console output can contain private text.
const assertion = /^\[ERROR\][ \t]+([\p{L}\p{N}_$.]{1,160})\.([\p{L}\p{N}_$]{1,80}):(\d{1,7})[ \t]+expected: <([0-9., +[\]-]{1,64})> but was: <([0-9., +[\]-]{1,64})>/gmu;

function relevantAssertion(output: string, file: Document) {
  let first: RegExpMatchArray | undefined;
  let lineCount: number | undefined;
  for (const match of output.matchAll(assertion)) {
    first ??= match;
    const owner = match[1].replaceAll('.', '/');
    // JUnit names nested tests as Outer$Nested. Preserve the package path.
    const sameSource = (name: string) => file.path === name + '.java' || file.path.endsWith('/' + name + '.java');
    if (!sameSource(owner) && !sameSource(owner.replace(/\$[^/]+$/, ''))) continue;
    const line = Number(match[3]);
    lineCount ??= file.content.split('\n').length;
    if (line > 0 && line <= lineCount) return {match, line};
  }
  return {match:first, line:1};
}

function assertionAdvice(expected: string, actual: string, en: boolean): string {
  const values = (list: string) => {
    if (!/^\[(?:[+-]?\d+(?:, *[+-]?\d+)*)?\]$/.test(list)) return null;
    return list === '[]' ? [] : list.slice(1,-1).split(/, */);
  };
  const left = values(expected), right = values(actual);
  if (left && right) {
    const index = left.findIndex((value, i) => i < right.length && value !== right[i]);
    if (index >= 0) return en
      ? 'The first difference is at index ' + index + ' (counting from zero). Which step put that value there?'
      : 'Wyniki różnią się po raz pierwszy przy indeksie ' + index + ' (licząc od zera). Który krok umieścił tam tę wartość?';
    if (left.length !== right.length) return en
      ? 'The lists differ in length. When did the extra or missing element first matter?'
      : 'Listy mają różną długość. W którym kroku pojawił się nadmiarowy element albo zabrakło jednego?';
  }
  return en ? 'Trace the input by hand. At which step do the results first differ?'
    : 'Prześledź dane ręcznie. W którym kroku wyniki zaczynają się różnić?';
}

function failureDetail(run: RunV2, file: Document, en: boolean) {
  const {match, line} = relevantAssertion(run.outputTail, file);
  if (!match) return {
    line: 1,
    text: en ? 'Start with the first failed test in the console. Trace its input with the smallest example that still fails.'
      : 'Znajdź w konsoli pierwszy nieudany test. Prześledź jego dane na najmniejszym przykładzie, który nadal nie przechodzi.',
  };
  const [, , method, , expected, actual] = match;
  const summary = en ? method + ' expected ' + expected + ' but got ' + actual
    : 'Test ' + method + ' oczekiwał ' + expected + ', a dostał ' + actual;
  return {line, text: summary + '. ' + assertionAdvice(expected, actual, en)};
}

const compilation = /^\[ERROR\][ \t]+([^\r\n]{1,1024}\.java):\[(\d{1,7}),\d{1,7}\][ \t]+([^\r\n]{1,256})/gm;
const compilerGuidance = [
  ["';' expected", 'Sprawdź, gdzie kończy się ta instrukcja. Czy brakuje średnika w tej lub poprzedniej linii?', 'Where does this statement end? Check this line and the previous one for a missing semicolon.'],
  ['cannot find symbol', 'Porównaj pisownię nazwy z deklaracją. Czy deklaracja jest widoczna w tym miejscu?', 'Compare the name with its declaration. Is it in scope here?'],
  ['missing return statement', 'Prześledź każdą gałąź metody. Którą drogą można dojść do końca bez zwrócenia wartości?', 'Trace each branch. Can any path reach the end of the method without returning a value?'],
  ['incompatible types', 'Porównaj typ wyniku wyrażenia z typem wymaganym w tym miejscu.', 'Compare the type of the expression with the type required here.'],
  ['reached end of file while parsing', 'Sprawdź pary nawiasów od końca pliku. Który blok pozostał otwarty?', 'Match braces from the end of the file. Which block is still open?'],
] as const;

function compilerDetail(run: RunV2, file: Document, en: boolean) {
  if (!file.path.endsWith('.java')) return null;
  for (const [, path, row, message] of run.outputTail.matchAll(compilation)) {
    if (path !== file.path && !path.endsWith('/' + file.path)) continue;
    const line = Number(row);
    if (line < 1 || line > file.content.split('\n').length) return null;
    const guidance = compilerGuidance.find(([prefix]) => message.startsWith(prefix));
    const problem = en ? 'Check this line and the preceding statement.' : 'Sprawdź tę linię oraz poprzednią instrukcję.';
    const label = en ? 'Compiler' : 'Kompilator';
    return { line, text: label + ' · ' + (en ? 'line ' : 'wiersz ') + line + ' · ' + (guidance?.[en ? 2 : 1] ?? problem) };
  }
  return null;
}

function localDetail(run: RunV2, file: Document, en: boolean) {
  const compiler = compilerDetail(run, file, en);
  if (compiler) return compiler;
  if (run.mode !== 'RUN_TESTS' || run.testOutcome !== 'FAILED') return null;
  const { line, text } = failureDetail(run, file, en);
  return { line, text: (en ? 'Local test result · ' : 'Lokalny wynik testów · ') + text };
}

export function isCurrentLocalFailure(run: RunV2, session: Session): boolean {
  if (!run.finishedAt || run.status !== 'FAILED' || run.testOutcome === 'PASSED' ||
      run.workspaceChangedDuringRun || run.workspaceVersionAtStart !== session.workspaceVersion) return false;
  // The learner ran tests explicitly. Pausing the clock does not mute local feedback.
  return session.coachMode === 'ACTIVE_WATCHING' && (session.aiStatus === 'READY' || session.aiStatus === 'THINKING') &&
    session.writeOwner === 'STUDENT' && session.lifecycle !== 'FINISHED';
}

/** A local, dismissible cue from a live result. Never append it to the AI conversation. */
export function testFailureHint(run: RunV2, session: Session, file: Document, locale: string): CoachHintBubble | null {
  if (session.presence !== 'FOCUSED' || session.aiStatus !== 'READY' || !isCurrentLocalFailure(run, session)) return null;
  const detail = localDetail(run, file, locale === 'en');
  if (!detail) return null;
  return { id: 'test-' + run.runId, severity: 'NEUTRAL', path: file.path, documentVersion: file.version,
    createdAt: Date.now(), ...detail };
}

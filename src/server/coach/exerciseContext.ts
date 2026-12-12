import type { CoachContext } from './context';
import { CONTEXT_DOCUMENT_BYTES, isCoachWriteAllowed, redactSecrets } from './context';
import { projectCoachRunFacts } from './runFacts';
import { projectSprintContext } from '../sprint/sprintFacts';

type Document = CoachContext['documents'][number];

export interface ExerciseContext {
  sent: Map<string, Document>;
  observed: Map<string, Document>;
  runId: string | null;
}

export interface ExerciseCheckpoint {
  id: string;
  turns: number;
  inputTokens: number;
  sent: Document[];
  observed: Document[];
  runId: string | null;
}

export function validExerciseCheckpoint(value: unknown): value is ExerciseCheckpoint {
  if (!value || typeof value !== 'object') return false;
  const c = value as ExerciseCheckpoint;
  const validNumber = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
  const documents = (entries: Document[]) => Array.isArray(entries) && entries.length <= 2048 &&
    entries.every(doc => doc && typeof doc.path === 'string' && doc.path.length <= 1024 &&
      validNumber(doc.version) && typeof doc.content === 'string') &&
    entries.reduce((bytes, doc) => bytes + Buffer.byteLength(doc.content), 0) <= 262144;
  return typeof c.id === 'string' && /^[a-f0-9-]{36}$/i.test(c.id) && validNumber(c.turns) &&
    validNumber(c.inputTokens) && (c.runId === null || typeof c.runId === 'string') && documents(c.sent) && documents(c.observed);
}

function documentDiff(before: string, after: string) {
  const left = before.split('\n'), right = after.split('\n');
  let start = 0, end = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  while (end < left.length - start && end < right.length - start &&
      left[left.length - 1 - end] === right[right.length - 1 - end]) end++;
  return { startLine: start + 1, deleteLines: left.length - start - end, insertLines: right.slice(start, right.length - end) };
}

function excerpt(document: Document, limit: number): Document {
  const bytes = Buffer.from(document.content);
  return bytes.length <= limit ? document : {
    ...document, content: new TextDecoder().decode(bytes.subarray(0, limit), { stream: true }),
  };
}

function numberedLines(content: string, anchor: number) {
  const lines = content.split('\n').map((line, index) => `${index + 1}: ${line}`);
  const index = Math.max(0, Math.min(anchor - 1, lines.length - 1));
  let start = index, end = index, remaining = CONTEXT_DOCUMENT_BYTES - 2;
  for (const [from, to, increment] of [[index, lines.length, 1], [index - 1, -1, -1]]) {
    for (let i = from; i !== to; i += increment) {
      const bytes = Buffer.byteLength(JSON.stringify(lines[i])) + 1;
      if (bytes > remaining) break;
      remaining -= bytes;
      if (increment === 1) end = i + 1;
      else start = i;
    }
    if (end === index) break;
  }
  return { lines: lines.slice(start, end), complete: start === 0 && end === lines.length };
}

export function exerciseTurn(context: Readonly<CoachContext>, previous?: ExerciseContext) {
  const observed = new Map(context.documents.map(document => [document.path, document]));
  const sent = new Map(previous?.sent);
  const active = observed.get(context.editorRequest?.path ?? context.activeFilePath ?? '');
  const task = observed.get(context.taskFilePath ?? '');
  const message = context.messages.find(entry => entry.messageId === context.trigger?.messageId) ??
    (context.trigger?.reason === 'CHAT' ? context.messages.at(-1) : undefined);
  const lastRun = context.lastRun && context.lastRun.runId !== previous?.runId
    ? projectCoachRunFacts(context.lastRun, redactSecrets) : undefined;
  const needsTest = context.lastRun && (context.lastRun.status !== 'SUCCEEDED' || context.lastRun.testOutcome === 'FAILED') ||
    /\b(?:tests?|junit|pytest|asercj\w*)\b/i.test(context.editorRequest?.text ?? message?.text ?? '');
  const test = needsTest ? context.documents.find(document => document !== active &&
    /(?:^|\/)(?:tests?|__tests__)\/|(?:test|spec)\.[^.]+$|Test\.java$/i.test(document.path)) : undefined;
  const targets = new Map<string, Document>();
  const add = (document?: Document) => { if (document) targets.set(document.path, document); };
  add(task && excerpt(task, 6000));
  add(test && excerpt(test, 3000));
  add(active);
  const workspaceFiles = [...new Set([...observed.keys(), ...context.omittedPaths])];
  if (previous) for (const [file, document] of observed) {
    if (!targets.has(file) && previous.observed.has(file) && previous.observed.get(file)?.content !== document.content)
      add(document);
  }
  const request = context.editorRequest ?? (message ? { text: message.text } : undefined);
  const cursor = context.view?.cursor;
  const selection = context.view?.selection;
  const project = context.durableProject;
  const showLineNumbers = active && (context.editorRequest?.intent === 'EDIT' ||
    (context.trigger?.reason === 'CHAT' && !active.readOnly && isCoachWriteAllowed(active.path, context)));
  const numbered = showLineNumbers ? numberedLines(active.content, context.editorRequest?.line ?? cursor?.line ?? 1) : undefined;
  const representedPath = numbered?.complete ? active?.path : undefined;
  const turn = {
    locale: context.locale ?? 'pl', request, activeFilePath: active?.path,
    durableProject: project && { projectId: project.projectId, rules: project.rules.slice(-20), notes: project.notes.slice(-6),
      transitions: project.transitions.slice(-4), observations: project.observations.slice(-6) },
    activeFileLines: numbered?.lines,
    view: context.view ? {
      cursor: cursor ? { line: cursor.line, column: cursor.column } : null,
      selection: selection ? { startLine: selection.startLine, startColumn: selection.startColumn,
        endLine: selection.endLine, endColumn: selection.endColumn } : null,
      selectedText: context.view.selectedText,
    } : null,
    lastRun, fileHistory: context.fileHistory,
    sprint: context.sprint && projectSprintContext(context.sprint),
    evidence: context.allowedEvidenceIds?.map((id, index) => ({ index, id })),
    snapshots: context.allowedProposalKinds?.length ? context.availableSnapshots?.map(({label, paths})=>({label,paths})) : undefined,
  };
  let input;
  if (!previous) {
    for (const [file, document] of targets) sent.set(file, document);
    input = {
      taskMode: context.taskMode, workspaceFiles, documents: [...targets.values()].filter(document => document.path !== representedPath),
      recentChat: context.messages.filter(entry => entry.messageId !== message?.messageId).slice(-4)
        .map(({ author, text }) => ({ author, text })),
      ...turn,
    };
  } else {
    const changes: object[] = [];
    for (const [file, document] of targets) {
      const prior = sent.get(file);
      if (file !== representedPath && (!prior || prior.content !== document.content)) changes.push({
        path: file, version: document.version, ...documentDiff(prior?.content ?? '', document.content),
      });
      sent.set(file, document);
    }
    for (const file of sent.keys()) {
      if (!observed.has(file) && !context.omittedPaths.includes(file)) {
        changes.push({ path: file, removed: true });
        sent.delete(file);
      }
    }
    input = { changes, ...turn };
  }
  return { input, state: { sent, observed, runId: context.lastRun?.runId ?? null } };
}

import { createHash } from 'node:crypto';
import { viewOffsets } from '../EditorView';
import type { CoachContext } from './context';
import { CONTEXT_DOCUMENT_BYTES, isCoachWriteAllowed, recentCoachMessages, redactSecrets, TASK_EXCERPT_BYTES } from './context';
import { isModelId } from './codexConfig';
import { projectCoachRunFacts, projectRunFacts } from './runFacts';
import { projectSprintContext } from '../sprint/sprintFacts';

type Document = CoachContext['documents'][number];
const recentChatTextBudget = 1024;
const workspaceInventoryBudget = 4096;
const partialNumberedViewBudget = 4096;
const namedSourceBudget = 8192;
const projectMemoryFields = ['projectId', 'rules', 'notes', 'transitions', 'observations'] as const;
type ProjectMemoryFingerprints = Record<(typeof projectMemoryFields)[number], string>;
export const freshTurnsAfterCacheMiss = 4;

export interface ExerciseContext {
  sent: Map<string, Document>;
  observed: Map<string, Document>;
  runId: string | null;
  runSummaryOnly?: true;
  projectFingerprint?: string;
  projectMemoryFingerprints?: ProjectMemoryFingerprints;
  sprintFingerprint?: string;
  snapshotFingerprint?: string;
  inventoryFingerprint?: string;
  numberedSourceFingerprint?: string;
  contextScopeFingerprint?: string;
}

export interface ExerciseCheckpoint {
  id: string;
  model?: string;
  turns: number;
  inputTokens: number;
  lastInputTokens?: number;
  lastInputGrowth?: number;
  lastUsedAtMs?: number;
  sent: Document[];
  observed: Document[];
  runId: string | null;
  runSummaryOnly?: true;
  projectFingerprint?: string;
  projectMemoryFingerprints?: ProjectMemoryFingerprints;
  sprintFingerprint?: string;
  snapshotFingerprint?: string;
  inventoryFingerprint?: string;
  numberedSourceFingerprint?: string;
  contextScopeFingerprint?: string;
  freshTurnsRemaining?: number;
}

const validNumber = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;

function validCheckpointDocuments(entries: Document[]): boolean {
  return Array.isArray(entries) && entries.length <= 2048 &&
    entries.every(doc => doc && typeof doc.path === 'string' && doc.path.length <= 1024 &&
      validNumber(doc.version) && typeof doc.content === 'string') &&
    entries.reduce((bytes, doc) => bytes + Buffer.byteLength(doc.content), 0) <= 262144;
}

function validCheckpointFingerprints(c: ExerciseCheckpoint): boolean {
  const validFingerprint = (fingerprint: unknown) => fingerprint === undefined ||
    typeof fingerprint === 'string' && /^[a-f0-9]{64}$/.test(fingerprint);
  const fingerprints = [c.projectFingerprint, c.sprintFingerprint, c.snapshotFingerprint,
    c.inventoryFingerprint, c.numberedSourceFingerprint, c.contextScopeFingerprint];
  const memory = c.projectMemoryFingerprints;
  const validMemory = memory === undefined || memory !== null &&
    projectMemoryFields.every(field => typeof memory[field] === 'string' && validFingerprint(memory[field]));
  return fingerprints.every(validFingerprint) && validMemory;
}

function validCheckpointUsage(c: ExerciseCheckpoint): boolean {
  const optionalCounters = [c.lastUsedAtMs, c.freshTurnsRemaining, c.lastInputTokens, c.lastInputGrowth];
  return validNumber(c.turns) && validNumber(c.inputTokens) &&
    optionalCounters.every(value => value === undefined || validNumber(value)) &&
    (c.lastInputTokens ?? 0) <= c.inputTokens &&
    (c.freshTurnsRemaining ?? 0) <= freshTurnsAfterCacheMiss;
}

function validCheckpointRun({runId, runSummaryOnly}: ExerciseCheckpoint) {
  if (runId === null) return runSummaryOnly === undefined;
  return typeof runId === 'string' && (runSummaryOnly === undefined || runSummaryOnly === true);
}

export function validExerciseCheckpoint(value: unknown): value is ExerciseCheckpoint {
  if (!value || typeof value !== 'object') return false;
  const c = value as ExerciseCheckpoint;
  return typeof c.id === 'string' && /^[a-f0-9-]{36}$/i.test(c.id) &&
    validCheckpointRun(c) &&
    (c.model === undefined || isModelId(c.model)) && validCheckpointUsage(c) &&
    validCheckpointDocuments(c.sent) && validCheckpointDocuments(c.observed) && validCheckpointFingerprints(c);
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

function freshConversation(entries: CoachContext['messages']) {
  const recent = recentCoachMessages(entries, 4);
  const displaced = entries.at(-4);
  // When a learning goal takes one of the four slots, prefer the student's
  // example to its orphaned answer. Keep the latest exchange intact.
  if (displaced?.author === 'STUDENT' && recent[0] !== displaced &&
      recent[1].author === 'COACH' && recent[2].author === 'STUDENT' && recent[3].author === 'COACH') {
    recent[1] = displaced;
  }
  return recent;
}

function recentChatExcerpt({ author, text }: CoachContext['messages'][number]) {
  let bytes = 0;
  let end = 0;
  for (const point of text) {
    // Measure the JSON string contents so quotes and control characters count.
    bytes += Buffer.byteLength(JSON.stringify(point)) - 2;
    if (bytes > recentChatTextBudget) return { author, text: text.slice(0, end), truncated: true };
    end += point.length;
  }
  return { author, text };
}

function workspaceInventory(observed: Iterable<string>, omitted: readonly string[]) {
  // The admitted document order already puts the active file and task first.
  const paths = new Set([...observed, ...omitted]);
  const workspaceFiles: string[] = [];
  let bytes = 2; // JSON array brackets.
  for (const file of paths) {
    const size = Buffer.byteLength(JSON.stringify(file)) + (workspaceFiles.length ? 1 : 0);
    if (bytes + size > workspaceInventoryBudget) continue;
    workspaceFiles.push(file);
    bytes += size;
  }
  // Keep the chosen subset independent of editor order on the wire.
  workspaceFiles.sort();
  return paths.size === workspaceFiles.length ? { workspaceFiles } : { workspaceFiles, workspaceFileCount: paths.size };
}

function numberedLines(content: string, anchor: number) {
  const lines = content.split('\n').map((line, index) => `${index + 1}: ${line}`);
  if (Buffer.byteLength(JSON.stringify(lines)) <= CONTEXT_DOCUMENT_BYTES) return { lines, complete: true };

  // The full unnumbered source travels separately when the numbered view is partial.
  // Keep the requested line intact and avoid resending most of that source as an excerpt.
  const index = Math.max(0, Math.min(anchor - 1, lines.length - 1));
  const anchorBytes = Buffer.byteLength(JSON.stringify(lines[index])) + 1;
  let start = index, end = index;
  let remaining = Math.min(CONTEXT_DOCUMENT_BYTES - 2, Math.max(partialNumberedViewBudget - 2, anchorBytes));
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
  return { lines: lines.slice(start, end), complete: false };
}

function selectDocuments(context: Readonly<CoachContext>, observed: Map<string, Document>, taskExcerpt: Document | undefined,
  active: Document | undefined, needsTest: boolean, requestText: string) {
  const targets = new Map<string, Document>();
  if (taskExcerpt) targets.set(taskExcerpt.path, taskExcerpt);
  if (needsTest) {
    const tests = context.documents.filter(document =>
      /(?:^|\/)(?:tests?|__tests__)\/|(?:test|spec)\.[^.]+$|Test\.java$/i.test(document.path));
    const test = testFromLastRun(tests, context.lastRun) ?? tests.find(document => document !== active);
    if (test && test !== active) targets.set(test.path, excerpt(test, 3000));
  }
  if (active) targets.set(active.path, active);
  addNamedDocuments(targets, observed, context.omittedPaths, requestText);
  return targets;
}

function testFromLastRun(documents: Document[], run: CoachContext['lastRun']) {
  if (run?.testOutcome !== 'FAILED' || !run.outputTail) return;
  // Surefire lists failing methods as Class.method:line or package.Class.method:line.
  const failures = run.outputTail.matchAll(/^\[ERROR\][ \t]+([\p{L}\p{N}_$.]+)\.[\p{L}\p{N}_$]+(?=[: \t(]|$)/gmu);
  for (const [, testClass] of failures) {
    const testPath = testClass.replaceAll('.', '/') + '.java';
    const matches = documents.filter(document => document.path === testPath || document.path.endsWith('/' + testPath));
    if (matches.length === 1) return matches[0];
  }
}

function addNamedDocuments(targets: Map<string, Document>, observed: Map<string, Document>, omittedPaths: string[],
  requestText: string) {
  const names = new Set(Array.from(requestText.matchAll(/`([^`\r\n]+)`|([\p{L}\p{N}_./-]+)/gu), ([, quoted, word]) =>
    quoted ?? word.replace(/\.+$/, ''),
  ).filter(name => name.includes('.')));
  if (!names.size) return;

  const uniqueNames = new Map<string, string | undefined>();
  for (const path of [...observed.keys(), ...omittedPaths]) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (names.has(name)) uniqueNames.set(name, uniqueNames.has(name) ? undefined : path);
  }
  let remaining = namedSourceBudget;
  for (const name of names) {
    const path = name.includes('/') ? name.replace(/^\.\//, '') : uniqueNames.get(name);
    const document = path && observed.get(path);
    if (!document || targets.get(document.path)?.content === document.content) continue;
    const bytes = Buffer.byteLength(JSON.stringify(document));
    if (bytes > remaining) continue;
    targets.set(document.path, document);
    remaining -= bytes;
  }
}

function addChangedObservedDocuments(targets: Map<string, Document>, observed: Map<string, Document>,
  previous: ExerciseContext) {
  for (const [file, document] of observed) {
    const sent = previous.sent.get(file);
    const prior = previous.observed.get(file);
    if (!sent || prior?.content === document.content || targets.has(file)) continue;
    // A delta refreshes material already shared with the thread. Keep an
    // inactive excerpt bounded when the previous full contents are unknown.
    targets.set(file, sent.content === prior?.content ? document : excerpt(document, Buffer.byteLength(sent.content)));
  }
}

function activeSourceView(context: Readonly<CoachContext>, active?: Document, previous?: ExerciseContext) {
  // The history follow-up can only reply. Current source is still available
  // from the thread's document state or from the fresh turn's documents.
  if (!active || context.chatOnly || context.fileHistory?.preview) return undefined;
  const showLineNumbers = context.editorRequest?.intent === 'EDIT' ||
    (context.trigger?.reason === 'CHAT' && !active.readOnly && isCoachWriteAllowed(active.path, context, context.taskEditPath));
  if (!showLineNumbers) return undefined;
  const { lines, complete } = numberedLines(active.content, context.editorRequest?.line ?? context.view?.cursor?.line ?? 1);
  // An excerpt only matches the original full source, including edits outside its visible lines.
  const fingerprint = createHash('sha256').update(JSON.stringify([active.path, lines])).update('\0').update(active.content).digest('hex');
  const unchanged = fingerprint === previous?.numberedSourceFingerprint && previous.sent.get(active.path)?.content === active.content;
  return { lines: unchanged ? undefined : lines, complete, fingerprint, unchanged: unchanged || undefined };
}

function selectionMatchesSource(view: NonNullable<CoachContext['view']>, active?: Document): boolean {
  if (!active || view.path !== active.path || view.documentVersion !== active.version ||
      !view.selection || view.selectionTruncated || (view.selectedText?.length ?? 0) <= 256) return false;
  // Monaco coordinates refer to the raw file. Redaction can shift them in the
  // provider's copy, so keep the selected text unless this exact slice matches.
  try {
    const offsets = viewOffsets(active.content, null, view.selection);
    return !!offsets && active.content.slice(offsets.start, offsets.end) === view.selectedText;
  } catch { return false; }
}

function editorView(view: CoachContext['view'], active?: Document) {
  if (!view) return null;
  const { cursor, selection, selectedText } = view;
  const selectionFromActiveFile = selectionMatchesSource(view, active);
  return {
    cursor: cursor ? { line: cursor.line, column: cursor.column } : null,
    selection: selection ? { startLine: selection.startLine, startColumn: selection.startColumn,
      endLine: selection.endLine, endColumn: selection.endColumn } : null,
    selectedText: selectionFromActiveFile ? undefined : selectedText,
    selectionFromActiveFile: selectionFromActiveFile || undefined,
    selectionTruncated: view.selectionTruncated || undefined,
  };
}

function projectMemory(project: CoachContext['durableProject'], previous?: ExerciseContext) {
  const prior = previous?.projectMemoryFingerprints;
  if (!project) return { snapshot: prior || previous?.projectFingerprint ? null : undefined };
  const snapshot = { projectId: project.projectId, rules: project.rules.slice(-20), notes: project.notes.slice(-6),
    transitions: project.transitions.slice(-4), observations: project.observations.slice(-6) };
  const fingerprints = Object.fromEntries(projectMemoryFields.map(field => [
    field, createHash('sha256').update(JSON.stringify(snapshot[field])).digest('hex'),
  ])) as ProjectMemoryFingerprints;
  if (fingerprints.projectId !== prior?.projectId) return { fingerprints, snapshot };
  const changedFields = projectMemoryFields.filter(field => fingerprints[field] !== prior[field]);
  const changes = changedFields.length ? Object.fromEntries(changedFields.map(field => [field, snapshot[field]])) : undefined;
  return { fingerprints, changes };
}

function changedSnapshot<T extends object>(snapshot: T | undefined, previousFingerprint: string | undefined) {
  const fingerprint = snapshot && createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  return { fingerprint, snapshot: fingerprint === previousFingerprint ? undefined : snapshot ?? null };
}

function snapshotChoices(context: Readonly<CoachContext>, previous?: string) {
  if (!context.allowedProposalKinds?.length) return { fingerprint: previous, snapshot: undefined };
  // Hash the full choice identity and order, even when two backups have identical previews.
  const choices = (context.availableSnapshots ?? []).map(({snapshotId,workspaceVersion,label,paths}) => ({
    snapshotId, workspaceVersion, label, pathCount: paths.length,
    paths: paths.filter(path => Buffer.byteLength(JSON.stringify(path)) <= 128).slice(0, 4),
  }));
  return changedSnapshot(choices, previous);
}

function documentChanges(targets: Map<string, Document>, sent: Map<string, Document>, observed: Map<string, Document>,
  previouslyObserved: Map<string, Document>, omittedPaths: string[], representedPath?: string) {
  const changes: object[] = [];
  for (const [file, document] of targets) {
    const prior = sent.get(file);
    if (file !== representedPath && (!prior || prior.content !== document.content)) changes.push({
      path: file, version: document.version, ...documentDiff(prior?.content ?? '', document.content),
    });
    else if (prior && !previouslyObserved.has(file))
      changes.push({ path: file, version: document.version, unavailable: false });
    sent.set(file, document);
  }
  const omitted = new Set(omittedPaths);
  for (const file of sent.keys()) {
    if (observed.has(file)) continue;
    if (omitted.has(file)) {
      changes.push({ path: file, unavailable: true });
    } else {
      changes.push({ path: file, removed: true });
      sent.delete(file);
    }
  }
  return changes;
}

function runProjection(run: CoachContext['lastRun'], workspaceVersion: number, includeDiagnostics: boolean,
    previous?: ExerciseContext): {
      input: { lastRun?: CoachContext['lastRun']; lastRunMatchesWorkspace?: boolean };
      state: Pick<ExerciseContext, 'runId' | 'runSummaryOnly'>;
    } {
  if (!run) return {
    input: { lastRun: previous?.runId ? null : undefined },
    state: { runId: null },
  };
  const alreadySent = run.runId === previous?.runId;
  const hasDetails = alreadySent && !previous?.runSummaryOnly;
  const shouldSend = !alreadySent || includeDiagnostics && !hasDetails;
  return {
    input: {
      lastRun: shouldSend ? (includeDiagnostics ? projectCoachRunFacts(run, redactSecrets) : projectRunFacts(run)) : undefined,
      lastRunMatchesWorkspace: run.finishedAt !== null && !run.previousSession && !run.workspaceChangedDuringRun &&
        run.workspaceVersionAtStart === workspaceVersion,
    },
    state: {
      runId: run.runId,
      runSummaryOnly: !includeDiagnostics && !hasDetails && (run.outputTail || run.processProblem) ? true : undefined,
    },
  };
}

function exerciseRunFacts(context: Readonly<CoachContext>, requestText: string, previous?: ExerciseContext) {
  const mentionsTests = /\b(?:tests?|test(?:u|y|ów|em|ami)|junit|pytest|asercj\w*)\b/iu.test(requestText);
  const includeDiagnostics = context.editorRequest?.intent !== 'COMMENT' || mentionsTests ||
    /\b(?:run|output|error|fail\w*|log|uruchomi\w*)\b|błąd|wyjątek/iu.test(requestText);
  const run = context.lastRun;
  const failed = includeDiagnostics && !!run && (run.status !== 'SUCCEEDED' || run.testOutcome === 'FAILED');
  return {
    projection: runProjection(run, context.workspaceVersion, includeDiagnostics, previous),
    needsTest: mentionsTests || failed,
  };
}

function recentCoachEdits(context: Readonly<CoachContext>, observed: Map<string, Document>) {
  if (context.trigger?.reason !== 'CHAT') return;
  const entries = context.previousInterventions.flatMap(({ path, edit }) => {
    const document = path && observed.get(path);
    return document && edit ? [{ path: document.path, ...edit, current: document.version === edit.toVersion }] : [];
  }).slice(-3);
  return entries.length ? entries : undefined;
}

function historyProjection(history: CoachContext['fileHistory'], document: Document | undefined) {
  const preview = history?.preview;
  if (!preview || preview.truncated || !document || document.path !== history.path || document.version !== history.documentVersion)
    return history;
  const delta = {
    ...preview, content: undefined, currentToPrevious: documentDiff(document.content, preview.content),
  };
  if (Buffer.byteLength(JSON.stringify(delta)) >= Buffer.byteLength(JSON.stringify(preview))) return history;
  return { ...history, preview: delta };
}

type EvidenceLocation = { source: 'request' | 'lastRun' } | { source: 'recentChat' | 'sprint.sources'; offset: number };

function exerciseEvidence(context: Readonly<CoachContext>, message: CoachContext['messages'][number] | undefined,
    recentChat: CoachContext['messages'], run: CoachContext['lastRun']) {
  if (!context.allowedEvidenceIds) return undefined;
  const locations = new Map<string, EvidenceLocation>();
  for (const [offset, entry] of recentChat.entries()) locations.set(entry.messageId, { source: 'recentChat', offset });
  for (const [offset, entry] of (context.sprint?.sources ?? []).entries()) locations.set(entry.id, { source: 'sprint.sources', offset });
  if (message) locations.set(message.messageId, { source: 'request' });
  if (run) locations.set(run.runId, { source: 'lastRun' });
  return context.allowedEvidenceIds.flatMap((id, index) => {
    const location = locations.get(id);
    return location ? [{ index, ...location }] : [];
  });
}

export function exerciseTurn(context: Readonly<CoachContext>, previous?: ExerciseContext) {
  const observed = new Map(context.documents.map(document => [document.path, document]));
  const active = observed.get(context.editorRequest?.path ?? context.activeFilePath ?? '');
  if (context.taskExcerpt) observed.set(context.taskExcerpt.path, context.taskExcerpt);
  const message = context.messages.find(entry => entry.messageId === context.trigger?.messageId) ??
    (context.trigger?.reason === 'CHAT' ? context.messages.at(-1) : undefined);
  const editor = context.editorRequest;
  const line = editor?.intent === 'HINT' ? active?.content.split('\n')[editor.line - 1] : undefined;
  const delimiter = active?.path.endsWith('.py') ? '#' : '//';
  const offset = line?.lastIndexOf(delimiter) ?? -1;
  const code = offset > 0 ? line?.slice(0, offset).trim() : undefined;
  const request = editor && code && code.length <= 512 ? { ...editor, codeToExplain: code }
    : editor ?? (message ? { text: message.text } : undefined);
  const requestText = request?.text ?? '';
  const recentChat = previous ? [] : freshConversation(context.messages.filter(entry => entry.messageId !== message?.messageId));
  const { projection: lastRun, needsTest } = exerciseRunFacts(context, requestText, previous);
  const task = observed.get(context.taskFilePath ?? '');
  const taskExcerpt = task && excerpt(task, TASK_EXCERPT_BYTES);
  const targets = selectDocuments(context, observed, taskExcerpt, active, needsTest, requestText);
  const numbered = activeSourceView(context, active, previous);
  const representedPath = numbered?.complete ? active?.path : undefined;
  const memory = projectMemory(context.durableProject, previous);
  const sprint = changedSnapshot(context.sprint && projectSprintContext(context.sprint), previous?.sprintFingerprint);
  const snapshots = snapshotChoices(context, previous?.snapshotFingerprint);
  const inventory = workspaceInventory(observed.keys(), context.omittedPaths);
  const inventoryFingerprint = createHash('sha256')
    .update(JSON.stringify([inventory.workspaceFileCount, inventory.workspaceFiles])).digest('hex');
  const inventoryChanged = inventoryFingerprint !== previous?.inventoryFingerprint;
  const freshTaskExcerpt = previous ? undefined : taskExcerpt;
  const header = {
    locale: context.locale ?? 'pl',
    ...(!previous && { taskMode: context.taskMode }),
    taskFilePath: context.taskFilePath,
    workspaceFiles: inventoryChanged ? inventory.workspaceFiles : undefined,
    workspaceFileCount: inventoryChanged ? inventory.workspaceFileCount : undefined,
    taskExcerpt: freshTaskExcerpt,
    durableProject: memory.snapshot,
    durableProjectChanges: memory.changes,
    sprint: sprint.snapshot,
    // Keep every server-side index. The model picks a snapshot, and the decision
    // parser resolves its full authoritative path list after selection.
    snapshots: snapshots.snapshot?.map(({label,pathCount,paths}) => ({label,pathCount,paths})),
  };
  const current = {
    activeFilePath: active?.path,
    activeFileLines: numbered?.lines,
    activeFileLinesUnchanged: numbered?.unchanged,
    ...lastRun.input,
    recentCoachEdits: recentCoachEdits(context, observed),
    fileHistory: historyProjection(context.fileHistory, active),
    view: editorView(context.view, active),
  };
  const requestFacts = {
    evidence: exerciseEvidence(context, context.editorRequest ? undefined : message, recentChat, context.lastRun),
    request,
  };
  const state = { observed, ...lastRun.state, projectMemoryFingerprints: memory.fingerprints, sprintFingerprint: sprint.fingerprint,
    snapshotFingerprint: snapshots.fingerprint, inventoryFingerprint,
    numberedSourceFingerprint: numbered?.fingerprint ?? previous?.numberedSourceFingerprint,
    contextScopeFingerprint: context.contextScopeFingerprint };
  if (previous) {
    addChangedObservedDocuments(targets, observed, previous);
    const sent = new Map(previous.sent);
    const changes = documentChanges(targets, sent, observed, previous.observed, context.omittedPaths, representedPath);
    return { input: { ...header, changes, ...current, ...requestFacts }, state: { ...state, sent } };
  }
  const documents = [...targets.values()].filter(document => document.path !== representedPath &&
    (document.path !== freshTaskExcerpt?.path || document.content !== freshTaskExcerpt.content));
  return {
    input: { ...header, documents, ...current, recentChat: recentChat.map(recentChatExcerpt), ...requestFacts },
    state: { ...state, sent: targets },
  };
}

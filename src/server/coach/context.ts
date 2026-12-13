import { createHash } from 'node:crypto';
import { CHAT_ENTRY_MAX_CHARACTERS, fitsChatText } from '../../shared/chatText';
import type { ChatEntry, Document, Session, Settings, Snapshot } from '../../shared/protocol';
import {projectCoachRunFacts, type CoachRunFacts} from './runFacts';
import { viewOffsets, type VersionedEditorView } from '../EditorView';
import type { SourceRequest } from './editorRequest';

export interface ContextWorkspace {
  projectId?: string;
  workspaceVersion: number;
  settings: Settings;
  listFiles(): { path: string; kind: string }[];
  getDocument(path: string): Document;
  listSnapshots?(limit?: number): Snapshot[];
}
export const CONTEXT_DOCUMENT_BYTES = 65536;
export const TASK_EXCERPT_BYTES = 6000;
const COACH_SNAPSHOT_LIMIT = 20;
export const ALLOWED_PROPOSAL_KINDS = ['RETRY_FROM_SNAPSHOT', 'RESTORE_SNAPSHOT', 'FINISH_EXERCISE'] as const;
export type EditorRequest = SourceRequest & { path: string; documentVersion: number };
export interface CoachContext {
  modelTier?: import('../../shared/coachModel').CoachModelTier;
  sprint?: import("../sprint/sprintFacts").SprintCoachContext;
  locale?: import("../../shared/durable-project").Locale;
  durableProject?: {projectId:string;rules:string[];notes:string[];transitions:unknown[];observations:unknown[]};
  availableSnapshots?: {snapshotId:string;label:string;workspaceVersion:number;paths:string[]}[];
  capabilities?: { canGenerateTests: false };
  allowedProposalKinds?: (typeof ALLOWED_PROPOSAL_KINDS)[number][];
  allowedEvidenceIds?: string[];
  view?: (VersionedEditorView & { selectedText: string | null; selectionTruncated: boolean }) | null;
  contextScopeFingerprint?: string;
  workspaceVersion: number;
  controlEpoch: number;
  taskMode: Settings['taskMode'];
  taskFilePath: string | null;
  /** Bound by the adapter to this one explicit chat turn. Never taken from a model decision. */
  taskEditPath?: string;
  chatOnly?: boolean;
  taskExcerpt?: CoachContext['documents'][number];
  reviewNotesPath: string;
  activeFilePath: string | null;
  timer: { status: Session['timer']['status']; elapsedMs: number; limitMs: number | null };
  documents: { path: string; version: number; content: string; readOnly?: boolean }[];
  omittedPaths: string[];
  trigger?: { reason: string; messageId: string | null };
  editorRequest?: EditorRequest;
  fileHistory?: import('../../shared/editHistory').EditHistoryStatus & {
    preview?: { action: import('../../shared/editHistory').EditHistoryAction; steps: number; content: string; truncated: boolean };
  };
  messages: ChatEntry[];
  lastRun: CoachRunFacts | null;
  previousInterventions: {
    kind: string;
    path: string | null;
    workspaceVersion: number;
    edit?: { fromVersion: number; toVersion: number; startLine: number; endBeforeLine: number; endAfterLine: number };
  }[];
}

// Deny before any file read. Case-insensitive on every host, not just Windows.
export function isContextPathAllowed(path: string): boolean {
  if (!path) return false;
  if (path.toLowerCase().endsWith('.paircoding.json')) return false;
  if (!path || path.startsWith('/') || /[\\:\x00-\x1f]/.test(path)) return false;
  return path.split('/').every(part => part !== '' && part !== '.' && part !== '..' &&
    !/[. ]$/.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) &&
    !/^(\.env.*|\.git|\.idea|\.vscode|\.gitignore|\.paircoach|\.paircoding|node_modules|target|__pycache__|\.venv|dist|\.ssh|\.aws|\.docker|\.kube|\.azure|\.config|\.npmrc|\.netrc|\.pypirc)$/i.test(part) &&
    !/(?:^|[._-])(?:credentials?|secrets?|tokens?|passwords?|keystore|id_rsa|id_ed25519)(?:[._-]|$)/i.test(part) &&
    !/\.(pem|key|pfx|p12|jks|kdbx|der|crt|iml|ipr|iws)$/i.test(part));
}

// Small POSIX glob contract: *, ?, **; no extglob, brace expansion, or filesystem IO.
export function matchesContextPattern(path: string, pattern: string): boolean {
  if (!pattern || pattern.length > 1024 || pattern.startsWith('/') || /[\\:\x00]/.test(pattern) || pattern.split('/').includes('..')) return false;
  let source = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*' && pattern[i + 1] === '*') {
      i++;
      if (pattern[i + 1] === '/') { i++; source += '(?:.*/)?'; }
      else source += '.*';
    } else if (ch === '*') source += '[^/]*';
    else if (ch === '?') source += '[^/]';
    else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(source + '$').test(path);
}

const SECRET_REDACTIONS: readonly [RegExp, string, string][] = [
  [/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]', '█'],
  [/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]', 'Bearer █'],
  [/\b(?:AIza[A-Za-z0-9_-]{30,}|gh[pousr]_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]', '█'],
  [/((?:api[_-]?key|access[_-]?token|session[_-]?token|password|secret)\s*["']?\s*[:=]\s*)["']?(?!█(?:[\s,"';]|$))[^\s,"';]+["']?/gi, '$1[REDACTED]', '$1█'],
];
export function redactSecrets(text: string, sensitiveValues: readonly string[] = [], style: 'full' | 'compact' = 'full'): string {
  const marker = style === 'compact' ? '█' : '[REDACTED]';
  let safe = text;
  for (const value of sensitiveValues) if (value.length) safe = safe.split(value).join(marker);
  for (const [pattern, full, compact] of SECRET_REDACTIONS) safe = safe.replace(pattern, style === 'compact' ? compact : full);
  return safe;
}

export function redactChatText(text: string, sensitiveValues: readonly string[]): string {
  const redacted = redactSecrets(text, sensitiveValues);
  // Keep the entire question when expanding a short secret would exceed the chat limit.
  return fitsChatText(redacted, CHAT_ENTRY_MAX_CHARACTERS) ? redacted : redactSecrets(text, sensitiveValues, 'compact');
}

/** Slice original coordinates, but mask even a PARTIAL selection of a known secret.
 * Slicing the already-redacted document would shift Monaco's raw coordinates. */
function redactSelection(content: string, start: number, end: number, sensitiveValues: readonly string[]): string {
  if (start === end) return '';
  const spans: { start: number; end: number }[] = [];
  const add = (a: number, b: number) => {
    if (a < end && b > start) spans.push({ start: Math.max(start, a), end: Math.min(end, b) });
  };
  for (const value of sensitiveValues) if (value.length) {
    for (let i = content.indexOf(value); i >= 0; i = content.indexOf(value, i + 1)) add(i, i + value.length);
  }
  for (const [pattern] of SECRET_REDACTIONS) for (const match of content.matchAll(pattern)) add(match.index!, match.index! + match[0].length);
  spans.sort((a, b) => a.start - b.start);
  let offset = start, safe = '';
  for (const span of spans) {
    if (span.end <= offset) continue;
    if (span.start >= offset) safe += content.slice(offset, span.start) + '[REDACTED]';
    offset = span.end;
  }
  return redactSecrets(safe + content.slice(offset, end), sensitiveValues);
}

function projectView(view: VersionedEditorView | null, workspace: ContextWorkspace, session: Session,
  rawDocuments: Map<string, Document>, sensitiveValues: readonly string[]): CoachContext['view'] {
  if (!view || view.projectId !== session.projectId || (workspace.projectId !== undefined && view.projectId !== workspace.projectId) ||
      view.path !== session.activeFilePath) return null;
  const document = rawDocuments.get(view.path);
  if (!document || document.version !== view.documentVersion) return null;
  try {
    const offsets = viewOffsets(document.content, view.cursor, view.selection);
    let selectedText = offsets ? redactSelection(document.content, offsets.start, offsets.end, sensitiveValues) : null;
    const selectionTruncated = selectedText !== null && selectedText.length > 8192;
    if (selectionTruncated) {
      let end = 8192;
      if (/[\uD800-\uDBFF]/.test(selectedText![end - 1]) && /[\uDC00-\uDFFF]/.test(selectedText![end])) end--;
      selectedText = selectedText!.slice(0, end);
    }
    return { projectId: view.projectId, path: view.path, documentVersion: view.documentVersion,
      cursor: view.cursor ? { line: view.cursor.line, column: view.cursor.column } : null,
      selection: view.selection ? { startLine: view.selection.startLine, startColumn: view.selection.startColumn,
        endLine: view.selection.endLine, endColumn: view.selection.endColumn } : null,
      selectedText, selectionTruncated };
  } catch { return null; }
}

function taskDocumentExcerpt({ path, version, content }: CoachContext['documents'][number]) {
  const prefix = Buffer.from(content).subarray(0, TASK_EXCERPT_BYTES);
  return { path, version, readOnly: true, content: new TextDecoder().decode(prefix, { stream: true }) };
}

export function buildContext(workspace: ContextWorkspace, session: Session, messages: ChatEntry[], lastRun: CoachRunFacts | null,
  previousInterventions: CoachContext['previousInterventions'], sensitiveValues: readonly string[] = [],
  view: VersionedEditorView | null = null, request?: EditorRequest): CoachContext {
  const settings = workspace.settings;
  if (!settings.aiConsent) throw new Error('AI_CONSENT_REQUIRED');
  const documents: CoachContext['documents'] = [];
  const rawDocuments = new Map<string, Document>();
  const omittedPaths: string[] = [];
  let taskExcerpt: CoachContext['taskExcerpt'];
  let bytes = 0;
  const files=workspace.listFiles();
  const entries = files.filter(entry => entry.kind === 'FILE' && isContextPathAllowed(entry.path) &&
    settings.contextPatterns.some(pattern => matchesContextPattern(entry.path, pattern)));
  const activePath = request?.path ?? session.activeFilePath;
  entries.sort((a, b) => Number(b.path === activePath) - Number(a.path === activePath) ||
    Number(b.path.toLowerCase() === settings.taskFilePath?.toLowerCase()) - Number(a.path.toLowerCase() === settings.taskFilePath?.toLowerCase()) || a.path.localeCompare(b.path));
  for (const entry of entries) {
    try {
      const doc = workspace.getDocument(entry.path);
      const content = redactSecrets(doc.content, sensitiveValues);
      const size = Buffer.byteLength(content, 'utf8');
      // Omit entire documents, never silently truncate code mid-file.
      if (bytes + size > CONTEXT_DOCUMENT_BYTES) {
        omittedPaths.push(entry.path);
        if (entry.path === settings.taskFilePath) taskExcerpt = taskDocumentExcerpt({ path: entry.path, version: doc.version, content });
        continue;
      }
      bytes += size;
      rawDocuments.set(entry.path, doc);
      documents.push({ path: entry.path, version: doc.version, content, ...(doc.readOnly && { readOnly: true }) });
    } catch { omittedPaths.push(entry.path); }
  }
  const allowed = (path: string | null) => path && entries.some(entry => entry.path === path) ? path : null;
  const redact = (value: string) => redactSecrets(value, sensitiveValues);
  const snapshots = request ? [] : workspace.listSnapshots?.(COACH_SNAPSHOT_LIMIT) ?? [];
  // The workspace lists copies chronologically. Preserve the earliest state and
  // leave the remaining slots for the latest recovery points.
  const availableSnapshots = snapshots.length > COACH_SNAPSHOT_LIMIT
    ? [snapshots[0], ...snapshots.slice(1 - COACH_SNAPSHOT_LIMIT)] : snapshots;
  const context: CoachContext = {
    availableSnapshots:availableSnapshots.map(snapshot=>({
      snapshotId:snapshot.snapshotId,label:snapshot.label,workspaceVersion:snapshot.workspaceVersion,
      paths:snapshot.paths.filter(isContextPathAllowed),
    })).filter(snapshot=>snapshot.paths.length>0),
    workspaceVersion: workspace.workspaceVersion, controlEpoch: session.controlEpoch, modelTier: session.coachModelTier,
    contextScopeFingerprint: createHash('sha256').update(JSON.stringify([
      settings.taskMode, settings.taskFilePath, settings.reviewNotesPath, [...new Set(settings.contextPatterns)].sort(),
    ])).digest('hex'),
    taskMode: settings.taskMode, taskFilePath: allowed(settings.taskFilePath), taskExcerpt,
    reviewNotesPath: isContextPathAllowed(settings.reviewNotesPath) ? settings.reviewNotesPath : '[EXCLUDED]',
    activeFilePath: allowed(activePath),
    timer: { status: session.timer.status, elapsedMs: session.timer.elapsedMs, limitMs: session.timer.limitMs },
    documents, omittedPaths, view: !request || view?.path === request.path ? projectView(view, workspace, session, rawDocuments, sensitiveValues) : null,
    messages: messages.slice(-20).map(message => ({ ...message, text: redact(message.text) })),
    lastRun: lastRun ? projectCoachRunFacts(lastRun, redact) : null,
    previousInterventions: previousInterventions.slice(-20).filter(item => !item.edit || allowed(item.path)),
  };
  // Metadata can also contain a pasted token (filename/message ID), not just code.
  const safe = JSON.parse(JSON.stringify(context, (_key, value) => typeof value === 'string' ? redactSecrets(value, sensitiveValues) : value)) as CoachContext;
  safe.capabilities = { canGenerateTests: false };
  safe.allowedProposalKinds = [...ALLOWED_PROPOSAL_KINDS];
  // Identity is taken AFTER all redaction, from the exact facts sent to the provider.
  safe.allowedEvidenceIds = [...new Set([...safe.messages.map(message => message.messageId), ...(safe.lastRun ? [safe.lastRun.runId] : [])])];
  return safe;
}

export const MAX_COACH_JSON_BYTES = 80 * 1024;
export const REPORT_AI_BYTES = 48 * 1024;
export class CoachContextTooLarge extends Error {
  constructor() {
    super('COACH_CONTEXT_TOO_LARGE');
  }
}

function removableDocumentIndex(documents: CoachContext['documents'], activePath: string | null, taskPath: string | null): number {
  let taskIndex = -1;
  for (let index = documents.length - 1; index >= 0; index--) {
    const { path } = documents[index];
    if (path === activePath) continue;
    if (path === taskPath) taskIndex = index;
    else return index;
  }
  return taskIndex;
}

function halveContextText(content: string): string {
  const points = Array.from(content);
  return points.slice(0, Math.floor(points.length / 2)).join('');
}

function statesLearningGoal(entry: ChatEntry): boolean {
  if (entry.author !== 'STUDENT') return false;
  const start = entry.text.slice(0, 256).trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
  return /^(?:chce\b[^.!?\n]{0,80}\b(?:nauczyc|przecwiczyc|zrozumiec|pocwiczyc|uczyc)\b|naucz mnie\b|(?:moj )?cel nauki\b)/.test(start) ||
    /^(?:i (?:want|would like) to (?:learn|understand|practi[cs]e)\b|teach me\b|(?:my )?learning goal\b)/.test(start);
}

/** Reserve one existing history slot for the latest explicit learning goal.
 * It remains a past student message, never a new command or write permission. */
export function recentCoachMessages(entries: readonly ChatEntry[], limit: number): ChatEntry[] {
  const recent = entries.slice(-limit);
  if (recent.length === entries.length || recent.some(statesLearningGoal)) return recent;
  for (let index = entries.length - limit - 1; index >= 0; index--) {
    if (!statesLearningGoal(entries[index])) continue;
    recent[0] = entries[index];
    break;
  }
  return recent;
}

function serializedMessages(context: Readonly<CoachContext>) {
  const editor = context.editorRequest;
  const question = context.messages.find(entry => entry.messageId === context.trigger?.messageId);
  if (editor?.intent === 'COMMENT') return { messages: [], question };
  const limit = editor ? (editor.intent === 'EDIT' ? 4 : 2) : 12;
  const messages = recentCoachMessages(context.messages, limit);
  if (!editor && question && !messages.includes(question)) messages.unshift(question);
  return { messages, question };
}

function serializedProject(project: CoachContext['durableProject'], editor: boolean) {
  return project && {
    projectId: project.projectId, rules: project.rules.slice(-20),
    notes: editor ? [] : project.notes.slice(-4),
    transitions: [],
    observations: editor ? [] : project.observations.slice(-6),
  };
}

/** Leave the current request and the active document intact, including edit coordinates. */
export function serializeCoachContext(context: Readonly<CoachContext>, applicationTurnRules?: string): string {
  const editor = context.editorRequest;
  const { messages, question } = serializedMessages(context);
  const projected = {
    locale: context.locale, taskMode: context.taskMode, taskFilePath: context.taskFilePath,
    reviewNotesPath: context.reviewNotesPath, capabilities: context.capabilities,
    documents: [...context.documents], omittedPaths: [...context.omittedPaths],
    taskExcerpt: context.taskExcerpt && taskDocumentExcerpt(context.taskExcerpt),
    durableProject: serializedProject(context.durableProject, !!editor),
    sprint: context.sprint, availableSnapshots: editor ? [] : [...(context.availableSnapshots ?? [])],
    allowedProposalKinds: context.allowedProposalKinds, allowedEvidenceIds: context.allowedEvidenceIds,
    previousInterventions: editor ? [] : [...context.previousInterventions],
    lastRun: context.lastRun, messages,
    fileHistory: context.fileHistory && (context.fileHistory.undo > 0 || context.fileHistory.redo > 0) ? context.fileHistory : undefined,
    activeFilePath: context.activeFilePath,
    view: context.view, timer: context.timer, workspaceVersion: context.workspaceVersion,
    controlEpoch: context.controlEpoch, trigger: context.trigger, editorRequest: editor, applicationTurnRules,
  };
  const lowerPriority = [
    projected.durableProject?.observations, projected.durableProject?.notes, projected.previousInterventions, projected.availableSnapshots,
    projected.durableProject?.rules,
  ];
  const encode = () => {
    // Evidence from file/snapshot or sprint sources stays eligible. Omitted chat does not.
    const omittedMessages = new Set(context.messages.filter(message => !messages.includes(message)).map(message => message.messageId));
    projected.allowedEvidenceIds = context.allowedEvidenceIds?.filter(id => !omittedMessages.has(id));
    return JSON.stringify(projected);
  };
  const activePath = editor?.path ?? context.activeFilePath;
  let encoded = encode();
  while (Buffer.byteLength(encoded, 'utf8') > MAX_COACH_JSON_BYTES) {
    const optional = lowerPriority.find(items => items?.length);
    const otherMessage = messages.findIndex(message => message !== question);
    const otherFile = removableDocumentIndex(projected.documents, activePath, context.taskFilePath);
    const history = projected.fileHistory;
    const preview = history?.preview;
    if (optional) optional.splice(0, Math.ceil(optional.length / 2));
    else if (otherMessage >= 0) messages.splice(otherMessage, 1);
    else if (otherFile >= 0) {
      const [removed] = projected.documents.splice(otherFile, 1);
      projected.omittedPaths.push(removed.path);
      if (removed.path === context.taskFilePath) projected.taskExcerpt = taskDocumentExcerpt(removed);
    } else if (history && preview?.content) {
      projected.fileHistory = { ...history, preview: { ...preview, content: halveContextText(preview.content), truncated: true } };
    } else if (projected.taskExcerpt?.content) {
      const content = halveContextText(projected.taskExcerpt.content);
      projected.taskExcerpt = content ? { ...projected.taskExcerpt, content } : undefined;
    } else throw new CoachContextTooLarge();
    encoded = encode();
  }
  return encoded;
}

export function contextFingerprint(context: CoachContext): string {
  // Ticking timer/server seq is NOT a new domain fact. Own edits never trigger this function.
  const { elapsedMs: _, ...timer } = context.timer;
  const { controlEpoch: __, trigger: ___, allowedEvidenceIds: ____, ...facts } = context;
  return createHash('sha256').update(JSON.stringify({ ...facts, messages: facts.messages.filter(m => m.author === 'STUDENT'), timer })).digest('hex');
}

type CoachWriteSettings = Pick<Settings, 'taskFilePath' | 'taskMode' | 'reviewNotesPath'>;

export function coachWriteDenial(path: string, settings: CoachWriteSettings, taskEditPath?: string): 'PROTECTED' | 'REVIEW_ONLY' | 'SOURCE_ONLY' | null {
  const parts = path.toLowerCase().split('/');
  const name = parts.at(-1)!;
  if (taskEditPath !== undefined) {
    if (path !== taskEditPath || path !== settings.taskFilePath || settings.taskMode !== 'IMPLEMENTATION' || !name.endsWith('.md')) return 'PROTECTED';
  } else if (path.toLowerCase() === settings.taskFilePath?.toLowerCase()) return 'PROTECTED';
  if (!isContextPathAllowed(path) ||
      parts.some(part => /^(fixtures?|goldens?|credentials?|configs|scripts|build)$/.test(part)) ||
      /(?:^|[._-])(golden|fixture)(?:[._-]|$)/i.test(name) ||
      /(^|\/)(?:fixtures?|goldens?|config|\.github)(\/|\.|$)|(?:^|[.\/_-])config(?:[.\/_-]|$)/i.test(path) ||
      /\.(json|json5|ya?ml|toml|ini|xml|lock|gradle|bat|cmd|ps1|sh|keystore)$/i.test(path) ||
      /(^|\/)(?:Dockerfile|Makefile|AGENTS\.md|requirements[^/]*\.txt|CMakeLists\.txt|\.editorconfig|\.vscode)(\/|$)/i.test(path) ||
      /^(.*config\.[^.]+|vite\..*|setup\.py|conftest\.py|.*\.d\.ts)$/i.test(name)) {
    return 'PROTECTED';
  }
  if (settings.taskMode === 'CODE_REVIEW') return path === settings.reviewNotesPath ? null : 'REVIEW_ONLY';
  if (taskEditPath === undefined && !/\.(java|py|js|jsx|ts|tsx)$/i.test(name)) return 'SOURCE_ONLY';
  return null;
}

export function isCoachWriteAllowed(path: string, settings: CoachWriteSettings, taskEditPath?: string): boolean {
  return coachWriteDenial(path, settings, taskEditPath) === null;
}

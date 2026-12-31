import { commentBody, requestsAnnotations, type SourceRequest } from './editorRequest';
import Ajv2020 from 'ajv/dist/2020.js';
import { CoachResponseRejected, hasDirectMuteRequest } from './authorization';
import type { CoachDecision, TextEdit } from '../../shared/protocol';
import { ALLOWED_PROPOSAL_KINDS, isCoachWriteAllowed, type CoachContext } from './context';
import { applyTextEdit, isOrderedRange } from './edits';
import { requestedHistoryAction, requestsFileHistory } from './historyIntent';

// Shared branch definitions for the wire schema and per-turn validation. No coercion.
type Schema = {
  type?: string; enum?: readonly unknown[]; const?: unknown;
  anyOf?: Schema[]; oneOf?: Schema[];
  properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean;
  items?: Schema; minItems?: number; maxItems?: number;
  minLength?: number; maxLength?: number; pattern?: string;
  minimum?: number; maximum?: number;
};
const str = (maxLength: number, minLength = 1): Schema => ({ type: 'string', minLength, maxLength });
const integer = (minimum: number, maximum = Number.MAX_SAFE_INTEGER): Schema => ({ type: 'integer', minimum, maximum });
const choices = (...values: string[]): Schema => ({ type: 'string', enum: values });
const nullable = (schema: Schema): Schema => ({ anyOf: [schema, { type: 'null' }] });
const array = (items: Schema, maxItems: number, minItems = 0): Schema => ({ type: 'array', items, minItems, maxItems });
const object = (properties: Record<string, Schema>): Schema => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const id: Schema = { ...str(128), pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$' };
const path: Schema = { ...str(1024), pattern: '^(?!/)(?!.*(?:^|/)\\.\\.?(?:/|$))[^\\\\:\\u0000]+$' };
const range = object({ startLine: integer(1), startColumn: integer(1), endLine: integer(1), endColumn: integer(1) });
// A whole-line insertion can add one separator to a maximum-length payload.
const editText: Schema = { anyOf: [str(4096, 0), { ...str(4097, 4097), pattern: '^\\n|\\n$' }] };
export const COACH_REPLY_SCHEMA = object({ kind: { const: 'REPLY' }, text: str(1200) });
export const COACH_DECISION_SCHEMA: Schema = {
  oneOf: [
    object({ kind: { const: 'SILENT' }, reason: str(200) }),
    object({ kind: { const: 'HISTORY_APPLY' }, action: choices('UNDO', 'REDO') }),
    object({ kind: { const: 'HISTORY_READ' }, action: choices('UNDO', 'REDO'), steps: integer(1, 20) }),
    object({ kind: { const: 'HINT' }, severity: choices('POSITIVE', 'NEUTRAL', 'WARNING'), text: str(1200),
      path: nullable(path), documentVersion: nullable(integer(1)), range: nullable(range),
      showPointer: { type: 'boolean' }, evidenceIds: array(id, 20) }),
    object({ kind: { const: 'EDIT' }, purpose: str(240), path, documentVersion: integer(1), workspaceVersion: integer(0),
      steps: array(object({ range, textBlock: editText }), 60, 1) }),
    object({ kind: { const: 'PROPOSE' }, proposalKind: choices('RETRY_FROM_SNAPSHOT', 'RESTORE_SNAPSHOT', 'FINISH_EXERCISE'),
      questionText: str(600), snapshotId: nullable(id), paths: array(path, 1000), resetTimer: { const: false } }),
    COACH_REPLY_SCHEMA,
    object({ kind: { const: 'MUTE' }, durationSeconds: nullable(integer(1, 86400)), sourceUserMessageId: id }),
  ],
};

// Explicit chat may still request a permitted action, but it is not a silent observation.
export const COACH_CHAT_SCHEMA: Schema = {
  oneOf: COACH_DECISION_SCHEMA.oneOf!.filter(branch => branch.properties?.kind.const !== 'SILENT'),
};
const compactHint = object({ kind: { const: 'HINT' }, text: str(1200),
  evidenceIndices: nullable(array(integer(0), 20)) });
const compactEdit = object({ kind: { const: 'EDIT' }, steps: array(object({
  startLine: integer(1), deleteLines: integer(0), insertText: str(4096, 0),
}), 10, 1) });
const annotations = object({ kind: { const: 'EDIT' }, comments: array(object({
  line: integer(1), text: str(220),
}), 100, 1) });
const compactMute = object({ kind: { const: 'MUTE' }, durationSeconds: nullable(integer(1, 86400)) });
const compactProposal = (kinds: Readonly<NonNullable<CoachContext['allowedProposalKinds']>>) => object({ kind: { const: 'PROPOSE' }, proposalKind: choices(...kinds),
  text: str(600), snapshotIndex: nullable(integer(0)) });
const compactAjv = new Ajv2020({ strict: true });
const compactValidators = new Map<string, ReturnType<typeof compactAjv.compile>>();

type LinePatch = { startLine: number; deleteLines: number; insertText: string };

function insertWholeLines(text: string, append: boolean, empty: boolean): string {
  if (!text) throw Error('COACH_INVALID_RANGE');
  if (empty) return text;
  // The provider may already include the separator on the side touching
  // the existing source. Preserve internal and deliberate extra newlines.
  if (append) return text.startsWith('\n') ? text : '\n' + text;
  return text.endsWith('\n') ? text : text + '\n';
}

function linePatch(content: string, patch: LinePatch): TextEdit {
  const lines = content.split('\n');
  const { startLine, deleteLines } = patch;
  const endLine = startLine + deleteLines;
  const text = patch.insertText.replace(/\r\n?/g, '\n');
  if (endLine > lines.length + 1) throw Error('COACH_RANGE_OUT_OF_BOUNDS');
  if (!deleteLines) {
    const append = startLine > lines.length;
    const line = append ? lines.length : startLine;
    const column = append ? lines.at(-1)!.length + 1 : 1;
    return {
      range: { startLine: line, startColumn: column, endLine: line, endColumn: column },
      textBlock: insertWholeLines(text, append, !content),
    };
  }
  if (!text && endLine <= lines.length) {
    return { range: { startLine, startColumn: 1, endLine, endColumn: 1 }, textBlock: '' };
  }
  const removeTrailingSeparator = !text && startLine > 1;
  return {
    range: {
      startLine: removeTrailingSeparator ? startLine - 1 : startLine,
      startColumn: removeTrailingSeparator ? lines[startLine - 2].length + 1 : 1,
      endLine: endLine - 1, endColumn: lines[endLine - 2].length + 1,
    },
    textBlock: text,
  };
}

function decisionBranch(kind: string): Schema {
  return COACH_DECISION_SCHEMA.oneOf!.find(branch => branch.properties?.kind.const === kind)!;
}

export const COMPACT_EXERCISE_SCHEMA: Schema = {
  oneOf: [COACH_REPLY_SCHEMA, compactHint, compactEdit, annotations, decisionBranch('SILENT'),
    compactProposal(ALLOWED_PROPOSAL_KINDS), compactMute, decisionBranch('HISTORY_APPLY'), decisionBranch('HISTORY_READ')],
};

function historyBranches(history: CoachContext['fileHistory'], text: string): Schema[] {
  if (!history || (!history.undo && !history.redo)) return [];
  const branches: Schema[] = [];
  const action = requestedHistoryAction(text);
  if (action && (action === 'UNDO' ? history.undo : history.redo) > 0)
    branches.push(object({ kind: { const: 'HISTORY_APPLY' }, action: choices(action) }));
  if (requestsFileHistory(text)) branches.push(decisionBranch('HISTORY_READ'));
  return branches;
}

function codexDecisionBranches(context: Readonly<CoachContext>, writable: boolean, message?: CoachContext['messages'][number]): Schema[] {
  const history = context.fileHistory;
  if (context.chatOnly || history?.preview) return [COACH_REPLY_SCHEMA];
  if (context.taskEditPath) return writable ? [compactEdit, COACH_REPLY_SCHEMA] : [COACH_REPLY_SCHEMA];
  const intent = context.editorRequest?.intent;
  if (intent === 'EDIT' && writable) return [requestsAnnotations(context.editorRequest!) ? annotations : compactEdit];
  if (intent === 'COMMENT' && writable) return [COACH_REPLY_SCHEMA];

  const branches = [COACH_REPLY_SCHEMA, compactHint];
  if (intent) return branches;
  if (!message) branches.push(decisionBranch('SILENT'));
  if (writable) branches.push(compactEdit);
  if (context.allowedProposalKinds?.length) branches.push(compactProposal(context.allowedProposalKinds));
  if (message && hasDirectMuteRequest(message.text)) branches.push(compactMute);
  if (message) branches.push(...historyBranches(history, message.text));
  return branches;
}

// The model supplies prose only. Never let a line-by-line explanation rewrite the method.
function annotate(content: string, request: SourceRequest, python: boolean, comments: { line: number; text: string }[]): TextEdit {
  const marker = python ? '#' : '//';
  const lines = content.split('\n');
  const targets = new Set<number>();
  for (const { line, text } of comments) {
    const source = lines[line - 1];
    if (!source?.trim() || targets.has(line)) throw Error('COACH_INVALID_RANGE');
    targets.add(line);
    lines[line - 1] = source.match(/^\s*/)![0] + marker + ' ' + commentBody(text) + '\n' + source;
  }
  const cue = lines[request.line - 1]?.trim();
  if (cue?.startsWith(marker) && cue.slice(marker.length).trim() === request.text.trim()) {
    lines[request.line - 1] = '';
    targets.add(request.line);
  }
  const startLine = Math.min(...targets), end = Math.max(...targets);
  const insertText = lines.slice(startLine - 1, end).filter((line, i) => line || startLine + i !== request.line).join('\n');
  return linePatch(content, { startLine, deleteLines: end - startLine + 1, insertText });
}

function resolveLineEdits(content: string, patches: LinePatch[]): TextEdit[] {
  let preview = content;
  return patches.map(patch => {
    const step = linePatch(preview, patch);
    const next = applyTextEdit(preview, step);
    if (next === preview) throw Error('COACH_INVALID_RANGE');
    preview = next;
    return step;
  });
}

function resolveHint(context: Readonly<CoachContext>, text: string, indices: number[] | null, visible?: ReadonlySet<number>) {
  const evidenceIds = (indices ?? []).map(index => visible && !visible.has(index) ? undefined : context.allowedEvidenceIds?.[index]);
  if (evidenceIds.some(id => !id)) throw Error('COACH_INVALID_EVIDENCE');
  return parseCoachDecision({ kind: 'HINT', severity: 'NEUTRAL', text, path: null,
    documentVersion: null, range: null, showPointer: false, evidenceIds });
}

function resolveProposal(context: Readonly<CoachContext>, value: {
  proposalKind: NonNullable<CoachContext['allowedProposalKinds']>[number]; text: string; snapshotIndex: number | null;
}): CoachDecision {
  const {proposalKind, snapshotIndex} = value;
  if (!context.allowedProposalKinds?.includes(proposalKind)) throw Error('COACH_INVALID_PROPOSAL');
  if (proposalKind === 'FINISH_EXERCISE' && snapshotIndex !== null) throw Error('COACH_INVALID_SNAPSHOT');
  const snapshot = snapshotIndex === null ? undefined : context.availableSnapshots?.[snapshotIndex];
  if (snapshotIndex !== null && !snapshot) throw Error('COACH_INVALID_SNAPSHOT');
  return parseCoachDecision({ kind: 'PROPOSE', proposalKind, questionText: value.text,
    snapshotId: snapshot?.snapshotId ?? null, paths: snapshot?.paths ?? [], resetTimer: false });
}

export function codexDecisionContract(context: Readonly<CoachContext>) {
  const message = context.messages.find(entry => entry.author === 'STUDENT' && entry.messageId === context.trigger?.messageId);
  const document = context.documents.find(item => item.path === (context.editorRequest?.path ?? context.activeFilePath));
  const writable = !!document && !document.readOnly && isCoachWriteAllowed(document.path, context, context.taskEditPath);
  const schema = { oneOf: codexDecisionBranches(context, writable, message) };
  const usesFileHistory = !!context.fileHistory?.preview || schema.oneOf.some(branch => {
    const kind = branch.properties?.kind.const;
    return kind === 'HISTORY_APPLY' || kind === 'HISTORY_READ';
  });
  // The variants contain only fixed schema branches. Cache their validator
  // while keeping the evidence, document and action checks scoped to this turn.
  const key = JSON.stringify(schema);
  let validateCompact = compactValidators.get(key);
  if (!validateCompact) {
    validateCompact = compactAjv.compile(schema);
    compactValidators.set(key, validateCompact);
  }
  const allowedDecisions = schema.oneOf
    .map(branch => branch === compactEdit ? 'EDIT_STEPS' : branch === annotations ? 'EDIT_COMMENTS' : branch.properties!.kind.const)
    .filter(kind => kind !== 'SILENT' || context.trigger?.reason !== 'CHAT');
  const proposal = schema.oneOf.find(branch => branch.properties?.kind.const === 'PROPOSE');
  const historyApply = schema.oneOf.find(branch => branch.properties?.kind.const === 'HISTORY_APPLY');
  return { schema, usesFileHistory, allowedDecisions, allowedProposalKinds: proposal?.properties?.proposalKind.enum,
    allowedHistoryActions: historyApply?.properties?.action.enum, parse(value: any, visibleEvidence?: ReadonlySet<number>): CoachDecision {
    if (!validateCompact(value)) throw Error('COACH_INVALID_COMPACT_DECISION');
    if (value.kind === 'HINT') return resolveHint(context, value.text, value.evidenceIndices, visibleEvidence);
    if (value.kind === 'EDIT' && document) {
      const steps = value.comments
        ? [annotate(document.content, context.editorRequest!, /\.py$/i.test(document.path), value.comments)]
        : resolveLineEdits(document.content, value.steps);
      return parseCoachDecision({ kind: 'EDIT', steps, purpose: context.locale === 'en' ? 'Requested edit' : 'Żądana edycja',
        path: document.path, documentVersion: document.version, workspaceVersion: context.workspaceVersion });
    }
    if (value.kind === 'MUTE' && message) return parseCoachDecision({ ...value, sourceUserMessageId: message.messageId });
    if (value.kind === 'PROPOSE') return resolveProposal(context, value);
    return parseCoachDecision(value);
  } };
}

const passiveSchema = {
  oneOf: COACH_DECISION_SCHEMA.oneOf!.filter(branch => !String(branch.properties?.kind.const).startsWith('HISTORY_')),
};
const chatWithoutHistory = {
  oneOf: passiveSchema.oneOf.filter(branch => branch.properties?.kind.const !== 'SILENT'),
};

export function coachResponseSchema(context: Readonly<CoachContext>): Schema {
  if (context.editorRequest) return { oneOf: COACH_DECISION_SCHEMA.oneOf!.filter(branch =>
    ['HINT','REPLY',...(context.editorRequest!.intent === 'EDIT' ? ['EDIT'] : [])].includes(String(branch.properties?.kind.const))) };
  if (context.chatOnly || context.fileHistory?.preview) return COACH_REPLY_SCHEMA;
  if (context.trigger?.reason === 'CHAT') {
    const history = context.fileHistory;
    if (!history || history.undo === 0 && history.redo === 0) return chatWithoutHistory;
    const message = context.messages.find(entry => entry.author === 'STUDENT' && entry.messageId === context.trigger?.messageId);
    const action = message && requestedHistoryAction(message.text);
    return { oneOf: COACH_CHAT_SCHEMA.oneOf!.flatMap(branch => {
      switch (branch.properties?.kind.const) {
        case 'HISTORY_APPLY': return action ? [object({ kind: { const: 'HISTORY_APPLY' }, action: choices(action) })] : [];
        default: return [branch];
      }
    }) };
  }
  return passiveSchema;
}

// Reuse the project's established JSON Schema engine; do not coerce or strip fields.
const validate = new Ajv2020({ strict: false, coerceTypes: false, removeAdditional: false }).compile(COACH_DECISION_SCHEMA);

function validateHintAnchor(decision: Extract<CoachDecision, {kind: 'HINT'}>): void {
  if (decision.range && !isOrderedRange(decision.range)) throw new Error('COACH_INVALID_RANGE');
  if ((decision.path === null) !== (decision.documentVersion === null) ||
      (decision.path === null && (decision.range !== null || decision.showPointer))) throw new Error('COACH_INVALID_ANCHOR');
}

export function parseCoachDecision(input: unknown): CoachDecision {
  const value: unknown = typeof input === 'string' ? JSON.parse(input) : input;
  if (value && typeof value === 'object' && !Array.isArray(value) &&
      (value as any).kind === 'PROPOSE' && (value as any).proposalKind === 'GENERATE_TESTS') throw new CoachResponseRejected('CAPABILITY');
  if (!validate(value)) throw new Error('COACH_INVALID_DECISION');
  const decision = value as CoachDecision;
  if (decision.kind === 'EDIT' && decision.steps.some(step => !isOrderedRange(step.range) ||
      (!step.textBlock && step.range.startLine === step.range.endLine && step.range.startColumn === step.range.endColumn))) {
    throw new Error('COACH_INVALID_RANGE');
  }
  if (decision.kind === 'HINT') validateHintAnchor(decision);
  if (decision.kind === 'PROPOSE' && ['RESTORE_SNAPSHOT', 'RETRY_FROM_SNAPSHOT'].includes(decision.proposalKind) &&
      (decision.snapshotId === null || decision.paths.length === 0)) throw new Error('COACH_INVALID_SNAPSHOT');
  return structuredClone(decision);
}

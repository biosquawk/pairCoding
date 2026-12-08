import Ajv2020 from 'ajv/dist/2020.js';
import { CoachResponseRejected, hasDirectMuteRequest } from './authorization';
import type { CoachDecision, Range } from '../../shared/protocol';
import type { CoachContext } from './context';
import { requestedHistoryAction } from './historyIntent';

// One schema for provider constraints AND application-side validation. No coercion.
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
      steps: array(object({ range, textBlock: str(4096) }), 60, 1) }),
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
const compactEdit = object({ kind: { const: 'EDIT' }, steps: array(object({ range, textBlock: str(4096) }), 10, 1) });
const compactMute = object({ kind: { const: 'MUTE' }, durationSeconds: nullable(integer(1, 86400)) });
const compactProposal = object({ kind: { const: 'PROPOSE' }, proposalKind: choices('RETRY_FROM_SNAPSHOT', 'RESTORE_SNAPSHOT', 'FINISH_EXERCISE'),
  text: str(600), snapshotIndex: nullable(integer(0)) });
const compactAjv = new Ajv2020({ strict: true });

export function codexDecisionContract(context: Readonly<CoachContext>) {
  const request = context.editorRequest;
  const message = context.messages.find(entry => entry.author === 'STUDENT' && entry.messageId === context.trigger?.messageId);
  const document = context.documents.find(item => item.path === (request?.path ?? context.activeFilePath));
  const history = context.fileHistory;
  const action = message && requestedHistoryAction(message.text);
  const historyQuestion = !!message && /\b(?:history|previous|older|compare|before|histori\w*|poprzedni\w*|wcze[sś]niejsz\w*|por[oó]wnaj)\b/iu.test(message.text);
  const branches = [COACH_REPLY_SCHEMA];
  const base = (kind: string) => COACH_DECISION_SCHEMA.oneOf!.find(branch => branch.properties?.kind.const === kind)!;
  if (!history?.preview) {
    branches.push(compactHint);
    if (!message) branches.push(base('SILENT'));
    if (document && context.taskMode !== 'CODE_REVIEW' && (!request || request.intent === 'EDIT')) branches.push(compactEdit);
    if (!request && context.allowedProposalKinds?.length) branches.push(compactProposal);
    if (message && hasDirectMuteRequest(message.text)) branches.push(compactMute);
    if (history && message && (history.undo > 0 || history.redo > 0)) {
      if (action && (action === 'UNDO' ? history.undo : history.redo) > 0)
        branches.push(object({ kind: { const: 'HISTORY_APPLY' }, action: choices(action) }));
      if (historyQuestion) branches.push(base('HISTORY_READ'));
    }
  }
  const schema = { oneOf: branches };
  const validateCompact = compactAjv.compile<any>(schema);
  return { schema, parse(value: any): CoachDecision {
    if (!validateCompact(value)) throw Error('COACH_INVALID_COMPACT_DECISION');
    if (value.kind === 'HINT') {
      const evidenceIds = (value.evidenceIndices ?? []).map((index: number) => context.allowedEvidenceIds?.[index]);
      if (evidenceIds.some((id: string | undefined) => !id)) throw Error('COACH_INVALID_EVIDENCE');
      return parseCoachDecision({ kind: 'HINT', severity: 'NEUTRAL', text: value.text, path: null,
        documentVersion: null, range: null, showPointer: false, evidenceIds });
    }
    if (value.kind === 'EDIT' && document)
      return parseCoachDecision({ ...value, purpose: context.locale === 'en' ? 'Requested edit' : 'Żądana edycja',
        path: document.path, documentVersion: document.version, workspaceVersion: context.workspaceVersion });
    if (value.kind === 'MUTE' && message) return parseCoachDecision({ ...value, sourceUserMessageId: message.messageId });
    if (value.kind === 'PROPOSE') {
      if (!context.allowedProposalKinds?.includes(value.proposalKind)) throw Error('COACH_INVALID_PROPOSAL');
      const snapshot = value.snapshotIndex === null ? undefined : context.availableSnapshots?.[value.snapshotIndex];
      if (value.snapshotIndex !== null && !snapshot) throw Error('COACH_INVALID_SNAPSHOT');
      return parseCoachDecision({ kind: 'PROPOSE', proposalKind: value.proposalKind, questionText: value.text,
        snapshotId: snapshot?.snapshotId ?? null, paths: snapshot?.paths ?? [], resetTimer: false });
    }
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
    ['SILENT','HINT','REPLY',...(context.editorRequest!.intent === 'EDIT' ? ['EDIT'] : [])].includes(String(branch.properties?.kind.const))) };
  if (context.fileHistory?.preview) return COACH_REPLY_SCHEMA;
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

export function isOrderedRange(range: Range): boolean {
  return range.startLine < range.endLine || (range.startLine === range.endLine && range.startColumn <= range.endColumn);
}

export function parseCoachDecision(input: unknown): CoachDecision {
  const value: unknown = typeof input === 'string' ? JSON.parse(input) : input;
  if (value && typeof value === 'object' && !Array.isArray(value) &&
      (value as any).kind === 'PROPOSE' && (value as any).proposalKind === 'GENERATE_TESTS') throw new CoachResponseRejected('CAPABILITY');
  if (!validate(value)) throw new Error('COACH_INVALID_DECISION');
  const decision = value as CoachDecision;
  if (decision.kind === 'EDIT' && decision.steps.some(step => !isOrderedRange(step.range))) throw new Error('COACH_INVALID_RANGE');
  if (decision.kind === 'HINT' && (decision.range && !isOrderedRange(decision.range))) throw new Error('COACH_INVALID_RANGE');
  if (decision.kind === 'HINT' && ((decision.path === null) !== (decision.documentVersion === null) ||
      (decision.path === null && (decision.range !== null || decision.showPointer)))) throw new Error('COACH_INVALID_ANCHOR');
  if (decision.kind === 'PROPOSE' && ['RESTORE_SNAPSHOT', 'RETRY_FROM_SNAPSHOT'].includes(decision.proposalKind) &&
      (decision.snapshotId === null || decision.paths.length === 0)) throw new Error('COACH_INVALID_SNAPSHOT');
  return structuredClone(decision);
}

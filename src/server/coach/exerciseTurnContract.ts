import type { CoachContext } from './context';
import { exerciseTurn } from './exerciseContext';
import { COMPACT_EXERCISE_SCHEMA, codexDecisionContract } from './schema';
import { APPLICATION_TURN_POLICY, COACH_SYSTEM_PROMPT, DURABLE_COACH_RULES, coachLocaleInstruction,
  coachTurnRules, SPRINT_COACH_RULES } from './prompt';

// Strict Structured Outputs needs an object root, nested anyOf, and Rust-compatible
// patterns. Change ONLY the provider copy; original Ajv/WriteGate validation stays intact.
function providerSchema(value: unknown): any {
  if(Array.isArray(value))return value.map(providerSchema);
  if(value===null||typeof value!=='object')return value;
  const node = value as Record<string, unknown>;
  const projected = Object.fromEntries(Object.entries(node).flatMap(([key,item])=>{
    if(key==='pattern'&&typeof item==='string'&&item.includes('(?'))return [];
    if(key==='oneOf')return [['anyOf',providerSchema(item)]];
    return [[key,providerSchema(item)]];
  }));
  // Codex Structured Outputs requires an explicit type, including constant
  // discriminators. Preserve the constant and leave the original Ajv schema alone.
  if (!Object.hasOwn(node, 'type') && (typeof node.const === 'string' || typeof node.const === 'boolean'))
    projected.type = typeof node.const;
  return projected;
}
export const CODEX_COACH_SCHEMA = { type: 'object', properties: { decision: providerSchema(COMPACT_EXERCISE_SCHEMA) },
  required: ['decision'], additionalProperties: false };
const NATIVE_COACH_SCHEMA = { ...CODEX_COACH_SCHEMA,
  properties: { ...CODEX_COACH_SCHEMA.properties, memoryNote: { type: 'string', maxLength: 2000 } },
  required: ['decision', 'memoryNote'] };
const OUTPUT_INSTRUCTION = '\nZwróć wyłącznie JSON zgodny z output-schema. Decyzja musi należeć do allowedDecisions bieżącej tury. EDIT_STEPS oznacza EDIT z steps, a EDIT_COMMENTS oznacza EDIT z comments. Dla PROPOSE i HISTORY_APPLY użyj odpowiednio allowedProposalKinds lub allowedHistoryActions. Nie twórz planu ani listy zadań przed odpowiedzią. Nie uruchamiaj narzędzi, sieci, aplikacji ani powłoki.';
const COMPACT_EVIDENCE_INSTRUCTION = '\nFor HINT citations, evidence.source names the field, and evidence.offset selects its zero-based entry. Return only matching evidence.index values in evidenceIndices. Use null when no citation is needed.';
const COMPACT_RUN_INSTRUCTION = '\nWhen lastRunMatchesWorkspace is present, use the supplied lastRun or the previously supplied result. False means it describes an earlier workspace. A null lastRun clears the result. Distinguish current source, verified edits and measured test outcomes.';
const COMPACT_CHAT_INSTRUCTION = '\nAnswer only request.text. Use history for context. When EDIT is available, use it for an explicit request to change the active file. For a requested comment, insert only that comment and preserve the code. Task constraints on solutions still allow annotations. For follow-up examples apply the requested changes and check task rules and boundary cases. Different inputs can give the same answer. Skip repeated greetings. Attribute only committed recentCoachEdits to the coach. Spans may include unchanged lines. current=false means an older version. MUTE requires an explicit current request. Explain missing exercise backups in REPLY. File history is separate. The app confirms changes.';
const COMPACT_SNAPSHOT_INSTRUCTION = '\nUse the latest snapshots array for zero-based snapshotIndex. Omission retains the previously supplied array and [] clears it. pathCount counts the permitted files. If paths is shorter it shows examples. The app resolves restore paths and asks for user approval.';
const COMPACT_SELECTION_INSTRUCTION = '\nFor view.selectionFromActiveFile, read view.selection from the current activeFilePath source using one-based UTF-16 columns and an exclusive end.';
const COMPACT_MEMORY_INSTRUCTION = '\nWhen durableProjectChanges is present, replace only its named fields in the previously supplied durableProject. An empty array clears that field.';
const SOURCE_AVAILABILITY_INSTRUCTION = '\nA workspace change with unavailable:true marks known source as historical until a new source diff or unavailable:false restores it. taskFilePath identifies the exercise instructions. taskExcerpt contains their excerpt. On resume, changes may update that text.';

export function prepareExerciseRequest(context: Readonly<CoachContext>, native: boolean) {
  const editor = !!context.editorRequest;
  const contract = codexDecisionContract(context);
  const turnContext = context.fileHistory && !contract.usesFileHistory ? { ...context, fileHistory: undefined } : context;
  const schema = native ? NATIVE_COACH_SCHEMA : CODEX_COACH_SCHEMA;
  const instruction = COACH_SYSTEM_PROMPT + COMPACT_EVIDENCE_INSTRUCTION + COMPACT_RUN_INSTRUCTION +
    APPLICATION_TURN_POLICY + DURABLE_COACH_RULES + COMPACT_MEMORY_INSTRUCTION + SOURCE_AVAILABILITY_INSTRUCTION + OUTPUT_INSTRUCTION +
    SPRINT_COACH_RULES +
    '\nWhen present, workspaceFiles replaces the earlier inventory. workspaceFileCount gives the total when the list is partial. Workspace changes replace deleteLines at startLine with insertLines. activeFileLines contains the full numbered file or an excerpt anchored in its full source from documents, taskExcerpt or changes. If activeFileLinesUnchanged is true, the last numbered view for activeFilePath is current. For EDIT steps, replace deleteLines whole lines at the one-based startLine with insertText. Use deleteLines=0 for insertion before startLine and insertText="" for deletion. Do not copy line numbers or add separator newlines. Each step uses the file produced by the preceding step.';
  const applicationTurnRules = coachLocaleInstruction(context.locale) + (editor ? '' : COMPACT_CHAT_INSTRUCTION) + coachTurnRules(turnContext, 'lines') +
    (context.allowedProposalKinds?.length ? COMPACT_SNAPSHOT_INSTRUCTION : '');
  return { editor, contract, turnContext, schema, instruction, applicationTurnRules };
}

export function serializeExerciseTurn(turn: ReturnType<typeof exerciseTurn>, contract: ReturnType<typeof codexDecisionContract>,
  applicationTurnRules: string) {
  const rules = applicationTurnRules + (turn.input.view?.selectionFromActiveFile ? COMPACT_SELECTION_INSTRUCTION : '');
  const { allowedProposalKinds, allowedHistoryActions, allowedDecisions } = contract;
  return JSON.stringify({ ...turn.input, allowedProposalKinds, allowedHistoryActions, allowedDecisions, applicationTurnRules: rules });
}

export function statelessExercise(context: Readonly<CoachContext>) {
  const { contract, turnContext, schema, instruction, applicationTurnRules } = prepareExerciseRequest(context, false);
  const turn = exerciseTurn(turnContext);
  const visibleEvidence = new Set(turn.input.evidence?.map(item => item.index));
  return {
    input: serializeExerciseTurn(turn, contract, applicationTurnRules),
    instructions: instruction,
    schema,
    parse(wrapper: unknown) {
      const decision = contract.parse(unwrapExerciseDecision(wrapper, false), visibleEvidence);
      if (context.trigger?.reason === 'CHAT' && decision.kind === 'SILENT') throw Error();
      return decision;
    },
  };
}

export function unwrapExerciseDecision(wrapper: unknown, native: boolean) {
  if (!wrapper || typeof wrapper !== 'object' || Array.isArray(wrapper) || !Object.hasOwn(wrapper, 'decision')) throw Error();
  if (Object.keys(wrapper).some(key => key !== 'decision' && (key !== 'memoryNote' || !native))) throw Error();
  if (native && (!('memoryNote' in wrapper) || typeof wrapper.memoryNote !== 'string' || wrapper.memoryNote.length > 2000)) throw Error();
  return (wrapper as { decision: unknown }).decision;
}

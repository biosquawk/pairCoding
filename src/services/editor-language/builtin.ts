import type * as M from 'monaco-editor';
import type { CompleteRequest, CompleteResult, CompletionItem } from '../../shared/language-v2';
import { createCompletionEditValidator } from '../../shared/validation-v2';
import { normalizeContent } from '../../language/uriCodec';

type WorkerSpan = { start: number; length: number };
type WorkerEntry = { name: string; insertText?: string; replacementSpan?: WorkerSpan;
  isSnippet?: boolean; hasAction?: boolean; source?: string; data?: unknown };

/** Public TS/JS worker factory is injected by language registry; no family selection in GUI/bridge. */
export type BuiltinWorkerFactory = (model: M.editor.ITextModel) => Promise<{
  getCompletionsAtPosition(fileName: string, position: number): Promise<{
    entries: readonly WorkerEntry[];
    optionalReplacementSpan?: WorkerSpan;
    isIncomplete?: boolean;
  } | undefined>;
}>;

function replacementRange(model: M.editor.ITextModel, position: M.IPosition, span: WorkerSpan | undefined) {
  if (!span) {
    const word = model.getWordUntilPosition(position);
    return { startLine: position.lineNumber, startColumn: word.startColumn,
      endLine: position.lineNumber, endColumn: word.endColumn };
  }
  const { start, length } = span;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) ||
      start < 0 || length < 0 || start + length > model.getValueLength()) return null;
  const from = model.getPositionAt(start), to = model.getPositionAt(start + length);
  return { startLine: from.lineNumber, startColumn: from.column, endLine: to.lineNumber, endColumn: to.column };
}

function plainEntry(entry: WorkerEntry): boolean {
  // Auto-import/resolve/snippet effects require additional actions. Do not execute them.
  return !entry.isSnippet && !entry.hasAction && !entry.source && !entry.data &&
    !!entry.name && entry.name.length <= 256;
}

/** No registerCompletionItemProvider/native widget: plain independently safe edits go through the facade. */
export function createBuiltinCompletionProvider(workerFactory: BuiltinWorkerFactory) {
  return async (model: M.editor.ITextModel, request: CompleteRequest, signal: AbortSignal): Promise<CompleteResult> => {
    const { requestId, stamp } = request;
    const result: CompleteResult = { requestId, stamp, items: [], isIncomplete: false };
    const current = () => !signal.aborted && !model.isDisposed() && model.getVersionId() === stamp.localModelVersion;
    if (!current()) return result;
    const worker = await workerFactory(model);
    if (!current()) return result;
    const position = { lineNumber: request.position.line, column: request.position.column };
    const info = await worker.getCompletionsAtPosition(model.uri.toString(), model.getOffsetAt(position));
    if (!info || !current()) return result;
    const { items } = result;
    const content = normalizeContent(model.getValue());
    const valid = createCompletionEditValidator(stamp, content);
    for (const entry of info.entries) {
      if (items.length >= 100) break;
      if (!plainEntry(entry)) continue;
      const range = replacementRange(model, position, entry.replacementSpan ?? info.optionalReplacementSpan);
      if (!range) continue;
      const item: CompletionItem = { id: `builtin-${items.length}`, label: entry.name, detail: null,
        primary: { path: stamp.path, range, text: entry.insertText ?? entry.name }, additionalTextEdits: [] };
      if (valid(item)) items.push(item);
    }
    result.isIncomplete = info.isIncomplete ?? false;
    return result;
  };
}

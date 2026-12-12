import type { Document } from '../shared/protocol';
import { EDIT_HISTORY_LIMIT, type EditHistoryAction, type EditHistoryStatus } from '../shared/editHistory';
import { AppError } from './errors';

type Patch = { offset: number; removed: string; inserted: string };
type Group = { kind: 'TYPING' | 'COACH'; interventionId?: string };
type EditCommand = { patch: Patch; group: Group | undefined; at: number; last: Patch };
type FileHistory = { version: number; undo: EditCommand[]; redo: EditCommand[] };
const TYPING_IDLE_MS = 850;

export function patchBetween(before: string, after: string): Patch {
  let offset = 0;
  const length = Math.min(before.length, after.length);
  while (offset < length && before[offset] === after[offset]) offset++;
  let previousEnd = before.length;
  let nextEnd = after.length;
  while (previousEnd > offset && nextEnd > offset && before[previousEnd - 1] === after[nextEnd - 1]) {
    previousEnd--;
    nextEnd--;
  }
  return { offset, removed: before.slice(offset, previousEnd), inserted: after.slice(offset, nextEnd) };
}

function applyPatch(content: string, { offset, removed, inserted }: Patch, action: EditHistoryAction): string {
  const [expected, replacement] = action === 'UNDO' ? [inserted, removed] : [removed, inserted];
  if (content.slice(offset, offset + expected.length) !== expected)
    throw new AppError(409, 'HISTORY_OUTDATED', 'The edit history no longer matches the file.');
  return content.slice(0, offset) + replacement + content.slice(offset + expected.length);
}

function smallTyping(patch: Patch): boolean {
  // Paste, line breaks and selection replacements form independent commands.
  return !(patch.removed && patch.inserted) && !/[\r\n]/.test(patch.removed + patch.inserted) &&
    (patch.removed || patch.inserted).length <= 32;
}

function sameGroup(previous: EditCommand, next: Patch, group: Group | undefined, now: number): boolean {
  if (!group || previous.group?.kind !== group.kind) return false;
  if (group.kind === 'COACH') return !!group.interventionId && previous.group.interventionId === group.interventionId;
  const last = previous.last;
  if (now - previous.at > TYPING_IDLE_MS || !smallTyping(last) || !smallTyping(next)) return false;
  if (last.inserted && next.inserted) {
    // Break between words even when autosave observed the separator in a previous receipt.
    return next.offset === last.offset + last.inserted.length &&
      !(/\S$/.test(last.inserted) && /^\s/.test(next.inserted));
  }
  return !!last.removed && !!next.removed &&
    (next.offset === last.offset || next.offset + next.removed.length === last.offset);
}

export class EditHistory {
  private readonly files = new Map<string, FileHistory>();

  private current(document: Pick<Document, 'path' | 'version'>): FileHistory {
    const stored = this.files.get(document.path);
    if (stored?.version === document.version) return stored;
    // External edits, snapshots and replaced files invalidate the old version chain.
    this.files.delete(document.path);
    return { version: document.version, undo: [], redo: [] };
  }

  status(document: Document): EditHistoryStatus {
    const { undo, redo } = this.current(document);
    return { path: document.path, documentVersion: document.version, undo: undo.length, redo: redo.length };
  }

  record(document: Document, before: string, baseVersion: number, group?: Group, now = Date.now()): void {
    const history = this.current({ path: document.path, version: baseVersion });
    if (before !== document.content) {
      const patch = patchBetween(before, document.content);
      const previous = history.undo.at(-1);
      if (!history.redo.length && previous && sameGroup(previous, patch, group, now)) {
        const start = applyPatch(before, previous.patch, 'UNDO');
        history.undo.pop();
        if (start !== document.content) history.undo.push({ patch: patchBetween(start, document.content), group, at: now, last: patch });
      } else {
        history.undo.push({ patch, group, at: now, last: patch });
        if (history.undo.length > EDIT_HISTORY_LIMIT) history.undo.shift();
      }
      history.redo = [];
    }
    history.version = document.version;
    if (history.undo.length || history.redo.length) this.files.set(document.path, history);
  }

  read(document: Document, action: EditHistoryAction, steps: number): string {
    const history = this.current(document);
    const source = action === 'UNDO' ? history.undo : history.redo;
    if (!Number.isInteger(steps) || steps < 1 || steps > source.length)
      throw new AppError(409, 'HISTORY_EMPTY', 'This version is no longer available in the file history.');
    let content = document.content;
    for (let index = 1; index <= steps; index++) content = applyPatch(content, source[source.length - index].patch, action);
    return content;
  }

  execute(document: Document, action: EditHistoryAction, commit: (content: string) => Document): Document {
    const history = this.current(document);
    const source = action === 'UNDO' ? history.undo : history.redo;
    const target = action === 'UNDO' ? history.redo : history.undo;
    const saved = commit(this.read(document, action, 1));
    // Move the command only after WriteGate confirms the new document version.
    const command = source.pop()!;
    target.push({ ...command, group: undefined });
    const last = history.undo.at(-1);
    if (last) last.group = undefined; // A history navigation always ends the typing burst.
    history.version = saved.version;
    return saved;
  }
}

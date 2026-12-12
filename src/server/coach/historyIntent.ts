import type { EditHistoryAction } from '../../shared/editHistory';

function normalizeHistoryRequest(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/g, 'l').trim()
    .replace(/^(?:trenerze[,!:]?\s+|prosze[,!]?\s+|(?:czy )?mozesz\s+|please\s+|(?:can|could) you\s+)*/u, '');
}

export function requestsPreviousVersionComparison(text: string): boolean {
  const request = normalizeHistoryRequest(text);
  return /^porownaj (?:(?:obecna|aktualna|biezaca) wersje(?: pliku)? )?z poprzednia(?: wersja)?[.!?]*$/u.test(request) ||
    /^compare (?:(?:the )?current (?:file(?: version)?|version) )?(?:with|to) (?:its |the )?previous version[.!?]*$/u.test(request);
}

export function requestedHistoryAction(text: string): EditHistoryAction | undefined {
  const request = normalizeHistoryRequest(text);
  if (/(?:\b(?:tylko|only)\s+(?:pokaz|show|porownaj|compare)|\b(?:nie (?:cofaj|cofnij|przywracaj|przywroc|ponawiaj|ponow|wracaj)|(?:do not|don.t) (?:undo|revert|redo))\b)/u.test(request))
    return;
  if (/^(?:\/?redo\s*[.!?]*$|redo (?:the )?(?:last|undone|edits?|changes?)\b|(?:ponow|ponowic)(?:\s*[.!?]*$| (?:ostatni[aey]|cofniet[aey]|zmian[ey]|edycje)\b)|przywroc ostatnia cofnieta (?:zmian[ey]|operacje)\b)/u.test(request))
    return 'REDO';
  if (/^(?:\/?undo\s*[.!?]*$|undo (?:the )?(?:last|edits?|changes?|code)\b|(?:cofnij|cofnac)(?:\s*[.!?]*$| (?:ostatni[aey]|zmian[ey]|edycje|kod|to|co)\b)|revert (?:the )?(?:last edits?|changes?|code|previous version)\b|(?:przywroc|przywrocic) (?:mi )?poprzedni[ea] wersje\b|(?:wroc|wrocic) do poprzedniej wersji\b)/u.test(request))
    return 'UNDO';
}

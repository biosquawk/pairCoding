import type { EditHistoryAction } from '../../shared/editHistory';

export function requestedHistoryAction(text: string): EditHistoryAction | undefined {
  const request = text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/g, 'l').trim()
    .replace(/^(?:trenerze[,!:]?\s+|prosze[,!]?\s+|(?:czy )?mozesz\s+|please\s+|(?:can|could) you\s+)*/u, '');
  if (/(?:\b(?:tylko|only)\s+(?:pokaz|show|porownaj|compare)|\b(?:nie (?:cofaj|cofnij|przywracaj|przywroc|ponawiaj|ponow|wracaj)|(?:do not|don.t) (?:undo|revert|redo))\b)/u.test(request))
    return;
  if (/^(?:\/?redo\s*[.!?]*$|redo (?:the )?(?:last|undone|edits?|changes?)\b|(?:ponow|ponowic)(?:\s*[.!?]*$| (?:ostatni[aey]|cofniet[aey]|zmian[ey]|edycje)\b)|przywroc ostatnia cofnieta (?:zmian[ey]|operacje)\b)/u.test(request))
    return 'REDO';
  if (/^(?:\/?undo\s*[.!?]*$|undo (?:the )?(?:last|edits?|changes?|code)\b|(?:cofnij|cofnac)(?:\s*[.!?]*$| (?:ostatni[aey]|zmian[ey]|edycje|kod|to|co)\b)|revert (?:the )?(?:last edits?|changes?|code|previous version)\b|(?:przywroc|przywrocic) (?:mi )?poprzedni[ea] wersje\b|(?:wroc|wrocic) do poprzedniej wersji\b)/u.test(request))
    return 'UNDO';
}

/** Classify a request newly entered in a source comment or literal. WriteGate
 * still authorizes every edit against the active file and committed versions. */
const action = /(?:^|[\s,:.!?])(?:napisz|dopisz|dodaj|wstaw|wyjaśnij|wyjasnij|wytłumacz|wytlumacz|podpowiedz|pokaż|pokaz|pomóż|pomoz|explain|suggest|write|add|help me|show me|what next)(?=\s|[,.!?]|$)/iu;
const topic = /(?:^|[^\p{L}])(?:komentarz\p{L}*|comment\p{L}*|lini\p{L}*|line|dlaczego|why|jak|how|co (?:\p{L}{2,}[ćc] )?dalej|what next|next step|nast[eę]pn\p{L}*|wyjaśnieni\p{L}*|obja[sś]nieni\p{L}*|podpowiedź|podpowiedzi\p{L}*|wskaz[oó]wk\p{L}*|deklaracj\p{L}*|this|temu|ten|tutaj|kod\p{L}*|code|przykład\p{L}*|example|metod\p{L}*|funkcj\p{L}*|function|method)(?!\p{L})/iu;
const polite = /(?:^|[\s,:.!?])(?:czy (?:możesz|mozesz|mógłbyś|moglbys|mogłabyś|moglabys) (?:wyja[sś]ni[ćc]|wyt[łl]umaczy[ćc]|podpowiedzie[ćc]|pokaza[ćc]|pom[oó]c|(?:do|na)pisa[ćc]|doda[ćc])|prosz[ęe] o (?:\p{L}+ )?(?:wskaz[oó]wk[ęe]|pomoc|podpowied[źz]|wyja[sś]nienie|obja[sś]nienie)|please (?:give|offer) (?:me )?a (?:\p{L}+ )?hint)(?=\s|[,.!?]|$)/iu;
const question = /(?:^|[\s,:.!?])(?:(?:co (?:mam zrobi[ćc]|dalej)|jak (?:mam|mog[ęe]|to|dzia[łl]a|\p{L}{2,}ć)|dlaczego),?|how (?:do i|can i|should i|does|would)|what (?:should i|do i|is the next)|why (?:does|is|did))\s+[^?]+\?/iu;
const nextStep = /^(?:co (?:\p{L}{2,}[ćc] )?dalej(?:,?\s+[^?]+)?|what(?:'s| is) next)\s*\?+$/iu;
const presenceQuestion = /(?:^|\s)(?:(?:jeste[śs](?:\s+tam)?|are\s+you\s+(?:still\s+)?(?:there|here))\s*\?+|daj zna[ćc],?\s+[żz]e jeste[śs](?!\p{L}))/iu;
const commentAction = /(?:^|[\s,:.!?])(?:napisz|dopisz|dodaj|wstaw|umieść|write|add|insert)\s+(?:(?:mi|proszę|krótk\p{L}*|zwięz\p{L}*|jeden|tu|tutaj|poni[żz]ej|powy[żz]ej|w kodzie|me|a|an|one|short|brief|new|here|below|above)\s+){0,4}(?:komentarz|comment)(?![\p{L}])/iu;
const editAction = /^(?:(?:ai|todo)\s*:\s*)?(?:(?:prosz[ęe]|please)\s+)?(?:napisz|dopisz|dodaj|wstaw|zmie[ńn]|popraw|zamie[ńn]|uzupe[łl]nij|przepisz|usu[ńn]|zrefaktoruj|upro[śs][ćc]|zaimplementuj|write|add|insert|change|fix|replace|rewrite|remove|delete|refactor|simplify|implement)\s+/iu;
const editTarget = /(?:^|[^\p{L}])(?:operator\p{L}*|return|warun\p{L}*|zmienn\p{L}*|nazw\p{L}*|kod\p{L}*|metod\p{L}*|funkcj\p{L}*|test\p{L}*|klas\p{L}*|konstruktor\p{L}*|getter\p{L}*|setter\p{L}*|walidacj\p{L}*|obs[łl]ug\p{L}*|import\p{L}*|p[ęe]t[łl]\p{L}*|javadoc|adnotacj\p{L}*|@\p{L}+|code|class(?:es)?|validation|handling|(?:method|function|field|constructor|loop|annotation|condition|variable|comparison|identifier)s?)(?!\p{L})/iu;
const negatedEdit = /(?:^|[\s,:.!?])(?:nie\s+(?:pisz|dopisuj|dodawaj|zmieniaj|poprawiaj|wstawiaj)|(?:do not|don't)\s+(?:write|add|insert|change|fix|replace|edit))\b/iu;

const giveUp = /^(?:poddaje sie|rzucam (?:bialy )?recznik(?: na ring)?|i give up|i surrender)(?=[.!?,:\s]|$)/;
const fullSolutionRequest = /^(?:(?:czy mozesz|prosze|please|can you|could you)\s+)?(?:(?:pokaz(?:ac)?|podaj|napisz|wstaw|zaimplementuj|daj|show|give|write|implement|insert)\s+(?:(?:mi|me|the|a|prosze)\s+){0,2}|prosze o\s+)(?:(?:cale|pelne|gotowe)\s+rozwiazanie|(?:full|complete|entire)\s+solution)\b/;
const declinedFullSolution = /\b(?:nie\s+(?:(?:chce|potrzebuje|prosze)\s+(?:o\s+)?(?:calego|pelnego|gotowego)\s+rozwiazania|pokazuj|podawaj|implementuj)|(?:do not|don't)\s+(?:show|give|write|implement|insert)|(?:tylko|only)\s+(?:wskazowk[a-z]*|podpowiedz|(?:a\s+)?hint))\b/;

export function requestsFullSolution(text: string): boolean {
  const normalized = text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/g, 'l').trim()
    .replace(/^todo\s*[:!?]\s*/, '');
  if (declinedFullSolution.test(normalized)) return false;
  const request = normalized.replace(giveUp, '').replace(/^[.!?,:\s]+/, '');
  return fullSolutionRequest.test(request) || request === '' && giveUp.test(normalized);
}

export type SourceRequest = { text: string; line: number; intent: 'COMMENT' | 'EDIT' | 'HINT'; fullSolution?: true };
const javadocAction = /(?:^|[.!?:]\s*)(?:napisz|dopisz|dodaj|wstaw|uzupe[lł]nij|write|add|insert)\s+(?:[\p{L}]+\s+){0,8}javadoc(?![\p{L}\p{N}_])/iu;
const javadocTarget = /(?:^|[^\p{L}\p{N}_])javadoc(?![\p{L}\p{N}_])/iu;
const problemQuestion = /^co\s+(?:tu|tutaj)\s+jest\s+(?:[źz]le|nie tak)\s*\?/iu;

export function canRequestCoachFromEdit(editKind?: string): boolean {
  return editKind !== 'UNDO' && editKind !== 'REDO' && editKind !== 'RECOVERY';
}

const normalizedComment = (text: string) => text.normalize('NFC').trim().replace(/\s+/gu, ' ');
const requestLineText = (line: string) => line.replace(/^\s*\* ?/, '').trim();

function candidates(source: string, python: boolean): SourceRequest[] {
  const result: SourceRequest[] = [];
  // Walk each delimited span once. Backslash escapes inside literals cannot
  // start a second request; don't interpret operators such as ?: as questions.
  const tokens = python
    ? /#[^\n]*|"(?:[^"\\\n]|\\[^\n])*"?|'(?:[^'\\\n]|\\[^\n])*'?/g
    : /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\\n]|\\[^\n])*"?|'(?:[^'\\\n]|\\[^\n])*'?|`(?:[^`\\\n]|\\[^\n])*`?/g;
  let tokenLine = 1;
  let previousOffset = 0;
  for (const { 0: token, index } of source.matchAll(tokens)) {
    tokenLine += source.slice(previousOffset, index).split('\n').length - 1;
    previousOffset = index;
    const block = token.startsWith('/*');
    const lineComment = token.startsWith('//') || token.startsWith('#');
    const closed = lineComment || (block ? token.endsWith('*/') : token.length > 1 && token.endsWith(token[0]));
    const prose = block ? token.slice(2).replace(/\*\/$/, '') :
      lineComment ? token.slice(token.startsWith('#') ? 1 : 2) : token.slice(1, closed ? -1 : undefined);
    const lines = prose.split('\n');
    for (const [offset, line] of lines.entries()) {
      const text = requestLineText(line);
      if (text.length > 600) continue; // Never cut a request or the surrounding redaction span.
      const write = closed && !negatedEdit.test(text);
      const fullSolution = write && (lineComment || block) && requestsFullSolution(text);
      const javadoc = write && (lineComment || block) && javadocAction.test(text);
      const comment = write && commentAction.test(text);
      const command = editAction.exec(text);
      const target = command ? text.slice(command[0].length) : '';
      const edit = write && editTarget.test(target) && ((lineComment || block) || !javadocTarget.test(target));
      const presence = (lineComment || block) && presenceQuestion.test(text);
      const addressed = (lineComment || block) && /^ai\s*:\s*\S/iu.test(text);
      if (addressed || fullSolution || javadoc || comment || edit || presence || problemQuestion.test(text) || nextStep.test(text) || polite.test(text) || question.test(text) || action.test(text) && topic.test(text)) {
        const intent = fullSolution || javadoc || (edit && javadocTarget.test(target)) ? 'EDIT' : comment ? 'COMMENT' : edit ? 'EDIT' : 'HINT';
        result.push({ text, line: tokenLine + (intent === 'COMMENT' && block ? lines.length - 1 : offset), intent,
          ...(fullSolution ? { fullSolution: true } : {}) });
      }
    }
  }
  return result;
}

export function committedEditorRequest(before: string, after: string, previous: string | undefined,
  python: boolean): SourceRequest | undefined {
  const current = candidates(after, python);
  if (!current.length) return;
  const old = new Set(candidates(before, python).map(request => normalizedComment(request.text)));
  const added = current.filter(request => !old.has(normalizedComment(request.text))).at(-1);
  return added ?? (previous ? editorRequestMatches(after, previous, python).at(-1) : undefined);
}

export function editorRequestMatches(source: string, text: string, python: boolean): SourceRequest[] {
  const key = normalizedComment(text);
  return candidates(source, python).filter(request => normalizedComment(request.text) === key);
}
export function commentInsertion(source: string, request: SourceRequest, python: boolean, text: string) {
  let body = text.trim().replace(/^(?:\/\/|#)\s*/, '').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\\(?=u+[0-9a-f]{4})/gi, '⧵').trim();
  body = Array.from(body).slice(0, 220).join('');
  const line = source.split('\n')[request.line - 1];
  if (line === undefined || !body) throw new Error('INVALID_EDITOR_COMMENT');
  const marker = python ? '#' : '//';
  const comment = /^\s*/.exec(line)![0] + marker + ' ' + body;
  const trimmed = line.trimStart();
  if (trimmed.startsWith(marker) && normalizedComment(requestLineText(trimmed.slice(marker.length))) === normalizedComment(request.text)) {
    return {
      range: { startLine: request.line, startColumn: 1, endLine: request.line, endColumn: line.length + 1 },
      textBlock: comment,
    };
  }
  const before = /(?:^|\s)(?:above|before|powyżej|przed)(?=\s|[.!?]|$)/iu.test(request.text);
  const column = before ? 1 : line.length + 1;
  return {
    range: { startLine: request.line, startColumn: column, endLine: request.line, endColumn: column },
    textBlock: before ? comment + '\n' : '\n' + comment,
  };
}

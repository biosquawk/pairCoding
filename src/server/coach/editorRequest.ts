/** Classify a request newly entered in a source comment or literal. WriteGate
 * still authorizes every edit against the active file and committed versions. */
const action = /(?:^|[\s,:.!?])(?:napisz|dopisz|dodaj|wstaw|wyjaśnij|wyjasnij|wytłumacz|wytlumacz|podpowiedz|pokaż|pokaz|pomóż|pomoz|explain|suggest|write|add|help me|show me|what next)(?=\s|[,.!?]|$)/iu;
const topic = /(?:^|[^\p{L}])(?:komentarz\p{L}*|comment\p{L}*|lini\p{L}*|line|dlaczego|why|jak|how|co (?:\p{L}{2,}[ćc] )?dalej|what next|next step|nast[eę]pn\p{L}*|wyjaśnieni\p{L}*|obja[sś]nieni\p{L}*|podpowiedź|podpowiedzi\p{L}*|wskaz[oó]wk\p{L}*|deklaracj\p{L}*|this|temu|ten|tutaj|kod\p{L}*|code|przykład\p{L}*|example|metod\p{L}*|funkcj\p{L}*|function|method)(?!\p{L})/iu;
const polite = /(?:^|[\s,:.!?])(?:czy (?:możesz|mozesz|mógłbyś|moglbys|mogłabyś|moglabys) (?:wyja[sś]ni[ćc]|wyt[łl]umaczy[ćc]|podpowiedzie[ćc]|pokaza[ćc]|pom[oó]c|(?:do|na)pisa[ćc]|doda[ćc])|prosz[ęe] o (?:\p{L}+ )?(?:wskaz[oó]wk[ęe]|pomoc|podpowied[źz]|wyja[sś]nienie|obja[sś]nienie)|please (?:give|offer) (?:me )?a (?:\p{L}+ )?hint)(?=\s|[,.!?]|$)/iu;
const question = /(?:^|[\s,:.!?])(?:(?:co (?:mam zrobi[ćc]|dalej)|jak (?:mam|mog[ęe]|to|dzia[łl]a|\p{L}{2,}ć)|dlaczego),?|how (?:do i|can i|should i|does|would)|what (?:should i|do i|is the next)|why (?:does|is|did))\s+[^?]+\?/iu;
const nextStep = /^(?:co (?:\p{L}{2,}[ćc] )?dalej(?:,?\s+[^?]+)?|what(?:'s| is) next)\s*\?+$/iu;
const presenceQuestion = /(?:^|\s)(?:(?:jeste[śs](?:\s+tam)?|are\s+you\s+(?:still\s+)?(?:there|here))\s*\?+|daj zna[ćc],?\s+[żz]e jeste[śs](?!\p{L}))/iu;
const requestMarker = /^(?:ai|todo)\s*:\s*/iu;
const leadingPresence = /^(?:todo\s*[!?]\s*)?(?:jeste[śs](?:\s+tam)?|are you (?:still )?(?:there|here))\s*\?+\s*/iu;
const politeLead = /^(?:(?:czy\s+)?(?:mo[żz]esz|m[oó]g[łl]by[śs]|mog[łl]aby[śs])|prosz[ęe]|(?:can|could|would)\s+you(?:\s+please)?|please)[,!]?\s+/iu;
const modifiers = String.raw`tu|tutaj|poni[żz]ej|powy[żz]ej|teraz|mi|here|below|above|now|me`;
const modifierLead = new RegExp(String.raw`^(?:(?:${modifiers})\s+)+`, 'iu');
const insertionCommands = String.raw`napisz|dopisz|dodaj|wstaw|umie[śs][ćc]|write|add|insert`;
const insertionInfinitives = String.raw`(?:na|do)pisa[ćc]|doda[ćc]|wstawi[ćc]|umie[sś]ci[ćc]`;
const editCommands = String.raw`${insertionCommands}|zmie[ńn]|popraw|zamie[ńn]|uzupe[łl]nij|przepisz|usu[ńn]|zrefaktoruj|upro[śs][ćc]|zaimplementuj|change|fix|replace|rewrite|remove|delete|refactor|simplify|implement`;
const editInfinitives = String.raw`${insertionInfinitives}|zmieni[ćc]|poprawi[ćc]|zamieni[ćc]|uzupe[łl]ni[ćc]|przepisa[ćc]|usun[ąa][ćc]|zrefaktorowa[ćc]|upro[sś]ci[ćc]|zaimplementowa[ćc]`;
const editAction = new RegExp(String.raw`^(?:${editCommands})(?=\s|[,.:!?]|$)`, 'iu');
const politeEditAction = new RegExp(String.raw`^(?:${editCommands}|${editInfinitives})(?=\s|[,.:!?]|$)`, 'iu');
const commentVerb = new RegExp(String.raw`^(?:${insertionCommands}|${insertionInfinitives})$`, 'iu');
const commentTarget = /^(?:(?:mi|prosz[ęe]|kr[óo]tk\p{L}*|zwi[ęe]z\p{L}*|jeden|tu|tutaj|poni[żz]ej|powy[żz]ej|teraz|w kodzie|me|a|an|one|short|brief|new|here|below|above|now)[,-]?\s+){0,6}(?:komentarz|comment)(?![\p{L}\p{N}_])/iu;
const editTarget = /(?:^|[^\p{L}])(?:operator\p{L}*|return|warun\p{L}*|zmienn\p{L}*|nazw\p{L}*|kod\p{L}*|metod\p{L}*|funkcj\p{L}*|test\p{L}*|klas\p{L}*|konstruktor\p{L}*|getter\p{L}*|setter\p{L}*|walidacj\p{L}*|obs[łl]ug\p{L}*|import\p{L}*|p[ęe]t[łl]\p{L}*|javadoc|adnotacj\p{L}*|@\p{L}+|implementacj\p{L}*|cia[łl]\p{L}*|wyj[ąa]t\p{L}*|asercj\p{L}*|sprawdzeni\p{L}*|logik\p{L}*|interfejs\p{L}*|typ\p{L}*|pol[ea]|pól|parametr\p{L}*|argument\p{L}*|docstring\p{L}*|przypad\p{L}*|code|class(?:es)?|validation|handling|body|logic|implementation|edge cases?|(?:method|function|field|constructor|loop|annotation|condition|variable|comparison|identifier|exception|assertion|check|interface|type|parameter|argument|docstring)s?)(?!\p{L})/iu;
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
const javadocTarget = /^(?:[\p{L}\p{N}_@(),-]+\s+){0,8}(?:javadoc|docstring)(?![\p{L}\p{N}_])/iu;
const problemQuestion = /^co\s+(?:tu|tutaj)\s+jest\s+(?:[źz]le|nie tak)\s*\?/iu;
// A direct question in a comment can use ordinary language without an AI: prefix.
const directQuestion = /^(?!(?:todo|fixme|note|notatka|uwaga)\b)[\p{L}\p{N}_][^?]*\s+[\p{L}\p{N}_][^?]*\?+[!?.]*$/iu;
const annotationTarget = /(?:^|\s)(?:komentarze?|comments?)(?!\p{L})/iu;
const multipleLines = /\b(?:ka[zż]d\p{L}*|wszystki\p{L}*|each|every|all)\s+(?:lini\p{L}*|wiersz\p{L}*|lines?)/iu;
const hintOnly = /(?:^|[\s,;.!?])(?:tylko (?:podpowiedz|(?:o )?wskaz[oó]wk\p{L}*)|only (?:give (?:me )?)?(?:a )?hint)(?!\p{L})/iu;
const guidanceTarget = /^(?:(?:mi|me|a|an|kr[óo]tk\p{L}*|short|brief)\s+)*(?:jak|how|dlaczego|why|czy|podpowied[źz]\p{L}*|wskaz[oó]wk\p{L}*|hint|wyja[sś]nieni\p{L}*|explanation)(?!\p{L})/iu;

export function requestsAnnotations(request: SourceRequest): boolean {
  if (request.intent !== 'EDIT' || request.fullSolution) return false;
  const command = editCommand(request.text);
  return !!command && commentVerb.test(command.verb) && annotationTarget.test(command.target) &&
    (multipleLines.test(command.target) || /(?:komentarze|comments)\b/iu.test(command.target));
}

export function canRequestCoachFromEdit(editKind?: string): boolean {
  return editKind !== 'UNDO' && editKind !== 'REDO' && editKind !== 'RECOVERY';
}

const normalizedComment = (text: string) => text.normalize('NFC').trim().replace(/\s+/gu, ' ');
const requestLineText = (line: string) => line.replace(/^\s*\* ?/, '').trim();

export function sameEditorRequest(first: SourceRequest, second: SourceRequest): boolean {
  return first.intent === second.intent && normalizedComment(first.text) === normalizedComment(second.text);
}

// A text block can contain comment delimiters as data. Match it before
// single-line strings so an internal // or # never becomes a source comment.
const doubleTextBlock = /"""(?:\\(?:[\s\S]|$)|"(?!"")|[^"\\])*(?:"""|$)/;
const singleTextBlock = /'''(?:\\(?:[\s\S]|$)|'(?!'')|[^'\\])*(?:'''|$)/;
const commonLiterals = /"(?:[^"\\\n]|\\[^\n])*"?|'(?:[^'\\\n]|\\[^\n])*'?/;
const pythonTokens = new RegExp([doubleTextBlock, singleTextBlock, /#[^\n]*/, commonLiterals].map(p => p.source).join('|'), 'g');
const sourceTokens = new RegExp([doubleTextBlock, /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/,
  commonLiterals, /`(?:[^`\\]|\\[\s\S])*`?/].map(p => p.source).join('|'), 'g');

function commandLead(text: string) {
  const body = text.replace(requestMarker, '').replace(leadingPresence, '').replace(modifierLead, '');
  const polite = politeLead.exec(body);
  return { body: polite ? body.slice(polite[0].length).replace(modifierLead, '') : body, polite: !!polite };
}

function editCommand(text: string) {
  const lead = commandLead(text);
  const verb = (lead.polite ? politeEditAction : editAction).exec(lead.body)?.[0];
  if (verb) return { verb, target: lead.body.slice(verb.length).replace(/^[,\s]+/u, '') };
}

function commandIntent(text: string, command: ReturnType<typeof editCommand>): SourceRequest['intent'] | undefined {
  if (!command || hintOnly.test(text) || guidanceTarget.test(command.target)) return;
  const { verb, target } = command;
  if (javadocTarget.test(target)) return 'EDIT';
  if (commentVerb.test(verb) && annotationTarget.test(target))
    return multipleLines.test(target) || !commentTarget.test(target) ? 'EDIT' : 'COMMENT';
  if (editTarget.test(target)) return 'EDIT';
}

// A learner can pause for minutes after starting a question. Duration alone
// cannot distinguish these fragments from a finished, short prompt like "pomóż".
const unfinishedCue = /^ai\s*:\s*(?:\p{L}|ja|jak(?:\s+(?:mam|mog[eę]|to))?|co|czy(?:\s+mo[zż]esz)?|prosz[eę]|how(?:\s+(?:do|can|should)(?:\s+i)?)?|can(?:\s+you)?|could(?:\s+you)?|what(?:\s+(?:is|should|do)(?:\s+i)?)?|please)$/iu;
const incompleteObject = new RegExp(String.raw`^(?:${modifiers}|ten|t[eę]|to|temu|this|that|a|an|the)$`, 'iu');
const unfinishedExplanation = new RegExp(String.raw`^(?:wyja[sś]nij|wyja[sś]ni[ćc]|wyt[łl]umacz(?:y[ćc])?|explain)(?:\s+(?:${modifiers}))*[.!…]*$`, 'iu');
const shortHelp = /^(?:pom[oó][żz]|wyja[sś]nij to|show me|what next)[.!?…]*$/iu;

function isUnfinishedAction(text: string, command: ReturnType<typeof editCommand>): boolean {
  if (text.includes('?')) return false;
  const marked = requestMarker.test(text);
  if (command && (marked || commentVerb.test(command.verb))) {
    const target = command.target.replace(/[.!…,:-]+$/u, '').trim();
    const words = target.split(/\s+/u).filter(word => word && !incompleteObject.test(word));
    if (!words.length) return true;
    // An addressed write command can still be mid-word after "napisz tutaj".
    // Fall back to a hint only if it actually asks for teaching.
    if (marked && !guidanceTarget.test(target) && !hintOnly.test(text) && !topic.test(words.join(' '))) return true;
  }
  return marked && unfinishedExplanation.test(commandLead(text).body);
}

function isHintRequest(text: string, command: ReturnType<typeof editCommand>): boolean {
  if (unfinishedCue.test(text) || isUnfinishedAction(text, command)) return false;
  if (presenceQuestion.test(text) || /^ai\s*:\s*\S/iu.test(text)) return true;
  return shortHelp.test(text) || hintOnly.test(text) || !!command && guidanceTarget.test(command.target) ||
    directQuestion.test(text) || problemQuestion.test(text) || nextStep.test(text) || polite.test(text) ||
    question.test(text) || action.test(text) && topic.test(text);
}

// Some older exercises use a quoted TODO as the place to ask the coach for help.
// Only direct requests for teaching or a comment belong there, never code edits.
function literalRequest(text: string, closed: boolean): Pick<SourceRequest, 'intent'> | undefined {
  const addressed = /^(?:ai\s*:|please\s+|prosz[ęe]\s+|(?:can|could) you\s+)/iu.test(text);
  if (closed && commentSuffix(text) !== undefined && !negatedEdit.test(text) && !hintOnly.test(text) && (addressed || presenceQuestion.test(text)))
    return { intent:'COMMENT' };
  if (polite.test(text) || /^(?:(?:can|could) you (?:explain|help|show)|(?:napisz|daj|podaj) (?:mi )?(?:podpowied[źz]|wskaz[oó]wk[ęe]))(?!\p{L})/iu.test(text))
    return { intent:'HINT' };
}

function classifyRequest(text: string, inComment: boolean, closed: boolean): Pick<SourceRequest, 'intent' | 'fullSolution'> | undefined {
  if (text.length > 600 || editorCommentLiteral(text) === null) return;
  if (!inComment) return literalRequest(text, closed);
  const command = editCommand(text);
  if (closed && !negatedEdit.test(text)) {
    if (requestsFullSolution(text)) return { intent: 'EDIT', fullSolution: true };
    const intent = commandIntent(text, command);
    if (intent) return { intent };
  }
  if (isHintRequest(text, command)) return { intent: 'HINT' };
}

function requestSpan(token: string): { text: string; kind: 'LINE' | 'BLOCK' | 'LITERAL'; closed: boolean } {
  if (token.startsWith('/*')) return { text: token.slice(2).replace(/\*\/$/, ''), kind: 'BLOCK', closed: token.endsWith('*/') };
  if (token.startsWith('//')) return { text: token.slice(2), kind: 'LINE', closed: true };
  if (token.startsWith('#')) return { text: token.slice(1), kind: 'LINE', closed: true };
  const closed = token.length > 1 && token.endsWith(token[0]);
  return { text: token.slice(1, closed ? -1 : undefined), kind: 'LITERAL', closed };
}

type RequestScope = 'TYPING' | 'COMMENT' | 'MARKED_COMMENT';
type Candidate = { sourceLine: number; request: SourceRequest };

function candidates(source: string, python: boolean, scope: RequestScope = 'TYPING'): Candidate[] {
  const result: Candidate[] = [];
  let tokenLine = 1;
  let previousOffset = 0;
  for (const { 0: token, index } of source.matchAll(python ? pythonTokens : sourceTokens)) {
    tokenLine += source.slice(previousOffset, index).split('\n').length - 1;
    previousOffset = index;
    if (token.startsWith('"""') || python && token.startsWith("'''")) continue;
    if (token.startsWith('`') && token.includes('\n')) continue;
    const span = requestSpan(token);
    if (scope !== 'TYPING' && span.kind === 'LITERAL') continue;
    const lines = span.text.split('\n');
    for (const [offset, line] of lines.entries()) {
      const text = requestLineText(line);
      if (scope === 'MARKED_COMMENT' && !/^ai\s*:/iu.test(text)) continue;
      const request = classifyRequest(text, span.kind !== 'LITERAL', span.closed);
      if (!request) continue;
      const anchor = request.intent === 'COMMENT' && span.kind === 'BLOCK' ? lines.length - 1 : offset;
      result.push({ sourceLine: tokenLine + offset, request: { ...request, text, line: tokenLine + anchor } });
    }
  }
  return result;
}

function requestCounts(requests: readonly Candidate[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const {request} of requests) {
    const key = normalizedComment(request.text);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function newRequest(before: string, after: string, old: Map<string, number>, current: Candidate[]): SourceRequest | undefined {
  // Closing a string or a block above a historical prompt can make it visible
  // to the scanner again. Require the learner to change the prompt line itself.
  const {first,beforeEnd,afterEnd,beforeLines,afterLines} = changedLines(before,after);
  const changed = current.filter(({sourceLine}) => sourceLine > first && sourceLine <= afterEnd);
  if (!changed.length) return;
  const priorLines = new Set(beforeLines.slice(first,beforeEnd).map(line => line.trim()));
  const added = changed.filter(({sourceLine,request}) =>
    !old.has(normalizedComment(request.text)) && !priorLines.has(afterLines[sourceLine-1].trim())).at(-1);
  if (added) return added.request;
  const counts = requestCounts(current);
  const repeated = changed.filter(({request}) => {
    const key = normalizedComment(request.text);
    return old.has(key) && counts.get(key)! > old.get(key)!;
  });
  if (repeated.length === 1) return repeated[0].request;
}

function changedLines(before: string, after: string) {
  const beforeLines = before.split('\n'), afterLines = after.split('\n');
  let first = 0, beforeEnd = beforeLines.length, afterEnd = afterLines.length;
  while (first < beforeEnd && first < afterEnd && beforeLines[first] === afterLines[first]) first++;
  while (beforeEnd > first && afterEnd > first && beforeLines[beforeEnd - 1] === afterLines[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }
  return {first, beforeEnd, afterEnd, beforeLines, afterLines};
}

function codeOutsideComments(lines: string[], python: boolean) {
  // Use the same scanner as the request classifier so quotes containing // or # remain data.
  return lines.join('\n').replace(python ? pythonTokens : sourceTokens, token =>
    token.startsWith('//') || token.startsWith('/*') || token.startsWith('#') ? '' : token).trim();
}

// Pasting an instruction into an existing comment is deliberate. When the paste
// also introduces code, even on a single line, require an explicit AI marker.
function pasteScope(before: string, after: string, python: boolean): RequestScope {
  const {first, beforeEnd, afterEnd, beforeLines, afterLines} = changedLines(before, after);
  const code = codeOutsideComments(afterLines.slice(first, afterEnd), python);
  if (!code || code === codeOutsideComments(beforeLines.slice(first, beforeEnd), python)) return 'COMMENT';
  return 'MARKED_COMMENT';
}

export function committedEditorRequest(before: string, after: string, previous: string | undefined,
  python: boolean, pasted = false): SourceRequest | undefined {
  const scope = pasted ? pasteScope(before,after,python) : 'TYPING';
  const current = candidates(after, python, scope);
  if (current.length) {
    const old = requestCounts(candidates(before, python, scope));
    const request = newRequest(before, after, old, current);
    if (request) return request;
  }
  return previous ? editorRequestMatches(after, previous, python).at(-1) : undefined;
}

export function editorRequestMatches(source: string, text: string, python: boolean): SourceRequest[] {
  const key = normalizedComment(text);
  return candidates(source, python).map(item=>item.request).filter(request => normalizedComment(request.text) === key);
}

const commentQuoteClosers = new Map([
  ['"', /"/u], ["'", /'/u], ['„', /[”"]/u], ['“', /”/u], ['`', /`/u],
]);

function commentSuffix(request: string): string | undefined {
  const command = editCommand(request);
  if (!command || !commentVerb.test(command.verb)) return;
  const target = commentTarget.exec(command.target);
  if (target) return command.target.slice(target[0].length);
}

// null indicates a saved draft with no complete literal to insert yet.
function editorCommentLiteral(request: string): string | null | undefined {
  const suffix = commentSuffix(request);
  if (suffix === undefined) return;
  const introduction = /^\s+(?:z tekstem|o treści|with (?:the )?text|that says)(?=\s|:|$)(?:\s*:\s*|\s*)/iu.exec(suffix);
  const literal = introduction ? suffix.slice(introduction[0].length).trim() : suffix.trim().replace(/^:\s*/, '');
  if (!literal && (introduction || suffix.trimStart().startsWith(':'))) return null;
  const closer = commentQuoteClosers.get(literal[0]);
  if (closer) {
    const body = literal.slice(1);
    const end = body.search(closer);
    if (end < 0) return null;
    if (!/^[.!?]?$/u.test(body.slice(end + 1))) return;
    const value = body.slice(0, end);
    return value.trim() ? value : null;
  }
  if (introduction) return /^([\p{L}\p{N}_-]+)[.!?]?$/u.exec(literal)?.[1];
}

export function requestedCommentText(request: string): string | undefined {
  return editorCommentLiteral(request) ?? undefined;
}

export function repeatsCommentRequest(request: string, reply: string): boolean {
  return normalizedComment(request) === normalizedComment(reply.trim().replace(/^(?:\/\/|#)\s*/, ''));
}

export function commentInsertion(source: string, request: SourceRequest, python: boolean, text: string) {
  const body = commentBody(text);
  const line = source.split('\n')[request.line - 1];
  if (line === undefined) throw new Error('INVALID_EDITOR_COMMENT');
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

export function commentBody(text: string): string {
  let body = text.trim().replace(/^(?:\/\/|#)\s*/, '').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\\(?=u+[0-9a-f]{4})/gi, '⧵').trim();
  body = Array.from(body).slice(0, 220).join('');
  if (!body) throw new Error('INVALID_EDITOR_COMMENT');
  return body;
}

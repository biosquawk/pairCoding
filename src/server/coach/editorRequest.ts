/** Recognize a small PL/EN help vocabulary in comments and literals, not arbitrary
 * prose/code, question marks, or TODO alone. This is a read-only signal, never auth. */
const action = /(?:^|[\s,:.!?])(?:napisz|dopisz|dodaj|wstaw|wyjaśnij|wyjasnij|wytłumacz|wytlumacz|podpowiedz|pokaż|pokaz|pomóż|pomoz|explain|suggest|write|add|help me|show me|what next)(?=\s|[,.!?]|$)/iu;
const topic = /(?:^|[^\p{L}])(?:komentarz\p{L}*|comment\p{L}*|lini\p{L}*|line|dlaczego|why|jak|how|co (?:\p{L}{2,}[ćc] )?dalej|what next|next step|nast[eę]pn\p{L}*|wyjaśnieni\p{L}*|obja[sś]nieni\p{L}*|podpowiedź|podpowiedzi\p{L}*|wskaz[oó]wk\p{L}*|deklaracj\p{L}*|this|temu|ten|tutaj|kod\p{L}*|code|przykład\p{L}*|example|metod\p{L}*|funkcj\p{L}*|function|method)(?!\p{L})/iu;
const polite = /(?:^|[\s,:.!?])(?:czy (?:możesz|mozesz|mógłbyś|moglbys|mogłabyś|moglabys) (?:wyja[sś]ni[ćc]|wyt[łl]umaczy[ćc]|podpowiedzie[ćc]|pokaza[ćc]|pom[oó]c|(?:do|na)pisa[ćc]|doda[ćc])|prosz[ęe] o (?:\p{L}+ )?(?:wskaz[oó]wk[ęe]|pomoc|podpowied[źz]|wyja[sś]nienie|obja[sś]nienie)|please (?:give|offer) (?:me )?a (?:\p{L}+ )?hint)(?=\s|[,.!?]|$)/iu;
const question = /(?:^|[\s,:.!?])(?:(?:co (?:mam zrobi[ćc]|dalej)|jak (?:mam|mog[ęe]|to|dzia[łl]a|\p{L}{2,}ć)|dlaczego),?|how (?:do i|can i|should i|does|would)|what (?:should i|do i|is the next)|why (?:does|is|did))\s+[^?]+\?/iu;
const nextStep = /^(?:co (?:\p{L}{2,}[ćc] )?dalej(?:,?\s+[^?]+)?|what(?:'s| is) next)\s*\?+$/iu;

function candidates(source: string, python: boolean): Set<string> {
  const result = new Set<string>();
  // Walk each delimited span once. Backslash escapes inside literals cannot
  // start a second request; don't interpret operators such as ?: as questions.
  const tokens = python
    ? /#[^\n]*|"(?:[^"\\\n]|\\[^\n])*"?|'(?:[^'\\\n]|\\[^\n])*'?/g
    : /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\\n]|\\[^\n])*"?|'(?:[^'\\\n]|\\[^\n])*'?|`(?:[^`\\\n]|\\[^\n])*`?/g;
  for (const [token] of source.matchAll(tokens)) {
    const prose = token.startsWith('/*') ? token.slice(2).replace(/\*\/$/, '') :
      token.startsWith('//') ? token.slice(2) : token.startsWith('#') ? token.slice(1) :
      token.slice(1, token.endsWith(token[0]) ? -1 : undefined);
    for (const line of prose.split('\n')) {
      const text = line.replace(/^\s*\* ?/, '').trim();
      if (text.length > 600) continue; // Never cut a request or the surrounding redaction span.
      if (nextStep.test(text) || polite.test(text) || question.test(text) || action.test(text) && topic.test(text))
        result.add(text);
    }
  }
  return result;
}

export function committedEditorRequest(before: string, after: string, previous: string | undefined,
  python: boolean): string | undefined {
  const current = candidates(after, python);
  if (!current.size) return;
  const old = candidates(before, python);
  const added = [...current].filter(text => !old.has(text)).at(-1);
  return added ?? (previous && current.has(previous) ? previous : undefined);
}

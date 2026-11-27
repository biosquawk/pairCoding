import test from 'node:test';
import assert from 'node:assert/strict';
import {committedEditorRequest as request} from '../../src/server/coach/editorRequest';

const variants = [
  ['String t = "Czy możesz wytłumaczyć warunek wejścia?";', 'Czy możesz wytłumaczyć warunek wejścia?'],
  ['// Jak obsłużyć pusty zbiór?', 'Jak obsłużyć pusty zbiór?'],
  ['/*\n * Proszę o zwięzłą podpowiedź.\n */', 'Proszę o zwięzłą podpowiedź.'],
  ['// Dopisz komentarz przy tym warunku.', 'Dopisz komentarz przy tym warunku.'],
  ['// TODO? Hej? Podpowiedz co dalej.', 'TODO? Hej? Podpowiedz co dalej.'],
  ['let label = `Could you explain why the final item is ignored?`;', 'Could you explain why the final item is ignored?'],
  ["let label = 'Please add a comment before this branch.';", 'Please add a comment before this branch.'],
  ['// How should I handle a negative index?', 'How should I handle a negative index?'],
  ['// Co dalej?', 'Co dalej?'],
  ['// Please give me a short hint.', 'Please give me a short hint.'],
] as const;
for (const [source, text] of variants) test('committed intent: '+text, () => {
  assert.equal(request('', source, undefined, false), text);
  assert.equal(request(source, source+'\nint x = 2;', undefined, false), undefined, 'old request is not a new question');
});
test('commit delta follows unfinished request, not history, and drops deleted questions', () => {
  const [first, firstText] = variants[0];
  const [second, secondText] = variants[1];
  assert.equal(request(first, '\n'+first, firstText, false), firstText);
  assert.equal(request(first, first+'\n'+second, firstText, false), secondText);
  assert.equal(request(first+'\n'+second, first, secondText, false), undefined);
  assert.equal(request(first, '', firstText, false), undefined);
});
test('ordinary code and prose are not requests; delimiter handling and bounded input', () => {
  const ordinary = [
    'String label = "Could be null.";', 'int x = test ? 1 : 0;', '// TODO?', '// Odłóż na później',
    'String escaped = "Normal value \\" quoted."; // TODO?', '// TODO? '+ 'x'.repeat(610)+' explain this',
    'String code = "// not a real comment";',
  ];
  for (const text of ordinary) assert.equal(request('', text, undefined, false), undefined, text);
  assert.equal(request('', '// How does this work?', undefined, true), undefined);
  assert.equal(request('', '# How does this work?', undefined, true), 'How does this work?');
  assert.equal(request('', 'label = "Proszę o wskazówkę', undefined, true), 'Proszę o wskazówkę');
});

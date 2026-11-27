import test from 'node:test';
import assert from 'node:assert/strict';
import {committedEditorRequest as request} from '../../src/server/coach/editorRequest';

const variants = [
  ['String t = "Czy możesz wytłumaczyć warunek wejścia?";', 'Czy możesz wytłumaczyć warunek wejścia?'],
  ['// Jak obsłużyć pusty zbiór?', 'Jak obsłużyć pusty zbiór?'],
  ['// Co mam zrobić, aby odtworzyć kolejność wierzchołków?', 'Co mam zrobić, aby odtworzyć kolejność wierzchołków?'],
  ['// Jak sprawdzić, czy wierzchołek ma sąsiadów?', 'Jak sprawdzić, czy wierzchołek ma sąsiadów?'],
  ['/*\n * Proszę o zwięzłą podpowiedź.\n */', 'Proszę o zwięzłą podpowiedź.'],
  ['// Dopisz komentarz przy tym warunku.', 'Dopisz komentarz przy tym warunku.'],
  ['String note = "Napisz podpowiedź, co zrobić dalej z licznikiem";', 'Napisz podpowiedź, co zrobić dalej z licznikiem'],
  ['// Dopisz krótkie objaśnienie przy deklaracji', 'Dopisz krótkie objaśnienie przy deklaracji'],
  ['// Dodaj podpowiedź.', 'Dodaj podpowiedź.'],
  ['// Dodaj wskazówkę.', 'Dodaj wskazówkę.'],
  ['// Dopisz objaśnienia.', 'Dopisz objaśnienia.'],
  ['// Wytłumacz deklarację.', 'Wytłumacz deklarację.'],
  ['// Co zrobić dalej?', 'Co zrobić dalej?'],
  ['// Co zrobic dalej?', 'Co zrobic dalej?'],
  ['// PROSZĘ O krótkie objaśnienie.', 'PROSZĘ O krótkie objaśnienie.'],
  ['// Co sprawdzić dalej po resecie?', 'Co sprawdzić dalej po resecie?'],
  ['// Podpowiedz, co przetestować dalej.', 'Podpowiedz, co przetestować dalej.'],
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
    '// TODO: dopisać objaśnienie przy deklaracji.', '// Podpowiedź obok deklaracji.',
    '// Notatka: co zrobić dalej po resecie jest w opisie.', '// TODO: ustalić, co sprawdzić dalej?',
    '// Notatka: wiem, co mam zrobić, aby odtworzyć kolejność wierzchołków.',
    'String note = "Krótka uwaga o deklaracji i objaśnieniu.";', '// Podpowiedz.',
  ];
  for (const text of ordinary) assert.equal(request('', text, undefined, false), undefined, text);
  assert.equal(request('', '// How does this work?', undefined, true), undefined);
  assert.equal(request('', '# How does this work?', undefined, true), 'How does this work?');
  assert.equal(request('', 'label = "Proszę o wskazówkę', undefined, true), 'Proszę o wskazówkę');
});

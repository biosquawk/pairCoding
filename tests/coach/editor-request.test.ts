import test from 'node:test';
import assert from 'node:assert/strict';
import {commentInsertion, committedEditorRequest, requestedCommentText, requestsAnnotations, requestsFullSolution} from '../../src/server/coach/editorRequest';
import {applyTextEdit} from '../../src/server/coach/edits';

const request = (...args: Parameters<typeof committedEditorRequest>) => committedEditorRequest(...args)?.text;

const variants = [
  ['//co robi thread???', 'co robi thread???'],
  ['// Czym jest Thread.currentThread()?', 'Czym jest Thread.currentThread()?'],
  ['// What does join do?', 'What does join do?'],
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
test('a repeated explicit comment targets its new line without reactivating a moved comment', () => {
  const question = '// AI: Why does this branch run?';
  const before = ['class First {}', question, 'class Second {}'].join('\n');
  const cases: Array<[string, number]> = [
    [question + '\n' + before, 1],
    [before + '\n' + question, 4],
  ];
  for (const [source, line] of cases) {
    assert.deepEqual(committedEditorRequest(before, source, undefined, false),
      { text: 'AI: Why does this branch run?', line, intent: 'HINT' });
    assert.equal(committedEditorRequest(source, '\n' + source, undefined, false), undefined);
  }
  assert.equal(committedEditorRequest(before, question + '\nclass First {}\nclass Second {}', undefined, false), undefined);
});
test('only an unfinished cue stays local, punctuation or a short complete request still asks the coach',()=>{
  for(const cue of ['AI: j','ai: jak','Ai: jak mogę','AI: can you','AI: how do I']) {
    assert.equal(request('', '// '+cue, undefined, false),undefined);
    assert.equal(request('', '# '+cue, undefined, true),undefined);
    assert.equal(committedEditorRequest('', '// '+cue+'?', undefined, false)?.intent,'HINT');
  }
  for(const cue of ['AI: pomóż','AI: help','AI: dlaczego?', 'AI: wyjaśnij pętlę'])
    assert.equal(committedEditorRequest('', '// '+cue, undefined, false)?.intent,'HINT');
});

test('ordinary code and prose are not requests; delimiter handling and bounded input', () => {
  const ordinary = [
    'String label = "Could be null.";', 'int x = test ? 1 : 0;', '// TODO?', '// Odłóż na później',
    'String escaped = "Normal value \\" quoted."; // TODO?', '// TODO? '+ 'x'.repeat(610)+' explain this',
    'String code = "// not a real comment";', 'String example = "co robi thread???";',
    '// co robi thread', '// notatka: co robi thread???',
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

test('typed messages and action labels are data, not requests to edit or teach', () => {
  for (const text of ['How does this work?', 'Co dalej?', 'What should I do next?', 'Delete class',
    'Add test', 'Zmień nazwę', 'Add a comment', 'Why is this wrong?', 'Please remove this class']) {
    const literal = JSON.stringify(text);
    assert.equal(request('', 'String label = ' + literal + ';', undefined, false), undefined, text);
    assert.equal(request('', 'print(' + literal + ')', undefined, true), undefined, text);
    assert.equal(request('', '// ' + text, undefined, false),text);
  }
});

test('a pasted literal is data, a pasted question in a comment is still a request', () => {
  const paste = (source:string) => request('',source,undefined,false,true);
  assert.equal(paste('String example = "How does this work?";'),undefined);
  assert.equal(paste('String example = "AI: How does this work?";'),undefined);
  assert.equal(paste('class C {\n // TODO: add a comment before this branch.\n int x;\n}'),undefined);
  assert.equal(paste('// How does this work?\n'),'How does this work?');
  assert.equal(paste('// AI: Why does this fail?\nString example="What should I do next?";'),'AI: Why does this fail?');
  assert.equal(request('x = 0\n','x = 0\n# How does this work?\n',undefined,true,true),'How does this work?');
});

test('a pasted line of code with an example prompt needs an AI marker, standalone comments still work', () => {
  const paste = (before:string, after:string, python=false) => request(before,after,undefined,python,true);
  assert.equal(paste('', 'int count = 0; // TODO: add a test'), undefined);
  assert.equal(paste('', '/* How does this work? */ int count = 0;'), undefined);
  assert.equal(paste('', 'count = 0 # Why is this value negative?', true), undefined);
  assert.equal(paste('', 'int count = 0; // AI: Why is this value negative?'), 'AI: Why is this value negative?');
  assert.equal(paste('int count = 0;', 'int count = 0; // How does this work?'), 'How does this work?');
  assert.equal(paste('count = 0 # ', 'count = 0 # How does this work?', true), 'How does this work?');
  assert.equal(paste('', '/* How does this work? */'), 'How does this work?');
  assert.equal(paste('', 'String input = "// AI: How does this work?";'), undefined);
});

test('only a quoted value is treated as literal after a bare comment command', () => {
  for (const request of [
    'Dodaj komentarz: wyjaśnij działanie tej metody.',
    'Add a comment: TODO.',
    'Add a comment: "Validate input", then explain the loop.',
    'Example: Add a comment: "Validate input".',
  ]) assert.equal(requestedCommentText(request), undefined, request);
});

test('comment prose from an explicit request becomes one real comment below the saved line', () => {
  const before = '    public static String prediction() {\n        return "TODO";\n    }\n';
  const after = before.replace('TODO', 'TODO? jestes???? napisz komentarz co dalej to napisz linia nizej!!');
  const intent = committedEditorRequest(before, after, undefined, false)!;
  assert.equal(intent.intent, 'COMMENT');
  assert.equal(intent.line, 2);
  const plan = commentInsertion(after, intent, false, 'Porównaj wartość reszty z liczbą 1.\n');
  assert.equal(applyTextEdit(after, plan), after.replace(';\n', ';\n        // Porównaj wartość reszty z liczbą 1.\n'));
});

test('comment syntax follows the file, and code edit requests are distinct from hints', () => {
  const python = 'def count():\n    # Dodaj krótki komentarz poniżej.\n    return 2\n';
  const intent = committedEditorRequest('', python, undefined, true)!;
  assert.equal(applyTextEdit(python, commentInsertion(python, intent, true, 'Kolekcja ma dwa elementy.')),
    python.replace('# Dodaj krótki komentarz poniżej.', '# Kolekcja ma dwa elementy.'));
  assert.equal(committedEditorRequest('', '// Popraw operator porównania.', undefined, false)?.intent, 'EDIT');
  assert.equal(committedEditorRequest('', '// Podpowiedz, jak poprawić operator.', undefined, false)?.intent, 'HINT');
  assert.equal(committedEditorRequest('', '// Do not write a comment. Explain this.', undefined, false)?.intent, 'HINT');
});

test('location before the word comment still requests a write in the editor', () => {
  for (const text of ['Dopisz poniżej komentarz o zmiennej.', 'Dopisz mi w kodzie krótki komentarz.',
    'Add here a brief comment.']) {
    assert.equal(committedEditorRequest('', '// ' + text, undefined, false)?.intent, 'COMMENT', text);
  }
  const source = '// Wstaw powyżej komentarz o zmiennej.\nint size = 0;\n';
  const request = committedEditorRequest('', source, undefined, false)!;
  assert.equal(applyTextEdit(source, commentInsertion(source, request, false, 'Początkowy rozmiar.')),
    '// Początkowy rozmiar.\nint size = 0;\n');
});

test('a newly added presence question in an existing comment requests a hint', () => {
  const before = '// Drzewo Fenwicka przechowuje liczniki.';
  for (const text of ['jesteś?', 'jestes?? daj znac ze jestes AI', 'are you there?', 'Are you still there?']) {
    const after = before + ' ' + text;
    assert.equal(committedEditorRequest(before, after, undefined, false)?.intent, 'HINT');
    assert.equal(committedEditorRequest(after, after + '\nint size = 0;', undefined, false), undefined);
  }
  assert.equal(committedEditorRequest('', 'String label = "Jesteś?";', undefined, false), undefined);
  assert.deepEqual(committedEditorRequest('', '//are you there?\nclass ArrayProcessorTest {}', undefined, false),
    { text: 'are you there?', line: 1, intent: 'HINT' });
  assert.equal(committedEditorRequest('', 'String label = "Are you there?";', undefined, false), undefined);
});

test('Java text blocks and Python triple-quoted strings do not dispatch embedded comment syntax', () => {
  const java = ['String example = """', '//are you there?', '""";', ''].join('\n');
  const triple = "'''";
  const python = ['example = '+triple, '#are you there?', triple, ''].join('\n');
  for (const [source, isPython, marker] of [[java, false, '//'], [python, true, '#']] as const) {
    assert.equal(committedEditorRequest('', source, undefined, isPython), undefined);
    const request = committedEditorRequest(source, source+marker+'are you there?', undefined, isPython);
    assert.deepEqual(request, {text:'are you there?',line:4,intent:'HINT'});
  }
});

test('closing a multiline literal above unchanged comments cannot replay old hints or edits', () => {
  for (const [prefix, close, comment, python] of [
    ['String text = """','""";','// Drzewo Fenwicka. jestes?? daj znac ze jestes AI',false],
    ['String text = """','""";','// AI: dopisz komentarz z tekstem QG_OLD.',false],
    ['value = """','"""','# AI: wyjaśnij działanie kodu',true],
    ['const text = `','`;','// AI: change the function',false],
  ] as const) {
    const before=[prefix,'example',comment].join('\n');
    const after=[prefix,'example',close,comment].join('\n');
    for (const paste of [false,true]) assert.equal(committedEditorRequest(before,after,undefined,python,paste),undefined);
    const real=(python?'#':'//')+' AI: Why does it fail?';
    assert.equal(request(before,[prefix,'example',close,real,comment].join('\n'),undefined,python),'AI: Why does it fail?');
    assert.equal(request(before,after+'\n',undefined,python),undefined);
  }
});

test('changing a request inside an existing block still anchors insertion at the closing line', () => {
  const before='/*\n * note\n */';
  const text='AI: dopisz komentarz z tekstem QG_NEW.';
  assert.deepEqual(committedEditorRequest(before,before.replace('note',text),undefined,false),{text,line:3,intent:'COMMENT'});
});

test('multiline JavaScript templates do not dispatch when only sample text changes', () => {
  const before = 'const example = `\n// example text\n`;\n';
  const after = before.replace('example text', 'How do I insert an item?');
  assert.equal(committedEditorRequest(before, after, undefined, false), undefined);
  assert.deepEqual(committedEditorRequest(after, after + '// How do I insert an item?\n', undefined, false),
    {text:'How do I insert an item?',line:4,intent:'HINT'});
});

test('Javadoc commands request an edit, including TODO and a leading presence question', () => {
  for (const text of [
    'dodaj javadoc w tej klasie',
    'dodaj komentarz javadoc',
    'napisz dla tej klasy javadoc',
    'uzupełnij javadoc',
    'dopisz tuu prosze javadoc i skasuuj ten komentarz,',
    'jestes? dopisz tuu prosze javadoc i skasuuj ten komentarz, nie w dymku udopisz w kodzie w klasie',
    'TODO: dopisz tuu javadoc natycmiast nie w dymku!!!!!',
    'Add a Javadoc above this class.',
  ]) assert.equal(committedEditorRequest('', '//'+text, undefined, false)?.intent, 'EDIT', text);
  for (const text of ['// TODO: dopisać Javadoc', '// Nie dopisuj Javadoc', 'String t = "Add a Javadoc";'])
    assert.equal(committedEditorRequest('', text, undefined, false), undefined, text);
});

test('editor coding commands request edits and teaching questions still request hints', () => {
  for (const text of ['dodaj test dla pustej tablicy', 'ai: popraw tę metodę', 'usuń import',
    'uprość tę pętlę', 'wstaw @Override', 'refactor this class', 'add validation', 'remove unused fields']) {
    assert.equal(committedEditorRequest('', '//' + text, undefined, false)?.intent, 'EDIT', text);
  }
  for (const text of ['jestes?', 'co tu jest źle?', 'podpowiedz co dalej', 'wyjaśnij, jak dodać Javadoc']) {
    assert.equal(committedEditorRequest('', '//' + text, undefined, false)?.intent, 'HINT', text);
  }
});

test('polite requests and location modifiers retain the requested write intent', () => {
  for (const text of [
    'czy możesz napisać javadoc?', 'mógłbyś poprawić ten warunek?', 'can you add unit tests?',
    'ai: tu napisz metodę pomocniczą', 'napisz krótki, czytelny javadoc dla processArray()',
    'czy możesz napisać krótki, czytelny javadoc dla processArray()?', 'dodaj docstring',
    'dodaj dla @Override process_Array2() krótki - czytelny javadoc',
    'todo: tutaj dopisz test', 'proszę dopisać walidację', 'mogłabyś teraz uzupełnić asercje?',
    'could you please add an edge case?', 'would you now refactor the implementation?',
    'tu wstaw wyjątek', 'teraz zamień argumenty', 'powyżej popraw typ', 'here replace this interface',
    'proszę zmienić logikę', 'dopisz sprawdzenie', 'popraw ciało', 'dodaj pole', 'zmień parametr',
    'fix the body', 'add an exception', 'rewrite the assertion', 'remove the check', 'fix the logic',
    'replace the type', 'add a parameter', 'remove the arguments',
  ]) assert.equal(committedEditorRequest('', '// '+text, undefined, false)?.intent, 'EDIT', text);
  for (const text of ['czy możesz dopisać krótki komentarz?', 'ai: tu dopisz krótki komentarz',
    'could you please add a brief comment?', 'now add me a short comment']) {
    assert.equal(committedEditorRequest('', '// '+text, undefined, false)?.intent, 'COMMENT', text);
  }
  const annotations = committedEditorRequest('', '// czy możesz dodać komentarze do każdej linii?', undefined, false)!;
  assert.ok(requestsAnnotations(annotations));
});

test('teaching requests retain HINT and unfinished edit cues remain local', () => {
  for (const text of [
    'czy możesz wyjaśnić tę metodę?', 'jak napisać tutaj pętlę?', 'podpowiedz jak dodać walidację',
    'nie pisz javadoc, tylko podpowiedz', 'ai: co tu jest źle?', 'nie implementuj pełnego rozwiązania, tylko podpowiedz',
    'pomóż', 'ai: pomóż', 'co dalej?', 'wyjaśnij to', 'wytłumacz ten fragment', 'show me', 'what next', 'ai: napisz przykład',
  ]) assert.equal(committedEditorRequest('', '// '+text, undefined, false)?.intent, 'HINT', text);
  for (const text of [
    'ai:', 'ai: napisz', 'ai: dopisz', 'ai: popraw', 'ai: zmień', 'ai: czy możesz dodać', 'ai: tu dopisz',
    'ai: napisz tutaj', 'ai: napisz tutaj j', 'ai: napisz tutaj java', 'ai: proszę dodać', 'ai: wyjaśnij', 'ai: explain me',
    'ai: write', 'ai: add', 'ai: fix', 'ai: can you write', 'ai: would you please add here',
    'todo: dopisz mi', 'todo: could you fix', 'napisz tutaj', 'dodaj ten', 'write this',
  ]) {
    assert.equal(committedEditorRequest('', '// '+text, undefined, false), undefined, text);
    assert.equal(committedEditorRequest('', '# '+text, undefined, true), undefined, text);
  }
  for (const text of ['czy możesz napisać javadoc?', 'ai: tu napisz metodę pomocniczą', 'could you add unit tests?']) {
    const literal = 'String label = '+JSON.stringify(text)+';';
    assert.notEqual(committedEditorRequest('', literal, undefined, false)?.intent, 'EDIT', text);
    assert.equal(committedEditorRequest('', 'doWork(); // '+text, undefined, false, true)?.intent,
      text.startsWith('ai:') ? 'EDIT' : undefined, text);
  }
});

test('an explicit request for the complete solution in a new comment asks for a source edit', () => {
  for (const text of [
    'TODO: pokaz cale rozwiazanie zaimplementuu j tu',
    'Poddaję się. Proszę o pełne rozwiązanie.',
    'Rzucam biały ręcznik.',
    'Please show me the full solution.',
  ]) {
    const comment = '// ' + text;
    assert.equal(requestsFullSolution(text), true);
    assert.deepEqual(committedEditorRequest('', comment, undefined, false),
      {text, line: 1, intent: 'EDIT', fullSolution: true});
    assert.equal(committedEditorRequest(comment, comment + '\nint x = 2;', undefined, false), undefined);
    assert.notEqual(committedEditorRequest('', 'String example = ' + JSON.stringify(text) + ';', undefined, false)?.fullSolution, true);
  }
  for (const text of ['Nie pokazuj pełnego rozwiązania.', 'Podpowiedz mi, jak zacząć.', 'Poddaję się, ale proszę tylko o wskazówkę.',
    'Ktoś napisał „pokaż całe rozwiązanie”. Co to znaczy?']) {
    assert.equal(requestsFullSolution(text), false);
    assert.notEqual(committedEditorRequest('', '// ' + text, undefined, false)?.fullSolution, true);
  }
});

test('inline questions tolerate typos and file annotations request an actual edit', () => {
  const code = 'Thread worker = new Thread(() -> seen[0] = Thread.currentThread(), "course-worker");';
  for (const paste of [false, true]) {
    const next = code + ' // ja kto latwiej zapisac?';
    assert.equal(committedEditorRequest(code, next, undefined, false, paste)?.intent, 'HINT');
    assert.equal(committedEditorRequest(next, next + '\nworker.run();', undefined, false, paste), undefined);
    for (const text of ['dodaj do kazdej lini komentarz w pliku o co chozdi', 'Dodaj komentarz do każdej linii', 'Add comments to each line'])
      assert.equal(committedEditorRequest('', '//' + text, undefined, false, paste)?.intent, 'EDIT');
  }
});

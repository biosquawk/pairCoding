import assert from 'node:assert/strict';
import test from 'node:test';
import { EditHistory } from '../../src/server/EditHistory';
import { requestedHistoryAction } from '../../src/server/coach/historyIntent';
import type { Document } from '../../src/shared/protocol';

function fixture() {
  const history = new EditHistory();
  let document = { path: 'Sample.java', version: 1, content: '', readOnly: false } as Document;
  return {
    history,
    document: () => document,
    edit(content: string, time: number, group?: { kind: 'TYPING' | 'COACH'; interventionId?: string }) {
      const before = document;
      document = { ...before, version: before.version + 1, content };
      history.record(document, before.content, before.version, group, time);
    },
    apply(action: 'UNDO' | 'REDO') {
      history.execute(document, action, content => document = { ...document, version: document.version + 1, content });
      return document.content;
    },
  };
}

test('typing groups by contiguous edit, word break, newline and pause', () => {
  const f = fixture();
  const typing = { kind: 'TYPING' } as const;
  for (const [i, text] of ['a', 'ab', 'ab ', 'ab c', 'ab cd', 'ab cd\n', 'ab cd\ne', 'ab cd\nef'].entries()) {
    f.edit(text, i * 150 + (i === 7 ? 900 : 0), typing);
  }
  assert.equal(f.history.status(f.document()).undo, 5);
  assert.equal(f.apply('UNDO'), 'ab cd\ne');
  assert.equal(f.apply('UNDO'), 'ab cd\n');
  assert.equal(f.apply('UNDO'), 'ab cd');
  assert.equal(f.apply('UNDO'), 'ab');
  assert.equal(f.apply('UNDO'), '');
  assert.equal(f.apply('REDO'), 'ab');
  f.edit('abX', 3000, typing);
  assert.equal(f.history.status(f.document()).redo, 0);
  assert.equal(f.apply('UNDO'), 'ab');
});

test('a coach intervention has one command, history reads are side-effect-free, and failed writes retain undo', () => {
  const f = fixture();
  const intervention = { kind: 'COACH', interventionId: 'one' } as const;
  f.edit('class C {\n}', 0, intervention);
  f.edit('class C {\n  int x;\n}', 1000, intervention);
  const current = f.document();
  assert.equal(f.history.read(current, 'UNDO', 1), '');
  assert.equal(f.document(), current);
  assert.throws(() => f.history.execute(current, 'UNDO', () => { throw Error('disk conflict'); }), /disk conflict/);
  assert.equal(f.history.status(current).undo, 1);
  assert.equal(f.apply('UNDO'), '');
  assert.equal(f.apply('REDO'), current.content);
});

test('history retains the last 20 commands per file and rejects an out-of-band version', () => {
  const f = fixture();
  for (let i = 1; i <= 23; i++) f.edit(String(i), i * 1000);
  assert.equal(f.history.status(f.document()).undo, 20);
  const latest = f.document();
  assert.equal(f.history.status({ ...latest, path: 'Other.java' }).undo, 0);
  for (let i = 22; i >= 3; i--) assert.equal(f.apply('UNDO'), String(i));
  assert.equal(f.history.status(f.document()).redo, 20);
  assert.throws(() => f.apply('UNDO'), /no longer available/);
  assert.equal(f.history.status({ ...f.document(), version: f.document().version + 1 }).redo, 0);
});

test('coach history writes require a current direct command', () => {
  assert.equal(requestedHistoryAction('Czy możesz przywrócić poprzednią wersję klasy?'), 'UNDO');
  assert.equal(requestedHistoryAction('Przywróć ostatnią cofniętą zmianę.'), 'REDO');
  assert.equal(requestedHistoryAction('/undo'), 'UNDO');
  for (const text of ['Pokaż poprzednią wersję.', 'Jak cofnąć ostatnią zmianę?', 'Cofnij zegar.',
    'Nie cofaj ostatniej edycji.', 'Cofnij ostatnią zmianę, ale tylko pokaż diff.', '`undo`']) {
    assert.equal(requestedHistoryAction(text), undefined, text);
  }
});

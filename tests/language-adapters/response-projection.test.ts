/** Offline format compatibility only. No language process, workspace or editor binding. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { projectCompletion } from '../../src/server/language/CompletionProjection';
import { normalizePylspCompletion } from '../../src/server/language/PylspCompletionProjection';
import { projectDiagnostics } from '../../src/server/language/DiagnosticProjection';
import { LANGUAGE_LIMITS } from '../../src/shared/language-v2';
import { diagnostics, stamp } from '../runtime-contract/fixtures';

const codec = {
  normalizeContent: (text: string) => text.replaceAll('\r\n', '\n'),
  contentSha256: (text: string) => createHash('sha256').update(text).digest('hex'),
  toWorkspaceUri: (path: string) => 'file:///workspace/' + encodeURI(path),
};
function capture(content = '😀\r\nżó', line = 2, column = 3) {
  const source = {...stamp(), contentSha256: codec.contentSha256(content)};
  return {content, workspaceUri: codec.toWorkspaceUri(source.path),
    request: {requestId: 'completion', stamp: source, position: {line, column}, trigger: null}};
}
const range = { start: {line: 1, character: 0}, end: {line: 1, character: 2} };
const textEdit = { range, newText: 'żółć' };
const candidate = { label: 'żółć', textEdit };
const projected = (raw: unknown) => projectCompletion(raw, capture(), codec);

test('projection retains the captured file, UTF-16 coordinates and disjoint edits only', () => {
  const extra = {range: {start:{line:0,character:0},end:{line:0,character:2}},newText:'x'};
  const result = projected({isIncomplete:true,items:[{...candidate, detail:'name', additionalTextEdits:[extra],
    command:'never',data:123,documentation:'hidden'}]});
  assert.equal(result.isIncomplete, true);
  assert.deepEqual(result.items, [{id:'item:0',label:'żółć',detail:'name',
    primary: {path:stamp().path,range:{startLine:2,startColumn:1,endLine:2,endColumn:3},text:'żółć'},
    additionalTextEdits:[{path:stamp().path,range:{startLine:1,startColumn:1,endLine:1,endColumn:3},text:'x'}]}]);
  assert.throws(() => projectCompletion(null, {...capture(), workspaceUri:'file:///other'}, codec), /source/);
  assert.throws(() => projectCompletion(null, {...capture(), content:'changed'}, codec), /source/);
  assert.throws(() => projectCompletion(null, capture('😀',1,2), codec), /position/);
});

test('rejects implicit edits, invalid positions, overlapping edits and oversized responses', () => {
  const cyclic: unknown[] = []; cyclic.push(cyclic);
  for (const raw of [null,{},cyclic,Array(101).fill(candidate),{items:[candidate],isIncomplete:false,itemDefaults:{}},
    [{...candidate, documentation:'😀'.repeat(LANGUAGE_LIMITS.responseBytes / 4)}]]) {
    assert.deepEqual(projected(raw).items, []);
  }
  const patches = [{label:''},{label:'a'.repeat(257)},{insertTextFormat:2},{insertTextMode:2},{detail:true},
    {textEdit:{...textEdit,uri:'other'}},{textEdit:{...textEdit,range:{...range,start:{line:1,character:-1}}}},
    {textEdit:{...textEdit,range:{...range,end:{line:1,character:3}}}}, {additionalTextEdits:[textEdit]},
    {additionalTextEdits:[null]}, {additionalTextEdits:null}, {additionalTextEdits:Array(101).fill(textEdit)}];
  const result = projected([...patches.map(p=>({...candidate,...p})),candidate]);
  assert.equal(result.items.length,1);
  assert.equal(result.items[0].id,'item:'+patches.length);
});

test('identifier-only Python suggestions use the exact source prefix without consuming a suffix', () => {
  const raw={label:'żółć',insertText:'żółć'};
  const normalized=normalizePylspCompletion({isIncomplete:false,items:[raw,candidate]},capture(),codec);
  assert.deepEqual(projected(normalized).items.map(item=>item.primary.text),['żółć','żółć']);
  for (const patch of [{insertText:'żółć()'}, {insertText:'other'}, {insertTextFormat:2}, {insertTextMode:0},
    {additionalTextEdits:[textEdit]}, {textEdit:null}]) {
    assert.deepEqual(projected(normalizePylspCompletion([{...raw,...patch}],capture(),codec)).items,[]);
  }
  assert.deepEqual(normalizePylspCompletion([raw],capture('żółć',1,3),codec),[]);
  assert.deepEqual(normalizePylspCompletion([raw],capture('2',1,2),codec),[]);
  assert.equal(normalizePylspCompletion(Array(101).fill(raw),capture(),codec),null);
  assert.equal(normalizePylspCompletion(null,capture(),codec),null);
});

test('diagnostic ranges share the UTF-16 boundary and retain severity and codes without extra fields', () => {
  const {sourceStamp,provenance}=diagnostics();
  const data = (raw: unknown) => projectDiagnostics(raw,{sourceStamp,provenance},'😀\r\nżó');
  const entry = {range,severity:2,message:'check',code:0,command:'discard'};
  const list = data([entry,{...entry,severity:4,code:null}]);
  assert.deepEqual(list?.items.map(i=>[i.severity,i.code]),[['WARNING','0'],['HINT',null]]);
  assert.equal(list?.items[0].range.endColumn,3);
  assert.ok(list && !('command' in list.items[0]));
  for (const patch of [{message:''}, {code:false}, {code:''}, {code:1.5}, {severity:5}, {range:null},
    {range:{start:{line:0,character:1},end:{line:0,character:2}}}]) {
    assert.equal(data([entry,{...entry,...patch}]),null);
  }
  assert.equal(data({}),null);
  assert.equal(data([{...entry,message:'😀'.repeat(LANGUAGE_LIMITS.responseBytes / 4)}]),null);
  assert.deepEqual(data([])?.items,[]);
});

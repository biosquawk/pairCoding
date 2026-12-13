import test from 'node:test';
import assert from 'node:assert/strict';
import { createCurrentDocumentWordsProvider } from '../../src/services/editor-language/currentDocumentWords';
import { build } from 'esbuild';
import { registerHooks } from 'node:module';
import { createBuiltinLanguageRegistry as sourceRegistry } from '../../src/services/builtinLanguageRegistry';
// This Node unit controls only the browser-only lazy mode. Registry, mirror and
// provider logic stay real; ordering of that dependency has its own regression.
const output=await build({entryPoints:['src/services/builtinLanguageRegistry.ts'],bundle:true,write:false,
  platform:'node',format:'esm',plugins:[{name:'browser-mode-boundary',setup(b){
    b.onResolve({filter:/monaco-editor\/esm\/vs\/language\/typescript\/tsMode\.js$/},()=>({path:'mode',namespace:'unit-browser'}));
    b.onLoad({filter:/.*/,namespace:'unit-browser'},()=>({contents:'export {};',loader:'js'}));
  }}]});
const {createBuiltinLanguageRegistry,languageForPath}=await import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].text).toString('base64')) as typeof import('../../src/services/builtinLanguageRegistry');
import { stamp } from '../editor-language/fixtures';
import { contentSha256 } from '../../src/language/uriCodec';
const provider=createCurrentDocumentWordsProvider();
function model(content:string,language='java') {
  return {uri:{toString:()=> 'paircoach://p/a.java'},getVersionId:()=>1,isDisposed:()=>false,getLanguageId:()=>language,
    getValue:()=>content,getValueLength:()=>content.length,getOffsetAt:(p:any)=>p.column-1,
    getPositionAt:(offset:number)=>({lineNumber:1,column:offset+1})} as any;
}
function request(content:string,column=content.length+1){return {requestId:'word-request',stamp:{...stamp(),contentSha256:contentSha256(content)},position:{line:1,column},trigger:null};}
test('Java and Python prefix results read ONLY the current model bytes without ACK',async()=>{
  for(const language of ['java','python']) {
    const content='apple apply foreignWord app';
    const r=await provider(model(content,language),request(content),new AbortController().signal);
    assert.deepEqual(r.items.map(i=>i.label),['apple','apply']);
    assert.equal(r.items[0].primary.range.startColumn,content.length-2);
    assert.deepEqual(r.items[0].additionalTextEdits,[]);
    const edited='apricot foreignWord apr';
    assert.deepEqual((await provider(model(edited,language),request(edited),new AbortController().signal)).items.map(i=>i.label),['apricot']);
  }
});
test('CRLF offsets use the exact model prefix, not characters past the caret',async()=>{
  const content='apple apply applet\r\napplOther';
  const m=model(content);
  m.getOffsetAt=()=>content.indexOf('applOther')+4;
  const input={...request(content),position:{line:2,column:5}};
  const {items}=await provider(m,input,new AbortController().signal);
  assert.deepEqual(items.map(i=>i.label),['applOther','apple','applet','apply']);
  for(const item of items) assert.deepEqual(item.primary.range,{startLine:2,startColumn:1,endLine:2,endColumn:5});
});

test('bounded prefix matching skips a long identifier and never suggests a member after a dot',async()=>{
  const long='z'.repeat(4000);
  for(const content of [long+' ',long+'.app',long]){
    const text='apple apply '+content;
    assert.deepEqual((await provider(model(text),request(text),new AbortController().signal)).items,[]);
  }
});

test('empty prefix, dot member, stale hash/version and abort give no invented semantic suggestions',async()=>{
  for(const content of ['apple apply ','apple obj.ap'])assert.equal((await provider(model(content),request(content),new AbortController().signal)).items.length,0);
  const content='apple app',m=model(content),abort=new AbortController();abort.abort();
  assert.equal((await provider(m,request(content),abort.signal)).items.length,0);
  assert.equal((await provider(m,request('other'),new AbortController().signal)).items.length,0);
  m.getVersionId=()=>2;assert.equal((await provider(m,request(content),new AbortController().signal)).items.length,0);
});
test('registry routes Java/Python to current model, not TS worker or allDocuments; honest diagnostics N/A',async()=>{
  const mode={modeConfiguration:{diagnostics:true},setModeConfiguration(c:any){this.modeConfiguration=c;}};
  const monaco:any={typescript:{typescriptDefaults:{...mode},javascriptDefaults:{...mode},getJavaScriptWorker:()=>{throw Error('no JS worker for Java');},getTypeScriptWorker:()=>{throw Error('no TS worker for Python');}}};
  const registry=createBuiltinLanguageRegistry(monaco);
  for(const language of ['java','python']){
    const content='apricot apr',m=model(content,language);assert.equal(await registry.ready!(m),true);
    assert.equal(registry.hasDiagnostics!(m),false);assert.equal(await registry.diagnostics!(m),null);
    assert.deepEqual((await registry(m,request(content),new AbortController().signal))?.items.map(i=>i.label),['apricot']);
  }
});
test('JS/TS readiness checks real public worker mirror, never calls diagnostics when merely checking completion readiness',async()=>{
  const mode={modeConfiguration:{diagnostics:true},setModeConfiguration(c:any){this.modeConfiguration=c;}};
  const content='const apple = 1; app';let diagnostics=0,mirror:string|undefined=content;
  const worker={getScriptText:async()=>mirror,getSyntacticDiagnostics:async()=>{diagnostics++;return [];},getSemanticDiagnostics:async()=>{diagnostics++;return [];},getCompletionsAtPosition:async()=>({entries:[{name:'apple'}]})};
  const monaco:any={typescript:{typescriptDefaults:{...mode},javascriptDefaults:{...mode},getJavaScriptWorker:async()=>async()=>worker,getTypeScriptWorker:async()=>async()=>worker}};
  const registry=createBuiltinLanguageRegistry(monaco);
  for(const language of ['javascript','typescript']){
    const m=model(content,language);assert.equal(await registry.ready!(m),true);assert.equal(diagnostics,0);
    mirror='stale buffer';assert.equal(await registry.ready!(m),false);mirror=content;
    assert.equal(registry.hasDiagnostics!(m),true);
    assert.equal((await registry.diagnostics!(m))?.length,0);
    diagnostics=0;
  }
});

test('unregistered extensions and language names cannot look up inherited providers',async()=>{
  const mode={modeConfiguration:{},setModeConfiguration(){}};
  const registry=createBuiltinLanguageRegistry({typescript:{typescriptDefaults:mode,javascriptDefaults:mode}} as any);
  for (const id of ['constructor','__proto__','toString','unknown']) {
    assert.equal(languageForPath('example.'+id),'plaintext');
    const m=model('text',id);
    assert.equal(registry.hasDiagnostics!(m),false);
    assert.equal(await registry.ready!(m),false);
    assert.equal(registry(m,request('text'),new AbortController().signal),null);
    assert.equal(await registry.diagnostics!(m),null);
  }
  assert.equal(languageForPath('Test.JAVA'),'java');
});

test('local worker preserves nested messages and rejects impossible ranges without clamping',async()=>{
  const mode={modeConfiguration:{},setModeConfiguration(){}};
  const error={messageText:{messageText:'first',next:[{messageText:'detail'}]},start:1,length:3,category:1,code:101};
  const worker={
    getSyntacticDiagnostics:async()=>[error,...[[-1,1],[0,-1],[0,6],[1.5,1],[1,undefined]].map(([start,length])=>({...error,start,length}))],
    getSemanticDiagnostics:async()=>[0,2].map(category=>({...error,start:4,length:0,messageText:'extra',category})),
  };
  const registry=createBuiltinLanguageRegistry({typescript:{typescriptDefaults:mode,javascriptDefaults:mode,
    getTypeScriptWorker:async()=>async()=>worker},MarkerSeverity:{Error:8,Warning:4,Info:2}} as any);
  const items=await registry.diagnostics!(model('text','typescript'));
  assert.deepEqual(items?.map(item=>[item.startColumn,item.endColumn,item.message,item.severity,item.code]),
    [[2,5,'first\ndetail',8,'101'],[5,5,'extra',4,'101'],[5,5,'extra',2,'101']]);
});

test('a malformed local diagnostic does not hide a valid explanation later in the same response',async t=>{
  const hook=registerHooks({resolve(specifier,context,next){
    if(specifier==='monaco-editor/esm/vs/language/typescript/tsMode.js')
      return {url:'data:text/javascript,export {};',shortCircuit:true};
    return next(specifier,context);
  }});
  t.after(()=>hook.deregister());
  const mode={modeConfiguration:{},setModeConfiguration(){}};
  const item={start:0,length:1,messageText:'unknown name',category:1,code:101};
  const worker={
    getSyntacticDiagnostics:async()=>[null,{...item,messageText:{next:1}},{...item,messageText:null},{...item,code:[101]},...Array(500).fill({...item,start:-1})],
    getSemanticDiagnostics:async()=>[item,{...item,messageText:{messageText:'extra',next:[null,{messageText:'nested'}]}}],
  };
  const registry=sourceRegistry({typescript:{typescriptDefaults:mode,javascriptDefaults:mode,
    getTypeScriptWorker:async()=>async()=>worker},MarkerSeverity:{Error:8,Warning:4,Info:2}} as any);
  const items=await registry.diagnostics!(model('x','typescript'));
  assert.deepEqual(items?.map(x=>[x.message,x.code]),[['unknown name','101'],['extra\nnested','101']]);
});

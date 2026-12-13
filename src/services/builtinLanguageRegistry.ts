import type * as M from 'monaco-editor';
import { normalizeContent } from '../language/uriCodec';
import { createBuiltinCompletionProvider } from './editor-language/builtin';
import { createCurrentDocumentWordsProvider } from './editor-language/currentDocumentWords';
import type { LocalBuiltinProvider } from './monacoLspBridge';
// Monaco's onLanguage setup and public getters import the same lazy mode independently.
// Await that module first, so its already-requested model-language setup settles before
// any getter. Share the barrier across completion/readiness/diagnostics, not worker proxies.
const modeReady:Partial<Record<'javascript'|'typescript',Promise<unknown>>>={};
const initializeTypeScriptMode=(language:'javascript'|'typescript')=>modeReady[language]??=import('monaco-editor/esm/vs/language/typescript/tsMode.js');
function diagnosticOffset(value: number | undefined): value is number {
  return Number.isSafeInteger(value) && value! >= 0;
}

function diagnosticMessage(value: M.typescript.Diagnostic['messageText']): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value?.messageText !== 'string') return;
  const details = Array.isArray(value.next) ? value.next.map(diagnosticMessage).filter(Boolean) : [];
  return [value.messageText,...details].join('\n');
}

function diagnosticSeverity({Error, Warning, Info}: typeof M.MarkerSeverity, category: number) {
  return category === 1 ? Error : category === 0 ? Warning : Info;
}

function diagnosticMarker(model: M.editor.ITextModel, monaco: typeof M, diagnostic: M.typescript.Diagnostic): M.editor.IMarkerData[] {
  if (!diagnostic || !Number.isSafeInteger(diagnostic.code)) return [];
  const {start, length, category, code, messageText} = diagnostic;
  if (!diagnosticOffset(start) || !diagnosticOffset(length) || start + length > model.getValueLength()) return [];
  const message = diagnosticMessage(messageText);
  if (!message) return [];
  const from = model.getPositionAt(start), to = model.getPositionAt(start + length);
  const severity = diagnosticSeverity(monaco.MarkerSeverity,category);
  return [{
    startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column,
    message, severity, code: String(code),
  }];
}

/** Public local workers and current-model words only. Never register a native completion provider. */
export function createBuiltinLanguageRegistry(monaco:typeof M):LocalBuiltinProvider {
  // Only this adapter owns TS/JS markers; native diagnostics would ignore configuration flags.
  for(const mode of [monaco.typescript.typescriptDefaults,monaco.typescript.javascriptDefaults])
    mode.setModeConfiguration({...mode.modeConfiguration,diagnostics:false});
  const workerFor=(language:'javascript'|'typescript')=>async(model:M.editor.ITextModel)=>{
    await initializeTypeScriptMode(language);
    // A retired/switching model must not start or synchronize a worker after lazy loading.
    if(model.isDisposed()||model.getLanguageId()!==language)throw new Error('Retired local language model');
    const getter=language==='javascript'?monaco.typescript.getJavaScriptWorker:monaco.typescript.getTypeScriptWorker;
    return (await getter())(model.uri);
  };
  const workers = new Map([['javascript',workerFor('javascript')],['typescript',workerFor('typescript')]]);
  const words=createCurrentDocumentWordsProvider();
  const providers = new Map<string, ReturnType<typeof createBuiltinCompletionProvider>>([
    ['java', words], ['python', words],
  ]);
  for (const [language, factory] of workers) providers.set(language,createBuiltinCompletionProvider(factory));
  return Object.assign(((model,request,signal)=>providers.get(model.getLanguageId())?.(model,request,signal)??null) as LocalBuiltinProvider,{
    ready:async(model:M.editor.ITextModel)=>{
      const worker=workers.get(model.getLanguageId());
      if(worker) {
        const proxy=await worker(model),text=await proxy.getScriptText(model.uri.toString());
        return typeof text==='string'&&normalizeContent(text)===normalizeContent(model.getValue());
      }
      return !!providers.get(model.getLanguageId());
    },
    hasDiagnostics:(model:M.editor.ITextModel)=>!!workers.get(model.getLanguageId()),
    diagnostics:async(model:M.editor.ITextModel)=>{
      const worker=workers.get(model.getLanguageId());if(!worker)return null;
      const proxy=await worker(model),uri=model.uri.toString();
      const diagnostics=[...await proxy.getSyntacticDiagnostics(uri),...await proxy.getSemanticDiagnostics(uri)];
      const markers:M.editor.IMarkerData[]=[];
      for (const diagnostic of diagnostics) {
        markers.push(...diagnosticMarker(model,monaco,diagnostic));
        if (markers.length === 500) break;
      }
      return markers;
    },
  });
}
/** Syntax language is data, separate from approved completion provider. */
export function languageForPath(path:string):string {
  const languages:Record<string,string>={java:'java',py:'python',js:'javascript',mjs:'javascript',cjs:'javascript',ts:'typescript',tsx:'typescript',md:'markdown',markdown:'markdown',json:'json',html:'html',css:'css'};
  const extension = path.split('.').at(-1)?.toLowerCase() ?? '';
  return Object.hasOwn(languages,extension) ? languages[extension] : 'plaintext';
}

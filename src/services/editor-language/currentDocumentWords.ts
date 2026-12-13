import type * as M from 'monaco-editor';
import type { CompleteRequest, CompleteResult, CompletionItem } from '../../shared/language-v2';
import { createCompletionEditValidator } from '../../shared/validation-v2';
import { contentSha256, normalizeContent } from '../../language/uriCodec';

const maxWordLength = 256;

function wordPrefix(raw: string, offset: number): string {
  // Monaco offsets include the model's CRLF bytes. Look back only far
  // enough for a possible completion and its preceding member separator.
  const before = raw.slice(Math.max(0, offset - maxWordLength - 1), offset);
  const prefix = before.match(/[\p{L}\p{N}_$]+$/u)?.[0] ?? '';
  if (prefix.length >= maxWordLength || before.at(-prefix.length - 1) === '.') return '';
  return prefix;
}

function matchingWords(content: string, prefix: string): string[] {
  const words = new Set<string>();
  for (const match of content.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) {
    const word = match[0];
    if (word.length <= maxWordLength && word !== prefix && word.startsWith(prefix)) words.add(word);
    if (words.size >= 100) break;
  }
  return [...words].sort();
}

/** Java/Python deliberately have no parser, index, filesystem, other-model or AI input. */
export function createCurrentDocumentWordsProvider() {
  return async(model:M.editor.ITextModel,request:CompleteRequest,signal:AbortSignal):Promise<CompleteResult>=>{
    const result:CompleteResult={requestId:request.requestId,stamp:request.stamp,items:[],isIncomplete:false};
    if(signal.aborted||model.isDisposed()||model.getVersionId()!==request.stamp.localModelVersion)return result;
    const raw=model.getValue();
    const offset=model.getOffsetAt({lineNumber:request.position.line,column:request.position.column});
    const prefix=wordPrefix(raw,offset);
    if(!prefix)return result;
    const content=normalizeContent(raw);
    if(contentSha256(content)!==request.stamp.contentSha256)return result;
    const valid=createCompletionEditValidator(request.stamp,content);
    for(const word of matchingWords(content,prefix)){
      const item:CompletionItem={id:`word-${result.items.length}`,label:word,detail:'Słowo z bieżącego dokumentu',
        primary:{path:request.stamp.path,range:{startLine:request.position.line,startColumn:request.position.column-prefix.length,endLine:request.position.line,endColumn:request.position.column},text:word},additionalTextEdits:[]};
      if(valid(item))result.items.push(item);
    }
    return result;
  };
}

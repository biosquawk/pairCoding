import type { AnalysisSource, CompletionItem, Diagnostic, DiagnosticsResult } from '../../shared/language-v2';
import { LANGUAGE_LIMITS } from '../../shared/language-v2';
import { createCompletionEditValidator, validateDiagnosticsResult } from '../../shared/validation-v2';
import { fitsLanguageResponse, projectRange } from './CompletionProjection';
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function diagnosticCode(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return undefined;
  const code = String(value);
  return code.length > 0 && code.length <= 128 ? code : undefined;
}

function projectDiagnostic(value: unknown, path: string, validEdit: (item: CompletionItem) => boolean): Diagnostic | null {
  if (!record(value) || typeof value.message !== 'string' || value.message.length < 1 || value.message.length > 4096 ||
    ![1, 2, 3, 4].includes(value.severity as number)) return null;
  const range = projectRange(value.range);
  const code = diagnosticCode(value.code);
  if (!range || code === undefined) return null;
  // Reuse the editor's UTF-16 boundary check without applying the edit.
  const probe: CompletionItem = { id: 'range', label: 'range', detail: null,
    primary: { path, range, text: '' }, additionalTextEdits: [] };
  if (!validEdit(probe)) return null;
  const severity = (['ERROR', 'WARNING', 'INFO', 'HINT'] as const)[(value.severity as number) - 1];
  return { range, severity, message: value.message, code };
}
/** Only called for exact sent immutable launch source. Raw severity is preserved, NEVER promoted. */
export function projectDiagnostics(raw: unknown, source: Readonly<AnalysisSource>, content: string): DiagnosticsResult | null {
  if (!Array.isArray(raw) || !fitsLanguageResponse(raw)) return null;
  const result: DiagnosticsResult = { ...structuredClone(source), presentationStamp: structuredClone(source.sourceStamp), association: null,
    items: [], truncated: raw.length > LANGUAGE_LIMITS.diagnostics };
  const validEdit = createCompletionEditValidator(source.sourceStamp, content);
  for (const v of raw.slice(0, LANGUAGE_LIMITS.diagnostics)) {
    const diagnostic = projectDiagnostic(v, source.sourceStamp.path, validEdit);
    if (!diagnostic) return null;
    result.items.push(diagnostic);
    const valid: boolean = validateDiagnosticsResult(result);
    if (!valid) { result.items.pop(); result.truncated = true; break; }
  }
  return validateDiagnosticsResult(result) ? result : null;
}

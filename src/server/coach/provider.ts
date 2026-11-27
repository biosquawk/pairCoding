import type { CoachContext } from './context';
import { CodexCoachProvider, type NativeCoachSessions } from './CodexProvider';
import { COACH_CHAT_SCHEMA, COACH_DECISION_SCHEMA, COACH_EDITOR_EDIT_SCHEMA, COACH_REPLY_SCHEMA } from './schema';
import { COACH_SYSTEM_PROMPT, COACH_CONVERSATION_RULES, coachLocaleInstruction, DURABLE_COACH_RULES, editorRequestRules, SPRINT_COACH_RULES } from './prompt';

export interface CoachProvider {
  readonly name: string;
  readonly mode?: 'GEMINI' | 'CODEX' | 'LOCAL_FALLBACK' | 'INJECTED';
  locallyAvailable?(): boolean;
  decide(context: Readonly<CoachContext>, signal: AbortSignal): Promise<unknown>;
}

/** Deliberately silent; never presented as a successful real AI response. */
export class LocalFallbackProvider implements CoachProvider {
  readonly name = 'LOCAL_FALLBACK_NO_GEMINI_KEY';
  readonly mode = 'LOCAL_FALLBACK' as const;
  async decide(): Promise<unknown> {
    return { kind: 'SILENT', reason: 'Gemini API key missing; local fallback does not analyze code.' };
  }
}

export class GeminiCoachProvider implements CoachProvider {
  readonly name = 'GEMINI';
  readonly mode = 'GEMINI' as const;
  constructor(private readonly apiKey: string, private readonly model = process.env.GEMINI_MODEL || 'gemini-2.5-flash') {}
  async decide(context: Readonly<CoachContext>, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    // Loaded only on the server and only when a configured, consented request occurs.
    const { GoogleGenAI } = await import('@google/genai');
    signal.throwIfAborted();
    const ai = new GoogleGenAI({ apiKey: this.apiKey });
    const editor = context.editorRequest?.intent;
    const response = await ai.models.generateContent({
      model: this.model,
      contents: JSON.stringify(context),
      config: {
        systemInstruction: COACH_SYSTEM_PROMPT + COACH_CONVERSATION_RULES + coachLocaleInstruction(context.locale) + (editor ? editorRequestRules(editor) : DURABLE_COACH_RULES) + (context.sprint ? SPRINT_COACH_RULES : ''),
        responseMimeType: 'application/json',
        responseJsonSchema: editor === 'EDIT' ? COACH_EDITOR_EDIT_SCHEMA : editor ? COACH_REPLY_SCHEMA :
          context.trigger?.reason === 'CHAT' ? COACH_CHAT_SCHEMA : COACH_DECISION_SCHEMA,
        abortSignal: signal,
      },
    });
    signal.throwIfAborted();
    if (!response.text) throw new Error('COACH_EMPTY_RESPONSE');
    return response.text;
  }
}

export function defaultCoachProvider(nativeSessions?:NativeCoachSessions): CoachProvider {
  const selected=process.env.PAIRCOACH_COACH_PROVIDER?.trim().toLowerCase();
  if (selected === 'codex') {
    try { return new CodexCoachProvider(undefined, undefined, undefined, undefined, nativeSessions); }
    catch { return unavailableProvider('CODEX'); } // Never substitute a different provider.
  }
  if (selected && selected !== 'gemini') return unavailableProvider();
  return process.env.GEMINI_API_KEY ? new GeminiCoachProvider(process.env.GEMINI_API_KEY) : new LocalFallbackProvider();
}

function unavailableProvider(mode?: 'CODEX'): CoachProvider {
  return { name: 'UNAVAILABLE', mode, locallyAvailable: () => false,
    async decide() { throw new Error('COACH_PROVIDER_UNAVAILABLE'); } };
}

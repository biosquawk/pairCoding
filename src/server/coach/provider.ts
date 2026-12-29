import { currentCoachInvocation } from './CoachTelemetry';
import { readFileSync } from 'node:fs';
import { serializeCoachContext, type CoachContext } from './context';
import { coachTokenReason, geminiTokenUsage, type ModelBudget } from './ModelBudget';
import { CodexCoachProvider, type NativeCoachSessions } from './CodexProvider';
import { DEFAULT_CONFIG_PATH } from './codexConfig';
import { coachResponseSchema } from './schema';
import { APPLICATION_TURN_POLICY, COACH_SYSTEM_PROMPT, COACH_CONVERSATION_RULES, DURABLE_COACH_RULES, coachLocaleInstruction, coachTurnRules, SPRINT_COACH_RULES } from './prompt';

export interface CoachProvider {
  readonly name: string;
  readonly mode?: 'GEMINI' | 'CODEX' | 'LOCAL_FALLBACK' | 'INJECTED';
  readonly defaultModelTier?: import('../../shared/coachModel').CoachModelTier;
  locallyAvailable?(): boolean;
  resetExerciseThread?(): void;
  decide(context: Readonly<CoachContext>, signal: AbortSignal): Promise<unknown>;
  generateReport?(facts: unknown, systemPrompt: string, signal: AbortSignal, locale?: 'pl' | 'en'): Promise<string>;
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
  constructor(private readonly apiKey: string, private readonly model = process.env.GEMINI_MODEL || 'gemini-2.5-flash', private readonly budget?: ModelBudget) {}
  async decide(context: Readonly<CoachContext>, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    // Loaded only on the server and only when a configured, consented request occurs.
    const { GoogleGenAI } = await import('@google/genai');
    signal.throwIfAborted();
    const ai = new GoogleGenAI({ apiKey: this.apiKey });
    const contents = serializeCoachContext(context, DURABLE_COACH_RULES + coachTurnRules(context) + (context.sprint ? SPRINT_COACH_RULES : ''));
    const systemInstruction = COACH_SYSTEM_PROMPT + COACH_CONVERSATION_RULES + APPLICATION_TURN_POLICY + coachLocaleInstruction(context.locale);
    const responseJsonSchema = coachResponseSchema(context);
    const observation = currentCoachInvocation();
    observation?.provider({model:this.model, billingMode:'payg_api'});
    observation?.request(contents,systemInstruction,JSON.stringify(responseJsonSchema));
    const started = performance.now();
    const recordUsage = this.budget?.start({ provider: 'GEMINI', model: this.model, reason: coachTokenReason(context) });
    recordUsage?.markStarted();
    const response = await ai.models.generateContent({
      model: this.model,
      contents,
      config: {
        systemInstruction,
        responseMimeType: 'application/json',
        responseJsonSchema,
        abortSignal: signal,
      },
    }).catch(error => {
      recordUsage?.abort();
      throw error;
    }).finally(() => observation?.provider({providerMs:performance.now()-started}));
    observation?.provider({observedModel:response.modelVersion,requestId:response.responseId});
    recordUsage?.complete(geminiTokenUsage(response.usageMetadata));
    signal.throwIfAborted();
    if (!response.text) throw new Error('COACH_EMPTY_RESPONSE');
    return response.text;
  }
}

export function selectedCoachProvider(env: NodeJS.ProcessEnv = process.env): 'codex' | 'gemini' | 'off' | 'invalid' {
  const selected=env.PAIRCOACH_COACH_PROVIDER?.trim().toLowerCase();
  if (selected) return selected === 'codex' || selected === 'gemini' || selected === 'off' ? selected : 'invalid';
  try {
    const config: unknown = JSON.parse(readFileSync(env.PAIRCOACH_CONFIG || DEFAULT_CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''));
    if (config && typeof config === 'object' && Object.hasOwn(config, 'codex')) return 'codex';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'invalid';
  }
  return env.GEMINI_API_KEY ? 'gemini' : 'off';
}

export function defaultCoachProvider(nativeSessions?:NativeCoachSessions, budget?: ModelBudget): CoachProvider {
  const selected=selectedCoachProvider();
  if (selected === 'codex') {
    try { return new CodexCoachProvider(undefined, undefined, undefined, undefined, nativeSessions, budget); }
    catch { return unavailableProvider('CODEX'); } // Never substitute a different provider.
  }
  if (selected === 'invalid') return unavailableProvider();
  return selected === 'gemini' && process.env.GEMINI_API_KEY ?
    new GeminiCoachProvider(process.env.GEMINI_API_KEY, undefined, budget) : new LocalFallbackProvider();
}

function unavailableProvider(mode?: 'CODEX'): CoachProvider {
  return { name: 'UNAVAILABLE', mode, locallyAvailable: () => false,
    async decide() { throw new Error('COACH_PROVIDER_UNAVAILABLE'); } };
}

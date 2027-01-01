import { ClaudeCoachProvider } from './ClaudeProvider';
import { currentCoachInvocation, observedProvider } from './CoachTelemetry';
import { serializeCoachContext, type CoachContext } from './context';
import { coachTokenReason, geminiTokenUsage, type ModelBudget } from './ModelBudget';
import { CodexCoachProvider, type NativeCoachSessions } from './CodexProvider';
import { DEFAULT_CONFIG_PATH, llmSettings, providerName, readCoachConfig } from './llmConfig';
import { OpenAiUrlCoachProvider, httpCoachConfig } from './OpenAiUrlCoachProvider';
import { Fault } from './transport';
import type { CoachModelTier } from '../../shared/coachModel';
import { coachResponseSchema } from './schema';
import { APPLICATION_TURN_POLICY, COACH_SYSTEM_PROMPT, COACH_CONVERSATION_RULES, DURABLE_COACH_RULES, coachLocaleInstruction, coachTurnRules, SPRINT_COACH_RULES } from './prompt';

export interface CoachProvider {
  readonly name: string;
  readonly mode?: 'GEMINI' | 'CODEX' | 'CLAUDE' | 'OPENAI_URL' | 'LOCAL_FALLBACK' | 'INJECTED';
  readonly defaultModelTier?: CoachModelTier;
  readonly explicitOnly?: boolean;
  locallyAvailable?(): boolean;
  prepare?(signal: AbortSignal): Promise<void>;
  resetExerciseThread?(): void;
  decide(context: Readonly<CoachContext>, signal: AbortSignal): Promise<unknown>;
  generateReport?(facts: unknown, systemPrompt: string, signal: AbortSignal, locale?: 'pl' | 'en',
    reason?: 'REPORT' | 'REPORT_RETRY', measurementId?: string, tier?: CoachModelTier): Promise<string>;
}

/** Deliberately silent; never presented as a successful real AI response. */
export class LocalFallbackProvider implements CoachProvider {
  readonly name = 'LOCAL_FALLBACK_NO_GEMINI_KEY';
  readonly mode = 'LOCAL_FALLBACK' as const;
  readonly explicitOnly = false;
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

  async generateReport(facts: unknown, systemPrompt: string, signal: AbortSignal, locale: 'pl' | 'en' = 'pl',
    reason: 'REPORT' | 'REPORT_RETRY' = 'REPORT', measurementId?: string): Promise<string> {
    signal.throwIfAborted();
    const {GoogleGenAI}=await import('@google/genai');
    signal.throwIfAborted();
    const ai=new GoogleGenAI({apiKey:this.apiKey});
    const model=this.model;
    const systemInstruction = systemPrompt+coachLocaleInstruction(locale);
    const contents = JSON.stringify(facts);
    const observation = currentCoachInvocation();
    observation?.provider({model,billingMode:'payg_api'});
    observation?.request(contents,systemInstruction);
    const started = performance.now();
    const recordUsage = this.budget?.start({ provider:'GEMINI', model, reason }, measurementId);
    recordUsage?.markStarted();
    const response = await ai.models.generateContent({model,contents,
      config:{systemInstruction,abortSignal:signal}}).catch(error => {
      recordUsage?.abort();
      throw error;
    }).finally(() => observation?.provider({providerMs:performance.now()-started}));
    observation?.provider({observedModel:response.modelVersion,requestId:response.responseId});
    recordUsage?.complete(geminiTokenUsage(response.usageMetadata));
    signal.throwIfAborted();
    if(!response.text) throw new Error('REPORT_EMPTY_RESPONSE');
    return response.text;
  }
}

export function selectedCoachProvider(env: NodeJS.ProcessEnv = process.env): 'claude' | 'codex' | 'gemini' | 'openaiurl' | 'off' | 'invalid' {
  const selected=env.PAIRCOACH_COACH_PROVIDER?.trim().toLowerCase();
  if (selected) return providerName(selected) ?? 'invalid';
  try {
    const config = readCoachConfig(env.PAIRCOACH_CONFIG || DEFAULT_CONFIG_PATH);
    const selected = llmSettings(config)?.provider;
    if (selected) return selected;
    if (Object.hasOwn(config, 'codex')) return 'codex';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'invalid';
  }
  return env.GEMINI_API_KEY ? 'gemini' : 'off';
}

export function defaultCoachProvider(nativeSessions?:NativeCoachSessions, budget?: ModelBudget,
  selected = selectedCoachProvider()): CoachProvider {
  if (selected === 'codex') {
    try { return new CodexCoachProvider(undefined, undefined, undefined, undefined, nativeSessions, budget); }
    catch { return unavailableProvider('CODEX'); } // Never substitute a different provider.
  }
  if (selected === 'claude') {
    try { return new ClaudeCoachProvider(undefined, budget); }
    catch { return unavailableProvider('CLAUDE'); }
  }
  if (selected === 'openaiurl') {
    try { return new OpenAiUrlCoachProvider(httpCoachConfig(), budget); }
    catch { return unavailableProvider('OPENAI_URL'); }
  }
  if (selected === 'invalid') return unavailableProvider();
  return selected === 'gemini' && process.env.GEMINI_API_KEY ?
    new GeminiCoachProvider(process.env.GEMINI_API_KEY, undefined, budget) : new LocalFallbackProvider();
}

function unavailableProvider(mode?: 'CODEX' | 'CLAUDE' | 'OPENAI_URL'): CoachProvider {
  const fail = async () => {
    if (mode === 'OPENAI_URL') throw new Fault('CONFIG');
    throw new Error('COACH_PROVIDER_UNAVAILABLE');
  };
  return { name:'UNAVAILABLE', mode, locallyAvailable:() => false, decide:fail,
    ...(mode ? { generateReport:fail } : {}) };
}

export function providerEnabled(provider: CoachProvider): boolean {
  return provider.mode !== 'LOCAL_FALLBACK';
}

export function acceptsOnlyExplicitRequests(provider: CoachProvider): boolean {
  return provider.explicitOnly ?? (!!provider.mode && provider.mode !== 'INJECTED');
}

export function providerObservation(provider?: CoachProvider) {
  return observedProvider(provider?.mode);
}

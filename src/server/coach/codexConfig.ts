import { isLegacyCoachModelTier, type CoachModelTier } from '../../shared/coachModel';
import { asConfig, configuredProfile, DEFAULT_CONFIG_PATH, llmSettings, readCoachConfig, type LlmSettings } from './llmConfig';
export { DEFAULT_CONFIG_PATH } from './llmConfig';
import type { CoachContext } from './context';
import { isEffort, type Effort } from './transport';

export interface CodexConfig {
  readonly model: string;
  readonly reasoning_effort: Effort;
  readonly tier?: CoachModelTier;
  readonly models?: Readonly<Record<'luna' | 'terra' | 'sol', string>>;
  readonly modelOverridden?: true;
  readonly effortOverridden?: true;
  readonly llm?: LlmSettings;
}

export const isModelId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);

function modelDefaults(model: string) {
  const family = /^(.*)-(?:luna|terra|sol)$/.exec(model)?.[1] ?? 'gpt-6.1';
  return { luna: (family === 'gpt-6.1' ? 'gpt-6' : family) + '-luna',
    terra: family + '-terra', sol: family + '-sol' };
}

function readCodexFields(root: Record<string, unknown>, llm: LlmSettings | undefined) {
  const fields = asConfig(root.codex);
  if (!fields && !llm) throw Error('CODEX_CONFIG_INVALID');
  if (fields && Object.keys(fields).some(key => !['model', 'reasoning_effort', 'tier', 'models'].includes(key)))
    throw Error('CODEX_CONFIG_INVALID');
  return fields ?? {};
}

function readTierModels(value: unknown, model: string): CodexConfig['models'] {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('CODEX_CONFIG_MODELS_INVALID');
  const configured = value as Record<string, unknown>;
  if (Object.entries(configured).some(([key, id]) => !['luna', 'terra', 'sol'].includes(key) || !isModelId(id)))
    throw new Error('CODEX_CONFIG_MODELS_INVALID');
  return Object.freeze({ ...modelDefaults(model), ...configured }) as CodexConfig['models'];
}

export function loadCodexConfig(configPath = process.env.PAIRCOACH_CONFIG || DEFAULT_CONFIG_PATH,
  env: NodeJS.ProcessEnv = process.env): Readonly<CodexConfig> {
  const root = readCoachConfig(configPath);
  const llm = llmSettings(root);
  const defaults = llm && configuredProfile(llm);
  const fields = readCodexFields(root, llm);
  const modelOverride = env.PAIRCOACH_CODEX_MODEL;
  const effortOverride = env.PAIRCOACH_CODEX_REASONING_EFFORT;
  const model = modelOverride ?? defaults?.model ?? fields.model;
  const effort = effortOverride ?? defaults?.reasoningEffort ?? fields.reasoning_effort ?? (llm ? 'low' : undefined);
  if (!isModelId(model)) throw new Error('CODEX_CONFIG_MODEL_INVALID');
  if (!isEffort(effort)) throw new Error('CODEX_CONFIG_REASONING_INVALID');
  if (fields.tier !== undefined && !isLegacyCoachModelTier(fields.tier)) throw new Error('CODEX_CONFIG_TIER_INVALID');
  const tier = modelOverride === undefined ? (llm?.defaultProfile ?? fields.tier) : undefined;
  const models = readTierModels(fields.models, model);
  return Object.freeze({ model, reasoning_effort: effort, ...(tier && { tier }), ...(models && { models }),
    ...(modelOverride !== undefined && { modelOverridden: true as const }),
    ...(effortOverride !== undefined && { effortOverridden: true as const }), ...(llm && { llm }) });
}

function needsAdvancedReasoning(context: Readonly<CoachContext>): boolean {
  const { editorRequest, lastRun, messages, trigger } = context;
  const question = trigger?.reason === 'CHAT'
    ? messages.find(message => message.author === 'STUDENT' && message.messageId === trigger.messageId)
    : undefined;
  const turnText = editorRequest?.text ?? question?.text ?? '';
  const failed = !!lastRun && (lastRun.status !== 'SUCCEEDED' || lastRun.testOutcome === 'FAILED');
  const asksAboutRun = trigger?.reason === 'RUN' ||
    /\b(?:last (?:test )?run|failing tests?|failed tests?|ostatn\p{L}* (?:uruchomieni\p{L}*|test\p{L}*)|nieudan\p{L}* (?:uruchomieni\p{L}*|test\p{L}*))\b/iu.test(turnText);
  return failed && asksAboutRun || !!editorRequest?.fullSolution ||
    /\b(?:debug\w*|stack trace|segfault|diagnose|full solution|błąd|kompilacj\w*|następny krok)\b/iu.test(turnText);
}

export function routeCodex(configuration: Readonly<CodexConfig>, context?: Readonly<CoachContext>,
  override?: CoachModelTier): Readonly<CodexConfig> {
  const tier = override ?? context?.modelTier ?? configuration.tier;
  if (configuration.llm && (tier === undefined || tier === 'auto' || !isLegacyCoachModelTier(tier))) {
    const profile = configuredProfile(configuration.llm, tier);
    return { ...configuration,
      model: configuration.modelOverridden ? configuration.model : profile.model,
      reasoning_effort: configuration.effortOverridden ? configuration.reasoning_effort : profile.reasoningEffort ?? 'low',
    };
  }
  const advanced = !!context && needsAdvancedReasoning(context);
  const trivial = context?.editorRequest?.intent === 'COMMENT' && !advanced;
  const modelTier = tier === 'auto' ? trivial ? 'luna' : advanced ? 'sol' : 'terra' : tier;
  const reasoning_effort = configuration.effortOverridden ? configuration.reasoning_effort
    : !context || advanced ? 'medium' : trivial && modelTier === 'luna' ? 'none' : 'low';
  if (!isLegacyCoachModelTier(modelTier) || modelTier === 'auto' || configuration.modelOverridden) return { ...configuration, reasoning_effort };
  const model = configuration.models?.[modelTier] ??
    (tier === 'auto' && modelTier === 'terra' ? configuration.model : modelDefaults(configuration.model)[modelTier]);
  return { model, reasoning_effort };
}

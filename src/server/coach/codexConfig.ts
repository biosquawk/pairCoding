import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCoachModelTier, type CoachModelTier } from '../../shared/coachModel';
import type { CoachContext } from './context';

export interface CodexConfig {
  readonly model: string;
  readonly reasoning_effort: 'none' | 'low' | 'medium' | 'high' | 'xhigh';
  readonly tier?: CoachModelTier;
  readonly models?: Readonly<Record<'luna' | 'terra' | 'sol', string>>;
  readonly modelOverridden?: true;
  readonly effortOverridden?: true;
}

export const isModelId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);

function modelDefaults(model: string) {
  const family = /^(.*)-(?:luna|terra|sol)$/.exec(model)?.[1] ?? 'gpt-6.1';
  return { luna: (family === 'gpt-6.1' ? 'gpt-6' : family) + '-luna',
    terra: family + '-terra', sol: family + '-sol' };
}

// Resolve against the installed application, never the student's workspace or child cwd.
export const DEFAULT_CONFIG_PATH = fileURLToPath(new URL('../../../paircoach.config.json', import.meta.url));

function readCodexFields(configPath: string): Record<string, unknown> {
  if (!path.isAbsolute(configPath)) throw new Error('CODEX_CONFIG_ABSOLUTE_PATH_REQUIRED');
  let value: unknown;
  try { value = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('CODEX_CONFIG_UNREADABLE'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('CODEX_CONFIG_INVALID');
  const codex = (value as Record<string, unknown>).codex;
  if (!codex || typeof codex !== 'object' || Array.isArray(codex)) throw new Error('CODEX_CONFIG_INVALID');
  const fields = codex as Record<string, unknown>;
  if (Object.keys(fields).some(key => !['model', 'reasoning_effort', 'tier', 'models'].includes(key))) throw new Error('CODEX_CONFIG_INVALID');
  return fields;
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
  const fields = readCodexFields(configPath);
  const modelOverride = env.PAIRCOACH_CODEX_MODEL;
  const effortOverride = env.PAIRCOACH_CODEX_REASONING_EFFORT;
  const model = modelOverride ?? fields.model;
  const effort = effortOverride ?? fields.reasoning_effort;
  if (!isModelId(model)) throw new Error('CODEX_CONFIG_MODEL_INVALID');
  if (typeof effort !== 'string' || !['none', 'low', 'medium', 'high', 'xhigh'].includes(effort)) throw new Error('CODEX_CONFIG_REASONING_INVALID');
  if (fields.tier !== undefined && !isCoachModelTier(fields.tier)) throw new Error('CODEX_CONFIG_TIER_INVALID');
  const tier = modelOverride === undefined ? fields.tier : undefined;
  const models = readTierModels(fields.models, model);
  return Object.freeze({ model, reasoning_effort: effort as CodexConfig['reasoning_effort'], ...(tier && { tier }), ...(models && { models }),
    ...(modelOverride !== undefined && { modelOverridden: true as const }),
    ...(effortOverride !== undefined && { effortOverridden: true as const }) });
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
  const advanced = !!context && needsAdvancedReasoning(context);
  const trivial = context?.editorRequest?.intent === 'COMMENT' && !advanced;
  const modelTier = tier === 'auto' ? trivial ? 'luna' : advanced ? 'sol' : 'terra' : tier;
  const reasoning_effort = configuration.effortOverridden ? configuration.reasoning_effort
    : !context || advanced ? 'medium' : trivial && modelTier === 'luna' ? 'none' : 'low';
  if (modelTier === undefined || configuration.modelOverridden) return { ...configuration, reasoning_effort };
  const model = configuration.models?.[modelTier] ??
    (tier === 'auto' && modelTier === 'terra' ? configuration.model : modelDefaults(configuration.model)[modelTier]);
  return { model, reasoning_effort };
}

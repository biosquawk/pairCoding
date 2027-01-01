import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCoachModelTier, isLegacyCoachModelTier, type CoachModelOption } from '../../shared/coachModel';
import { isEffort, type Effort, type HttpProtocol } from './transport';

export const DEFAULT_CONFIG_PATH = fileURLToPath(new URL('../../../paircoach.config.json', import.meta.url));
export type ModelProfile = CoachModelOption & { model: string; reasoningEffort?: Effort };
export type ProviderName = 'claude' | 'codex' | 'openaiurl' | 'gemini' | 'off';
export type ModelCatalog = { defaultProfile: string; profiles: ReadonlyArray<ModelProfile> };
export const defaultClaudeModels: ModelCatalog = {
  defaultProfile:'sonnet-medium',
  profiles:[{id:'sonnet-medium', label:'Sonnet medium', model:'sonnet', reasoningEffort:'medium'}],
};
export type LlmSettings = ModelCatalog & {
  provider: ProviderName;
  claude?: ModelCatalog;
  http: { url?: string; apiKeyEnv?: string | null; protocol?: HttpProtocol; allowLoopbackHttp?: boolean; timeoutMs?: number };
};

export function asConfig(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function readCoachConfig(file = process.env.PAIRCOACH_CONFIG || DEFAULT_CONFIG_PATH) {
  if (!path.isAbsolute(file)) throw Error('CODEX_CONFIG_ABSOLUTE_PATH_REQUIRED');
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) {
    throw Object.assign(Error('CODEX_CONFIG_UNREADABLE'), {code:(error as NodeJS.ErrnoException).code});
  }
  const config = asConfig(value);
  if (!config) throw Error('CODEX_CONFIG_INVALID');
  return config;
}

export function providerName(value: unknown): ProviderName | undefined {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : undefined;
  return name === 'claude' || name === 'codex' || name === 'openaiurl' || name === 'gemini' || name === 'off' ? name : undefined;
}

export function isKeyVariable(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

function profile(value: unknown): ModelProfile {
  const entry = asConfig(value);
  if (!entry || !isCoachModelTier(entry.id) || isLegacyCoachModelTier(entry.id) ||
      typeof entry.label !== 'string' || !entry.label.trim() || entry.label.length > 100 || /[\x00-\x1f\x7f]/.test(entry.label) ||
      typeof entry.model !== 'string' || !entry.model || entry.model.length > 128 || /[^\x21-\x7e]/.test(entry.model) ||
      (entry.reasoningEffort !== undefined && !isEffort(entry.reasoningEffort))) throw Error('COACH_LLM_PROFILE_INVALID');
  const highlight = asConfig(entry.highlight);
  const line = (text: unknown): text is string => typeof text === 'string' && !!text.trim() &&
    text.length <= 120 && !/[\x00-\x1f\x7f]/.test(text);
  if (entry.highlight !== undefined && (!line(highlight?.pl) || !line(highlight?.en)))
    throw Error('COACH_LLM_PROFILE_INVALID');
  return { id: entry.id, label: entry.label, model: entry.model, reasoningEffort: entry.reasoningEffort,
    ...(highlight && {highlight:{pl:highlight.pl as string, en:highlight.en as string}}) };
}

function httpSettings(value: unknown): LlmSettings['http'] {
  if (value === undefined) return {};
  const http = asConfig(value);
  if (!http || (http.url !== undefined && typeof http.url !== 'string') ||
      (http.apiKeyEnv != null && !isKeyVariable(http.apiKeyEnv)) ||
      (http.protocol !== undefined && http.protocol !== 'responses' && http.protocol !== 'chat-completions') ||
      (http.allowLoopbackHttp !== undefined && typeof http.allowLoopbackHttp !== 'boolean') ||
      (http.timeoutMs !== undefined && (typeof http.timeoutMs !== 'number' || !Number.isInteger(http.timeoutMs) ||
        http.timeoutMs < 1 || http.timeoutMs > 120_000))) throw Error('COACH_LLM_HTTP_CONFIG_INVALID');
  return {url:http.url, apiKeyEnv:http.apiKeyEnv, protocol:http.protocol, allowLoopbackHttp:http.allowLoopbackHttp,
    timeoutMs:http.timeoutMs};
}

function modelCatalog(value: unknown): ModelCatalog {
  const config = asConfig(value);
  if (!config || !isCoachModelTier(config.defaultProfile) ||
      !Array.isArray(config.profiles) || !config.profiles.length || config.profiles.length > 32)
    throw Error('COACH_LLM_CONFIG_INVALID');
  const profiles = config.profiles.map(profile);
  if (new Set(profiles.map(p => p.id)).size !== profiles.length || !profiles.some(p => p.id === config.defaultProfile))
    throw Error('COACH_LLM_CONFIG_INVALID');
  return {defaultProfile:config.defaultProfile, profiles};
}

export function llmSettings(root = readCoachConfig()): LlmSettings | undefined {
  if (root.llm === undefined) return;
  const config = asConfig(root.llm);
  const provider = providerName(config?.provider);
  if (!config || !provider) throw Error('COACH_LLM_CONFIG_INVALID');
  const claude = config.claude === undefined ? undefined : modelCatalog(config.claude);
  if (claude?.profiles.some(p => p.reasoningEffort === 'none' || p.reasoningEffort === 'minimal'))
    throw Error('COACH_LLM_PROFILE_INVALID');
  return {...modelCatalog(config), provider, claude, http:httpSettings(config.http)};
}

export function configuredProfile(settings: ModelCatalog, id?: string): ModelProfile {
  return settings.profiles.find(p => p.id === id) ?? settings.profiles.find(p => p.id === settings.defaultProfile)!;
}

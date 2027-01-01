import { DEFAULT_CONFIG_PATH, isKeyVariable, llmSettings, readCoachConfig } from './llmConfig';

export function httpKeyVariable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  let name: unknown = env.PAIRCOACH_HTTP_API_KEY_ENV;
  if (name === undefined) {
    try { name = llmSettings(readCoachConfig(env.PAIRCOACH_CONFIG || DEFAULT_CONFIG_PATH))?.http.apiKeyEnv; } catch {}
  }
  if (name === undefined) return 'OPENAI_API_KEY';
  return isKeyVariable(name) ? name : undefined;
}

export function coachApiSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const custom = httpKeyVariable(env);
  return [env.OPENAI_API_KEY, env.GEMINI_API_KEY, env.ANTHROPIC_API_KEY, env.CLAUDE_CODE_OAUTH_TOKEN, custom ? env[custom] : undefined]
    .filter((value): value is string => !!value);
}

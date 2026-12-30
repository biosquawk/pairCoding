export function httpKeyVariable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const name = env.PAIRCOACH_HTTP_API_KEY_ENV ?? 'OPENAI_API_KEY';
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : undefined;
}

export function coachApiSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const custom = httpKeyVariable(env);
  return [env.OPENAI_API_KEY, env.GEMINI_API_KEY, custom ? env[custom] : undefined]
    .filter((value): value is string => !!value);
}

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
};
export type ResponseMetadata = { observedModel?: string; requestId?: string };
export type Turn = { instructions: string; input: string; schema: unknown };
export interface Receipt {
  start(): void;
  finish(usage?: Usage, meta?: ResponseMetadata): void;
}
export interface Transport {
  send(turn: Turn, signal: AbortSignal, receipt: Receipt): Promise<unknown>;
}

export type Failure = 'CONFIG' | 'AUTH' | 'LIMIT' | 'TIMEOUT' | 'NETWORK' | 'INVALID' | 'CANCELLED' | 'TOO_LARGE';
export class Fault extends Error {
  constructor(readonly code: Failure, readonly responseReceived?: boolean) {
    super('COACH_HTTP_' + code);
    this.name = 'Fault';
  }
}

const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export type Effort = typeof efforts[number];
export type ResponsesConfig = {url: string; key: string; model: string; timeoutMs?: number; effort?: Effort};
const inputLimit = 256 * 1024;
const outputLimit = 1024 * 1024;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown) => typeof value === 'string' ? value : undefined;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function usageOf(value: unknown): Usage | undefined {
  const usage = object(value);
  const inputTokens = count(usage?.input_tokens), outputTokens = count(usage?.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return;
  const cached = count(object(usage?.input_tokens_details)?.cached_tokens ?? usage?.cached_input_tokens);
  const reasoning = count(object(usage?.output_tokens_details)?.reasoning_tokens);
  const result: Usage = {inputTokens, outputTokens};
  if (cached !== undefined && cached <= inputTokens) result.cachedInputTokens = cached;
  if (reasoning !== undefined && reasoning <= outputTokens) result.reasoningTokens = reasoning;
  return result;
}

async function boundedBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) return Buffer.concat(chunks, size).toString('utf8');
      size += item.value.byteLength;
      if (size > outputLimit) {
        await reader.cancel().catch(() => undefined);
        throw new Fault('TOO_LARGE', true);
      }
      chunks.push(item.value);
    }
  } finally { reader.releaseLock(); }
}

function decode(source: string): unknown {
  try { return JSON.parse(source); }
  catch { throw new Fault('INVALID', true); }
}

function outputOf(data: Record<string, unknown> | undefined): unknown {
  if (data?.status !== 'completed' || !Array.isArray(data.output)) throw new Fault('INVALID', true);
  const messages = data.output.map(object).filter(item => item?.type !== 'reasoning');
  const message = messages[0];
  if (messages.length !== 1 || message?.type !== 'message' || message.role !== 'assistant' ||
      !Array.isArray(message.content)) throw new Fault('INVALID', true);
  const parts: string[] = [];
  for (const rawPart of message.content) {
    const part = object(rawPart);
    if (part?.type !== 'output_text' || typeof part.text !== 'string') throw new Fault('INVALID', true);
    parts.push(part.text);
  }
  const output = parts.join('');
  if (!output.trim()) throw new Fault('INVALID', true);
  return decode(output);
}

function endpointOf(config: ResponsesConfig, timeoutMs: number): string {
  let url: URL;
  try { url = new URL(config.url); }
  catch { throw new Fault('CONFIG'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password ||
      /[?#]/.test(config.url) || url.port === '0' || typeof config.key !== 'string' || !config.key || /[^\x21-\x7e]/.test(config.key) ||
      typeof config.model !== 'string' || !config.model.trim() || config.model.length > 128 ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000 ||
      (config.effort !== undefined && !efforts.includes(config.effort))) throw new Fault('CONFIG');
  return url.href;
}

function statusFault(status: number): Fault {
  if (status === 401 || status === 403) return new Fault('AUTH', false);
  if (status === 429) return new Fault('LIMIT', false);
  if (status === 400 || status === 422) return new Fault('INVALID', false);
  return new Fault('NETWORK', false);
}

export function responses(config: ResponsesConfig, request: typeof fetch = fetch): Transport {
  const timeoutMs = config.timeoutMs ?? 24_000;
  const url = endpointOf(config, timeoutMs);
  const { key, model, effort } = config;
  return {
    async send(turn, signal, receipt) {
      if (signal.aborted) throw new Fault('CANCELLED');
      const body = JSON.stringify({
        model, instructions: turn.instructions, input: turn.input, tools: [], store: false, stream: false,
        max_output_tokens: 4096, ...(effort === undefined ? {} : { reasoning: { effort } }),
        text: { format: { type: 'json_schema', name: 'answer', strict: true, schema: turn.schema } },
      });
      if (Buffer.byteLength(body) > inputLimit) throw new Fault('TOO_LARGE');
      const timeout = AbortSignal.timeout(timeoutMs);
      const scoped = AbortSignal.any([signal, timeout]);
      let finished = false;
      let meta: ResponseMetadata | undefined;
      const finish = (usage?: Usage, meta?: ResponseMetadata) => {
        finished = true;
        receipt.finish(usage, meta);
      };
      receipt.start();
      try {
        const result = await request(url, {
          method: 'POST', redirect: 'error', signal: scoped, body,
          headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        });
        if (result.status !== 200) {
          await result.body?.cancel().catch(() => undefined);
          throw statusFault(result.status);
        }
        meta = {requestId: result.headers.get('x-request-id') ?? undefined};
        const data = object(decode(await boundedBody(result)));
        meta.observedModel = text(data?.model);
        meta.requestId ??= text(data?.id);
        finish(usageOf(data?.usage), meta);
        return outputOf(data);
      } catch (error) {
        if (signal.aborted) throw new Fault('CANCELLED');
        if (timeout.aborted) throw new Fault('TIMEOUT');
        if (error instanceof Fault) throw error;
        throw new Fault('NETWORK');
      } finally { if (!finished) finish(undefined, meta); }
    },
  };
}

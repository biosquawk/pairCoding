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
export function isEffort(value: unknown): value is Effort {
  return efforts.some(effort => effort === value);
}
export type HttpProtocol = 'responses' | 'chat-completions';
export type HttpTransportConfig = {
  url: string; key: string; model: string; timeoutMs?: number; effort?: Effort;
  protocol?: HttpProtocol; allowLoopbackHttp?: boolean;
};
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

function chatUsage(value: unknown): Usage | undefined {
  const usage = object(value);
  return usageOf({
    input_tokens: usage?.prompt_tokens, output_tokens: usage?.completion_tokens,
    input_tokens_details: usage?.prompt_tokens_details, output_tokens_details: usage?.completion_tokens_details,
  });
}

function chatOutput(data: Record<string, unknown> | undefined): unknown {
  const choices = data?.choices;
  if (!Array.isArray(choices) || choices.length !== 1) throw new Fault('INVALID', true);
  const choice = object(choices[0]);
  const message = object(choice?.message);
  const content = text(message?.content);
  if (choice?.finish_reason !== 'stop' || message?.role !== 'assistant' || !content?.trim() ||
      message.refusal || (Array.isArray(message.tool_calls) ? message.tool_calls.length : message.tool_calls) || message.function_call) throw new Fault('INVALID', true);
  return decode(content);
}

function endpointOf(config: HttpTransportConfig, timeoutMs: number): string {
  let url: URL;
  try { url = new URL(config.url); }
  catch { throw new Fault('CONFIG'); }
  const local = config.allowLoopbackHttp === true && url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === '[::1]');
  if ((!local && url.protocol !== 'https:') || !url.hostname || url.username || url.password ||
      /[?#]/.test(config.url) || url.port === '0' || typeof config.key !== 'string' ||
      (!local && !config.key) || /[^\x21-\x7e]/.test(config.key) ||
      (config.protocol !== undefined && config.protocol !== 'responses' && config.protocol !== 'chat-completions') ||
      typeof config.model !== 'string' || !config.model.trim() || config.model.length > 128 ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000 ||
      (config.effort !== undefined && !isEffort(config.effort))) throw new Fault('CONFIG');
  return url.href;
}

function statusFault(status: number): Fault {
  if (status === 401 || status === 403) return new Fault('AUTH', false);
  if (status === 429) return new Fault('LIMIT', false);
  if (status === 400 || status === 422) return new Fault('INVALID', false);
  return new Fault('NETWORK', false);
}

export function responses(config: HttpTransportConfig, request?: typeof fetch): Transport {
  return httpTransport({ ...config, protocol:'responses' }, request);
}

export function httpTransport(config: HttpTransportConfig, request: typeof fetch = fetch): Transport {
  const timeoutMs = config.timeoutMs ?? 24_000;
  const url = endpointOf(config, timeoutMs);
  const { key, model, effort } = config;
  const chat = config.protocol === 'chat-completions';
  return {
    async send(turn, signal, receipt) {
      if (signal.aborted) throw new Fault('CANCELLED');
      const schema = { name:'answer', strict:true, schema:turn.schema };
      const body = JSON.stringify(chat ? {
        model, messages:[{role:'system', content:turn.instructions}, {role:'user', content:turn.input}],
        tools:[], store:false, stream:false, max_completion_tokens:4096,
        ...(effort === undefined ? {} : {reasoning_effort:effort}),
        response_format:{type:'json_schema', json_schema:schema},
      } : {
        model, instructions:turn.instructions, input:turn.input, tools:[], store:false, stream:false,
        max_output_tokens:4096, ...(effort === undefined ? {} : {reasoning:{effort}}),
        text:{format:{type:'json_schema', ...schema}},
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
          headers: { ...(key && {Authorization:'Bearer '+key}), 'Content-Type':'application/json' },
        });
        if (result.status !== 200) {
          await result.body?.cancel().catch(() => undefined);
          throw statusFault(result.status);
        }
        meta = {requestId: result.headers.get('x-request-id') ?? undefined};
        const data = object(decode(await boundedBody(result)));
        meta.observedModel = text(data?.model);
        meta.requestId ??= text(data?.id);
        finish(chat ? chatUsage(data?.usage) : usageOf(data?.usage), meta);
        return chat ? chatOutput(data) : outputOf(data);
      } catch (error) {
        if (signal.aborted) throw new Fault('CANCELLED');
        if (timeout.aborted) throw new Fault('TIMEOUT');
        if (error instanceof Fault) throw error;
        throw new Fault('NETWORK');
      } finally { if (!finished) finish(undefined, meta); }
    },
  };
}

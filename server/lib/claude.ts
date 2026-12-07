// Server-side Claude client. The API key lives in process.env only: it is
// never accepted from, or sent to, the browser.
import Anthropic from '@anthropic-ai/sdk';

export const DEFAULT_MODEL = 'claude-opus-5-5';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export const modelName = () => process.env.CLAUDE_MODEL?.trim() || DEFAULT_MODEL;
export const isLive = () => Boolean(process.env.ANTHROPIC_API_KEY?.trim());

const envInt = (name: string, fallback: number) => {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const effort = () => {
  const e = process.env.CLAUDE_EFFORT?.trim().toLowerCase();
  if (e === 'none') return null; // for models that reject the parameter
  return EFFORTS.find(value => value === e) ?? 'medium';
};

/** An error with a stable code and the HTTP status the API layer should use. */
export class ClaudeError extends Error {
  readonly code: string;
  readonly status: number;
  declare readonly category?: string;
  declare readonly retryAfter?: number;

  constructor(code: string, message: string, status = 502, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ClaudeError';
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

export interface ClaudeRequest {
  system: string;
  user: string;
  schema?: Record<string, unknown> | null;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal | null;
}
export interface ClaudeReply {
  text: string;
  json: unknown;
  model: string;
  stopReason: string | null;
  truncated: boolean;
  fallback: boolean;
  usage: { input: number; output: number };
  ms: number;
}
type Transport = (request: Required<ClaudeRequest>) => Promise<ClaudeReply>;
let transport: Transport | null = null;
/** Test seam: replace the network call. Pass null to restore the real client. */
export function setClaudeTransport(fn: Transport | null) { transport = fn; }

let client: Anthropic | undefined;
let clientKey: string | undefined;
export interface StreamMessage {
  model: string;
  stop_reason: string | null;
  stop_details?: { category?: string | null } | null;
  usage: { input_tokens: number; output_tokens: number; iterations?: { type: string }[] | null };
  content: ({ type: 'text'; text: string } | { type: 'fallback'; reason: string })[];
}
export interface StreamOptions { signal: AbortSignal; timeout: number }
interface StreamEndpoint {
  stream(params: unknown, options: StreamOptions): { finalMessage(): Promise<StreamMessage> };
}
export interface StreamClient { messages: StreamEndpoint; beta: { messages: StreamEndpoint } }
let mockClient: StreamClient | null = null;
/** Test seam: inject a mock Anthropic SDK client to test streaming / fallback parsing. */
export function setClaudeClient(mock: StreamClient | null) { mockClient = mock; }

function getClient() {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) {
    throw new ClaudeError('no_api_key', 'ANTHROPIC_API_KEY is not set on the server, so live Claude features are off. Presets, the model checker, the scrubber and code generation all run locally without it.', 503);
  }
  if (mockClient) return mockClient;
  if (!client || clientKey !== apiKey) {
    client = new Anthropic({ apiKey, maxRetries: 1 });
    clientKey = apiKey;
  }
  return client;
}

function translate(err: unknown, { clientAborted = false } = {}) {
  if (err instanceof ClaudeError) return err;
  if (clientAborted) return new ClaudeError('aborted', 'Request was canceled by the client.', 499);
  if (err instanceof Anthropic.APIUserAbortError || err instanceof Anthropic.APIConnectionTimeoutError || (typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError')) {
    return new ClaudeError('timeout', 'Claude did not answer in time. Try again, or try a shorter spec.', 504);
  }
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return new ClaudeError('upstream_auth', 'The server\'s Anthropic credentials were rejected. Check ANTHROPIC_API_KEY on the server.', 502);
  }
  if (err instanceof Anthropic.RateLimitError) {
    const retryAfter = Number.parseInt(err.headers?.get?.('retry-after') ?? '', 10);
    return new ClaudeError('upstream_rate_limited', 'The Anthropic API is rate limiting this server. Try again shortly.', 503, { retryAfter: Number.isFinite(retryAfter) ? retryAfter : 20 });
  }
  if (err instanceof Anthropic.NotFoundError) {
    return new ClaudeError('upstream_model', `The model "${modelName()}" is not available to this API key. Check CLAUDE_MODEL.`, 502);
  }
  if (err instanceof Anthropic.BadRequestError) {
    return new ClaudeError('upstream_rejected', `The Anthropic API rejected the request: ${String(err.message).slice(0, 300)}`, 502);
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new ClaudeError('upstream_unreachable', 'Could not reach the Anthropic API from the server.', 502);
  }
  if (err instanceof Anthropic.APIError) {
    const overloaded = err.status === 529 || err.status === 503;
    return new ClaudeError('upstream_error', overloaded ? 'The Anthropic API is overloaded. Try again shortly.' : `The Anthropic API returned an error (${err.status ?? 'unknown'}).`, overloaded ? 503 : 502);
  }
  return err;
}

/**
 * One single-turn request to Claude.
 *
 *   system, user   prompt text
 *   schema         JSON schema -> structured output, returned parsed as `json`
 *   maxTokens      output cap (thinking included)
 *   timeoutMs      hard deadline for the whole call
 *
 * Returns { text, json, model, stopReason, truncated, fallback, usage, ms }.
 * Throws ClaudeError.
 */
export async function callClaude({ system, user, schema = null, maxTokens = 8000, timeoutMs = envInt('CLAUDE_TIMEOUT_MS', 150_000), signal = null }: ClaudeRequest): Promise<ClaudeReply> {
  if (signal?.aborted) throw new ClaudeError('aborted', 'Request was canceled by the client.', 499);
  if (transport) {
    if (!isLive()) getClient(); // same "no key" error as the real path
    return transport({ system, user, schema, maxTokens, timeoutMs, signal });
  }
  const anthropic = getClient();
  const model = modelName();
  const output_config: Anthropic.Messages.OutputConfig = {};
  const eff = effort();
  if (eff) output_config.effort = eff;
  if (schema) output_config.format = { type: 'json_schema', schema };
  const systemParam = system.length >= 1024
    ? [{ type: 'text' as const, text: system, cache_control: { type: 'ephemeral' as const } }]
    : system;
  const params = {
    model, max_tokens: maxTokens, system: systemParam, messages: [{ role: 'user' as const, content: user }],
    ...(Object.keys(output_config).length ? { output_config } : {}),
  };

  const started = Date.now();
  const controller = new AbortController();
  let clientAborted = false;
  const onAbort = () => { clientAborted = true; controller.abort(); };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const options = { signal: controller.signal, timeout: timeoutMs };
  // Server-side refusal fallback: if the model's safety classifiers decline a
  // request, the API re-runs it on the recommended fallback model.
  const run = (withFallback: boolean) => (withFallback
    ? anthropic.beta.messages.stream({ ...params, betas: [FALLBACK_BETA], fallbacks: 'default' }, options).finalMessage()
    : anthropic.messages.stream(params, options).finalMessage());

  let message;
  try {
    const wantFallback = process.env.CLAUDE_FALLBACKS?.trim().toLowerCase() !== 'off';
    try {
      message = await run(wantFallback);
    } catch (err) {
      // Platforms or models without server-side fallback reject the parameter.
      if (wantFallback && err instanceof Anthropic.BadRequestError && /fallback/i.test(String(err.message))) message = await run(false);
      else throw err;
    }
  } catch (err) {
    throw translate(err, { clientAborted });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }

  const ms = Date.now() - started;
  const usage = { input: message.usage?.input_tokens ?? 0, output: message.usage?.output_tokens ?? 0 };
  const blocks = Array.isArray(message.content) ? message.content : [];
  let lastFallback = -1;
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i]?.type === 'fallback') lastFallback = i;
  }
  const fallback = lastFallback >= 0 || (message.usage && 'iterations' in message.usage && (message.usage.iterations ?? []).some(it => it.type === 'fallback_message'));
  if (message.stop_reason === 'refusal') {
    throw new ClaudeError('refusal', 'Claude declined this request. Nothing was formalized.', 422, { category: message.stop_details?.category ?? null });
  }
  const activeBlocks = lastFallback >= 0 ? blocks.slice(lastFallback + 1) : blocks;
  const text = activeBlocks.filter((b) => b?.type === 'text').map((b) => b.text).join('');
  const truncated = message.stop_reason === 'max_tokens' || message.stop_reason === 'model_context_window_exceeded';
  let json = null;
  if (schema) {
    if (truncated) throw new ClaudeError('truncated', 'Claude ran out of output budget before finishing. Try a shorter spec.', 502);
    try {
      json = JSON.parse(text);
    } catch {
      throw new ClaudeError('bad_output', 'Claude returned output that is not valid JSON.', 502);
    }
  }
  return { text, json, model: message.model || model, stopReason: message.stop_reason, truncated, fallback, usage, ms };
}

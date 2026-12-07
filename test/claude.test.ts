import type { StreamClient, StreamMessage, StreamOptions } from '../server/lib/claude.ts';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import { callClaude, ClaudeError, setClaudeClient, setClaudeTransport } from '../server/lib/claude.ts';
import { toSolverEdit } from '../server/lib/fixes.ts';
import { getPreset } from '../shared/presets/index.ts';

const ENV_KEYS = ['ANTHROPIC_API_KEY', 'CLAUDE_FALLBACKS', 'CLAUDE_MODEL', 'CLAUDE_EFFORT'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeEach(() => {
  setClaudeTransport(null);
  setClaudeClient(null);
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  delete process.env.CLAUDE_FALLBACKS;
  delete process.env.CLAUDE_MODEL;
  delete process.env.CLAUDE_EFFORT;
});

after(() => {
  setClaudeTransport(null);
  setClaudeClient(null);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function makeMockClient(fn: (kind: string, params: unknown, options: StreamOptions) => Promise<StreamMessage>): StreamClient {
  return {
    beta: { messages: { stream: (params, options) => ({ finalMessage: () => fn('beta', params, options) }) } },
    messages: { stream: (params, options) => ({ finalMessage: () => fn('standard', params, options) }) },
  };
}

test('callClaude slices message.content after the last fallback block so pre-fallback text never corrupts JSON', async () => {
  setClaudeClient(makeMockClient(async () => ({
    model: 'claude-fallback',
    stop_reason: 'end_turn',
    usage: { input_tokens: 12, output_tokens: 34, iterations: [{ type: 'fallback_message' }] },
    content: [
      { type: 'text', text: '{"partial": "corrupted pre-fallback' },
      { type: 'fallback', reason: 'safety' },
      { type: 'text', text: '{"ok": true}' },
    ],
  })));
  const out = await callClaude({ system: 'sys', user: 'hi', schema: { type: 'object' } });
  assert.deepEqual(out.json, { ok: true });
  assert.equal(out.text, '{"ok": true}');
  assert.equal(out.fallback, true);
  assert.equal(out.truncated, false);
});

test('callClaude treats both max_tokens and model_context_window_exceeded as truncated', async () => {
  for (const reason of ['max_tokens', 'model_context_window_exceeded']) {
    setClaudeClient(makeMockClient(async () => ({
      model: 'm',
      stop_reason: reason,
      usage: { input_tokens: 5, output_tokens: 10 },
      content: [{ type: 'text', text: 'partial prose' }],
    })));
    const prose = await callClaude({ system: 's', user: 'u' });
    assert.equal(prose.truncated, true, reason);
    assert.equal(prose.text, 'partial prose');

    await assert.rejects(
      callClaude({ system: 's', user: 'u', schema: { type: 'object' } }),
      (err) => err instanceof ClaudeError && err.code === 'truncated' && err.status === 502,
      reason,
    );
  }
});

test('callClaude maps refusal stop_reason to 422 ClaudeError with category', async () => {
  setClaudeClient(makeMockClient(async () => ({
    model: 'm',
    stop_reason: 'refusal',
    stop_details: { category: 'policy' },
    usage: { input_tokens: 1, output_tokens: 1 },
    content: [{ type: 'text', text: 'cannot comply' }],
  })));
  await assert.rejects(
    callClaude({ system: 's', user: 'u' }),
    (err) => err instanceof ClaudeError && err.code === 'refusal' && err.status === 422 && err.category === 'policy',
  );
});

test('callClaude propagates external abort signal and falls back to standard stream when fallback param is rejected', async () => {
  const signals: AbortSignal[] = [];
  const ac = new AbortController();
  setClaudeClient(makeMockClient(async (_kind, _params, options) => {
    signals.push(options.signal);
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Anthropic.APIUserAbortError()));
    });
  }));
  const p = callClaude({ system: 's', user: 'u', signal: ac.signal });
  ac.abort();
  await assert.rejects(p, (err) => err instanceof ClaudeError && err.code === 'aborted' && err.status === 499);
  assert.equal(signals[0].aborted, true);

  // Fallback parameter rejected by platform -> retries on standard messages.stream
  const kinds: string[] = [];
  setClaudeClient(makeMockClient(async (kind: string) => {
    kinds.push(kind);
    if (kind === 'beta') throw new Anthropic.BadRequestError(400, { error: { message: 'fallbacks not supported' } }, 'fallbacks not supported', new Headers());
    return { model: 'm', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 2 }, content: [{ type: 'text', text: 'ok' }] };
  }));
  const ok = await callClaude({ system: 's', user: 'u' });
  assert.deepEqual(kinds, ['beta', 'standard']);
  assert.equal(ok.text, 'ok');
});

test('toSolverEdit validates all edit kinds and rejects malformed or out-of-range inputs', () => {
  const ir = getPreset('payments');
  assert.deepEqual(toSolverEdit(ir, { kind: 'guard', target: 'pay', expr: "status == 'cart'", english: 'Only from cart.' }), {
    kind: 'guard', actionId: 'pay', guardExpr: "status == 'cart'", english: 'Only from cart.',
  });
  assert.equal(toSolverEdit(ir, { kind: 'guard', target: 'nope', expr: 'true' }), null);
  assert.equal(toSolverEdit(ir, { kind: 'guard', target: 'pay', expr: '   ' }), null);

  assert.deepEqual(toSolverEdit(ir, { kind: 'effect', target: 'pay', var: 'card_net', expr: 'price', english: '' }), {
    kind: 'effect', actionId: 'pay', var: 'card_net', expr: 'price', english: undefined,
  });
  assert.equal(toSolverEdit(ir, { kind: 'effect', target: 'pay', var: 'ghost', expr: '1' }), null);

  assert.deepEqual(toSolverEdit(ir, { kind: 'param', target: 'dedupe_webhooks', value: 'true' }), {
    kind: 'param', name: 'dedupe_webhooks', value: true,
  });
  assert.equal(toSolverEdit(ir, { kind: 'param', target: 'dedupe_webhooks', value: 'yes' }), null);
  assert.deepEqual(toSolverEdit(ir, { kind: 'param', target: 'price', value: '120' }), {
    kind: 'param', name: 'price', value: 120,
  });
  assert.equal(toSolverEdit(ir, { kind: 'param', target: 'price', value: '9999' }), null);
  assert.equal(toSolverEdit(ir, { kind: 'param', target: 'price', value: '99999999999999999999999' }), null);
  assert.equal(toSolverEdit(ir, { kind: 'param', target: 'price', value: '12.5' }), null);

  assert.deepEqual(toSolverEdit(ir, { kind: 'assumption', target: 'promo_clawback', value: 'YES' }), {
    kind: 'assumption', id: 'promo_clawback', value: 'yes',
  });
  assert.equal(toSolverEdit(ir, { kind: 'assumption', target: 'promo_clawback', value: 'maybe' }), null);
  assert.equal(toSolverEdit(ir, { kind: 'unknown', target: 'pay' }), null);
  assert.equal(toSolverEdit(ir, null), null);
});

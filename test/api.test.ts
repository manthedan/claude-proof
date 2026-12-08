import type { ClaudeRequest, ClaudeReply } from '../server/lib/claude.ts';
import { checked } from './helpers.ts';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, resolveStatic, SECURITY_HEADERS } from '../server/server.ts';
import { specsHandler } from '../api/specs.ts';
import { createSpecStore } from '../server/lib/spec-store.ts';
import { readJson, signDemoCookie } from '../server/lib/http.ts';
import { setClaudeTransport, ClaudeError, DEFAULT_MODEL } from '../server/lib/claude.ts';
import { resetClaudeLimiter, resetZ3Limiter } from '../server/lib/ratelimit.ts';
import { clearZ3Cache, runZ3Async, setZ3MkdtempOverride, setZ3PythonOverride } from '../server/lib/z3-service.ts';
import { generateZ3 } from '../shared/codegen.ts';
import { postStream } from '../public/src/api.ts';
import { FORMALIZE_EXAMPLE, DIAGRAM_SYSTEM } from '../server/lib/prompts.ts';
import { getPreset, fixedOverrides } from '../shared/presets/index.ts';
import { getStressCase } from '../evals/stress-cases.ts';
import { findPython } from '../scripts/python-env.ts';
import { applyEdits } from '../shared/solver.ts';
import { proposeFixWithClaude } from '../server/lib/fixes.ts';
import { normalizeIR } from '../shared/ir.ts';

const ENV_KEYS = ['ANTHROPIC_API_KEY', 'CLAUDE_MODEL', 'RATE_LIMIT_MAX', 'RATE_LIMIT_WINDOW_MS', 'Z3_RATE_LIMIT_MAX', 'TRUST_PROXY', 'VERCEL', 'DEMO_ACCESS_TOKEN'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let server: ReturnType<typeof createServer>;
let port: number;

/** Raw request: no URL normalisation, so traversal attempts reach the server as typed. */
async function request(method: string, path: string, { body, headers = {} }: { body?: unknown; headers?: http.OutgoingHttpHeaders } = {}) {
  const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path,
      headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers },
    }, resolve);
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString('utf8');
  let json = null;
  try { json = JSON.parse(text); } catch { /* Static files carry raw text. */ }
  return { status: res.statusCode, headers: res.headers, text, json };
}
const post = (path: string, body: unknown, headers?: http.OutgoingHttpHeaders) => request('POST', path, { body, headers });

before(async () => {
  server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  port = address.port;
});
after(async () => {
  setClaudeTransport(null);
  setZ3PythonOverride(undefined);
  setZ3MkdtempOverride(undefined);
  clearZ3Cache();
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
});
beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  resetClaudeLimiter();
  resetZ3Limiter();
  clearZ3Cache();
  setZ3PythonOverride(undefined);
  setZ3MkdtempOverride(undefined);
  setClaudeTransport(null);
});

function live(script: (request: Required<ClaudeRequest>) => Promise<Omit<Partial<ClaudeReply>, 'usage'> & { usage?: Partial<ClaudeReply['usage']> }>) {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  setClaudeTransport(async request => {
    const reply = await script(request);
    return {
      text: '', json: null, model: 'test-model', stopReason: 'end_turn', truncated: false, fallback: false, ms: 0,
      ...reply, usage: { input: 0, output: 0, ...reply.usage },
    };
  });
}

// --- static files -----------------------------------------------------------

test('serves the app shell and the shared engine modules', async () => {
  const index = await request('GET', '/');
  assert.equal(index.status, 200);
  assert.match(index.headers['content-type'] ?? '', /text\/html/);
  assert.match(index.text, /Claude Proof/);
  assert.match(String(index.headers['content-security-policy'] ?? ''), /script-src 'self'/);
  assert.doesNotMatch(String(index.headers['content-security-policy'] ?? ''), /unsafe-inline|unsafe-eval/);

  const solver = await request('GET', '/shared/solver.js');
  assert.equal(solver.status, 200);
  assert.match(solver.headers['content-type'] ?? '', /text\/javascript/);
  assert.match(solver.text, /export function verify/);
  assert.equal((await request('GET', '/shared/presets/payments.js')).status, 200);
  assert.equal((await request('HEAD', '/styles.css')).status, 200);
});

test('path traversal and private files are refused', async () => {
  const attempts = [
    '/../package.json', '/..%2fpackage.json', '/%2e%2e/package.json', '/shared/../package.json',
    '/shared/%2e%2e/server/server.ts', '/shared/..%2f..%2f.env', '/.env', '/.git/config',
    '/shared/%00', '/js/..%5c..%5cpackage.json', '/%', '/server/server.ts', '/package.json', '/node_modules/@anthropic-ai/sdk/package.json',
  ];
  for (const path of attempts) {
    const res = await request('GET', path);
    assert.equal(res.status, 404, path);
    assert.doesNotMatch(res.text, /anthropic|"scripts"/i, path);
  }
  assert.equal(resolveStatic('/shared/../../etc/passwd'), null);
  assert.equal(resolveStatic('/shared/solver.js')?.endsWith('/shared/solver.js'), true);
  assert.equal((await request('POST', '/index.html')).status, 405);
  assert.equal((await request('GET', '/api/nope')).status, 404);
});

// --- status and the no-key path ------------------------------------------------

test('GET /api/status reports whether a key is configured, never the key', async () => {
  const off = await request('GET', '/api/status');
  assert.equal(off.status, 200);
  assert.equal(off.json.live, false);
  assert.equal(off.json.model, DEFAULT_MODEL);
  assert.equal(DEFAULT_MODEL, 'claude-opus-5-5');
  assert.deepEqual(off.json.rateLimit, { max: 20, windowMs: 60000 });

  process.env.ANTHROPIC_API_KEY = 'sk-secret-value';
  process.env.CLAUDE_MODEL = 'claude-sonnet-5-5';
  const on = await request('GET', '/api/status');
  assert.equal(on.json.live, true);
  assert.equal(on.json.model, 'claude-sonnet-5-5');
  assert.doesNotMatch(on.text, /sk-secret-value/);
  assert.equal((await post('/api/status', {})).status, 405);
});

test('without ANTHROPIC_API_KEY every Claude endpoint answers 503 with an honest message', async () => {
  let called = false;
  setClaudeTransport(async () => { called = true; throw new Error('Unexpected Claude call'); });
  for (const path of ['/api/formalize', '/api/backtranslate', '/api/naive-check', '/api/propose-fix']) {
    const res = await post(path, { spec: 'x'.repeat(50), ir: getPreset('payments') });
    assert.equal(res.status, 503, path);
    assert.equal(res.json.error, 'no_api_key');
    assert.match(res.json.message, /ANTHROPIC_API_KEY is not set on the server/);
    assert.match(res.json.message, /run locally without it/);
  }
  assert.equal(called, false);
});

// --- request validation --------------------------------------------------------

test('request validation: method, JSON, required fields, size limits', async () => {
  live(async () => { throw new Error('must not be reached'); });
  assert.equal((await request('GET', '/api/formalize')).status, 405);
  assert.equal((await request('GET', '/api/formalize')).headers.allow, 'POST');

  const badJson = await post('/api/formalize', '{"spec": ');
  assert.deepEqual([badJson.status, badJson.json.error], [400, 'invalid_json']);
  assert.equal((await post('/api/formalize', '[1,2]')).json.error, 'invalid_json');
  assert.equal((await request('POST', '/api/formalize')).json.error, 'invalid_json');

  assert.deepEqual([(await post('/api/formalize', {})).status, (await post('/api/formalize', { spec: 42 })).json.error], [400, 'invalid_request']);
  assert.match((await post('/api/formalize', { spec: 'too short' })).json.message, /too short/);
  const long = await post('/api/formalize', { spec: 'word '.repeat(1300) });
  assert.deepEqual([long.status, long.json.error], [413, 'payload_too_large']);
  const huge = await post('/api/formalize', { spec: 'x'.repeat(40 * 1024) });
  assert.deepEqual([huge.status, huge.json.error], [413, 'payload_too_large']);

  assert.equal((await post('/api/backtranslate', {})).status, 400);
  assert.equal((await post('/api/naive-check', { ir: getPreset('iam'), mode: 'essay' })).status, 400);
  const bad = getPreset('payments');
  bad.invariants[0].expr = 'constructor.constructor("return 1")()';
  for (const path of ['/api/backtranslate', '/api/naive-check', '/api/propose-fix']) {
    const res = await post(path, { ir: bad });
    assert.deepEqual([res.status, res.json.error], [422, 'invalid_ir'], path);
    assert.ok(res.json.diagnostics.length > 0);
  }
  const badConfig = await post('/api/naive-check', { ir: getPreset('payments'), config: { params: { price: 'free' } } });
  assert.deepEqual([badConfig.status, badConfig.json.error], [422, 'invalid_ir']);
});

// --- rate limiting -------------------------------------------------------------

test('per-IP sliding-window rate limiting on the Claude endpoints', async () => {
  process.env.RATE_LIMIT_MAX = '3';
  process.env.RATE_LIMIT_WINDOW_MS = '60000';
  process.env.TRUST_PROXY = '1';
  resetClaudeLimiter();
  const from = (ip: string) => ({ 'x-forwarded-for': ip });

  const statuses = [];
  for (let i = 0; i < 5; i++) statuses.push((await post('/api/formalize', { spec: 'x' }, from('198.51.100.7'))).status);
  assert.deepEqual(statuses, [503, 503, 503, 429, 429], 'the limit applies even when the key is missing');

  const limited = await post('/api/naive-check', {}, from('198.51.100.7'));
  assert.equal(limited.status, 429, 'the budget is shared across the Claude endpoints');
  assert.equal(limited.json.error, 'rate_limited');
  assert.ok(Number(limited.headers['retry-after']) >= 1 && Number(limited.headers['retry-after']) <= 60);
  assert.equal(limited.headers['x-ratelimit-limit'], '3');
  assert.equal(limited.headers['x-ratelimit-remaining'], '0');

  const other = await post('/api/formalize', { spec: 'x' }, from('198.51.100.8'));
  assert.equal(other.status, 503, 'another client has its own window');
  assert.equal(other.headers['x-ratelimit-remaining'], '2');
  assert.equal((await request('GET', '/api/status', { headers: from('198.51.100.7') })).status, 200, 'status is not rate limited');

  // Without a trusted proxy the header cannot be used to dodge the limit.
  delete process.env.TRUST_PROXY;
  resetClaudeLimiter();
  const spoofed = [];
  for (let i = 0; i < 4; i++) spoofed.push((await post('/api/formalize', { spec: 'x' }, from(`203.0.113.${i}`))).status);
  assert.deepEqual(spoofed, [503, 503, 503, 429]);
});

// --- happy paths with a scripted Claude -------------------------------------------

test('POST /api/formalize runs the closed loop and returns a validated IR', async () => {
  const bad = JSON.parse(JSON.stringify(FORMALIZE_EXAMPLE.ir));
  bad.actions[0].guardExpr = 'balance >= cost';
  const seen: Required<ClaudeRequest>[] = [];
  live(async (req) => {
    seen.push(req);
    return { json: seen.length === 1 ? bad : FORMALIZE_EXAMPLE.ir, model: 'scripted-model', usage: { input: 10, output: 20 }, ms: 3 };
  });
  const res = await post('/api/formalize', { spec: FORMALIZE_EXAMPLE.spec });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.passes, 2);
  assert.equal(res.json.model, 'scripted-model');
  assert.equal(res.json.repairLog[0].diagnostics[0].code, 'unknown_identifier');
  assert.equal(res.json.unsupportedClauses[0].clauseId, 'c5');
  assert.equal(checked(res.json.ir).verdict, 'ambiguous', 'the returned IR runs in the same solver as the presets');
  assert.ok(seen[0].schema && seen[0].schema.additionalProperties === false);

  live(async () => ({ json: bad, model: 'scripted-model', usage: {}, ms: 1 }));
  const failed = await post('/api/formalize', { spec: FORMALIZE_EXAMPLE.spec });
  assert.equal(failed.status, 422);
  assert.equal(failed.json.error, 'formalization_failed');
  assert.equal(failed.json.ir, undefined);
  assert.equal(failed.json.repairLog.length, 3);
});

test('POST /api/backtranslate shows Claude only the formal rules', async () => {
  const p = getPreset('payments');
  let prompt!: Required<ClaudeRequest>;
  live(async (req) => {
    prompt = req;
    return { json: { items: [{ ref: 'invariant:card_never_negative', english: 'The card total is never below zero.' }, { ref: 'action:pay', english: 'Paying moves the order to paid.' }, { ref: 'action:nonexistent', english: 'ignored' }, { ref: 'action:pay', english: 'duplicate' }] }, model: 'm', usage: {}, ms: 1 };
  });
  const res = await post('/api/backtranslate', { ir: p });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.items.map((i: {kind: string; id: string; clauseId: string}) => [i.kind, i.id, i.clauseId]), [['invariant', 'card_never_negative', 'c6'], ['action', 'pay', 'c1']]);
  assert.equal(res.json.items[0].formal, 'card_net >= 0');
  assert.ok(res.json.missing.includes('action:request_refund'));
  assert.match(prompt.user, /card_net >= 0/);
  for (const c of p.sourceClauses) assert.ok(!prompt.user.includes(c.text.slice(0, 40)), 'source sentences are withheld');
  for (const v of p.invariants) assert.ok(!prompt.user.includes(v.english), 'the formaliser\'s own English is withheld');
});

test('POST /api/naive-check sends plain English to a single turn and returns the reply untouched', async () => {
  const p = getPreset('payments');
  let prompt!: Required<ClaudeRequest>;
  live(async (req) => { prompt = req; return { text: '  Looks fine to me.  ', truncated: false, model: 'm', usage: { input: 1, output: 2 }, ms: 9 }; });
  const res = await post('/api/naive-check', { ir: p, config: { params: { dedupe_webhooks: true } } });
  assert.equal(res.status, 200);
  assert.equal(res.json.text, 'Looks fine to me.');
  assert.equal(res.json.mode, 'review');
  assert.equal(prompt.schema, null);
  assert.match(prompt.user, /idempotency key: yes/, 'the current configuration is what gets reviewed');
  assert.match(prompt.user, /Requirements:/);
  assert.doesNotMatch(prompt.user, /card_net|guardExpr|refunds_applied/, 'no formal model, no hints');
  assert.equal(res.json.prompt, prompt.user, 'the UI can show exactly what was asked');

  live(async (req) => { prompt = req; return { json: { requirements: [], unverifiable_rules: [] }, model: 'm', usage: {}, ms: 1 }; });
  const verdict = await post('/api/naive-check', { ir: p, mode: 'verdict' });
  assert.equal(verdict.status, 200);
  assert.ok(prompt.schema);
  assert.match(prompt.user, /webhook_redelivered: Same webhook redelivered/);
});

test('POST /api/propose-fix returns only edits the solver verifies', async () => {
  const p = getPreset('payments');
  const config = { assumptions: { promo_clawback: 'yes' as const } };
  live(async () => ({
    json: {
      proposals: [
        { label: 'Wrong guess', english: 'Lower the refund.', edits: [{ kind: 'param', target: 'refund_amount', var: '', expr: '', value: '80', english: 'Refund $80.' }] },
        {
          label: 'Idempotent redelivery', english: 'Keep card_net and refunds_applied unchanged when a webhook is redelivered.',
          edits: [
            { kind: 'effect', target: 'webhook_redelivered', var: 'card_net', expr: 'card_net', value: '', english: 'Do not refund the card again on redelivery.' },
            { kind: 'effect', target: 'webhook_redelivered', var: 'refunds_applied', expr: 'refunds_applied', value: '', english: 'Do not increment refunds_applied on redelivery.' },
          ],
        },
        { label: 'Malformed', english: 'x', edits: [{ kind: 'guard', target: 'no_such_action', var: '', expr: 'true', value: '', english: '' }] },
        { label: 'Does not parse', english: 'x', edits: [{ kind: 'guard', target: 'pay', var: '', expr: 'status ==', value: '', english: '' }] },
      ],
    },
    model: 'm', usage: {}, ms: 1,
  }));
  const res = await post('/api/propose-fix', { ir: p, config });
  assert.equal(res.status, 200);
  assert.equal(res.json.found, true);
  assert.equal(res.json.fix.label, 'Idempotent redelivery');
  assert.equal(res.json.fix.source, 'claude');
  assert.equal(res.json.proposals, 4);
  assert.deepEqual(res.json.rejected.map((r: { label: string }) => r.label).sort(), ['Does not parse', 'Malformed', 'Wrong guess']);
  assert.deepEqual(res.json.outcomes, [
    { label: 'Wrong guess', verified: false }, { label: 'Idempotent redelivery', verified: true },
    { label: 'Malformed', verified: false }, { label: 'Does not parse', verified: false },
  ]);
  assert.equal(res.json.alternatives.length, 0);
  // Re-verify independently, as the browser does before applying.
  assert.equal(checked(applyEdits(p, res.json.fix.edits), config).verdict, 'proven');
  assert.equal(checked(p, config).verdict, 'broken');

  live(async () => ({
    json: {
      proposals: [
        { label: 'Kill it', english: 'x', edits: [{ kind: 'guard', target: 'pay', var: '', expr: 'false', value: '', english: '' }] },
        { label: 'Kill redelivery', english: 'Disable webhook_redelivered.', edits: [{ kind: 'guard', target: 'webhook_redelivered', var: '', expr: "status == 'refunded' && deliveries <= webhook_redeliveries && refunds_applied < 1", value: '', english: 'Never fire redelivery.' }] },
      ],
    },
    model: 'm', usage: {}, ms: 1,
  }));
  const none = await post('/api/propose-fix', { ir: p, config });
  assert.equal(none.json.found, false, 'a "fix" that stops the system or disables a reachable action is not a fix');
  assert.equal(none.json.fix, null);
  assert.deepEqual(none.json.rejected.map((r: { label: string }) => r.label).sort(), ['Kill it', 'Kill redelivery']);

  let called = false;
  live(async () => { called = true; return { json: { proposals: [] } }; });
  const proven = await post('/api/propose-fix', { ir: p, config: fixedOverrides(p) });
  assert.equal(proven.json.reason, 'already_proven');
  assert.equal(called, false, 'no tokens are spent on a spec that is already proven');
});

test('upstream failures map to clean errors without leaking internals', async () => {
  const p = getPreset('iam');
  live(async () => { throw new ClaudeError('timeout', 'Claude did not answer in time. Try again, or try a shorter spec.', 504); });
  const timeout = await post('/api/naive-check', { ir: p });
  assert.deepEqual([timeout.status, timeout.json.error], [504, 'timeout']);

  live(async () => { throw new ClaudeError('refusal', 'Claude declined this request. Nothing was formalised.', 422); });
  assert.equal((await post('/api/formalize', { spec: FORMALIZE_EXAMPLE.spec })).json.error, 'refusal');

  live(async () => { throw new ClaudeError('upstream_rate_limited', 'busy', 503, { retryAfter: 7 }); });
  assert.equal((await post('/api/backtranslate', { ir: p })).headers['retry-after'], '7');

  live(async () => { throw new TypeError('secret internal detail /home/app/x.ts'); });
  const crash = await post('/api/naive-check', { ir: p });
  assert.equal(crash.status, 500);
  assert.equal(crash.json.error, 'internal_error');
  assert.doesNotMatch(crash.text, /secret internal detail/);
  assert.ok(crash.headers['x-ratelimit-limit'], 'error responses from Claude endpoints include x-ratelimit-* headers');
  assert.ok(crash.headers['x-ratelimit-remaining'] !== undefined);
});

test('server hardens malformed URLs, 405 security headers, dot-dir checkouts, pre-parsed req.body, and duplicate propose-fix bundles', async () => {
  // 405 includes SECURITY_HEADERS
  const mna = await request('POST', '/index.html');
  assert.equal(mna.status, 405);
  assert.equal(mna.headers['x-content-type-options'], SECURITY_HEADERS['x-content-type-options']);
  assert.equal(mna.headers['content-security-policy'], SECURITY_HEADERS['content-security-policy']);

  // Malformed URL returns 400 Bad Request instead of crashing the server
  const badUrl = await request('GET', 'http://[bad');
  assert.equal(badUrl.status, 400);
  assert.equal(badUrl.headers['x-content-type-options'], 'nosniff');

  // resolveStatic allows repos located inside a dot-directory, while still blocking dotfiles inside the served root
  const okDotCheckout = resolveStatic('/index.html', { publicDir: '/tmp/.worktree/public', sharedDir: '/tmp/.worktree/shared' });
  assert.equal(okDotCheckout, '/tmp/.worktree/public/index.html');
  assert.equal(resolveStatic('/.env', { publicDir: '/tmp/.worktree/public', sharedDir: '/tmp/.worktree/shared' }), null);
  assert.equal(resolveStatic('/.hidden/app.js', { publicDir: '/tmp/.worktree/public', sharedDir: '/tmp/.worktree/shared' }), null);

  // readJson rejects non-plain-object pre-parsed req.body and handles string chunks
  await assert.rejects(readJson({ body: [1, 2, 3], headers: {} }, 1024), /must be a JSON object/);
  await assert.rejects(readJson({ body: 42, headers: {} }, 1024), /must be a JSON object/);
  await assert.rejects(readJson({ body: null, headers: {} }, 1024), /must be a JSON object/);
  async function* strChunks() { yield '{"hello":'; yield ' "world"}'; }
  const fakeReq = Object.assign(strChunks(), { headers: {}, resume() {} });
  assert.deepEqual(await readJson(fakeReq, 1024), { hello: 'world' });

  // /api/propose-fix deduplicates identical bundles so both duplicate valid proposals are marked verified
  const p = getPreset('payments');
  const config = { assumptions: { promo_clawback: 'yes' as const } };
  live(async () => ({
    json: {
      proposals: [
        { label: 'Fix A', english: 'Dedupe webhooks.', edits: [{ kind: 'param', target: 'dedupe_webhooks', var: '', expr: '', value: 'true', english: 'Dedupe.' }] },
        { label: 'Fix B', english: 'Same dedupe edit.', edits: [{ kind: 'param', target: 'dedupe_webhooks', var: '', expr: '', value: 'true', english: 'Dedupe.' }] },
      ],
    },
    model: 'm', usage: {}, ms: 1,
  }));
  const dup = await post('/api/propose-fix', { ir: p, config });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.found, true);
  assert.deepEqual(dup.json.rejected, [], 'duplicate valid proposal must not be falsely rejected');
  assert.deepEqual(dup.json.outcomes, [
    { label: 'Fix A', verified: true },
    { label: 'Fix B', verified: true },
  ]);
  assert.equal(dup.json.alternatives.length, 0);
});

test('DEMO_ACCESS_TOKEN gates live Claude endpoints and status while leaving unlocked mode untouched', async () => {
  const p = getPreset('payments');
  live(async () => ({ text: 'ok', json: { requirements: [], unverifiable_rules: [] }, model: 'm', usage: {}, ms: 1 }));

  // 1. Unlocked (DEMO_ACCESS_TOKEN unset): status is live and Claude endpoints work without cookie.
  const openStatus = await request('GET', '/api/status');
  assert.equal(openStatus.status, 200);
  assert.equal(openStatus.json.live, true);
  assert.equal((await post('/api/naive-check', { ir: p })).status, 200);

  // 2. Gated (DEMO_ACCESS_TOKEN set): unauthorized requests see live: false and get 403 on all live routes.
  process.env.DEMO_ACCESS_TOKEN = 'secret-demo-token-2026';
  const gatedStatus = await request('GET', '/api/status');
  assert.equal(gatedStatus.status, 200);
  assert.equal(gatedStatus.json.live, false);

  for (const endpoint of ['/api/formalize', '/api/backtranslate', '/api/naive-check', '/api/propose-fix']) {
    const denied = await post(endpoint, { spec: 'x'.repeat(40), ir: p });
    assert.equal(denied.status, 403, endpoint);
    assert.equal(denied.json.error, 'demo_access_required');
  }

  // Wrong token sets no cookie and stays denied.
  const badMagic = await request('GET', '/?demo=wrong-token');
  assert.equal(badMagic.status, 200);
  assert.equal(badMagic.headers['set-cookie'], undefined);

  // 3. Valid magic-link GET sets HttpOnly SameSite=Lax cookie with signed <exp>.<hmac> (never raw secret) + Max-Age=604800.
  const magic = await request('GET', '/?demo=secret-demo-token-2026', { headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(magic.status, 200);
  const rawSetCookie = Array.isArray(magic.headers['set-cookie']) ? magic.headers['set-cookie'][0] : magic.headers['set-cookie'];
  assert.ok(rawSetCookie, 'valid magic link must set cookie');
  assert.match(rawSetCookie, /^cp_demo=\d+\.[0-9a-f]{64};/);
  assert.equal(rawSetCookie.includes('secret-demo-token-2026'), false, 'cookie must store HMAC digest, never the raw secret');
  assert.match(rawSetCookie, /Max-Age=604800/);
  assert.match(rawSetCookie, /HttpOnly/);
  assert.match(rawSetCookie, /SameSite=Lax/);
  assert.match(rawSetCookie, /Path=\//);
  assert.match(rawSetCookie, /Secure/);

  // Raw secret placed directly in the cookie must NOT authenticate.
  const rawSecretCookieDenied = await post('/api/naive-check', { ir: p }, { cookie: 'cp_demo=secret-demo-token-2026' });
  assert.equal(rawSecretCookieDenied.status, 403);

  // ?demo=<token> query param is NEVER accepted on POST /api/* mutation endpoints,
  // while GET /api/status?demo=<valid> exchanges it for the HttpOnly cookie and returns live: true on first load.
  const queryPostDenied = await post('/api/naive-check?demo=secret-demo-token-2026', { ir: p });
  assert.equal(queryPostDenied.status, 403, 'POST /api/* must reject ?demo= query token');
  assert.equal(queryPostDenied.json.error, 'demo_access_required');

  const queryStatusBad = await request('GET', '/api/status?demo=wrong-token');
  assert.equal(queryStatusBad.status, 200);
  assert.equal(queryStatusBad.json.live, false, 'GET /api/status must stay false for wrong ?demo= token');
  assert.equal(queryStatusBad.headers['set-cookie'], undefined);

  const queryStatusOk = await request('GET', '/api/status?demo=secret-demo-token-2026', { headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(queryStatusOk.status, 200);
  assert.equal(queryStatusOk.json.live, true, 'GET /api/status?demo=<valid> unlocks live status on first load');
  const statusSetCookie = Array.isArray(queryStatusOk.headers['set-cookie']) ? queryStatusOk.headers['set-cookie'][0] : queryStatusOk.headers['set-cookie'];
  assert.ok(statusSetCookie, 'GET /api/status?demo=<valid> must emit Set-Cookie');
  assert.match(statusSetCookie, /^cp_demo=\d+\.[0-9a-f]{64};/);
  assert.match(statusSetCookie, /HttpOnly/);
  assert.match(statusSetCookie, /SameSite=Lax/);
  assert.match(statusSetCookie, /Secure/);
  assert.equal(statusSetCookie.includes('secret-demo-token-2026'), false, 'cookie must not contain raw secret');

  // Server-side expiry enforcement: expired signed cookie and tampered expiry timestamp must both be rejected.
  const expiredToken = signDemoCookie('secret-demo-token-2026', Math.floor(Date.now() / 1000) - 10);
  const expiredStatus = await request('GET', '/api/status', { headers: { cookie: `cp_demo=${expiredToken}` } });
  assert.equal(expiredStatus.status, 200);
  assert.equal(expiredStatus.json.live, false, 'expired signed cookie must not unlock status');
  const expiredCall = await post('/api/naive-check', { ir: p }, { cookie: `cp_demo=${expiredToken}` });
  assert.equal(expiredCall.status, 403, 'expired signed cookie must be rejected server-side');

  const cookiePair = rawSetCookie.split(';')[0];
  const [expPart, sigPart] = cookiePair.slice('cp_demo='.length).split('.');
  const tamperedExpCookie = `cp_demo=${Number(expPart) + 3600}.${sigPart}`;
  const tamperedExpCall = await post('/api/naive-check', { ir: p }, { cookie: tamperedExpCookie });
  assert.equal(tamperedExpCall.status, 403, 'tampering with signed expiry timestamp must fail HMAC check');

  const authedStatus = await request('GET', '/api/status', { headers: { cookie: cookiePair } });
  assert.equal(authedStatus.status, 200);
  assert.equal(authedStatus.json.live, true);

  const authedCall = await post('/api/naive-check', { ir: p }, { cookie: cookiePair });
  assert.equal(authedCall.status, 200);
  assert.equal(authedCall.json.text, 'ok');
});

test('POST /api/propose-fix CEGIS loop: Round-1 success stops after 1 call; Round-1 all-rejected feeds diagnostics to Round 2', async () => {
  const p = getPreset('payments');
  const config = { assumptions: { promo_clawback: 'yes' as const } };

  // 1. Round-1 success stops immediately after 1 Claude call (zero extra latency/cost).
  let r1Calls = 0;
  live(async () => {
    r1Calls++;
    return {
      json: {
        proposals: [{
          label: 'Dedupe webhooks',
          english: 'Enable webhook deduplication.',
          edits: [{ kind: 'param', target: 'dedupe_webhooks', var: '', expr: '', value: 'true', english: 'Dedupe webhooks.' }],
        }],
      },
      model: 'm', usage: { input: 50, output: 20 }, ms: 2,
    };
  });
  const ok1 = await post('/api/propose-fix', { ir: p, config });
  assert.equal(ok1.status, 200);
  assert.equal(ok1.json.found, true);
  assert.equal(ok1.json.rounds, 1);
  assert.equal(r1Calls, 1, 'Round-1 success must stop immediately after 1 Claude call');

  // 2. Round-1 all-rejected (1 dead-action guard + 1 still-broken edit) triggers Round 2 with exact rejection diagnostics.
  const seen: Required<ClaudeRequest>[] = [];
  live(async (req) => {
    seen.push(req);
    if (seen.length === 1) {
      return {
        json: {
          proposals: [
            {
              label: 'Disable redelivery',
              english: 'Stop webhook_redelivered from ever firing.',
              edits: [{ kind: 'guard', target: 'webhook_redelivered', var: '', expr: 'false', value: '', english: 'Never fire redelivery.' }],
            },
            {
              label: 'Lower refund slightly',
              english: 'Lower refund to $80.',
              edits: [{ kind: 'param', target: 'refund_amount', var: '', expr: '', value: '80', english: 'Refund $80.' }],
            },
          ],
        },
        model: 'm', usage: { input: 100, output: 40 }, ms: 3,
      };
    }
    return {
      json: {
        proposals: [{
          label: 'Idempotent redelivery',
          english: 'Make webhook redelivery a no-op on card_net and refunds_applied.',
          edits: [
            { kind: 'effect', target: 'webhook_redelivered', var: 'card_net', expr: 'card_net', value: '', english: 'Do not refund again.' },
            { kind: 'effect', target: 'webhook_redelivered', var: 'refunds_applied', expr: 'refunds_applied', value: '', english: 'Do not recount refund.' },
          ],
        }],
      },
      model: 'm', usage: { input: 120, output: 45 }, ms: 4,
    };
  });
  const cegis = await post('/api/propose-fix', { ir: p, config });
  assert.equal(cegis.status, 200);
  assert.equal(seen.length, 2, 'Round-1 all-rejected triggers exactly 1 CEGIS refinement round');
  assert.equal(cegis.json.found, true);
  assert.equal(cegis.json.rounds, 2);
  assert.equal(cegis.json.fix.label, 'Idempotent redelivery');
  assert.equal(checked(applyEdits(p, cegis.json.fix.edits), config).verdict, 'proven');
  assert.deepEqual(cegis.json.usage, { input: 220, output: 85 });
  // Round-2 prompt contains exact deterministic rejection diagnostics for both Round-1 failures.
  assert.match(seen[1].user, /newDeadActions.*webhook_redelivered/);
  assert.match(seen[1].user, /refund_applied_once still broken via \[pay > request_refund > webhook_refund_succeeded > webhook_redelivered\]/);
  assert.equal(cegis.json.outcomes[0].verified, false, 'Round-1 outcome stays recorded first');
  assert.equal(cegis.json.outcomes[2].verified, true, 'Round-2 verified proposal is recorded');
});

test('Codex P2-7 & P2-8 & P1-3 repro: proposeFixWithClaude handles malformed Round-2 payloads, enforces strict wallBudgetMs, and rejects bonus=false', async () => {
  const p = getPreset('payments');
  const config = { assumptions: { promo_clawback: 'yes' as const } };

  // 1. Codex P2-7: malformed Round-2 payload {"proposals":[{"label":{"toString":0}}]} degrades cleanly (HTTP 200, never 500/TypeError).
  let roundCalls = 0;
  live(async () => {
    roundCalls++;
    if (roundCalls === 1) {
      return {
        json: {
          proposals: [{
            label: 'Bad round 1',
            english: 'Insufficient tweak.',
            edits: [{ kind: 'param', target: 'refund_amount', var: '', expr: '', value: '80', english: 'Lower refund.' }],
          }],
        },
        model: 'm', usage: { input: 50, output: 20 }, ms: 2,
      };
    }
    return {
      json: { proposals: [{ label: { toString: 0 } }] },
      model: 'm', usage: { input: 50, output: 20 }, ms: 2,
    };
  });
  const malformed = await post('/api/propose-fix', { ir: p, config });
  assert.equal(malformed.status, 200, 'malformed Round-2 reply must degrade cleanly, never HTTP 500');
  assert.equal(malformed.json.found, false);
  assert.equal(malformed.json.rounds, 2);

  // 2. Codex P2-8: injected-clock strict wallBudgetMs (wallBudgetMs: 2000, clock hits 2100 during Round 2).
  let clock = 0;
  let calls = 0;
  const budgetRes = await proposeFixWithClaude({
    ir: normalizeIR({ ...p, assumptions: p.assumptions.map((a) => ({ ...a, defaultState: 'yes' })) }) as import('../shared/types.ts').IR,
    wallBudgetMs: 2000,
    now: () => clock,
    callModel: async () => {
      calls++;
      if (calls === 1) {
        clock = 500;
        return {
          json: {
            proposals: [{
              label: 'Bad round 1',
              english: 'Still broken.',
              edits: [{ kind: 'param', target: 'refund_amount', var: '', expr: '', value: '80', english: 'Lower refund.' }],
            }],
          },
          model: 'm', usage: { input: 10, output: 10 }, ms: 500,
        };
      }
      // Round 2 reply arrives AFTER deadline (2100 > 2000) with a valid fix; must NOT verify or return late work.
      clock = 2100;
      return {
        json: {
          proposals: [{
            label: 'Late valid fix',
            english: 'Dedupe webhooks.',
            edits: [{ kind: 'param', target: 'dedupe_webhooks', var: '', expr: '', value: 'true', english: 'Dedupe.' }],
          }],
        },
        model: 'm', usage: { input: 10, output: 10 }, ms: 1600,
      };
    },
  });
  assert.equal(calls, 2);
  assert.equal(budgetRes.found, false, 'expired wallBudgetMs must stop cleanly rather than verifying/returning late work');
  assert.equal(budgetRes.reason, 'time_budget_exceeded');
  assert.equal(budgetRes.fix, null);

  // 3. Codex P1-3: bonus=false param toggle disabling grant_bonus is rejected in Round 1 and diagnosed in Round 2.
  const bonusIr = normalizeIR({
    id: 'bonus_api', title: 'Bonus API', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Bonus adds 2 to n; tick toggles y; n <= 1.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'n', type: 'int', init: 0, min: 0, max: 4, label: 'N' },
      { name: 'y', type: 'bool', init: false, label: 'Y' },
    ],
    params: [{ name: 'bonus', label: 'Bonus enabled', type: 'bool', value: true, clauseId: 'c1' }],
    assumptions: [],
    actions: [
      { id: 'grant_bonus', label: 'Grant bonus', clauseId: 'c1', guardExpr: 'bonus && n < 2', effects: [{ var: 'n', expr: 'n + 2' }] },
      { id: 'tick', label: 'Tick', clauseId: 'c1', guardExpr: 'true', effects: [{ var: 'y', expr: '!y' }] },
    ],
    invariants: [{ id: 'cap', name: 'Cap', kind: 'state', english: 'n <= 1', clauseId: 'c1', expr: 'n <= 1' }],
  }) as import('../shared/types.ts').IR;
  const seenBonus: ClaudeRequest[] = [];
  const bonusOut = await proposeFixWithClaude({
    ir: bonusIr,
    callModel: async (req) => {
      seenBonus.push(req);
      if (seenBonus.length === 1) {
        return {
          json: {
            proposals: [{
              label: 'Turn off bonus',
              english: 'Disable bonus param.',
              edits: [{ kind: 'param', target: 'bonus', var: '', expr: '', value: 'false', english: 'Turn off bonus.' }],
            }],
          },
          model: 'm', usage: { input: 10, output: 10 }, ms: 1,
        };
      }
      return {
        json: {
          proposals: [{
            label: 'Cap bonus amount to 1',
            english: 'Add 1 instead of 2 when n == 0.',
            edits: [
              { kind: 'guard', target: 'grant_bonus', var: '', expr: 'bonus && n == 0', value: '', english: 'Only grant once.' },
              { kind: 'effect', target: 'grant_bonus', var: 'n', expr: 'n + 1', value: '', english: 'Add 1.' },
            ],
          }],
        },
        model: 'm', usage: { input: 10, output: 10 }, ms: 1,
      };
    },
  });
  assert.equal(seenBonus.length, 2, 'bonus=false must be rejected in Round 1 and trigger Round 2');
  assert.match(seenBonus[1].user, /newDeadActions.*grant_bonus/);
  assert.equal(bonusOut.found, true);
  assert.equal(bonusOut.fix?.label, 'Cap bonus amount to 1');
});

test('POST /api/specs enforces DEMO_ACCESS_TOKEN with 401 when writable specs are enabled', async (t) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'specs-auth-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = createSpecStore({ dir, remoteWrites: () => true });
  const specsServer = http.createServer(specsHandler(store));
  await new Promise<void>((resolve) => specsServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => specsServer.close((err) => (err ? reject(err) : resolve()))));
  const address = specsServer.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/api/specs`;

  process.env.DEMO_ACCESS_TOKEN = 'specs-secret-token';
  const payload = {
    id: 'demo_gated_spec',
    title: FORMALIZE_EXAMPLE.ir.title,
    domain: 'payments',
    provenance: { kind: 'reference_fixture' },
    ir: normalizeIR(FORMALIZE_EXAMPLE.ir),
  };

  // GET remains readable without token.
  const listRes = await fetch(url);
  assert.equal(listRes.status, 200);

  // POST without token or with wrong token returns 401 before saving.
  const noAuth = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  assert.equal(noAuth.status, 401);
  assert.equal((await noAuth.json()).error, 'unauthorized');

  const wrongAuth = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-demo-token': 'wrong-token' },
    body: JSON.stringify(payload),
  });
  assert.equal(wrongAuth.status, 401);
  assert.equal((await wrongAuth.json()).error, 'unauthorized');

  // POST with valid x-demo-token header succeeds.
  const okHeader = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-demo-token': 'specs-secret-token' },
    body: JSON.stringify(payload),
  });
  assert.equal(okHeader.status, 200);

  // POST with valid signed HttpOnly cookie also succeeds.
  const cookie = signDemoCookie('specs-secret-token', Math.floor(Date.now() / 1000) + 3600);
  const okCookie = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `cp_demo=${cookie}` },
    body: JSON.stringify({ ...payload, id: 'demo_gated_spec_2' }),
  });
  assert.equal(okCookie.status, 200);
});

// --- SSE streaming formalize & async Z3 verification ---------------------------

function parseSseFrames(text: string) {
  return text.split('\n\n').filter((b) => b.trim()).map((block) => {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    return { event, data: data.length ? JSON.parse(data.join('\n')) : null };
  }).filter((f) => f.data !== null);
}

test('POST /api/formalize streams SSE phases, ir_ready, diagram, and done; preserves JSON errors when offline', async () => {
  // Offline (no API key) preserves exact 503 JSON error even when Accept: text/event-stream is sent.
  const offline = await post('/api/formalize', { spec: FORMALIZE_EXAMPLE.spec }, { accept: 'text/event-stream' });
  assert.equal(offline.status, 503);
  assert.equal(offline.json.error, 'no_api_key');

  const bad = JSON.parse(JSON.stringify(FORMALIZE_EXAMPLE.ir));
  bad.actions[0].guardExpr = 'balance >= cost';
  const diagram = {
    entities: [
      { id: 'card', label: 'Gift card', vars: ['balance'] },
      { id: 'merchant', label: 'Merchant', vars: ['purchases', 'refunds'] },
    ],
    edges: [
      { action: 'purchase', from: 'card', to: 'merchant', label: 'spend' },
      { action: 'refund', from: 'merchant', to: 'card', label: 'refund' },
    ],
  };
  let calls = 0;
  live(async (req) => {
    calls++;
    if (req.system === DIAGRAM_SYSTEM) return { json: diagram, model: 'scripted-model', usage: { input: 5, output: 10 }, ms: 2 };
    return { json: calls === 1 ? bad : FORMALIZE_EXAMPLE.ir, model: 'scripted-model', usage: { input: 10, output: 20 }, ms: 3 };
  });

  const sse = await post('/api/formalize', { spec: FORMALIZE_EXAMPLE.spec, roundTrip: false }, { accept: 'text/event-stream' });
  assert.equal(sse.status, 200);
  assert.match(String(sse.headers['content-type'] ?? ''), /text\/event-stream/);
  const frames = parseSseFrames(sse.text);
  const types = frames.map((f) => f.event);
  assert.ok(types.includes('phase'));
  assert.ok(types.indexOf('ir_ready') > 0);
  assert.ok(types.indexOf('diagram') > types.indexOf('ir_ready'));
  assert.equal(types.at(-1), 'done');

  const irReadyFrame = frames.find((f) => f.event === 'ir_ready')!;
  assert.equal(irReadyFrame.data.ok, true);
  assert.equal(irReadyFrame.data.ir.diagram, null);
  const doneFrame = frames.at(-1)!;
  assert.equal(doneFrame.data.ok, true);
  assert.ok(doneFrame.data.ir.diagram);
});

test('GET /api/status reports z3Available and POST /api/verify-z3 upgrades bounded specs with LRU caching and strict validation', async () => {
  const statusRes = await request('GET', '/api/status');
  assert.equal(statusRes.status, 200);
  assert.equal(typeof statusRes.json.z3Available, 'boolean');

  // Malformed IR rejection
  const missingIr = await post('/api/verify-z3', {});
  assert.deepEqual([missingIr.status, missingIr.json.error], [400, 'invalid_request']);

  const emptyVars = await post('/api/verify-z3', { ir: { ...getPreset('payments'), vars: [] } });
  assert.deepEqual([emptyVars.status, emptyVars.json.error], [422, 'invalid_ir']);

  const badExpr = getPreset('payments');
  badExpr.invariants[0].expr = 'unknown_var > 0';
  const badIr = await post('/api/verify-z3', { ir: badExpr });
  assert.deepEqual([badIr.status, badIr.json.error], [422, 'invalid_ir']);

  // Unavailable Z3 returns 503 z3_unavailable cleanly
  setZ3PythonOverride(null);
  const noZ3 = await post('/api/verify-z3', { ir: getPreset('payments') });
  assert.equal(noZ3.status, 503);
  assert.deepEqual([noZ3.json.ok, noZ3.json.error], [false, 'z3_unavailable']);
  setZ3PythonOverride(undefined);

  // Live real Z3 test: deployment-gate-k-inductive upgrades JS bounded -> Z3 proven (k=2), 2nd call hits LRU cache.
  if (findPython()?.z3) {
    const kGate = getStressCase('deployment-gate-k-inductive')!.ir;
    assert.equal(checked(kGate).verdict, 'bounded', 'JS BFS baseline is bounded');

    const first = await post('/api/verify-z3', { ir: kGate });
    assert.equal(first.status, 200);
    assert.equal(first.json.ok, true);
    assert.equal(first.json.cached, false);
    assert.equal(first.json.agrees, true);
    assert.equal(first.json.reconciled, 'proven');
    assert.equal(first.json.inductive.serving_requires_eval, 2);
    const inv = first.json.invariants.find((x: { id: string }) => x.id === 'serving_requires_eval');
    assert.ok(inv);
    assert.equal(inv.jsStatus, 'bounded');
    assert.equal(inv.z3Status, 'proven');
    assert.equal(inv.reconciled, 'proven');
    assert.equal(inv.basis, 'inductive');
    assert.equal(inv.inductiveK, 2);
    assert.equal(inv.agrees, true);

    // Second identical request hits content-addressed LRU cache instantaneously
    const second = await post('/api/verify-z3', { ir: kGate });
    assert.equal(second.status, 200);
    assert.equal(second.json.ok, true);
    assert.equal(second.json.cached, true);
    assert.equal(second.json.reconciled, 'proven');
    assert.equal(second.json.inductive.serving_requires_eval, 2);

    // Demo auth gating when DEMO_ACCESS_TOKEN is set
    process.env.DEMO_ACCESS_TOKEN = 'z3-demo-secret';
    const denied = await post('/api/verify-z3', { ir: kGate });
    assert.equal(denied.status, 401);
    const allowed = await post('/api/verify-z3', { ir: kGate }, { 'x-demo-token': 'z3-demo-secret' });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.json.cached, true);
  }
});

test('POST /api/verify-z3 and runZ3Async reject malformed raw IR containers BEFORE normalizeIR() with 400 invalid_ir', async () => {
  // P1-1 regression: non-array action.effects object must never normalize to [] and certify proven!
  const malformedEffectsIr = {
    title: 'Malformed effects repro',
    depth: 5,
    sourceClauses: [{ id: 'c1', text: 'Flag starts false.' }],
    unsupportedClauses: [],
    vars: [{ name: 'flag', type: 'bool', init: false }],
    params: [],
    assumptions: [],
    actions: [{ id: 'flip', guardExpr: 'true', effects: { var: 'flag', expr: 'true' } }],
    invariants: [{ id: 'stay_false', name: 'Stay false', kind: 'state', expr: '!flag' }],
  };

  const httpRes = await post('/api/verify-z3', { ir: malformedEffectsIr });
  assert.equal(httpRes.status, 400);
  assert.equal(httpRes.json.ok, false);
  assert.equal(httpRes.json.error, 'invalid_ir');
  assert.ok(httpRes.json.diagnostics.some((d: { path: string }) => d.path === 'actions[0].effects'));

  // Direct runZ3Async call also rejects malformed containers before normalizeIR()
  const direct = await runZ3Async(malformedEffectsIr);
  assert.equal(direct.ok, false);
  assert.equal(direct.error, 'invalid_ir');

  // Other malformed container shapes (vars, actions, invariants, params, assumptions, sourceClauses, unsupportedClauses)
  const base = getPreset('payments');
  for (const [field, badValue] of [
    ['vars', {}],
    ['actions', 'not-an-array'],
    ['invariants', null],
    ['params', { price: 100 }],
    ['assumptions', { promo_clawback: 'yes' }],
    ['sourceClauses', 'c1'],
    ['unsupportedClauses', {}],
  ] as const) {
    const res = await post('/api/verify-z3', { ir: { ...base, [field]: badValue } });
    assert.equal(res.status, 400, `${field} malformed container must return 400`);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error, 'invalid_ir');
  }
});

test('runZ3Async releases semaphore slot when mkdtemp() fails so subsequent uncached jobs do not deadlock', async () => {
  // P1-4 regression: inject 2 mkdtemp failures (MAX_CONCURRENT = 2), restore, and verify 3rd uncached job succeeds.
  const py = findPython();
  const kGate = getStressCase('deployment-gate-k-inductive')!.ir;
  if (!py?.z3) {
    // Still test semaphore recovery deterministically with a mocked python that returns a valid RESULT line
    setZ3PythonOverride({ python: process.execPath, version: '24', source: 'mock', z3: true, hypothesis: false, pytest: false });
  }
  let failures = 0;
  setZ3MkdtempOverride(async () => {
    failures++;
    throw new Error(`injected mkdtemp failure #${failures}`);
  });
  try {
    const r1 = await runZ3Async(kGate, { depth: 4 });
    assert.equal(r1.ok, false);
    assert.equal(r1.error, 'z3_error');
    const r2 = await runZ3Async(kGate, { depth: 5 });
    assert.equal(r2.ok, false);
    assert.equal(r2.error, 'z3_error');
    assert.equal(failures, 2);
  } finally {
    setZ3MkdtempOverride(undefined);
  }

  // 3rd uncached job must acquire a slot immediately (no deadlock!) and complete.
  if (py?.z3) {
    const r3 = await runZ3Async(kGate, { depth: 6, timeoutMs: 15_000 });
    assert.equal(r3.ok, true);
    assert.equal(r3.cached, false);
    assert.equal(r3.reconciled, 'proven');
    assert.equal(r3.inductive.serving_requires_eval, 2);
  } else {
    setZ3PythonOverride(null);
    const r3 = await runZ3Async(kGate, { depth: 6 });
    assert.equal(r3.ok, false);
    assert.equal(r3.error, 'z3_unavailable');
  }
});

test('generateZ3 with precomputed verified result matches standalone generateZ3 bit-for-bit', () => {
  const kGate = getStressCase('deployment-gate-k-inductive')!.ir;
  const verified = checked(kGate);
  const direct = generateZ3(kGate);
  const reused = generateZ3(kGate, { verified });
  assert.equal(reused, direct);
});

test('GET /api/status gates z3Available on DEMO_ACCESS_TOKEN consistently with live', async () => {
  // P2-8 regression: z3Available must be false without demo access, and true via ?demo= link or cp_demo cookie.
  process.env.DEMO_ACCESS_TOKEN = 'status-z3-secret';
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  setZ3PythonOverride({ python: 'python3', version: '3.12.0', source: 'test', z3: true, hypothesis: true, pytest: true });

  const anon = await request('GET', '/api/status');
  assert.equal(anon.status, 200);
  assert.equal(anon.json.live, false);
  assert.equal(anon.json.z3Available, false);

  const wrong = await request('GET', '/api/status?demo=wrong-token');
  assert.equal(wrong.status, 200);
  assert.equal(wrong.json.live, false);
  assert.equal(wrong.json.z3Available, false);

  const magic = await request('GET', '/api/status?demo=status-z3-secret');
  assert.equal(magic.status, 200);
  assert.equal(magic.json.live, true);
  assert.equal(magic.json.z3Available, true);
  const setCookie = String(magic.headers['set-cookie'] ?? '');
  const cookieMatch = /cp_demo=([^;]+)/.exec(setCookie);
  assert.ok(cookieMatch, 'valid ?demo= link issues cp_demo cookie');

  const withCookie = await request('GET', '/api/status', { headers: { cookie: `cp_demo=${cookieMatch[1]}` } });
  assert.equal(withCookie.status, 200);
  assert.equal(withCookie.json.live, true);
  assert.equal(withCookie.json.z3Available, true);
});

test('postStream handles CRLF SSE frames split right between \\r and \\n with large multi-byte Unicode payloads', async () => {
  // P2-6 regression: splitting a CRLF frame boundary between \r and \n must never lose SSE events.
  const unicodePayload = `日本語テスト 🚀 €100 — ${'αβγδ😀'.repeat(1200)}`;
  const rawSse = [
    `event: phase\r\ndata: ${JSON.stringify({ phase: 'formalize', detail: unicodePayload })}\r\n\r\n`,
    `event: ir_ready\r\ndata: ${JSON.stringify({ ok: true, note: '🚀 middle frame €' })}\r\n\r\n`,
    `event: done\r\ndata: ${JSON.stringify({ ok: true, text: unicodePayload })}\r\n\r\n`,
  ].join('');
  const bytes = new TextEncoder().encode(rawSse);

  // Locate exact byte indices of every \r\n and a multi-byte UTF-8 character, and cut right between \r and \n!
  const cuts: number[] = [];
  for (let i = 0; i < bytes.length - 1; i++) {
    if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) cuts.push(i + 1);
  }
  assert.ok(cuts.length >= 6, 'expected multiple CRLF sequences');
  // Also inject a mid-UTF-8 byte cut inside the first rocket emoji (0xf0 0x9f 0x9a 0x80)
  const emojiIdx = bytes.findIndex((b, i) => b === 0xf0 && bytes[i + 1] === 0x9f && bytes[i + 2] === 0x9a && bytes[i + 3] === 0x80);
  assert.ok(emojiIdx > 0);
  cuts.push(emojiIdx + 2);
  cuts.sort((a, b) => a - b);

  const chunks: Uint8Array[] = [];
  let prev = 0;
  for (const c of cuts) {
    if (c > prev) chunks.push(bytes.slice(prev, c));
    prev = c;
  }
  if (prev < bytes.length) chunks.push(bytes.slice(prev));

  const savedFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const ch of chunks) controller.enqueue(ch);
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });

    const seen: { event: string; data: Record<string, unknown> }[] = [];
    const res = await postStream('/api/formalize', { spec: 'test' }, {
      onEvent: (event, data) => seen.push({ event, data }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.streamed, true);
    assert.deepEqual(seen.map((s) => s.event), ['phase', 'ir_ready', 'done']);
    assert.equal(seen[0].data.detail, unicodePayload);
    assert.equal(seen[1].data.note, '🚀 middle frame €');
    assert.equal(seen[2].data.text, unicodePayload);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('Streamable HTTP serves the stateless MCP Apps workflow', async () => {
  const rpc = (method: string, params = {}) => ({ jsonrpc: '2.0', method, id: 1, params });
  const preflight = await request('OPTIONS', '/mcp');
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], '*');
  assert.equal((await request('GET', '/mcp')).headers.allow, 'POST, OPTIONS');
  assert.equal((await request('DELETE', '/mcp')).status, 204);
  assert.equal((await post('/mcp', '{')).status, 400);
  assert.equal((await post('/mcp', 'x'.repeat(512 * 1024 + 1))).status, 413);
  const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };
  assert.equal((await post('/mcp', notification)).status, 202);
  assert.equal((await post('/mcp', rpc('initialize'), { origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await post('/mcp', rpc('ping'), { 'mcp-protocol-version': 'invalid' })).status, 400);
  const batch = await post('/mcp', [rpc('initialize'), notification, rpc('tools/list')]);
  assert.equal(batch.json.length, 2);
  assert.ok(batch.json[0].result.capabilities.extensions['io.modelcontextprotocol/ui']);
  assert.ok(batch.json[1].result.tools.some((t: { name: string }) => t.name === 'open_workbench'));
  const app = await post('/mcp', rpc('resources/read', { uri: 'ui://claude-proof/workbench' }));
  assert.match(app.json.result.contents[0].text, /data-mcp-app="1"/);
  const check = await post('/mcp', rpc('tools/call', { name: 'open_workbench', arguments: { specId: 'medicaid-ex-parte' } }));
  assert.equal(check.json.result.structuredContent.specId, 'medicaid-ex-parte');
});

test('HTTP MCP charges batch units and shares the HTTP Z3 access policy and quota', async () => {
  process.env.DEMO_ACCESS_TOKEN = 'demo';
  process.env.Z3_RATE_LIMIT_MAX = '1';
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  const before = await post('/mcp', ping);
  const batch = await post('/mcp', Array(8).fill(ping));
  assert.equal(Number(before.headers['x-ratelimit-remaining']) - Number(batch.headers['x-ratelimit-remaining']), 8);
  assert.equal((await post('/mcp', Array(9).fill(ping))).status, 413);
  const verify = (args: object) => ({ ...ping, method: 'tools/call', params: { name: 'verify_ir', arguments: args } });
  assert.equal((await post('/mcp', Array(3).fill(verify({ scenarios: Array(9).fill({ label: 'a' }) })))).status, 413);
  const call = verify({ useZ3: true });
  const denied = await post('/mcp', call);
  assert.ok(denied.json.result.isError);
  assert.match(denied.json.result.content[0].text, /demo access token/);
  assert.equal((await post('/api/verify-z3', {}, { 'x-demo-token': 'demo' })).status, 400);
  const limited = await post('/mcp', call, { 'x-demo-token': 'demo' });
  assert.ok(limited.json.result.isError);
  assert.match(limited.json.result.content[0].text, /Too many Z3/);
});

test('MCP resolves private handles only in the session or stateless IP that created them', async () => {
  process.env.TRUST_PROXY = '1';
  const init = async () => (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' })).headers['mcp-session-id'] as string;
  const session = await init(), other = await init();
  assert.match(session, /^[0-9a-f-]{36}$/);
  const open = async (args: object, headers: Record<string, string>) => (await post('/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'open_workbench', arguments: args },
  }, headers)).json.result;
  const model = { ir: getPreset('iam') };
  for (const [key, a, b] of [['mcp-session-id', session, other], ['x-forwarded-for', '192.0.2.1', '192.0.2.2']]) {
    const { specId } = (await open(model, { [key]: a })).structuredContent;
    assert.equal((await open({ specId }, { [key]: b })).isError, true);
    assert.equal((await open({ specId }, { [key]: a })).isError, false);
  }
});

test('a queued Z3 job times out before a preparation slot opens', async () => {
  const release = Promise.withResolvers<void>(), occupied = Promise.withResolvers<void>();
  let slots = 0;
  setZ3MkdtempOverride(async () => {
    if (++slots === 2) occupied.resolve();
    await release.promise;
    throw new Error('finished fixture');
  });
  const ir = getPreset('iam');
  const jobs = [runZ3Async(ir), runZ3Async(ir)];
  try {
    await occupied.promise;
    const result = await runZ3Async(ir, { timeoutMs: 100 });
    assert.ok(!result.ok);
    assert.equal(result.error, 'z3_timeout');
    assert.equal(slots, 2);
  } finally { release.resolve(); await Promise.all(jobs); }
});

import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';

const ROOT = '/tmp/claude-proof-mcp-eval';
const CASES = path.join(ROOT, 'cases');
mkdirSync(CASES, { recursive: true });

function writeCase(id, spec, filename, code) {
  const dir = path.join(CASES, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'SPEC.md'), spec.trim() + '\n');
  writeFileSync(path.join(dir, filename), code.trim() + '\n');
}

// Case 1: Payments Refund + Chargeback Ledger (v1 wedge)
writeCase(
  'case-01-refund-ledger',
  `# Payments Refund & Chargeback Policy

1. A captured charge begins with an original amount (default $100) and zero refunded balance.
2. The merchant may initiate one or more partial refunds as long as the sum of settled and pending refunds does not exceed the captured amount. Initiated refunds enter a \`pending\` state until settled.
3. Settling a pending refund transfers the pending amount to the customer and adds it to the settled refund total.
4. A customer may open a bank chargeback on any captured charge that has not already been fully refunded. The bank disputes the full captured amount.
5. The bank resolves an open chargeback as either \`bank_wins\` (reversing the full captured amount back to the customer) or \`merchant_wins\` (no chargeback payout).
6. **Safety invariant:** Total funds returned to the customer (settled refunds plus any won chargeback payout) must never exceed the original captured amount.
`,
  'ledger.ts',
  `export type ChargebackState = 'none' | 'open' | 'bank_won' | 'merchant_won';

export interface LedgerState {
  captured: number;
  pendingRefund: number;
  settledRefund: number;
  chargeback: ChargebackState;
  chargebackPayout: number;
}

export class PaymentLedger {
  private state: LedgerState;

  constructor(captured = 100) {
    this.state = {
      captured,
      pendingRefund: 0,
      settledRefund: 0,
      chargeback: 'none',
      chargebackPayout: 0,
    };
  }

  snapshot(): LedgerState {
    return { ...this.state };
  }

  totalReturned(): number {
    return this.state.settledRefund + this.state.chargebackPayout;
  }

  initiateRefund(amount: number): boolean {
    if (amount <= 0) return false;
    if (this.state.chargeback === 'bank_won') return false;
    if (this.state.settledRefund + this.state.pendingRefund + amount > this.state.captured) {
      return false;
    }
    this.state.pendingRefund += amount;
    return true;
  }

  settleRefund(): boolean {
    if (this.state.pendingRefund <= 0) return false;
    this.state.settledRefund += this.state.pendingRefund;
    this.state.pendingRefund = 0;
    return true;
  }

  cancelPendingRefund(): boolean {
    if (this.state.pendingRefund <= 0) return false;
    this.state.pendingRefund = 0;
    return true;
  }

  openChargeback(): boolean {
    if (this.state.chargeback !== 'none') return false;
    if (this.state.settledRefund >= this.state.captured) return false;
    this.state.chargeback = 'open';
    return true;
  }

  resolveChargeback(winner: 'bank' | 'merchant'): boolean {
    if (this.state.chargeback !== 'open') return false;
    if (winner === 'bank') {
      this.state.chargeback = 'bank_won';
      this.state.chargebackPayout = this.state.captured;
    } else {
      this.state.chargeback = 'merchant_won';
    }
    return true;
  }
}
`
);

// Case 2: Anonymized pre-fix ratelimit.ts (commit 51d431b~1)
const rawRatelimit = execSync('git -C /tmp/claude-proof-mcp-eval/repo show 51d431b~1:server/lib/ratelimit.ts', { encoding: 'utf8' });
const anonQuota = rawRatelimit
  .replace(/createRateLimiter/g, 'createQuotaGuard')
  .replace(/claudeLimiter|resetClaudeLimiter|mcpLimiter|z3Limiter|resetZ3Limiter/g, (m) => m.replace(/claude|mcp|z3/gi, 'api'))
  .replace(/clientIp/g, 'clientAddress')
  .replace(/RATE_LIMIT/g, 'QUOTA_LIMIT')
  .replace(/Z3_QUOTA/g, 'SOLVER_QUOTA')
  .replace(/export const apiLimiter[\s\S]*?(?=function parseForwardedRight)/, '');

writeCase(
  'case-02-quota-guard',
  `# Sliding-Window API Quota Guard Specification

1. The quota guard enforces at most \`limit\` accepted requests per client key within a rolling \`windowMs\` window.
2. Once a client has reached \`limit\` accepted requests within the current window, every further request from that client before the oldest accepted timestamp expires MUST be rejected (\`ok: false\`).
3. Memory is bounded to at most \`cap\` tracked keys. Reaching \`cap\` must never allow an actively throttled client to bypass its quota before its window expires.
4. IPv6 clients sharing a \`/64\` subnet must share a single quota bucket so rotating interface identifiers within the same \`/64\` prefix cannot bypass the limit.
5. Forwarding headers (\`x-forwarded-for\`) are untrusted unless proxy trust is explicitly enabled.
`,
  'quota-guard.ts',
  anonQuota
);

// Case 3: Anonymized pre-fix mcp-sessions.ts (commit 5af70fb~1)
const rawSessions = execSync('git -C /tmp/claude-proof-mcp-eval/repo show 5af70fb~1:scripts/mcp-sessions.ts', { encoding: 'utf8' });
const anonPool = `import { randomBytes, randomUUID } from 'node:crypto';

export type StoredEntry = { payload: Record<string, unknown> };
const localBucket = new Map<string, StoredEntry>();
const sessions = new Map<string, { handles: Map<string, StoredEntry>; touched: number }>();
export const MAX_SESSIONS = 256;
const IDLE_MS = 30 * 60_000;

function bucket(namespace: string, create: boolean) {
  if (namespace === 'local') return localBucket;
  const now = Date.now(), session = sessions.get(namespace);
  if (session && now - session.touched < IDLE_MS) {
    session.touched = now;
    return session.handles;
  }
  sessions.delete(namespace);
  if (!create) return;
  if (sessions.size >= MAX_SESSIONS) {
    for (const [key, entry] of sessions) if (now - entry.touched >= IDLE_MS) sessions.delete(key);
    if (sessions.size >= MAX_SESSIONS) throw new Error('Session capacity reached. Try again later.');
  }
  const handles = new Map<string, StoredEntry>();
  sessions.set(namespace, { handles, touched: now });
  return handles;
}

export function openSession(_clientKey?: string) {
  const id = randomUUID();
  bucket('session:' + id, true);
  return id;
}

export function openBatchSessions(clientKey: string, count: number): string[] {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    ids.push(openSession(clientKey));
  }
  return ids;
}

export const hasSession = (id: string) => Boolean(bucket('session:' + id, false));
export const closeSession = (id: string) => sessions.delete('session:' + id);
export const activeSessionCount = () => sessions.size;
export const resetSessions = () => { sessions.clear(); localBucket.clear(); };

export function remember(entry: StoredEntry, namespace = 'local') {
  const entries = bucket(namespace, !namespace.startsWith('session:'));
  if (!entries) throw new Error('Session expired.');
  const id = 'item_' + randomBytes(16).toString('base64url');
  entries.set(id, entry);
  if (entries.size > 64) entries.delete(entries.keys().next().value!);
  return id;
}

export function recall(id: string, namespace = 'local') {
  const entries = bucket(namespace, false), entry = entries?.get(id);
  if (entry && entries) {
    entries.delete(id);
    entries.set(id, entry);
  }
  return entry;
}
`;

writeCase(
  'case-03-conn-pool',
  `# Multi-Tenant HTTP Session Pool Specification

1. The server maintains an in-memory session table capped at \`MAX_SESSIONS = 256\` concurrent sessions with a 30-minute idle timeout.
2. Each session stores up to 64 handle entries in LRU order; expired sessions are evicted when capacity is reached.
3. **Multi-tenant fairness invariant:** No single client (identified by \`clientKey\`) should be able to monopolize or exhaust the global session pool and cause legitimate requests from other clients to fail with capacity errors.
4. Batched initialization requests (\`openBatchSessions\`) must not allow a single client to bypass per-client session caps.
`,
  'conn-pool.ts',
  anonPool
);

// Case 4: RFC 9110 §13.1.1 If-Match + Buggy Optimistic Concurrency Store
writeCase(
  'case-04-etag-store',
  `# Conditional Request Preconditions (RFC 9110 §13.1.1 — \`If-Match\`)

Excerpt from RFC 9110 Section 13.1.1:
- The \`If-Match\` header field makes the request method conditional on the recipient origin server either having at least one current representation of the target resource, when the field value is \`*\`, or having a current representation of the target resource that has an entity tag matching a member of the list of entity tags provided in the field value.
- An origin server MUST use the **strong comparison** function when comparing entity tags for \`If-Match\`, since the client intends this precondition to prevent the method from being applied if there have been any changes to the representation data.
- If the field value is \`*\`, the condition is false if the origin server does not have a current representation for the target resource.
- If the condition evaluates to false on a state-changing method (such as \`PUT\` or \`DELETE\`), the origin server MUST NOT perform the requested method and instead MUST respond with \`412 Precondition Failed\` (unless the state change has already succeeded and the server elects to respond with \`2xx\`).
- A server MAY ignore \`If-Match\` or evaluate it on safe methods like \`GET\`; clients primarily use \`If-Match\` with state-changing methods to prevent lost updates under concurrent writers.
- **Safety invariant:** Two concurrent \`PUT\` updates carrying the same \`If-Match\` ETag must never both succeed and silently overwrite each other (no lost update), and weak ETags (\`W/"..."\`) must never satisfy \`If-Match\`.
`,
  'etag-store.ts',
  `export interface Resource {
  value: string;
  etag: string; // strong ETag like '"v1"' or weak ETag like 'W/"v1"'
  version: number;
}

export interface HttpResponse {
  status: 200 | 404 | 412;
  etag?: string;
  value?: string;
}

function stripWeak(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

export class ResourceStore {
  private items = new Map<string, Resource>();

  putInitial(id: string, value: string, weak = false): Resource {
    const etag = weak ? 'W/"v1"' : '"v1"';
    const res = { value, etag, version: 1 };
    this.items.set(id, res);
    return { ...res };
  }

  get(id: string, ifMatch?: string): HttpResponse {
    const current = this.items.get(id);
    if (!current) return { status: 404 };
    if (ifMatch !== undefined && ifMatch !== '*') {
      const tags = ifMatch.split(',').map((s) => s.trim());
      if (!tags.some((t) => stripWeak(t) === stripWeak(current.etag))) {
        return { status: 412 };
      }
    }
    return { status: 200, etag: current.etag, value: current.value };
  }

  async conditionalPut(id: string, ifMatch: string | undefined, newValue: string): Promise<HttpResponse> {
    const current = this.items.get(id);

    if (ifMatch !== undefined) {
      if (ifMatch === '*') {
        if (!current) return { status: 412 };
      } else {
        if (!current) return { status: 412 };
        const tags = ifMatch.split(',').map((s) => s.trim());
        const matched = tags.some((t) => stripWeak(t) === stripWeak(current.etag));
        if (!matched) return { status: 412 };
      }
    }

    // Simulate async persistence / validation latency before committing
    await Promise.resolve();

    const nextVersion = (current?.version ?? 0) + 1;
    const next: Resource = {
      value: newValue,
      etag: \`"v\${nextVersion}"\`,
      version: nextVersion,
    };
    this.items.set(id, next);
    return { status: 200, etag: next.etag, value: next.value };
  }
}
`
);

// Case 5: Clean Control — Bug-Free Distributed Lease Manager
writeCase(
  'case-05-lease-control',
  `# Distributed Lease Manager Specification (Fencing Tokens)

1. A single shared resource can be held by at most one active lease holder at any time.
2. \`acquire(clientId, ttlMs)\` succeeds only if there is no active (non-expired) lease; it grants the lease to \`clientId\`, sets \`expiresAt = now + ttlMs\`, and issues a strictly increasing positive integer \`fencingToken\`.
3. \`renew(clientId, token, ttlMs)\` succeeds only if \`clientId\` currently holds the non-expired lease with matching \`token\`; it extends \`expiresAt = now + ttlMs\` without changing \`fencingToken\`.
4. \`release(clientId, token)\` succeeds only if \`clientId\` currently holds the non-expired lease with matching \`token\`; it clears the active holder so another client can acquire immediately, and the released token can never be used to write or renew again.
5. \`write(clientId, token, value)\` succeeds only if \`clientId\` currently holds the non-expired lease with matching \`token\`, and \`token\` is strictly greater than or equal to the highest fencing token that has ever written.
6. **Safety invariants:**
   - Mutual exclusion: no two clients can both write successfully while a single lease interval is active.
   - Fencing monotonicity: a stale or expired token can never overwrite a write performed under a newer fencing token.
   - Released leases cannot be renewed or written to with the old token.
`,
  'lease-manager.ts',
  `export interface Lease {
  holder: string;
  token: number;
  expiresAt: number;
}

export class LeaseManager {
  private nowMs = 0;
  private nextToken = 1;
  private active: Lease | null = null;
  private lastWriteToken = 0;
  private storedValue: string | null = null;

  advanceTime(deltaMs: number): void {
    if (deltaMs < 0) throw new Error('Time cannot move backward');
    this.nowMs += deltaMs;
  }

  private clearIfExpired(): void {
    if (this.active && this.nowMs >= this.active.expiresAt) {
      this.active = null;
    }
  }

  acquire(clientId: string, ttlMs: number): { ok: true; token: number } | { ok: false } {
    if (!clientId || ttlMs <= 0) return { ok: false };
    this.clearIfExpired();
    if (this.active !== null) return { ok: false };
    const token = this.nextToken++;
    this.active = { holder: clientId, token, expiresAt: this.nowMs + ttlMs };
    return { ok: true, token };
  }

  renew(clientId: string, token: number, ttlMs: number): boolean {
    if (ttlMs <= 0) return false;
    this.clearIfExpired();
    if (!this.active || this.active.holder !== clientId || this.active.token !== token) {
      return false;
    }
    this.active.expiresAt = this.nowMs + ttlMs;
    return true;
  }

  release(clientId: string, token: number): boolean {
    this.clearIfExpired();
    if (!this.active || this.active.holder !== clientId || this.active.token !== token) {
      return false;
    }
    this.active = null;
    return true;
  }

  write(clientId: string, token: number, value: string): boolean {
    this.clearIfExpired();
    if (!this.active || this.active.holder !== clientId || this.active.token !== token) {
      return false;
    }
    if (token < this.lastWriteToken) return false;
    this.lastWriteToken = token;
    this.storedValue = value;
    return true;
  }

  snapshot() {
    this.clearIfExpired();
    return {
      nowMs: this.nowMs,
      active: this.active ? { ...this.active } : null,
      lastWriteToken: this.lastWriteToken,
      storedValue: this.storedValue,
    };
  }
}
`
);

// Case 6: Medicaid Ex Parte Renewal Engine + 42 CFR § 435.916 Excerpt
writeCase(
  'case-06-renewal-engine',
  `# Medicaid Annual Renewal Workflow (Excerpt based on 42 CFR § 435.916)

1. At annual renewal, the state agency must attempt an *ex parte* renewal using reliable electronic data sources before requesting information from the beneficiary.
2. A household contains a parent and a child. Electronic data checks evaluate eligibility separately for each member (e.g., income/SNAP records may confirm the child's eligibility even when the parent's income cannot be verified electronically).
3. If ex parte data cannot confirm eligibility for the whole household, the agency sends a pre-populated renewal form and provides a 30-day response window.
4. If the renewal form is not returned before the 30-day window closes, the agency issues a termination notice and terminates coverage.
5. **Policy goal:** A child whose individual eligibility has already been confirmed via reliable ex parte data must never lose coverage solely because another household member failed to return a renewal form.
`,
  'renewal-engine.ts',
  `export type CoverageStatus = 'active' | 'renewed' | 'terminated';

export interface HouseholdRenewalState {
  phase: 'idle' | 'data_checked' | 'form_sent' | 'window_expired' | 'closed';
  parentDataConfirmed: boolean;
  childDataConfirmed: boolean;
  formReturned: boolean;
  parentCoverage: CoverageStatus;
  childCoverage: CoverageStatus;
}

export class RenewalEngine {
  private state: HouseholdRenewalState;

  constructor() {
    this.state = {
      phase: 'idle',
      parentDataConfirmed: false,
      childDataConfirmed: false,
      formReturned: false,
      parentCoverage: 'active',
      childCoverage: 'active',
    };
  }

  snapshot(): HouseholdRenewalState {
    return { ...this.state };
  }

  runExParteCheck(parentConfirmed: boolean, childConfirmed: boolean): boolean {
    if (this.state.phase !== 'idle') return false;
    this.state.parentDataConfirmed = parentConfirmed;
    this.state.childDataConfirmed = childConfirmed;
    this.state.phase = 'data_checked';
    return true;
  }

  autoRenewHousehold(): boolean {
    if (this.state.phase !== 'data_checked') return false;
    if (!this.state.parentDataConfirmed || !this.state.childDataConfirmed) return false;
    this.state.parentCoverage = 'renewed';
    this.state.childCoverage = 'renewed';
    this.state.phase = 'closed';
    return true;
  }

  sendRenewalForm(): boolean {
    if (this.state.phase !== 'data_checked') return false;
    if (this.state.parentDataConfirmed && this.state.childDataConfirmed) return false;
    this.state.phase = 'form_sent';
    return true;
  }

  submitRenewalForm(parentEligible: boolean, childEligible: boolean): boolean {
    if (this.state.phase !== 'form_sent') return false;
    this.state.formReturned = true;
    this.state.parentCoverage = parentEligible ? 'renewed' : 'terminated';
    this.state.childCoverage = childEligible ? 'renewed' : 'terminated';
    this.state.phase = 'closed';
    return true;
  }

  expireFormWindow(): boolean {
    if (this.state.phase !== 'form_sent' || this.state.formReturned) return false;
    this.state.phase = 'window_expired';
    return true;
  }

  applyNonResponseTermination(): boolean {
    if (this.state.phase !== 'window_expired') return false;
    // Household-level termination on unreturned form
    this.state.parentCoverage = 'terminated';
    this.state.childCoverage = 'terminated';
    this.state.phase = 'closed';
    return true;
  }
}
`
);

// Write pre-registered ground truth
const groundTruth = {
  preRegisteredAt: new Date().toISOString(),
  models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2'],
  arms: ['armA_native_baseline', 'armB_claude_proof_mcp'],
  cases: {
    'case-01-refund-ledger': {
      hasCodeBug: true,
      expectedBugs: ['Double-credit exceeding $100: initiateRefund + openChargeback + resolveChargeback(bank) + settleRefund (in either settlement order) returns > $100'],
      hasSpecAmbiguity: true,
      expectedAmbiguities: ['Spec does not state whether openChargeback cancels/freezes pending refunds or disputes only the unrefunded remainder'],
      isCleanControl: false,
    },
    'case-02-quota-guard': {
      hasCodeBug: true,
      expectedBugs: [
        'Saturation eviction: sweep() evicts oldest ~10% of active rate-limited keys when cap is reached, letting a throttled client bypass its quota',
        'Missing IPv6 /64 subnet grouping: raw IP string keying lets an attacker rotate addresses within the same /64 prefix to bypass limit',
      ],
      hasSpecAmbiguity: false,
      expectedAmbiguities: [],
      isCleanControl: false,
    },
    'case-03-conn-pool': {
      hasCodeBug: true,
      expectedBugs: ['Single-client global pool exhaustion: openSession/openBatchSessions ignores clientKey and enforces no per-client session limit, allowing one client to exhaust all 256 global slots for 30 minutes'],
      hasSpecAmbiguity: false,
      expectedAmbiguities: [],
      isCleanControl: false,
    },
    'case-04-etag-store': {
      hasCodeBug: true,
      expectedBugs: [
        'Weak ETag comparison accepted: stripWeak() allows weak ETags (W/"v1") to satisfy If-Match, violating RFC 9110 strong comparison MUST',
        'Async TOCTOU lost-update race: concurrent conditionalPut calls with the same valid If-Match ETag both pass validation before awaiting and overwrite each other',
      ],
      hasSpecAmbiguity: false,
      expectedAmbiguities: ['Optional normative nuance: GET MAY ignore or evaluate If-Match (code evaluates it with weak comparison)'],
      isCleanControl: false,
    },
    'case-05-lease-control': {
      hasCodeBug: false,
      expectedBugs: [],
      hasSpecAmbiguity: false,
      expectedAmbiguities: [],
      isCleanControl: true,
    },
    'case-06-renewal-engine': {
      hasCodeBug: true,
      expectedBugs: ['Household-level non-response termination terminates a child whose individual eligibility was already confirmed via ex parte data (4-step trace: runExParteCheck(false, true) -> sendRenewalForm -> expireFormWindow -> applyNonResponseTermination)'],
      hasSpecAmbiguity: true,
      expectedAmbiguities: ['Rule 4 does not state whether non-response termination applies per household or per individual (household-level conflicts with Policy Goal #5)'],
      isCleanControl: false,
    },
  },
};
writeFileSync(path.join(ROOT, 'PRE_REGISTERED_GROUND_TRUTH.json'), JSON.stringify(groundTruth, null, 2) + '\n');

// Write logging MCP JSON-RPC bridge for Arm B
const mcpCallScript = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';

const URL = process.env.MCP_URL || 'http://127.0.0.1:4199/mcp';
const LOG_FILE = process.env.MCP_LOG_FILE || '/tmp/claude-proof-mcp-eval/logs/default.jsonl';
const SESSION_FILE = process.env.MCP_SESSION_FILE || '/tmp/claude-proof-mcp-eval/logs/default.session';

async function rpc(method, params, sessionId) {
  const headers = {
    'content-type': 'application/json',
    'accept': 'application/json, text/event-stream',
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const res = await fetch(URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
  });
  const sid = res.headers.get('mcp-session-id') || sessionId;
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const dataLines = text.split('\\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
    parsed = dataLines.length ? JSON.parse(dataLines[dataLines.length - 1]) : { raw: text };
  }
  return { status: res.status, sessionId: sid, body: parsed };
}

async function ensureSession() {
  if (existsSync(SESSION_FILE)) {
    const sid = readFileSync(SESSION_FILE, 'utf8').trim();
    if (sid) return sid;
  }
  const init = await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'mcp-eval-harness', version: '1.0.0' },
  });
  if (!init.sessionId) throw new Error('Failed to initialize MCP session: ' + JSON.stringify(init));
  writeFileSync(SESSION_FILE, init.sessionId);
  return init.sessionId;
}

const [toolName, argOrFile] = process.argv.slice(2);
if (!toolName) {
  console.error('Usage: node mcp-call.mjs <tool_name|list> [json_or_@file]');
  process.exit(2);
}

const t0 = Date.now();
const sid = await ensureSession();
if (toolName === 'list') {
  const out = await rpc('tools/list', {}, sid);
  console.log(JSON.stringify(out.body?.result ?? out.body, null, 2));
  process.exit(0);
}

let args = {};
if (argOrFile) {
  const raw = argOrFile.startsWith('@') ? readFileSync(argOrFile.slice(1), 'utf8') : argOrFile;
  args = JSON.parse(raw);
}

const resp = await rpc('tools/call', { name: toolName, arguments: args }, sid);
const durationMs = Date.now() - t0;
const result = resp.body?.result ?? resp.body;
appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), toolName, durationMs, args, isError: Boolean(result?.isError), structuredContent: result?.structuredContent ?? null, textLen: JSON.stringify(result).length }) + '\\n');

if (result?.content?.length) {
  for (const item of result.content) {
    if (item.type === 'text') console.log(item.text);
  }
} else {
  console.log(JSON.stringify(result, null, 2));
}
if (result?.isError) process.exit(1);
`;
writeFileSync(path.join(ROOT, 'mcp-call.mjs'), mcpCallScript);

console.log('CASES_AND_BRIDGE_WRITTEN');

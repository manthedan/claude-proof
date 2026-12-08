#!/usr/bin/env node
import type { VerifyOptions, Diagnostic, Reading, IR } from '../shared/types.ts';
import { normalizeIR, validateIR, validateParamOverrides, validateRawIRContainers, applyConfig } from '../shared/ir.ts';
import { verify, proposeFix, stepActionIds } from '../shared/solver.ts';
import { diffIR, mustReach } from '../shared/algebra.ts';
import { runGate } from '../shared/gate.ts';
import { MAX_SPEC_CHARS, formalizePipeline, type FormalizeProgressEvent } from '../server/lib/formalize.ts';
import { isLive, callClaude } from '../server/lib/claude.ts';
import type { ModelCall } from '../server/lib/roundtrip.ts';
import { createSpecStore, specsDir as defaultSpecsDir } from '../server/lib/spec-store.ts';
import {
  type HandoffOptions, generateHandoff, extractContractDigestHeader, extractSpecDigest, base64ToUtf8, sha256Hex,
} from '../shared/codegen.ts';
import { pyName, pyVal } from '../shared/codegen-expressions.ts';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { findSensitiveGuards, findAtomicFolds, checkSpecTeeth } from '../shared/probes.ts';
import { checkMcpModel } from '../server/lib/mcp-model-check.ts';
import { runZ3Async } from '../server/lib/z3-service.ts';
import path from 'node:path';
import { createInterface } from 'node:readline';

export { MCP_Z3_TIMEOUT_MS } from './z3-runner.ts';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const UI_URI = 'ui://claude-proof/workbench';
const UI_MIME = 'text/html;profile=mcp-app';
const uiMeta = { ui: { resourceUri: UI_URI } };
const GUIDE_URI = 'claude-proof://guide/ir-authoring';
const SPEC_URI_PREFIX = 'claude-proof://specs/';
const SPEC_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const IR_AUTHORING_GUIDE = `# Claude Proof IR Authoring Guide

Author transition-system IR JSON directly and validate/verify it locally with \`gate_spec\`, \`verify_ir\`, \`propose_fix\`, \`diff_specs\`, \`must_reach\`, and \`generate_handoff\` (no \`ANTHROPIC_API_KEY\` required).

1. Author IR from the user's English rules.
2. Run gate_spec and repair blocking diagnostics.
3. Run run_faithfulness_probes. Compare candidates against the prose and turn genuine unstated assumptions into A-vs-B questions.
4. Run verify_ir, then open_workbench so the user can settle those questions.

## Top-Level Fields

- \`title\` (required string), \`id\` (slug), \`domain\`, \`summary\`, \`depth\` (BFS bound \`1..40\`, default \`10\`).
- \`sourceClauses\`: \`[{ id, text }]\` — verbatim English clauses; literal values may use \`{param}\` placeholders. Every clause must be referenced by a \`clauseId\` or listed in \`unsupportedClauses\`.
- \`unsupportedClauses\`: \`[{ clauseId, text, reason }]\` — unmodeled rules with explicit reasons (never silently drop clauses).
- \`vars\`: \`[{ name, type, init, min?, max?, values?, label?, unit?, clauseId? }]\` — \`type\` is \`"int"\` (requires integer \`min\`/\`max\`; \`init\` may be an int or parameter expression), \`"bool"\`, or \`"enum"\` (requires \`values: string[]\`).
- \`params\`: \`[{ name, type, value, min?, max?, step?, label?, unit?, clauseId? }]\` — tunable \`"int"\` or \`"bool"\` constants; every declared param must be referenced in the model.
- \`assumptions\`: \`[{ id, question, clauseId?, label?, yesLabel?, noLabel?, defaultState?, lean? }]\` — boolean switches (\`"unknown" | "yes" | "no"\`, default \`"unknown"\`); up to 6 open assumptions are branched exhaustively.
- \`actions\`: \`[{ id, guardExpr, effects: [{ var, expr }], label?, clauseId?, description? }]\` — \`guardExpr\` must be boolean; \`effects\` evaluate simultaneously against pre-state and must stay within integer \`[min, max]\` without clipping.
- \`invariants\`: \`[{ id, kind, expr, name?, english?, clauseId? }]\` — \`kind\` is \`"state" | "step" | "terminal"\`.

Choose a depth that covers the longest relevant scenario, usually 10–18 actions. In guards, effects, and invariants use each assumption id directly as a boolean identifier. In prose, {param} includes its unit, so omit the unit word immediately after it.
Optional diagram: { entities: [{ id, label, vars }], edges: [{ actionId, from, to, label, kind }] }. Edge endpoints reference entity IDs.

## Expression Syntax (Exact Rational)

- **Arithmetic:** \`+\`, \`-\`, \`*\`, \`/\`, \`%\`, unary \`-\` (exact rational arithmetic; division/modulo by zero is an error; integer var effects must evaluate to exact integers within \`[min, max]\`).
- **Comparisons:** \`==\`, \`!=\`, \`<\`, \`<=\`, \`>\`, \`>=\` (\`=\` is forbidden; enum literals use single quotes, e.g. \`status == 'open'\`).
- **Logic:** \`&&\` / \`and\`, \`||\` / \`or\`, \`!\` / \`not\`.
- **Conditionals & built-ins:** \`c ? a : b\`, \`if(c, a, b)\`, \`min(a, b, ...)\`, \`max(a, b, ...)\`, \`abs(x)\`, \`floor(x)\`, \`ceil(x)\`.
- **Reserved names** (cannot name vars/params/assumptions): \`true\`, \`false\`, \`and\`, \`or\`, \`not\`, \`min\`, \`max\`, \`abs\`, \`floor\`, \`ceil\`, \`if\`, \`action\`.

## Invariant Conventions

- \`state\`: holds on the initial state and every reachable state. Uses current var names, params, and assumptions. Keep integer bounds wider than the safety threshold so the invariant is not domain-trapped.
- \`step\`: holds on every executed transition. Uses \`prev_<var>\` (pre-state), \`next_<var>\` (post-state), \`action\` (fired action id string, e.g. \`action == 'withdraw'\`), params, and assumptions. Requires at least one reachable transition (non-vacuous).
- \`terminal\`: holds in genuine terminal states (reachable states where no action guard is enabled). Uses current var names, params, and assumptions. Requires at least one reachable terminal state (non-vacuous).

## Worked Example (Passes \`gate_spec\` + \`verify_ir\`)

\`\`\`json
{
  "id": "wallet_withdrawal",
  "title": "Bounded Wallet Withdrawal",
  "domain": "finance",
  "summary": "An open wallet allows withdrawals of the daily cap while funds permit and can be closed at any time.",
  "depth": 6,
  "sourceClauses": [
    { "id": "c1", "text": "The wallet starts open with a balance of {initial_balance} and a withdrawal cap of {daily_cap}." },
    { "id": "c2", "text": "While open with balance at least {daily_cap}, the owner may withdraw {daily_cap}, or close the wallet." },
    { "id": "c3", "text": "Balance must never go negative, every withdrawal strictly reduces balance, and at rest the wallet is closed." },
    { "id": "c4", "text": "Audit logs are retained for 7 years." }
  ],
  "unsupportedClauses": [
    { "clauseId": "c4", "text": "Audit logs are retained for 7 years.", "reason": "Long-term log retention is outside the discrete transition model." }
  ],
  "vars": [
    { "name": "status", "label": "Status", "type": "enum", "values": ["open", "closed"], "init": "open", "clauseId": "c1" },
    { "name": "balance", "label": "Balance", "type": "int", "init": "initial_balance", "min": -100, "max": 100, "unit": "$", "clauseId": "c1" }
  ],
  "params": [
    { "name": "initial_balance", "label": "Initial balance", "type": "int", "value": 60, "min": 20, "max": 100, "step": 20, "unit": "$", "clauseId": "c1" },
    { "name": "daily_cap", "label": "Daily cap", "type": "int", "value": 40, "min": 10, "max": 60, "step": 10, "unit": "$", "clauseId": "c1" }
  ],
  "assumptions": [],
  "actions": [
    {
      "id": "withdraw",
      "label": "Withdraw daily cap",
      "clauseId": "c2",
      "guardExpr": "status == 'open' && balance >= daily_cap",
      "effects": [{ "var": "balance", "expr": "balance - daily_cap" }]
    },
    {
      "id": "close",
      "label": "Close wallet",
      "clauseId": "c2",
      "guardExpr": "status == 'open'",
      "effects": [{ "var": "status", "expr": "'closed'" }]
    }
  ],
  "invariants": [
    { "id": "non_negative", "name": "Balance stays non-negative", "kind": "state", "english": "Balance is never negative.", "clauseId": "c3", "expr": "balance >= 0" },
    { "id": "withdraw_reduces", "name": "Withdrawal reduces balance", "kind": "step", "english": "Every withdrawal strictly reduces balance.", "clauseId": "c3", "expr": "action != 'withdraw' || next_balance < prev_balance" },
    { "id": "closed_at_rest", "name": "Closed at rest", "kind": "terminal", "english": "When no actions remain, the wallet is closed.", "clauseId": "c3", "expr": "status == 'closed' && balance <= initial_balance" }
  ]
}
\`\`\`
`;

const s = (description?: string, extra: Record<string, unknown> = {}) => ({ type: 'string', ...(description ? { description } : {}), ...extra });
const en = (values: string[]) => s(undefined, { enum: values });
const n = (description?: string) => ({ type: 'integer', ...(description ? { description } : {}) });
const b = (description?: string) => ({ type: 'boolean', ...(description ? { description } : {}) });
const arr = (items: Record<string, unknown>, description?: string) => ({ type: 'array', items, ...(description ? { description } : {}) });
const obj = (properties: Record<string, unknown>, required?: string[], description?: string) => ({
  type: 'object', ...(description ? { description } : {}), properties, ...(required ? { required } : {}),
});

const IR_INPUT_SCHEMA = obj({
  id: s(), title: s('Specification title.'), domain: s(), summary: s(), depth: n('BFS depth bound (1..40, default 10).'),
  diagram: obj({
    entities: arr(obj({ id: s(), label: s(), vars: arr(s()) })),
    edges: arr(obj({ actionId: s(), from: s(), to: s(), label: s(), kind: en(['flow', 'retry']) })),
  }),
  sourceClauses: arr(obj({ id: s(), text: s() }, ['id', 'text'])),
  unsupportedClauses: arr(obj({ clauseId: s(), text: s(), reason: s() }, ['clauseId', 'text', 'reason'])),
  vars: arr(obj({
    name: s(), label: s(), type: en(['int', 'bool', 'enum']), init: { description: 'Initial value (int, bool, or enum string).' },
    min: n(), max: n(), values: arr(s()), unit: s(), clauseId: s(),
  }, ['name', 'type', 'init'])),
  params: arr(obj({
    name: s(), label: s(), type: en(['int', 'bool']), value: { description: 'Integer or boolean.' },
    min: n(), max: n(), step: n(), unit: s(), clauseId: s(),
  }, ['name', 'type', 'value'])),
  assumptions: arr(obj({
    id: s(), clauseId: s(), label: s(), question: s(), yesLabel: s(), noLabel: s(), defaultState: en(['unknown', 'yes', 'no']), lean: b(),
  }, ['id', 'question'])),
  actions: arr(obj({
    id: s(), label: s(), clauseId: s(), description: s(), guardExpr: s(), effects: arr(obj({ var: s(), expr: s() }, ['var', 'expr'])),
  }, ['id', 'guardExpr', 'effects'])),
  invariants: arr(obj({
    id: s(), name: s(), kind: en(['state', 'step', 'terminal']), english: s(), clauseId: s(), expr: s(),
  }, ['id', 'kind', 'expr'])),
}, ['title', 'vars', 'actions', 'invariants'], 'Claude Proof transition-system IR JSON.');

const verifyOpts = {
  assumptions: { type: 'object', description: 'Assumption overrides (id -> "yes" | "no" | "unknown").' },
  params: { type: 'object', description: 'Parameter overrides (name -> int | bool).' },
  depth: n('Optional BFS depth bound (1..40).'),
};
const tool = (name: string, description: string, required: string[], properties: Record<string, unknown>) => ({ name, description, ...(name === 'formalize_spec' ? {} : { annotations: { readOnlyHint: true, idempotentHint: true } }), ...(['verify_ir', 'formalize_spec', 'open_workbench'].includes(name) ? { _meta: uiMeta } : {}), inputSchema: obj(properties, required) });

export const MCP_TOOLS = [
  tool('verify_ir', 'Validate and model-check a Claude Proof IR JSON; set useZ3: true to reconcile with Z3 k-induction.',
    ['ir'], { ir: IR_INPUT_SCHEMA, ...verifyOpts, useZ3: b('Run Z3 (--inductive) and reconcile verdicts.') }),
  tool('gate_spec', 'Run structural, coverage, parameter-faithfulness, unused-param, and vacuity gates on an IR JSON.',
    ['ir'], { ir: IR_INPUT_SCHEMA, sourceText: s('Optional English source text.'), ...verifyOpts }),
  tool('propose_fix', 'Deterministically search for the smallest verified rule edit that proves all invariants.',
    ['ir'], { ir: IR_INPUT_SCHEMA, ...verifyOpts }),
  tool('formalize_spec', 'Compile a plain-English spec into a validated IR (requires server ANTHROPIC_API_KEY).',
    ['spec'], { spec: s(`Plain-English spec (max ${MAX_SPEC_CHARS} chars).`), maxRepairs: n('0..4, default 2.'), checkFaithfulness: b(), includeDiagram: b() }),
  tool('generate_handoff', 'Generate SPEC.md, model_z3.py, full-file-locked test_model.py, sut_adapter.py, and SHA-256 contractDigest.',
    ['ir'], { ir: IR_INPUT_SCHEMA, ...verifyOpts, omittedSentences: arr(s()) }),
  tool('verify_contract_digest', 'Cross-check SPEC.md and full-file-locked test_model.py against # CONTRACT_SHA256 and optional expectedDigest.',
    ['specMd', 'testModelPy'], { specMd: s(), testModelPy: s(), expectedDigest: s('Optional 16-hex or 64-hex pinned digest.') }),
  tool('diff_specs', 'Semantically diff two IR revisions over guards, observable state, and invariants via product-IR model checking.',
    ['irA', 'irB'], { irA: IR_INPUT_SCHEMA, irB: IR_INPUT_SCHEMA, observableVars: arr(s()), ...verifyOpts }),
  tool('must_reach', 'Check existential reachability of a boolean state predicate via !(expr) safety duality.',
    ['ir', 'expr'], { ir: IR_INPUT_SCHEMA, expr: s('Boolean state expression.'), ...verifyOpts }),
  tool('open_workbench', 'Open a check in the interactive workbench. Supply exactly one of specId or ir.', [], { specId: s(), ir: IR_INPUT_SCHEMA }),
  tool('run_faithfulness_probes', 'Probe guard sensitivity, atomic folds and invariant mutation resistance.', ['ir'], { ir: IR_INPUT_SCHEMA }),
];

const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);
const isPlain = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v)));

function parseLockedDict<T>(src: string, name: string, kind: string, re: RegExp, map: (m: RegExpExecArray) => [string, T], expected: Set<string>, reasons: string[]) {
  const block = new RegExp(`^${name} = \\{([\\s\\S]*?)^\\}$`, 'm').exec(src)?.[1] ?? null;
  if (block === null) {
    reasons.push(`test_model.py is missing ${name} block.`);
    return null;
  }
  const out = new Map<string, T>();
  for (const raw of block.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const m = re.exec(line);
    if (!m) reasons.push(`Unrecognized entry in locked ${name}: "${line}".`);
    else out.set(...map(m));
  }
  for (const k of out.keys()) if (!expected.has(k)) reasons.push(`Unexpected extra ${kind} "${k}" in locked ${name}.`);
  return out;
}

interface LockedContract {
  params?: { name: string; value: number | boolean }[];
  actions?: { id: string; guardPy: string; effects: { var: string; py: string }[] }[];
  invariants?: { id: string; py: string }[];
}

export function verifyContractDigest(specMd: string, testModelPy: string, expectedDigestOpt?: string) {
  const reasons: string[] = [];
  const req = (cond: unknown, msg: string) => { if (!cond) reasons.push(msg); };
  const py = testModelPy.replace(/\r\n/g, '\n');
  const pinned = typeof expectedDigestOpt === 'string' && expectedDigestOpt.trim().length > 0;
  const note = pinned ? undefined
    : 'Self-consistency check only: no expectedDigest was supplied. Pass expectedDigest from generate_handoff to pin these files against a prior handoff.';
  const reply = (valid: boolean, recordedDigest: string | null, computedDigest: string | null, specDigest: string | null, errs = reasons) => ({
    ok: true, valid, pinned, verificationMode: pinned ? ('pinned' as const) : ('self_consistency_only' as const),
    ...(note ? { note } : {}), expectedDigest: pinned ? expectedDigestOpt!.trim().toLowerCase() : recordedDigest,
    recordedDigest, computedDigest, specDigest, reasons: errs,
  });

  const header = extractContractDigestHeader(py);
  const b64 = /^CONTRACT_STATEMENTS_B64 = "([A-Za-z0-9+/=]+)"$/m.exec(py)?.[1];
  const specSha = /^SPEC_MD_SHA256 = "([0-9a-f]{64})"$/m.exec(py)?.[1];
  const specInfo = extractSpecDigest(specMd);
  if (!header.ok) reasons.push(header.reason);
  req(b64, 'test_model.py is missing CONTRACT_STATEMENTS_B64.');
  req(specSha, 'test_model.py is missing SPEC_MD_SHA256.');
  if (!specInfo.ok) reasons.push(specInfo.reason);
  if (reasons.length) return reply(false, header.ok ? header.recordedDigest : null, null, specInfo.ok ? specInfo.specDigest : null);

  const { recordedDigest, bodyWithoutHeader: body } = header as { ok: true; recordedDigest: string; bodyWithoutHeader: string };
  const { specDigest, canonicalSpec } = specInfo as { ok: true; specDigest: string; canonicalSpec: string };
  let locked: LockedContract;
  try { locked = JSON.parse(base64ToUtf8(b64!)) as LockedContract; }
  catch { return reply(false, recordedDigest, null, specDigest, ['CONTRACT_STATEMENTS_B64 does not decode to valid UTF-8 JSON.']); }

  const computedDigest = sha256Hex(body), computedSpec = sha256Hex(canonicalSpec);
  req(computedDigest === recordedDigest, `CONTRACT_SHA256 mismatch: header ${recordedDigest} vs computed ${computedDigest} (test_model.py was modified).`);
  req(computedSpec === specSha, `SPEC.md content mismatch: SPEC_MD_SHA256 ${specSha} vs ${computedSpec} (SPEC.md was modified).`);
  req(specDigest === computedDigest.slice(0, 16), `SPEC.md digest ${specDigest} does not match computed contract digest ${computedDigest.slice(0, 16)}.`);
  req(specDigest === recordedDigest.slice(0, 16), `SPEC.md digest ${specDigest} does not match test_model.py ${recordedDigest.slice(0, 16)}.`);

  if (pinned) {
    const want = expectedDigestOpt!.trim().toLowerCase();
    if (!/^[0-9a-f]{16}$|^[0-9a-f]{64}$/.test(want)) reasons.push(`expectedDigest must be 16 or 64 lowercase hex characters, got "${expectedDigestOpt}".`);
    else {
      const eq = (d: string) => (want.length === 64 ? d === want : d.startsWith(want));
      req(eq(computedDigest), `expectedDigest ${want} does not match computed digest ${computedDigest}.`);
      req(eq(recordedDigest), `expectedDigest ${want} does not match test_model.py CONTRACT_SHA256 ${recordedDigest}.`);
      req(specDigest === want.slice(0, 16), `expectedDigest ${want.slice(0, 16)} does not match SPEC.md digest ${specDigest}.`);
    }
  }

  if (Array.isArray(locked.params)) {
    const actual = parseLockedDict(body, 'PARAMS', 'param', /^"([^"]+)":\s*(True|False|-?\d+),?$/, (m) => [m[1], m[2]],
      new Set(locked.params.map((p) => p.name)), reasons);
    if (actual) for (const p of locked.params) {
      req(actual.get(p.name) === pyVal(p.value), `Locked param "${p.name}" (${actual.get(p.name) ?? 'missing'}) does not match CONTRACT_STATEMENTS_B64 (${pyVal(p.value)}).`);
    }
  }
  if (Array.isArray(locked.actions)) {
    const actual = parseLockedDict(body, 'ACTIONS', 'action', /^"([^"]+)":\s*\(([A-Za-z0-9_]+),\s*([A-Za-z0-9_]+)\),?$/,
      (m) => [m[1], [m[2], m[3]] as [string, string]], new Set(locked.actions.map((a) => a.id)), reasons);
    if (actual) for (const act of locked.actions) {
      const fn = pyName(act.id), pair = actual.get(act.id);
      req(pair?.[0] === `guard_${fn}` && pair[1] === `effects_${fn}`, `Locked action "${act.id}" in ACTIONS does not bind (guard_${fn}, effects_${fn}).`);
      req(new RegExp(`^def guard_${fn}\\(s, P, A\\):\\n([ \\t]+return .+)$`, 'm').exec(body)?.[1].trim() === `return ${act.guardPy}`,
        `Locked action guard "${act.id}" in test_model.py does not match CONTRACT_STATEMENTS_B64.`);
      const em = new RegExp(`^def effects_${fn}\\(s, P, A\\):\\n([ \\t]+return \\{[\\s\\S]*?^[ \\t]+\\})$`, 'm').exec(body);
      const want = ['return {', ...act.effects.map((e) => `${JSON.stringify(e.var)}: _fit(${JSON.stringify(e.var)}, ${e.py}),`), '}'];
      const got = em ? em[1].split('\n').map((l) => l.trim()).filter(Boolean) : null;
      req(got?.length === want.length && got.every((l, i) => l === want[i]), `Locked action effects "${act.id}" in test_model.py does not match CONTRACT_STATEMENTS_B64.`);
    }
  }
  for (const inv of locked.invariants ?? []) {
    req(new RegExp(`^def inv_${pyName(inv.id)}\\([^)]*\\):\\n([ \\t]+return .+)$`, 'm').exec(body)?.[1].trim() === `return ${inv.py}`,
      `Locked invariant "${inv.id}" in test_model.py does not match CONTRACT_STATEMENTS_B64.`);
  }
  return reply(reasons.length === 0, recordedDigest, computedDigest, specDigest);
}

interface RpcRequest { jsonrpc?: unknown; id?: string | number | null; method?: unknown; params?: Record<string, unknown> }
interface RpcResponse { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } }
type Prepared = { ok: true; ir: IR; warnings: Diagnostic[]; opts: VerifyOptions };

function prepareIr(args: Record<string, unknown>, field: 'ir' | 'irA' | 'irB' = 'ir', allowInvalid = false): Prepared | { ok: false; [k: string]: unknown } {
  if (!isPlain(args[field])) {
    const message = `"${field}" is required and must be a JSON object describing a Claude Proof IR.`;
    return { ok: false, error: 'missing_ir', message, diagnostics: [{ path: field, code: 'missing_ir', message }] };
  }
  const diagnostics: Diagnostic[] = [], opts: VerifyOptions = {};
  for (const key of ['assumptions', 'params'] as const) {
    if (args[key] === undefined) continue;
    if (!isPlain(args[key])) diagnostics.push({ path: key, code: 'schema', message: `${key} overrides must be a plain object` });
    else if (key === 'assumptions') opts.assumptions = args[key] as Record<string, Reading>;
    else opts.params = args[key] as Record<string, number | boolean>;
  }
  if (typeof args.depth === 'number' && Number.isInteger(args.depth)) opts.depth = args.depth;
  if (diagnostics.length) return { ok: false, diagnostics };
  if (!allowInvalid) {
    const containerErrors = validateRawIRContainers(args[field]);
    if (containerErrors.length) return { ok: false, diagnostics: containerErrors };
  }
  const raw = normalizeIR(args[field]), baseVal = validateIR(raw);
  if (!baseVal.ok) return allowInvalid ? { ok: true, ir: raw as IR, warnings: baseVal.warnings, opts } : { ok: false, diagnostics: baseVal.errors };
  const paramErrors = validateParamOverrides(raw as IR, opts.params);
  if (paramErrors.length) return { ok: false, diagnostics: paramErrors };
  const effective = applyConfig(raw as IR, opts), effVal = validateIR(effective);
  if (!effVal.ok && !allowInvalid) return { ok: false, diagnostics: effVal.errors };
  return { ok: true, ir: effective, warnings: effVal.warnings, opts };
}

export type RpcNotify = (notification: Record<string, unknown>) => void;
export interface RpcOptions {
  remote?: boolean;
  notify?: RpcNotify;
  callModel?: ModelCall;
  specsDir?: string;
}

type Args = Record<string, unknown>;
interface ToolContext {
  specsDir?: string;
  remote?: boolean;
  notify?: RpcNotify;
  progressToken?: string | number;
  callModel?: ModelCall;
}
type Handler = (args: Args, ctx: ToolContext) => Promise<Record<string, unknown>> | Record<string, unknown>;
const withIr = (fn: (prep: Prepared, args: Args) => ReturnType<Handler>, allowInvalid = false): Handler => (args) => {
  const prep = prepareIr(args, 'ir', allowInvalid);
  return prep.ok ? fn(prep, args) : prep;
};

const PHASE_MESSAGES: Record<string, string> = {
  formalize: 'formalize: compiling specification into IR',
  abstain: 'abstain: accounting for unmodeled clauses',
  faithfulness_probe: 'faithfulness_probe: probing guard sensitivity',
  faithfulness_audit: 'faithfulness_audit: auditing sensitive guards',
  round_trip: 'round_trip: checking English round-trip faithfulness',
  spec_teeth: 'spec_teeth: checking invariant mutation resistance',
};

function makeProgressReporter(
  notify: RpcNotify,
  progressToken: string | number,
  cfg: { maxRepairs: number; checkFaithfulness: boolean; includeDiagram: boolean; roundTrip: boolean },
) {
  let step = 0;
  const plannedTotal = 4 + cfg.maxRepairs + (cfg.checkFaithfulness ? 2 : 0) + (cfg.roundTrip ? 1 : 0) + (cfg.includeDiagram ? 1 : 0);
  return (event: FormalizeProgressEvent) => {
    let message: string | null = null;
    if (event.type === 'phase') {
      if (event.phase === 'repair') message = `repair (pass ${event.pass})${event.detail ? `: ${event.detail}` : ''}`;
      else if (event.phase === 'faithfulness_audit' && event.detail) message = `faithfulness_audit: ${event.detail}`;
      else message = PHASE_MESSAGES[event.phase] ?? event.phase;
    } else if (event.type === 'ir_ready') {
      message = 'ir_ready: verified IR ready';
    } else if (event.type === 'diagram') {
      message = 'diagram: architecture diagram generated';
    }
    if (!message) return;
    step += 1;
    notify({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken, progress: step, total: Math.max(plannedTotal, step), message },
    });
  };
}

const TOOL_HANDLERS: Record<string, Handler> = {
  async open_workbench(args, ctx) {
    if ((args.specId !== undefined) === (args.ir !== undefined)) return { ok: false, error: 'Supply either specId or ir.' };
    let ir = args.ir;
    if (args.specId !== undefined) {
      if (typeof args.specId !== 'string' || !SPEC_ID_RE.test(args.specId)) return { ok: false, error: 'Invalid specId.' };
      ir = (await createSpecStore({ dir: ctx.specsDir ?? defaultSpecsDir }).list(args.specId)).specs[0]?.ir;
      if (!ir) return { ok: false, error: 'Unknown specId.' };
    }
    const prep = prepareIr({ ir });
    if (!prep.ok) return prep;
    const result = verify(prep.ir);
    return { ok: result.ok, verdict: result.ok ? result.verdict : null,
      openQuestions: prep.ir.assumptions.filter(a => a.defaultState === 'unknown').map(({ id, question }) => ({ id, question })),
      counterexamples: result.ok ? result.invariants.flatMap(v => v.violation ? [{ id: v.id, name: v.name, assumptions: v.violation.assign, actions: stepActionIds(v.violation.steps) }] : []) : [],
      structuredContent: { ir: prep.ir, specId: args.specId ?? null, result } };
  },
  run_faithfulness_probes: withIr(({ ir }) => {
    const opts = { baseline: verify(ir), maxMs: Infinity };
    const { baseline, ms, ...guards } = findSensitiveGuards(ir, opts);
    const { baseline: foldBase, ms: foldMs, ...folds } = findAtomicFolds(ir, opts);
    const { baseline: teethBase, ms: teethMs, ...specTeeth } = checkSpecTeeth(ir, opts);
    return { ok: guards.ok && folds.ok && specTeeth.ok, guards, folds, specTeeth };
  }),
  verify_ir: withIr(async (prep, args) => {
    const job = args.useZ3 === true ? await runZ3Async(prep.ir, { includeModelCheck: true }) : null;
    if (job && !job.modelCheck) return { ok: false, error: job.ok ? 'z3_error' : job.error, message: job.ok ? 'Missing verification result.' : job.message };
    const { result, issues, question: q } = job?.modelCheck ?? checkMcpModel(prep.ir);
    if (!result.ok) return { ok: false, diagnostics: result.errors };
    let verdict: string = result.verdict, counts = { ...result.counts };
    let invariants = result.invariants.map((v) => ({
      id: v.id, name: v.name, status: v.status as string, brokenIn: v.brokenIn, branches: v.branches, hinges: v.hinges,
      shortestCounterexample: v.counterexample ? stepActionIds(v.counterexample.steps) : null,
    }));
    let reconciliation: Record<string, unknown> | undefined;
    let receipt: unknown = null;
    if (job) {
      const { modelCheck, ...z3 } = job;
      receipt = z3;
      if (!z3.ok) reconciliation = z3.error === 'z3_unavailable'
        ? { usedZ3: true, z3Available: false, reason: z3.message }
        : { usedZ3: true, z3Available: true, error: z3.message };
      else {
        invariants = invariants.map((item, i) => ({ ...item, status: z3.invariants[i].reconciled }));
        counts = { proven: 0, bounded: 0, broken: 0, ambiguous: 0, error: 0, incomplete: 0 };
        for (const { status: st } of invariants) if (Object.hasOwn(counts, st)) counts[st as keyof typeof counts]++;
        verdict = z3.reconciled;
        reconciliation = {
          usedZ3: true, z3Available: true, jsVerdict: result.verdict, z3Verdicts: Object.fromEntries(z3.invariants.map(v => [v.id, v.z3Status])),
          inductive: z3.inductive, horizon: z3.horizon, reconciledVerdict: verdict,
        };
      }
    }
    return {
      structuredContent: { ir: prep.ir, result, z3: receipt },
      ok: true, verdict, counts, exhaustive: result.exhaustive, complete: result.complete, statesExplored: result.statesExplored,
      depth: result.depth, invariants, warnings: result.warnings, diagnostics: [...prep.warnings, ...issues],
      question: q ? { assumptionId: q.assumptionId, headline: q.headline, question: q.question, breaksIf: q.breaksIf } : null,
      ...(reconciliation ? { reconciliation } : {}),
    };
  }),
  gate_spec: withIr((prep, args) => {
    const gate = runGate(prep.ir, { sourceText: typeof args.sourceText === 'string' ? args.sourceText : undefined });
    return {
      ok: true, valid: gate.ok, clean: gate.clean, blockingCount: gate.diagnostics.filter((d) => d.blocking).length,
      diagnostics: gate.diagnostics, verdict: gate.result?.ok ? gate.result.verdict : null,
    };
  }, true),
  propose_fix: withIr((prep) => {
    const { found, fix, alternatives, reason, tried, ms } = proposeFix(prep.ir);
    return { ok: true, found, fix, alternatives, reason, tried, ms };
  }),
  async formalize_spec(args, ctx) {
    if (typeof args.spec !== 'string' || !args.spec.trim()) return { ok: false, error: 'invalid_spec', message: '"spec" must be a non-empty plain-English specification string.' };
    if (args.spec.length > MAX_SPEC_CHARS) return { ok: false, error: 'spec_too_long', message: `"spec" must be at most ${MAX_SPEC_CHARS} characters (got ${args.spec.length}).` };
    if (!ctx.callModel && !isLive()) return { ok: false, error: 'no_api_key', message: 'ANTHROPIC_API_KEY is not set in the server environment. Configure ANTHROPIC_API_KEY to use formalize_spec.' };
    if (ctx.remote) return { ok: false, error: 'host_formalization', message: 'Author IR in Claude and follow claude-proof://guide/ir-authoring.' };
    const maxRepairs = typeof args.maxRepairs === 'number' && Number.isInteger(args.maxRepairs) ? Math.max(0, Math.min(4, args.maxRepairs)) : undefined;
    const checkFaithfulness = typeof args.checkFaithfulness === 'boolean' ? args.checkFaithfulness : true;
    const includeDiagram = typeof args.includeDiagram === 'boolean' ? args.includeDiagram : false;
    const callModel = ctx.callModel ?? callClaude;
    const onProgress = ctx.notify && ctx.progressToken !== undefined
      ? makeProgressReporter(ctx.notify, ctx.progressToken, { maxRepairs: maxRepairs ?? 2, checkFaithfulness, includeDiagram, roundTrip: callModel === callClaude && isLive() })
      : undefined;
    return formalizePipeline({
      spec: args.spec, callModel, maxRepairs, checkFaithfulness, includeDiagram, onProgress,
    });
  },
  generate_handoff: withIr((prep, args) => {
    const omitted = strList(args.omittedSentences);
    const h = generateHandoff(prep.ir, (omitted ? { omittedSentences: omitted } : {}) as HandoffOptions);
    return { ok: true, hardened: h.hardened, contractDigest: h.contractDigest, contractDigestShort: h.contractDigestShort, files: Object.fromEntries(h.files.map((f) => [f.name, f.content])) };
  }),
  verify_contract_digest(args) {
    if (typeof args.specMd !== 'string' || typeof args.testModelPy !== 'string') return { ok: false, error: 'Both "specMd" and "testModelPy" strings are required.' };
    return verifyContractDigest(args.specMd, args.testModelPy, typeof args.expectedDigest === 'string' ? args.expectedDigest : undefined);
  },
  diff_specs(args) {
    const prepA = prepareIr(args, 'irA'), prepB = prepareIr(args, 'irB');
    if (!prepA.ok) return prepA;
    if (!prepB.ok) return prepB;
    const observableVars = strList(args.observableVars);
    const diff = diffIR(prepA.ir, prepB.ir, { ...(prepA.opts.depth !== undefined ? { depth: prepA.opts.depth } : {}), ...(observableVars ? { observableVars } : {}) });
    if (diff.status === 'incompatible') return { ok: false, ...diff };
    if (diff.status !== 'diverges') return { ok: true, ...diff };
    return {
      ok: true, status: diff.status, divergenceKind: diff.divergenceKind, statesExplored: diff.statesExplored,
      ...(diff.divergenceKind === 'invariant' ? { invariantId: diff.invariantId, detail: diff.detail } : {}),
      actions: diff.witness ? stepActionIds(diff.witness.steps) : null, witness: diff.witness ?? null,
    };
  },
  must_reach: withIr((prep, args) => {
    if (typeof args.expr !== 'string' || !args.expr.trim()) return { ok: false, error: 'invalid_expr', message: '"expr" must be a non-empty boolean state expression string.' };
    const res = mustReach(prep.ir, args.expr);
    if (res.status === 'inconclusive' && res.error) return { ok: false, error: 'invalid_expr', message: res.error };
    if (res.status === 'reachable') return { ok: true, status: res.status, statesExplored: res.statesExplored, actions: stepActionIds(res.witness.steps), witness: res.witness };
    return { ok: true, ...res };
  }),
};

function negotiateProtocolVersion(params: Record<string, unknown>): string {
  if (params.protocolVersion === undefined) return '2024-11-05';
  if (typeof params.protocolVersion === 'string' && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(params.protocolVersion)) {
    return params.protocolVersion;
  }
  return SUPPORTED_PROTOCOL_VERSIONS[0];
}

async function listResources(dir = defaultSpecsDir) {
  const { specs } = await createSpecStore({ dir }).list();
  return [
    { uri: UI_URI, name: 'Claude Proof Workbench', description: 'Interactive verification workbench for exploring counterexamples, settling open policy questions, scrubbing parameters, and exporting locked contracts.', mimeType: UI_MIME, _meta: { ui: { prefersBorder: false } } },
    {
      uri: GUIDE_URI,
      name: 'IR authoring guide & worked example',
      description: 'Concise Claude Proof IR schema, exact-rational expression syntax, invariant conventions, and a verified JSON example.',
      mimeType: 'text/markdown',
    },
    ...specs.map((spec) => ({
      uri: `${SPEC_URI_PREFIX}${spec.id}`,
      name: spec.title,
      description: `${spec.domain} workspace spec (${spec.provenance.kind}).`,
      mimeType: 'application/json',
    })),
  ];
}

async function readResource(uri: unknown, dir = defaultSpecsDir) {
  if (typeof uri !== 'string' || !uri.trim()) return null;
  if (uri === UI_URI) {
    const text = await readFile(new URL('../public/dist/mcp-app.html', import.meta.url), 'utf8').catch(() => { throw new Error('Workbench bundle unavailable. Run npm run build.'); });
    return { contents: [{ uri, mimeType: UI_MIME, text, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } } }] };
  }
  if (uri === GUIDE_URI) {
    return { contents: [{ uri: GUIDE_URI, mimeType: 'text/markdown', text: IR_AUTHORING_GUIDE }] };
  }
  if (!uri.startsWith(SPEC_URI_PREFIX)) return null;
  const specId = uri.slice(SPEC_URI_PREFIX.length);
  if (!SPEC_ID_RE.test(specId)) return null;
  const { specs } = await createSpecStore({ dir }).list(specId);
  if (!specs.length) return null;
  return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(specs[0], null, 2) }] };
}

const rpcErr = (id: string | number | null, code: number, message: string): RpcResponse => ({ jsonrpc: '2.0', id, error: { code, message } });
const validId = (id: unknown): id is string | number | null => id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

export async function handleRpc(raw: unknown, opts?: RpcOptions | RpcNotify): Promise<RpcResponse | null> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return rpcErr(null, -32600, 'Invalid Request');
  const req = raw as RpcRequest, hasId = Object.hasOwn(req, 'id') && req.id !== undefined;
  if (hasId && !validId(req.id)) return rpcErr(null, -32600, 'Invalid Request: id must be string, number, or null');
  const id: string | number | null = hasId ? (req.id as string | number | null) : null;
  if (req.jsonrpc !== '2.0') return rpcErr(id, -32600, 'Invalid Request: jsonrpc must be "2.0"');
  if (typeof req.method !== 'string' || !req.method.trim()) return rpcErr(id, -32600, 'Invalid Request: missing method');
  if (!hasId) return null;
  const rpcOpts: RpcOptions = typeof opts === 'function' ? { notify: opts } : (opts ?? {});
  const params = req.params && typeof req.params === 'object' && !Array.isArray(req.params) ? req.params : {};
  try {
    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0', id,
        result: { instructions: `Read ${GUIDE_URI} before authoring IR. Follow author IR → gate_spec → run_faithfulness_probes → verify_ir → open_workbench.`, protocolVersion: negotiateProtocolVersion(params), capabilities: { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [UI_MIME] } } }, serverInfo: { name: 'claude-proof', version: '0.1.0' } },
      };
    }
    if (req.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (req.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    if (req.method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: await listResources(rpcOpts.specsDir) } };
    if (req.method === 'resources/read') {
      const resource = await readResource(params.uri, rpcOpts.specsDir);
      return resource ? { jsonrpc: '2.0', id, result: resource } : rpcErr(id, -32602, 'Invalid params: unknown resource URI');
    }
    if (req.method !== 'tools/call') return rpcErr(id, -32601, `Method not found: ${req.method}`);
    const name = typeof params.name === 'string' ? params.name : '';
    const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? (params.arguments as Args) : {};
    const handler = Object.hasOwn(TOOL_HANDLERS, name) ? TOOL_HANDLERS[name] : null;
    if (!handler) return rpcErr(id, -32602, `Unknown tool: ${name}`);
    const meta = isPlain(params._meta) ? params._meta : null;
    const rawToken = meta?.progressToken;
    const progressToken = typeof rawToken === 'string' || (typeof rawToken === 'number' && Number.isFinite(rawToken)) ? rawToken : undefined;
    const { structuredContent, ...out } = await handler(args, { ...rpcOpts, progressToken });
    const payload = structuredContent ?? (name === 'formalize_spec' && out.ok ? out : undefined);
    return { jsonrpc: '2.0', id, result: {
      ...(name === 'open_workbench' && out.ok ? { _meta: uiMeta } : {}),
      ...(payload ? { structuredContent: payload } : {}),
      content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], isError: !out.ok,
    } };
  } catch (err) {
    return rpcErr(id, -32603, `Internal error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let chain = Promise.resolve();
  const write = (msg: RpcResponse | Record<string, unknown>) => { process.stdout.write(`${JSON.stringify(msg)}\n`); };
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed); } catch { return write(rpcErr(null, -32700, 'Parse error')); }
      try {
        const reply = await handleRpc(parsed, { notify: write });
        if (reply) write(reply);
      } catch (err) {
        write(rpcErr(null, -32603, `Internal error: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  });
}

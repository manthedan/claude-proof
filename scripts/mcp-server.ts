#!/usr/bin/env node
// Minimal zero-dependency stdio JSON-RPC 2.0 MCP server for Claude Proof.
// Exposes eight tools to Claude Code:
//   verify_ir, gate_spec, propose_fix, formalize_spec, generate_handoff, verify_contract_digest, diff_specs, must_reach.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Diagnostic, IR, Reading, VerifyOptions } from '../shared/types.ts';
import { applyConfig, normalizeIR, validateIR, validateParamOverrides } from '../shared/ir.ts';
import { runGate } from '../shared/gate.ts';
import { checkVacuity, findDistinguishingQuestion, proposeFix, verify } from '../shared/solver.ts';
import { diffIR, mustReach, reconcile, type BackendResult, type ReconcileVerdict } from '../shared/algebra.ts';
import { Z3_SYMBOLIC_BUDGET_S, base64ToUtf8, extractContractDigestHeader, extractSpecDigest, generateHandoff, generateZ3, sha256Hex, type HandoffOptions } from '../shared/codegen.ts';
import { callClaude, isLive } from '../server/lib/claude.ts';
import { formalizePipeline, MAX_SPEC_CHARS } from '../server/lib/formalize.ts';
import { findPython, runPython } from './python-env.ts';

interface RpcRequest { jsonrpc?: unknown; id?: string | number | null; method?: unknown; params?: Record<string, unknown> }
interface RpcResponse { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } }

const IR_INPUT_SCHEMA = {
  type: 'object',
  description: 'Claude Proof transition-system IR JSON. Expressions use exact rational arithmetic (+ - * / %, comparisons, && || ! / and or not, ? :, min/max/abs/floor/ceil/if) over vars, params, and assumptions; step invariants also see prev_<var>, next_<var>, and action.',
  properties: {
    id: { type: 'string', description: 'Optional slug identifier (derived from title if omitted).' },
    title: { type: 'string', description: 'Human-readable specification title (required).' },
    domain: { type: 'string', description: 'Domain label (e.g. payments, iam, accounting, custom).' },
    summary: { type: 'string', description: 'Short plain-English summary of the system.' },
    depth: { type: 'integer', description: 'Default BFS depth bound (1..40, default 10).' },
    sourceClauses: {
      type: 'array',
      description: 'Plain-English rules with optional {param} placeholders.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Clause identifier (e.g. c1).' },
          text: { type: 'string', description: 'Rule wording, optionally referencing {param_name}.' },
        },
        required: ['id', 'text'],
      },
    },
    unsupportedClauses: {
      type: 'array',
      description: 'Out-of-scope rules explicitly abstained rather than dropped.',
      items: {
        type: 'object',
        properties: {
          clauseId: { type: 'string' },
          text: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['clauseId', 'text', 'reason'],
      },
    },
    vars: {
      type: 'array',
      description: 'Bounded state variables (int with init/min/max, bool with init, or enum with init/values).',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Identifier matching /^[A-Za-z_][A-Za-z0-9_]{0,47}$/.' },
          label: { type: 'string' },
          type: { type: 'string', enum: ['int', 'bool', 'enum'] },
          init: { description: 'Initial value (integer for int, boolean for bool, member string for enum).' },
          min: { type: 'integer', description: 'Lower bound (required for int).' },
          max: { type: 'integer', description: 'Upper bound (required for int; max - min <= 1000000).' },
          values: { type: 'array', items: { type: 'string' }, description: 'Allowed enum strings (required for enum).' },
          unit: { type: 'string' },
          clauseId: { type: 'string' },
        },
        required: ['name', 'type', 'init'],
      },
    },
    params: {
      type: 'array',
      description: 'Editable constants referenced by clauses and expressions.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          label: { type: 'string' },
          type: { type: 'string', enum: ['int', 'bool'] },
          value: { description: 'Integer (for int) or boolean (for bool).' },
          min: { type: 'integer' },
          max: { type: 'integer' },
          step: { type: 'integer' },
          unit: { type: 'string' },
          clauseId: { type: 'string' },
        },
        required: ['name', 'type', 'value'],
      },
    },
    assumptions: {
      type: 'array',
      description: 'Open or resolved yes/no assumptions branched on by the model checker.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          clauseId: { type: 'string' },
          label: { type: 'string' },
          question: { type: 'string' },
          yesLabel: { type: 'string' },
          noLabel: { type: 'string' },
          defaultState: { type: 'string', enum: ['unknown', 'yes', 'no'] },
          lean: { type: 'boolean' },
        },
        required: ['id', 'question'],
      },
    },
    actions: {
      type: 'array',
      description: 'Guarded simultaneous state transitions.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          label: { type: 'string' },
          clauseId: { type: 'string' },
          description: { type: 'string' },
          guardExpr: { type: 'string', description: 'Boolean expression enabling the action.' },
          effects: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                var: { type: 'string', description: 'Target state variable name.' },
                expr: { type: 'string', description: 'Expression evaluated on the pre-state.' },
              },
              required: ['var', 'expr'],
            },
          },
        },
        required: ['id', 'guardExpr', 'effects'],
      },
    },
    invariants: {
      type: 'array',
      description: 'Properties checked over every reachable state (state), transition (step), or terminal state (terminal).',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          kind: { type: 'string', enum: ['state', 'step', 'terminal'] },
          english: { type: 'string' },
          clauseId: { type: 'string' },
          expr: { type: 'string', description: 'Boolean invariant expression.' },
        },
        required: ['id', 'kind', 'expr'],
      },
    },
  },
  required: ['title', 'vars', 'actions', 'invariants'],
};

export const MCP_TOOLS = [
  {
    name: 'verify_ir',
    description: 'Validate and model-check a Claude Proof IR JSON, returning verdicts, shortest counterexamples, open distinguishing question, and diagnostics. Pass useZ3: true to run Z3 k-induction and reconcile JS BFS + Z3 verdicts via reconcile().',
    inputSchema: {
      type: 'object',
      required: ['ir'],
      properties: {
        ir: IR_INPUT_SCHEMA,
        assumptions: { type: 'object', description: 'Optional assumption overrides (assumption id -> "yes" | "no" | "unknown").' },
        params: { type: 'object', description: 'Optional parameter overrides (param name -> integer | boolean).' },
        depth: { type: 'integer', description: 'Optional BFS depth bound (1..40).' },
        useZ3: { type: 'boolean', description: 'Optional: run Z3 (model_z3.py --inductive) and reconcile JS BFS + Z3 verdicts via reconcile().' },
      },
    },
  },
  {
    name: 'gate_spec',
    description: 'Run the full Claude Proof structural, coverage, parameter-faithfulness, unused-param, and vacuity gate on an IR JSON (optionally checked against verbatim English sourceText).',
    inputSchema: {
      type: 'object',
      required: ['ir'],
      properties: {
        ir: IR_INPUT_SCHEMA,
        sourceText: { type: 'string', description: 'Optional raw English specification text for sentence coverage and parameter-value faithfulness checks.' },
        assumptions: { type: 'object', description: 'Optional assumption overrides (assumption id -> "yes" | "no" | "unknown").' },
        params: { type: 'object', description: 'Optional parameter overrides (param name -> integer | boolean).' },
        depth: { type: 'integer', description: 'Optional BFS depth bound (1..40).' },
      },
    },
  },
  {
    name: 'propose_fix',
    description: 'Deterministically search for the smallest verified rule edit (guard, assumption, or parameter change) that proves all invariants without weakening them or killing the model.',
    inputSchema: {
      type: 'object',
      required: ['ir'],
      properties: {
        ir: IR_INPUT_SCHEMA,
        assumptions: { type: 'object', description: 'Optional assumption overrides (assumption id -> "yes" | "no" | "unknown").' },
        params: { type: 'object', description: 'Optional parameter overrides (param name -> integer | boolean).' },
        depth: { type: 'integer', description: 'Optional BFS depth bound (1..40).' },
      },
    },
  },
  {
    name: 'formalize_spec',
    description: 'Compile a plain-English specification into a validated Claude Proof IR using the validator-guided repair and faithfulness pipeline (requires ANTHROPIC_API_KEY in the server environment).',
    inputSchema: {
      type: 'object',
      required: ['spec'],
      properties: {
        spec: { type: 'string', description: `Plain-English rule specification to formalize (at most ${MAX_SPEC_CHARS} characters).` },
        maxRepairs: { type: 'integer', description: 'Optional maximum validator-guided repair passes (0..4, default 2).' },
        checkFaithfulness: { type: 'boolean', description: 'Run guard-faithfulness and atomic-fold audit (default true).' },
        includeDiagram: { type: 'boolean', description: 'Generate system-map diagram metadata (default false).' },
      },
    },
  },
  {
    name: 'generate_handoff',
    description: 'Generate SPEC.md, model_z3.py, full-file-locked test_model.py, editable sut_adapter.py, and the SHA-256 contractDigest from a Claude Proof IR JSON.',
    inputSchema: {
      type: 'object',
      required: ['ir'],
      properties: {
        ir: IR_INPUT_SCHEMA,
        assumptions: { type: 'object', description: 'Optional assumption overrides (assumption id -> "yes" | "no" | "unknown").' },
        params: { type: 'object', description: 'Optional parameter overrides (param name -> integer | boolean).' },
        depth: { type: 'integer', description: 'Optional BFS depth bound (1..40).' },
        omittedSentences: { type: 'array', items: { type: 'string' }, description: 'Optional source sentences omitted due to clause limits (carried into SPEC.md section 3).' },
      },
    },
  },
  {
    name: 'verify_contract_digest',
    description: 'Cross-check SPEC.md and the full-file-locked test_model.py against its line-1 # CONTRACT_SHA256 header, CONTRACT_STATEMENTS_B64, and optional pinned expectedDigest.',
    inputSchema: {
      type: 'object',
      required: ['specMd', 'testModelPy'],
      properties: {
        specMd: { type: 'string', description: 'Full contents of SPEC.md.' },
        testModelPy: { type: 'string', description: 'Full contents of test_model.py.' },
        expectedDigest: { type: 'string', description: 'Optional expected 64-hex SHA-256 digest (or 16-hex short prefix) from generate_handoff to pin against both files.' },
      },
    },
  },
  {
    name: 'diff_specs',
    description: 'Semantically diff two Claude Proof IR revisions via product-IR model checking over guards, observable state, AND invariants, reporting equivalence, a minimal guard/state/invariant divergence witness or detail, boundedness, or incompatibility.',
    inputSchema: {
      type: 'object',
      required: ['irA', 'irB'],
      properties: {
        irA: IR_INPUT_SCHEMA,
        irB: IR_INPUT_SCHEMA,
        observableVars: { type: 'array', items: { type: 'string' }, description: 'Optional subset of shared variable names to check for state agreement.' },
        assumptions: { type: 'object', description: 'Optional assumption overrides (assumption id -> "yes" | "no" | "unknown").' },
        params: { type: 'object', description: 'Optional parameter overrides (param name -> integer | boolean).' },
        depth: { type: 'integer', description: 'Optional BFS depth bound (1..40).' },
      },
    },
  },
  {
    name: 'must_reach',
    description: 'Check existential reachability of a boolean state predicate via !(expr) safety duality, returning reachable (with shortest replayed witness), unreachable (exhaustive closure), or inconclusive.',
    inputSchema: {
      type: 'object',
      required: ['ir', 'expr'],
      properties: {
        ir: IR_INPUT_SCHEMA,
        expr: { type: 'string', description: 'Boolean state expression over vars, params, and assumptions that must be reachable.' },
        assumptions: { type: 'object', description: 'Optional assumption overrides (assumption id -> "yes" | "no" | "unknown").' },
        params: { type: 'object', description: 'Optional parameter overrides (param name -> integer | boolean).' },
        depth: { type: 'integer', description: 'Optional BFS depth bound (1..40).' },
      },
    },
  },
];

function pyName(id: string) {
  return String(id).replace(/[^A-Za-z0-9_]/g, '_');
}

function pyVal(v: unknown) {
  return typeof v === 'boolean' ? (v ? 'True' : 'False') : typeof v === 'number' ? String(v) : JSON.stringify(String(v));
}

function parsePyBlock(src: string, name: string): string | null {
  const re = new RegExp(`^${name} = \\{([\\s\\S]*?)^\\}$`, 'm');
  const m = re.exec(src);
  return m ? m[1] : null;
}

interface LockedContract {
  vars?: { name: string; type: string; init: number | boolean | string; min?: number; max?: number; values?: string[] }[];
  params?: { name: string; type: string; value: number | boolean }[];
  actions?: { id: string; guardPy: string; effects: { var: string; py: string }[] }[];
  invariants?: { id: string; kind?: string; py: string }[];
}

export function verifyContractDigest(specMd: string, testModelPy: string, expectedDigestOpt?: string) {
  const reasons: string[] = [];
  const normalizedPy = testModelPy.replace(/\r\n/g, '\n');
  const pinned = typeof expectedDigestOpt === 'string' && expectedDigestOpt.trim().length > 0;
  const verificationMode = pinned ? 'pinned' as const : 'self_consistency_only' as const;
  const modeNote = pinned
    ? undefined
    : 'Self-consistency check only: no expectedDigest was supplied. Pass expectedDigest from generate_handoff to pin these files against a prior handoff.';

  const header = extractContractDigestHeader(normalizedPy);
  const b64Match = /^CONTRACT_STATEMENTS_B64 = "([A-Za-z0-9+/=]+)"$/m.exec(normalizedPy);
  const specShaMatch = /^SPEC_MD_SHA256 = "([0-9a-f]{64})"$/m.exec(normalizedPy);
  const specInfo = extractSpecDigest(specMd);
  if (!header.ok) reasons.push(header.reason);
  if (!b64Match) reasons.push('test_model.py is missing CONTRACT_STATEMENTS_B64.');
  if (!specShaMatch) reasons.push('test_model.py is missing SPEC_MD_SHA256.');
  if (!specInfo.ok) reasons.push(specInfo.reason);
  if (reasons.length) {
    return {
      ok: true,
      valid: false,
      pinned,
      verificationMode,
      ...(modeNote ? { note: modeNote } : {}),
      expectedDigest: pinned ? expectedDigestOpt!.trim().toLowerCase() : (header.ok ? header.recordedDigest : null),
      recordedDigest: header.ok ? header.recordedDigest : null,
      computedDigest: null,
      specDigest: specInfo.ok ? specInfo.specDigest : null,
      reasons,
    };
  }
  const { recordedDigest, bodyWithoutHeader } = header as { ok: true; recordedDigest: string; bodyWithoutHeader: string };
  const { specDigest, canonicalSpec } = specInfo as { ok: true; specDigest: string; canonicalSpec: string };
  const recordedSpecSha256 = specShaMatch![1];

  let statementsJson = '';
  let locked: LockedContract = {};
  try {
    statementsJson = base64ToUtf8(b64Match![1]);
    locked = JSON.parse(statementsJson) as LockedContract;
  } catch {
    return {
      ok: true,
      valid: false,
      pinned,
      verificationMode,
      ...(modeNote ? { note: modeNote } : {}),
      expectedDigest: pinned ? expectedDigestOpt!.trim().toLowerCase() : recordedDigest,
      recordedDigest,
      computedDigest: null,
      specDigest,
      reasons: ['CONTRACT_STATEMENTS_B64 does not decode to valid UTF-8 JSON.'],
    };
  }
  const computedDigest = sha256Hex(bodyWithoutHeader);
  const computedSpecSha256 = sha256Hex(canonicalSpec);
  if (computedDigest !== recordedDigest) reasons.push(`CONTRACT_SHA256 mismatch: test_model.py header records ${recordedDigest}, full-file hash computed ${computedDigest} (test_model.py was modified).`);
  if (computedSpecSha256 !== recordedSpecSha256) reasons.push(`SPEC.md content mismatch: test_model.py SPEC_MD_SHA256 records ${recordedSpecSha256}, SPEC.md hashed to ${computedSpecSha256} (SPEC.md was modified).`);
  if (specDigest !== computedDigest.slice(0, 16)) reasons.push(`SPEC.md digest ${specDigest} does not match computed contract digest ${computedDigest.slice(0, 16)}.`);
  if (specDigest !== recordedDigest.slice(0, 16)) reasons.push(`SPEC.md digest ${specDigest} does not match test_model.py ${recordedDigest.slice(0, 16)}.`);

  if (pinned) {
    const want = expectedDigestOpt!.trim().toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(want) && !/^[0-9a-f]{64}$/.test(want)) {
      reasons.push(`expectedDigest must be 16 or 64 lowercase hex characters, got "${expectedDigestOpt}".`);
    } else {
      const okComputed = want.length === 64 ? computedDigest === want : computedDigest.startsWith(want);
      const okRecorded = want.length === 64 ? recordedDigest === want : recordedDigest.startsWith(want);
      const okSpec = specDigest === want.slice(0, 16);
      if (!okComputed) reasons.push(`expectedDigest ${want} does not match computed digest ${computedDigest}.`);
      if (!okRecorded) reasons.push(`expectedDigest ${want} does not match test_model.py CONTRACT_SHA256 ${recordedDigest}.`);
      if (!okSpec) reasons.push(`expectedDigest ${want.slice(0, 16)} does not match SPEC.md digest ${specDigest}.`);
    }
  }

  // Cross-check semantic consistency of PARAMS, ACTIONS, and invariants against CONTRACT_STATEMENTS_B64.
  if (Array.isArray(locked.params)) {
    const block = parsePyBlock(bodyWithoutHeader, 'PARAMS');
    if (block === null) {
      reasons.push('test_model.py is missing PARAMS block.');
    } else {
      const actualParams = new Map<string, string>();
      for (const rawLine of block.split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, '').trim();
        if (!line) continue;
        const m = /^"([^"]+)":\s*(True|False|-?\d+),?$/.exec(line);
        if (!m) {
          reasons.push(`Unrecognized entry in locked PARAMS: "${line}".`);
          continue;
        }
        actualParams.set(m[1], m[2]);
      }
      const expectedKeys = new Set(locked.params.map((p) => p.name));
      for (const key of actualParams.keys()) {
        if (!expectedKeys.has(key)) reasons.push(`Unexpected extra param "${key}" in locked PARAMS.`);
      }
      for (const p of locked.params) {
        const got = actualParams.get(p.name);
        const want = pyVal(p.value);
        if (got !== want) reasons.push(`Locked param "${p.name}" in test_model.py (${got ?? 'missing'}) does not match CONTRACT_STATEMENTS_B64 (${want}).`);
      }
    }
  }

  if (Array.isArray(locked.actions)) {
    const actionsBlock = parsePyBlock(bodyWithoutHeader, 'ACTIONS');
    if (actionsBlock === null) {
      reasons.push('test_model.py is missing ACTIONS block.');
    } else {
      const actualActions = new Map<string, [string, string]>();
      for (const rawLine of actionsBlock.split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, '').trim();
        if (!line) continue;
        const m = /^"([^"]+)":\s*\(([A-Za-z0-9_]+),\s*([A-Za-z0-9_]+)\),?$/.exec(line);
        if (!m) {
          reasons.push(`Unrecognized entry in locked ACTIONS: "${line}".`);
          continue;
        }
        actualActions.set(m[1], [m[2], m[3]]);
      }
      const expectedIds = new Set(locked.actions.map((a) => a.id));
      for (const id of actualActions.keys()) {
        if (!expectedIds.has(id)) reasons.push(`Unexpected extra action "${id}" in locked ACTIONS.`);
      }
      for (const act of locked.actions) {
        const fn = pyName(act.id);
        const pair = actualActions.get(act.id);
        if (!pair || pair[0] !== `guard_${fn}` || pair[1] !== `effects_${fn}`) {
          reasons.push(`Locked action "${act.id}" in ACTIONS does not bind (guard_${fn}, effects_${fn}).`);
        }
        const guardRe = new RegExp(`^def guard_${fn}\\(s, P, A\\):\\n([ \\t]+return .+)$`, 'm');
        const guardMatch = guardRe.exec(bodyWithoutHeader);
        if (!guardMatch || guardMatch[1].trim() !== `return ${act.guardPy}`) {
          reasons.push(`Locked action guard "${act.id}" in test_model.py does not match CONTRACT_STATEMENTS_B64.`);
        }
        const effRe = new RegExp(`^def effects_${fn}\\(s, P, A\\):\\n([ \\t]+return \\{[\\s\\S]*?^[ \\t]+\\})$`, 'm');
        const effMatch = effRe.exec(bodyWithoutHeader);
        const expectedEffLines = ['return {', ...act.effects.map((e) => `${JSON.stringify(e.var)}: _fit(${JSON.stringify(e.var)}, ${e.py}),`), '}'];
        const actualEffLines = effMatch ? effMatch[1].split('\n').map((l) => l.trim()).filter(Boolean) : null;
        if (!actualEffLines || actualEffLines.length !== expectedEffLines.length || actualEffLines.some((l, i) => l !== expectedEffLines[i])) {
          reasons.push(`Locked action effects "${act.id}" in test_model.py does not match CONTRACT_STATEMENTS_B64.`);
        }
      }
    }
  }

  for (const inv of locked.invariants ?? []) {
    const fnName = `inv_${pyName(inv.id)}`;
    const fnRe = new RegExp(`^def ${fnName}\\([^)]*\\):\\n([ \\t]+return .+)$`, 'm');
    const fnMatch = fnRe.exec(bodyWithoutHeader);
    if (!fnMatch || fnMatch[1].trim() !== `return ${inv.py}`) {
      reasons.push(`Locked invariant "${inv.id}" in test_model.py does not match CONTRACT_STATEMENTS_B64.`);
    }
  }
  return {
    ok: true,
    valid: reasons.length === 0,
    pinned,
    verificationMode,
    ...(modeNote ? { note: modeNote } : {}),
    expectedDigest: pinned ? expectedDigestOpt!.trim().toLowerCase() : recordedDigest,
    recordedDigest,
    computedDigest,
    specDigest,
    reasons,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function readVerifyOptions(args: Record<string, unknown>): { ok: true; opts: VerifyOptions } | { ok: false; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const opts: VerifyOptions = {};
  if (args.assumptions !== undefined) {
    if (!isPlainObject(args.assumptions)) {
      diagnostics.push({ path: 'assumptions', code: 'schema', message: 'assumptions overrides must be a plain object' });
    } else {
      opts.assumptions = args.assumptions as Record<string, Reading>;
    }
  }
  if (args.params !== undefined) {
    if (!isPlainObject(args.params)) {
      diagnostics.push({ path: 'params', code: 'schema', message: 'params overrides must be a plain object' });
    } else {
      opts.params = args.params as Record<string, number | boolean>;
    }
  }
  if (typeof args.depth === 'number' && Number.isInteger(args.depth)) opts.depth = args.depth;
  if (diagnostics.length) return { ok: false, diagnostics };
  return { ok: true, opts };
}

function missingIrError(field: 'ir' | 'irA' | 'irB' = 'ir') {
  const message = `"${field}" is required and must be a JSON object describing a Claude Proof IR.`;
  return {
    ok: false as const,
    error: 'missing_ir' as const,
    message,
    diagnostics: [{ path: field, code: 'missing_ir', message }],
  };
}

function prepareConfiguredIr(args: Record<string, unknown>, field: 'ir' | 'irA' | 'irB' = 'ir') {
  if (!isPlainObject(args[field])) return missingIrError(field);
  const parsedOpts = readVerifyOptions(args);
  if (!parsedOpts.ok) return { ok: false as const, diagnostics: parsedOpts.diagnostics };
  const ir = normalizeIR(args[field]);
  const baseValidation = validateIR(ir);
  if (!baseValidation.ok) return { ok: false as const, diagnostics: baseValidation.errors };
  const opts = parsedOpts.opts;
  const paramErrors = validateParamOverrides(ir as IR, opts.params);
  if (paramErrors.length) return { ok: false as const, diagnostics: paramErrors };
  const effective = applyConfig(ir as IR, opts);
  const effectiveValidation = validateIR(effective);
  if (!effectiveValidation.ok) return { ok: false as const, diagnostics: effectiveValidation.errors };
  return { ok: true as const, ir: effective, warnings: effectiveValidation.warnings };
}

// Keep the MCP subprocess timeout safely above model_z3.py's internal SYMBOLIC_BUDGET_S
// so Z3 can finish its symbolic budget and fall back to explicit mode cleanly.
export const MCP_Z3_TIMEOUT_MS = Z3_SYMBOLIC_BUDGET_S * 1000 + 10_000;

function runZ3InductiveCheck(ir: IR) {
  const py = findPython();
  if (!py?.z3) return { available: false as const, reason: 'z3-solver is not installed.' };
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-proof-mcp-z3-'));
  try {
    writeFileSync(path.join(dir, 'model_z3.py'), generateZ3(ir));
    const r = runPython(py, ['model_z3.py', '--inductive'], { cwd: dir, timeout: MCP_Z3_TIMEOUT_MS });
    const m = /^RESULT (.*)$/m.exec(r.stdout);
    if (!m) return { available: true as const, ok: false as const, reason: (r.stderr || r.stdout || 'Z3 returned no RESULT line.').slice(0, 400) };
    const out = JSON.parse(m[1]) as {
      agrees?: boolean;
      verdicts: Record<string, ReconcileVerdict>;
      inductive?: Record<string, number>;
      horizon?: string[];
      depth_limited_worlds?: number;
      range_clipped_worlds?: number;
    };
    return { available: true as const, ok: true as const, out };
  } catch (err) {
    return { available: true as const, ok: false as const, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runTool(name: string, args: Record<string, unknown>) {
  if (name === 'verify_ir') {
    const prepared = prepareConfiguredIr(args);
    if (!prepared.ok) return prepared;
    const vacuity = checkVacuity(prepared.ir, {});
    const result = vacuity.result ?? verify(prepared.ir);
    if (!result.ok) return { ok: false, diagnostics: result.errors };
    const question = findDistinguishingQuestion(prepared.ir, {}, result);
    let verdict: string = result.verdict;
    let counts = { ...result.counts };
    let invariants = result.invariants.map((v) => ({
      id: v.id, name: v.name, status: v.status as string, brokenIn: v.brokenIn, branches: v.branches,
      hinges: v.hinges, shortestCounterexample: v.counterexample ? v.counterexample.steps.slice(1).map((s) => s.actionId) : null,
    }));
    let reconciliation: Record<string, unknown> | undefined;
    if (args.useZ3 === true) {
      const z3 = runZ3InductiveCheck(prepared.ir);
      if (!z3.available) {
        reconciliation = { usedZ3: true, z3Available: false, reason: z3.reason };
      } else if (!z3.ok) {
        reconciliation = { usedZ3: true, z3Available: true, error: z3.reason };
      } else {
        const out = z3.out;
        const borrowedHorizon = Array.isArray(out.horizon) && out.horizon.includes('recorded');
        const z3Bounded = borrowedHorizon || (out.depth_limited_worlds ?? 0) > 0 || (out.range_clipped_worlds ?? 0) > 0;
        const reconciledInvs = result.invariants.map((v) => {
          const z3v = out.verdicts?.[v.id];
          if (!z3v || v.status === 'error') return v.status as string;
          const isInd = Boolean(out.inductive && Object.hasOwn(out.inductive, v.id));
          const invPartiallyBroken = v.status === 'broken'
            && v.brokenIn < v.branches
            && !result.assumptionsTruncated && !result.rangeClipped && !result.hasEvalErrors;
          const jsItem: BackendResult = {
            backend: 'js-bfs',
            verdict: v.status as ReconcileVerdict,
            basis: result.exhaustive && !result.rangeClipped && !result.hasEvalErrors ? 'exhaustive' : 'bounded',
            ...(invPartiallyBroken ? { partiallyBroken: true } : {}),
            ...(v.violation ? { witness: v.violation.steps } : {}),
          };
          const z3Item: BackendResult = {
            backend: isInd ? 'z3-kinduction' : 'z3-bmc',
            verdict: z3v,
            basis: isInd ? 'inductive' : z3Bounded ? 'bounded' : 'exhaustive',
          };
          return reconcile([jsItem, z3Item]).verdict;
        });
        invariants = invariants.map((item, i) => ({ ...item, status: reconciledInvs[i] }));
        counts = { proven: 0, bounded: 0, broken: 0, ambiguous: 0, error: 0, incomplete: 0 };
        for (const st of reconciledInvs) {
          if (Object.hasOwn(counts, st)) counts[st as keyof typeof counts]++;
        }
        if (reconciledInvs.includes('disagreement')) {
          verdict = 'disagreement';
        } else if (reconciledInvs.includes('error') || result.hasEvalErrors) {
          verdict = reconciledInvs.includes('broken') ? 'broken' : 'error';
        } else {
          const z3Overall: ReconcileVerdict = reconciledInvs.includes('broken') ? 'broken'
            : reconciledInvs.includes('ambiguous') ? 'ambiguous'
              : reconciledInvs.includes('incomplete') ? 'incomplete'
                : reconciledInvs.includes('bounded') ? 'bounded'
                  : 'proven';
          const anyInductive = Boolean(out.inductive && Object.keys(out.inductive).length > 0);
          const brokenInvs = result.invariants.filter((v) => v.status === 'broken');
          const overallPartiallyBroken = result.verdict === 'broken'
            && brokenInvs.length > 0
            && brokenInvs.every((v) => v.brokenIn < v.branches)
            && !result.assumptionsTruncated && !result.rangeClipped && !result.hasEvalErrors;
          const overallRec = reconcile([
            {
              backend: 'js-bfs',
              verdict: result.verdict as ReconcileVerdict,
              basis: result.exhaustive && !result.rangeClipped && !result.hasEvalErrors ? 'exhaustive' : 'bounded',
              ...(overallPartiallyBroken ? { partiallyBroken: true } : {}),
            },
            { backend: anyInductive ? 'z3-kinduction' : 'z3-bmc', verdict: z3Overall, basis: anyInductive ? 'inductive' : z3Bounded ? 'bounded' : 'exhaustive' },
          ]);
          verdict = overallRec.verdict;
        }
        reconciliation = {
          usedZ3: true,
          z3Available: true,
          jsVerdict: result.verdict,
          z3Verdicts: out.verdicts,
          inductive: out.inductive ?? {},
          horizon: out.horizon ?? [],
          reconciledVerdict: verdict,
        };
      }
    }
    return {
      ok: true, verdict, counts, exhaustive: result.exhaustive,
      complete: result.complete, statesExplored: result.statesExplored, depth: result.depth,
      invariants,
      question: question ? { assumptionId: question.assumptionId, headline: question.headline, question: question.question, breaksIf: question.breaksIf } : null,
      warnings: result.warnings,
      diagnostics: [...prepared.warnings, ...vacuity.issues],
      ...(reconciliation ? { reconciliation } : {}),
    };
  }
  if (name === 'gate_spec') {
    if (!isPlainObject(args.ir)) return missingIrError('ir');
    const parsedOpts = readVerifyOptions(args);
    if (!parsedOpts.ok) return { ok: false, diagnostics: parsedOpts.diagnostics };
    const opts = parsedOpts.opts;
    const rawIr = normalizeIR(args.ir);
    const baseValidation = validateIR(rawIr);
    if (baseValidation.ok) {
      const paramErrors = validateParamOverrides(rawIr as IR, opts.params);
      if (paramErrors.length) return { ok: false, diagnostics: paramErrors };
    }
    const targetIr = baseValidation.ok ? applyConfig(rawIr as IR, opts) : rawIr;
    const sourceText = typeof args.sourceText === 'string' ? args.sourceText : undefined;
    const gate = runGate(targetIr, { sourceText });
    return {
      ok: true,
      valid: gate.ok,
      clean: gate.clean,
      blockingCount: gate.diagnostics.filter((d) => d.blocking).length,
      diagnostics: gate.diagnostics,
      verdict: gate.result?.ok ? gate.result.verdict : null,
    };
  }
  if (name === 'propose_fix') {
    const prepared = prepareConfiguredIr(args);
    if (!prepared.ok) return prepared;
    const proposal = proposeFix(prepared.ir);
    return {
      ok: true,
      found: proposal.found,
      fix: proposal.fix,
      alternatives: proposal.alternatives,
      reason: proposal.reason,
      tried: proposal.tried,
      ms: proposal.ms,
    };
  }
  if (name === 'formalize_spec') {
    if (typeof args.spec !== 'string' || !args.spec.trim()) {
      return { ok: false, error: 'invalid_spec', message: '"spec" must be a non-empty plain-English specification string.' };
    }
    if (args.spec.length > MAX_SPEC_CHARS) {
      return {
        ok: false,
        error: 'spec_too_long',
        message: `"spec" must be at most ${MAX_SPEC_CHARS} characters (got ${args.spec.length}).`,
      };
    }
    if (!isLive()) {
      return {
        ok: false,
        error: 'no_api_key',
        message: 'ANTHROPIC_API_KEY is not set in the server environment. Configure ANTHROPIC_API_KEY to use formalize_spec.',
      };
    }
    const maxRepairs = typeof args.maxRepairs === 'number' && Number.isInteger(args.maxRepairs)
      ? Math.max(0, Math.min(4, args.maxRepairs))
      : undefined;
    const checkFaithfulness = typeof args.checkFaithfulness === 'boolean' ? args.checkFaithfulness : true;
    const includeDiagram = typeof args.includeDiagram === 'boolean' ? args.includeDiagram : false;
    const out = await formalizePipeline({
      spec: args.spec,
      callModel: callClaude,
      maxRepairs,
      checkFaithfulness,
      includeDiagram,
    });
    return out;
  }
  if (name === 'generate_handoff') {
    const prepared = prepareConfiguredIr(args);
    if (!prepared.ok) return prepared;
    const opts: HandoffOptions = {
      ...(Array.isArray(args.omittedSentences) ? { omittedSentences: args.omittedSentences.filter((s): s is string => typeof s === 'string') } : {}),
    };
    const handoff = generateHandoff(prepared.ir, opts);
    return {
      ok: true,
      hardened: handoff.hardened,
      contractDigest: handoff.contractDigest,
      contractDigestShort: handoff.contractDigestShort,
      files: Object.fromEntries(handoff.files.map((f) => [f.name, f.content])),
    };
  }
  if (name === 'verify_contract_digest') {
    if (typeof args.specMd !== 'string' || typeof args.testModelPy !== 'string') {
      return { ok: false, error: 'Both "specMd" and "testModelPy" strings are required.' };
    }
    const expectedDigest = typeof args.expectedDigest === 'string' ? args.expectedDigest : undefined;
    return verifyContractDigest(args.specMd, args.testModelPy, expectedDigest);
  }
  if (name === 'diff_specs') {
    const parsedOpts = readVerifyOptions(args);
    if (!parsedOpts.ok) return { ok: false, diagnostics: parsedOpts.diagnostics };
    const prepA = prepareConfiguredIr(args, 'irA');
    if (!prepA.ok) return prepA;
    const prepB = prepareConfiguredIr(args, 'irB');
    if (!prepB.ok) return prepB;
    const opts = parsedOpts.opts;
    const observableVars = Array.isArray(args.observableVars)
      ? args.observableVars.filter((v): v is string => typeof v === 'string')
      : undefined;
    const diff = diffIR(prepA.ir, prepB.ir, {
      ...(opts.depth !== undefined ? { depth: opts.depth } : {}),
      ...(observableVars ? { observableVars } : {}),
    });
    if (diff.status === 'incompatible') return { ok: false, ...diff };
    if (diff.status === 'diverges') {
      return {
        ok: true,
        status: diff.status,
        divergenceKind: diff.divergenceKind,
        ...(diff.divergenceKind === 'invariant' ? { invariantId: diff.invariantId, detail: diff.detail } : {}),
        statesExplored: diff.statesExplored,
        actions: diff.witness ? diff.witness.steps.slice(1).map((s) => s.actionId) : null,
        witness: diff.witness ?? null,
      };
    }
    return { ok: true, ...diff };
  }
  if (name === 'must_reach') {
    if (!isPlainObject(args.ir)) return missingIrError('ir');
    if (typeof args.expr !== 'string' || !args.expr.trim()) {
      return { ok: false, error: 'invalid_expr', message: '"expr" must be a non-empty boolean state expression string.' };
    }
    const prepared = prepareConfiguredIr(args);
    if (!prepared.ok) return prepared;
    const res = mustReach(prepared.ir, args.expr);
    if (res.status === 'inconclusive' && res.error) {
      return { ok: false, error: 'invalid_expr', message: res.error };
    }
    if (res.status === 'reachable') {
      return {
        ok: true,
        status: res.status,
        statesExplored: res.statesExplored,
        actions: res.witness.steps.slice(1).map((s) => s.actionId),
        witness: res.witness,
      };
    }
    return { ok: true, ...res };
  }
  return null;
}

function validRpcId(id: unknown): id is string | number | null {
  return id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

export async function handleRpc(raw: unknown): Promise<RpcResponse | null> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const req = raw as RpcRequest;
  const hasId = Object.hasOwn(req, 'id') && req.id !== undefined;
  if (hasId && !validRpcId(req.id)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: id must be string, number, or null' } };
  }
  const replyId: string | number | null = hasId ? (req.id as string | number | null) : null;
  if (req.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: replyId, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' } };
  }
  if (typeof req.method !== 'string' || !req.method.trim()) {
    return { jsonrpc: '2.0', id: replyId, error: { code: -32600, message: 'Invalid Request: missing method' } };
  }
  if (!hasId) return null; // Valid JSON-RPC 2.0 notification: no reply.
  const id = replyId;
  try {
    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'claude-proof', version: '0.1.0' },
        },
      };
    }
    if (req.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (req.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    if (req.method === 'tools/call') {
      const params = req.params && typeof req.params === 'object' && !Array.isArray(req.params) ? req.params : {};
      const name = typeof params.name === 'string' ? params.name : '';
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? params.arguments as Record<string, unknown>
        : {};
      const out = await runTool(name, args);
      if (!out) return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } };
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], isError: !out.ok } };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${req.method}` } };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { jsonrpc: '2.0', id, error: { code: -32603, message: `Internal error: ${message}` } };
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
        return;
      }
      try {
        const reply = await handleRpc(parsed);
        if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: `Internal error: ${message}` } })}\n`);
      }
    });
  });
}

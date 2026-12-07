import type { IR, CheckedModel, Provenance, Value, Verdict, VerifyOptions, VarDef } from './types.ts';
import type { Expression } from './expr.ts';
// Claude Proof — handoff code generation.
//
// Everything here is derived from the declarative IR plus the solver's own
// result. There is no per-preset code: any spec that validates produces
//
//   SPEC.md        the tightened English spec with verdicts and counterexamples
//   model_z3.py    an independent Z3 bounded model check of the same system
//   test_model.py  a pytest + Hypothesis RuleBasedStateMachine contract
//
// The Python files embed the verdicts the JavaScript solver reached, and fail
// when Python disagrees — so the handoff is cross-checked, not just exported.

import { parse, stringLiterals } from './expr.ts';
import { applyConfig, renderClause, formatValue, isInitExpr, resolveInitValues } from './ir.ts';
import { verify, checkVacuity, narrate, MAX_STATES } from './solver.ts';

export const Z3_SYMBOLIC_BUDGET_S = 20;

// ---------------------------------------------------------------------------
// Small emit helpers
// ---------------------------------------------------------------------------

function pyStr(s: unknown) {
  let out = '"';
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (cp < 0x20 || cp === 0x7f) out += `\\x${cp.toString(16).padStart(2, '0')}`;
    else if (cp < 0x7f) out += ch;
    else if (cp <= 0xffff) out += `\\u${cp.toString(16).padStart(4, '0')}`;
    else out += `\\U${cp.toString(16).padStart(8, '0')}`;
  }
  return `${out}"`;
}
const pyVal = (v: unknown) => (typeof v === 'boolean' ? (v ? 'True' : 'False') : typeof v === 'number' ? String(v) : pyStr(v));
const pyName = (id: string) => String(id).replace(/[^A-Za-z0-9_]/g, '_');
const oneLine = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();
const mdCell = (s: unknown) => String(s ?? '').replace(/\r?\n+/g, ' ').replace(/\|/g, '\\|').trim();
const mdLine = (s: unknown) => String(s ?? '').replace(/\r?\n+/g, ' ').trim();
const comment = (s: unknown, indent = '') => (oneLine(s) ? `${indent}# ${oneLine(s)}` : null);
const pyDict = (obj: Record<string, unknown>) => `{${Object.entries(obj).map(([k, v]) => `${pyStr(k)}: ${pyVal(v)}`).join(', ')}}`;
const pyTuple = (items: string[]) => (items.length === 1 ? `(${items[0]},)` : `(${items.join(', ')})`);
const unwrap = (code: string) => {
  if (!code.startsWith('(') || !code.endsWith(')')) return code;
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')') { depth--; if (depth === 0 && i < code.length - 1) return code; }
  }
  return code.slice(1, -1);
};

function classify(ir: IR) {
  type Reference = { kind: 'var' | 'prev' | 'next'; v: VarDef } | { kind: 'param' | 'assumption' | 'action' | 'unknown' };
  const kinds = new Map<string, Reference>();
  for (const v of ir.vars) kinds.set(v.name, { kind: 'var', v });
  for (const p of ir.params) kinds.set(p.name, { kind: 'param' });
  for (const a of ir.assumptions) kinds.set(a.id, { kind: 'assumption' });
  return (name: string): Reference => {
    if (name === 'action') return { kind: 'action' };
    const direct = kinds.get(name);
    if (direct) return direct;
    const m = /^(prev|next)_(.+)$/.exec(name);
    const base = m && kinds.get(m[2]);
    if (m && base?.kind === 'var') return { kind: m[1] === 'prev' ? 'prev' : 'next', v: base.v };
    return { kind: 'unknown' };
  };
}

// ---------------------------------------------------------------------------
// Expression -> plain Python (reference model)
// ---------------------------------------------------------------------------

/**
 * Translate a DSL expression into a Python expression with identical
 * semantics: true division, floored modulo, short-circuit boolean operators.
 * `step` selects the naming used inside step invariants.
 */
function pyNumLiteral(n: Extract<Expression, { t: 'num' }>) {
  const raw = n.raw ?? String(n.v);
  if (/^-?\d+$/.test(raw)) return BigInt(raw).toString();
  return `Fraction(${pyStr(raw)})`;
}

function z3NumLiteral(n: Extract<Expression, { t: 'num' }>) {
  const raw = n.raw ?? String(n.v);
  if (/^-?\d+$/.test(raw)) return BigInt(raw).toString();
  return `RealVal(${pyStr(raw)})`;
}

export function toPython(src: string, ir: IR, { step = false } = {}) {
  const kindOf = classify(ir);
  const ref = (name: string) => {
    const k = kindOf(name);
    switch (k.kind) {
      case 'var': return `s[${pyStr(name)}]`;
      case 'param': return `P[${pyStr(name)}]`;
      case 'assumption': return `A[${pyStr(name)}]`;
      case 'prev': return `prev[${pyStr(k.v.name)}]`;
      case 'next': return `s[${pyStr(k.v.name)}]`;
      case 'action': return 'action';
      default: throw new Error(`cannot generate code for unknown identifier "${name}"`);
    }
  };
  const e = (n: Expression): string => {
    switch (n.t) {
      case 'num': return pyNumLiteral(n);
      case 'bool': return n.v ? 'True' : 'False';
      case 'str': return pyStr(n.v);
      case 'id': return ref(n.name);
      case 'un': return n.op === '-' ? `(-${e(n.a)})` : `(not ${e(n.a)})`;
      case 'bin': {
        const a = e(n.a);
        const b = e(n.b);
        if (n.op === '&&') return `(${a} and ${b})`;
        if (n.op === '||') return `(${a} or ${b})`;
        if (n.op === '/') return `(Fraction(${unwrap(a)}) / Fraction(${unwrap(b)}))`;
        return `(${a} ${n.op} ${b})`;
      }
      case 'cond': return `(${e(n.a)} if ${e(n.c)} else ${e(n.b)})`;
      case 'call': {
        const args = n.args.map(e);
        if (n.fn === 'if') return `(${args[1]} if ${args[0]} else ${args[2]})`;
        if (n.fn === 'floor' || n.fn === 'ceil') return `math.${n.fn}(${unwrap(args[0])})`;
        return `${n.fn}(${args.map(unwrap).join(', ')})`;
      }
      default: throw new Error('malformed expression node');
    }
  };
  void step;
  return unwrap(e(parse(src)));
}

// ---------------------------------------------------------------------------
// Expression -> Z3 (python API)
// ---------------------------------------------------------------------------

const and = (...parts: (string | null)[]) => {
  const xs = parts.filter(Boolean);
  if (!xs.length) return null;
  return xs.length === 1 ? xs[0] : `And(${xs.join(', ')})`;
};

/**
 * Translate a DSL expression into z3py. Returns { code, def } where `def` is
 * a z3 condition under which evaluation does not hit a division/modulo by
 * zero (null when the expression can never fail). Short-circuit evaluation is
 * respected, so `d != 0 && n / d > 1` is always defined.
 */
export function toZ3(src: string, ir: IR) {
  const kindOf = classify(ir);
  const ref = (name: string) => {
    const k = kindOf(name);
    switch (k.kind) {
      case 'var': return `s[${pyStr(name)}]`;
      case 'param': return `P[${pyStr(name)}]`;
      case 'assumption': return `A[${pyStr(name)}]`;
      case 'prev': return `p[${pyStr(k.v.name)}]`;
      case 'next': return `s[${pyStr(k.v.name)}]`;
      case 'action': return 'act';
      default: throw new Error(`cannot generate code for unknown identifier "${name}"`);
    }
  };
  const e = (n: Expression): { code: string; def: string | null } => {
    switch (n.t) {
      case 'num': return { code: z3NumLiteral(n), def: null };
      case 'bool': return { code: `BoolVal(${n.v ? 'True' : 'False'})`, def: null };
      case 'str': return { code: `E(${pyStr(n.v)})`, def: null };
      case 'id': return { code: ref(n.name), def: null };
      case 'un': {
        const a = e(n.a);
        return { code: n.op === '-' ? `(-${a.code})` : `Not(${unwrap(a.code)})`, def: a.def };
      }
      case 'bin': {
        const a = e(n.a);
        const b = e(n.b);
        switch (n.op) {
          case '&&': return { code: `And(${unwrap(a.code)}, ${unwrap(b.code)})`, def: and(a.def, b.def && `Or(Not(${unwrap(a.code)}), ${b.def})`) };
          case '||': return { code: `Or(${unwrap(a.code)}, ${unwrap(b.code)})`, def: and(a.def, b.def && `Or(${unwrap(a.code)}, ${b.def})`) };
          case '/': return { code: `_div(${unwrap(a.code)}, ${unwrap(b.code)})`, def: and(a.def, b.def, `_nonzero(${unwrap(b.code)})`) };
          case '%': return { code: `_mod(${unwrap(a.code)}, ${unwrap(b.code)})`, def: and(a.def, b.def, `_nonzero(${unwrap(b.code)})`) };
          case '==': return { code: `_eq(${unwrap(a.code)}, ${unwrap(b.code)})`, def: and(a.def, b.def) };
          case '!=': return { code: `Not(_eq(${unwrap(a.code)}, ${unwrap(b.code)}))`, def: and(a.def, b.def) };
          default: return { code: `(${a.code} ${n.op} ${b.code})`, def: and(a.def, b.def) };
        }
      }
      case 'cond':
      case 'call': {
        if (n.t === 'cond' || n.fn === 'if') {
          const [c, a, b] = (n.t === 'cond' ? [n.c, n.a, n.b] : n.args).map(e);
          const branchDef = a.def || b.def ? `If(${unwrap(c.code)}, ${a.def ?? 'True'}, ${b.def ?? 'True'})` : null;
          return { code: `_ite(${unwrap(c.code)}, ${unwrap(a.code)}, ${unwrap(b.code)})`, def: and(c.def, branchDef) };
        }
        const args = n.args.map(e);
        return { code: `_${n.fn}(${args.map((x) => unwrap(x.code)).join(', ')})`, def: and(...args.map((x) => x.def)) };
      }
      default: throw new Error('malformed expression node');
    }
  };
  const out = e(parse(src));
  return { code: unwrap(out.code), def: out.def };
}

/**
 * True when the expression multiplies two state-dependent terms, or divides /
 * takes a modulus by one. Parameters are constants, so `rate * income / 100`
 * is linear; `wage * hours` is not.
 */
export function isNonlinear(src: string, ir: IR) {
  const kindOf = classify(ir);
  let nonlinear = false;
  const dependsOnState = (n: Expression): boolean => {
    switch (n.t) {
      case 'id': return !['param', 'assumption'].includes(kindOf(n.name).kind);
      case 'un': return dependsOnState(n.a);
      case 'bin': {
        const a = dependsOnState(n.a);
        const b = dependsOnState(n.b);
        if (n.op === '*' && a && b) nonlinear = true;
        if ((n.op === '/' || n.op === '%') && b) nonlinear = true;
        return a || b;
      }
      case 'cond': return [n.c, n.a, n.b].map(dependsOnState).some(Boolean);
      case 'call': return n.args.map(dependsOnState).some(Boolean);
      default: return false;
    }
  };
  dependsOnState(parse(src));
  return nonlinear;
}

// ---------------------------------------------------------------------------
// Prove2Me statement lock (pure synchronous SHA-256, zero external deps)
// ---------------------------------------------------------------------------

const SHA256_H0 = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/** Pure synchronous SHA-256 hex digest over UTF-8 text (browser + Node isomorphic). */
export function sha256Hex(text: string) {
  const bytes = new TextEncoder().encode(String(text));
  const bitLen = bytes.length * 8;
  const total = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(total - 4, bitLen >>> 0, false);
  const H = SHA256_H0.slice();
  const W = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i] + W[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return H.map((x) => x.toString(16).padStart(8, '0')).join('');
}

export const CONTRACT_SHA256_HEADER_PREFIX = '# CONTRACT_SHA256: ';
const CONTRACT_SHA256_HEADER_RE = /^# CONTRACT_SHA256: ([0-9a-f]{64})$/;
const CONTRACT_SHA256_ANY_RE = /^# CONTRACT_SHA256:/;
const SPEC_DIGEST_ANY_RE = /^Contract digest:/;
const SPEC_DIGEST_LINE_RE = /^(Contract digest: `)([0-9a-f]{16})(`.*)$/;

/** Extract the unique `Contract digest: \`<16-hex>\`` line from SPEC.md and return canonical body with `<CONTRACT_DIGEST>` substituted for the 16-hex token. */
export function extractSpecDigest(specMd: string): { ok: true; specDigest: string; canonicalSpec: string } | { ok: false; reason: string } {
  const lines = specMd.replace(/\r\n/g, '\n').split('\n');
  const digestIdxs: number[] = [];
  lines.forEach((line, i) => {
    if (SPEC_DIGEST_ANY_RE.test(line)) digestIdxs.push(i);
  });
  if (digestIdxs.length !== 1) {
    return { ok: false, reason: 'SPEC.md must have a single Contract digest line.' };
  }
  const m = SPEC_DIGEST_LINE_RE.exec(lines[digestIdxs[0]]);
  if (!m) {
    return { ok: false, reason: 'SPEC.md is missing a 16-hex Contract digest marker.' };
  }
  const canonLines = lines.slice();
  canonLines[digestIdxs[0]] = `${m[1]}<CONTRACT_DIGEST>${m[3]}`;
  return {
    ok: true,
    specDigest: m[2],
    canonicalSpec: canonLines.join('\n'),
  };
}

/** Pure isomorphic UTF-8 -> Base64 encoder (browser + Node). */
export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(String(text));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/** Pure isomorphic Base64 -> UTF-8 decoder (browser + Node). */
export function base64ToUtf8(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** Extract the unique line-1 `# CONTRACT_SHA256: <64-hex>` header and the 100% locked file body after it. */
export function extractContractDigestHeader(src: string): { ok: true; recordedDigest: string; bodyWithoutHeader: string } | { ok: false; reason: string } {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const headerIdxs: number[] = [];
  lines.forEach((line, i) => {
    if (CONTRACT_SHA256_ANY_RE.test(line)) headerIdxs.push(i);
  });
  if (headerIdxs.length !== 1 || headerIdxs[0] !== 0) {
    return { ok: false, reason: 'test_model.py must have a single # CONTRACT_SHA256 header on line 1.' };
  }
  const m = CONTRACT_SHA256_HEADER_RE.exec(lines[0]);
  if (!m) {
    return { ok: false, reason: 'test_model.py line 1 does not match "# CONTRACT_SHA256: <64-hex>".' };
  }
  return {
    ok: true,
    recordedDigest: m[1],
    bodyWithoutHeader: lines.slice(1).join('\n'),
  };
}

/** Canonical frozen statement payload and digest over clauses, resolved assumptions, vars, params, actions, and invariants. */
export function contractStatementLock(ir: IR) {
  const initRes = resolveInitValues(ir);
  const resolvedInit = initRes.ok ? initRes.values : ir.vars.map((v) => v.init);
  const payload = {
    sourceClauses: ir.sourceClauses.map((c) => ({ id: c.id, text: renderClause(ir, c.text) })),
    assumptions: ir.assumptions
      .filter((a) => a.defaultState === 'yes' || a.defaultState === 'no')
      .map((a) => ({ id: a.id, state: a.defaultState, label: a.defaultState === 'yes' ? a.yesLabel : a.noLabel })),
    vars: ir.vars.map((v, i) => {
      const exprMeta = isInitExpr(v) ? { initExpr: String(v.init), initPy: toPython(String(v.init), ir) } : {};
      return v.type === 'int' ? { name: v.name, type: v.type, init: resolvedInit[i], ...exprMeta, min: v.min, max: v.max }
        : v.type === 'enum' ? { name: v.name, type: v.type, init: resolvedInit[i], ...exprMeta, values: v.values }
          : { name: v.name, type: v.type, init: resolvedInit[i], ...exprMeta };
    }),
    params: ir.params.map((p) => ({ name: p.name, type: p.type, value: p.value })),
    actions: ir.actions.map((a) => ({
      id: a.id,
      guardExpr: a.guardExpr,
      guardPy: toPython(a.guardExpr, ir),
      effects: a.effects.map((e) => ({ var: e.var, expr: e.expr, py: toPython(e.expr, ir) })),
    })),
    invariants: ir.invariants.map((v) => ({
      id: v.id,
      kind: v.kind,
      expr: v.expr,
      py: toPython(v.expr, ir, { step: v.kind === 'step' }),
    })),
  };
  const json = JSON.stringify(payload);
  const b64 = utf8ToBase64(json);
  const sha256 = sha256Hex(json);
  return { json, b64, sha256, short: sha256.slice(0, 16) };
}

// ---------------------------------------------------------------------------
// Shared view of the verified model
// ---------------------------------------------------------------------------

interface BaseSnapshot {
  ir: IR;
  result: CheckedModel;
  vacuity: ReturnType<typeof checkVacuity>;
  open: string[];
  fixed: Record<string, boolean>;
  worldKey: (assign: Record<string, boolean>) => boolean[];
  violations: Record<string, boolean[][]>;
  status: Record<string, Verdict>;
  lock: ReturnType<typeof contractStatementLock>;
}

function snapshot(sourceIr: IR, opts: HandoffOptions) {
  const ir = applyConfig(sourceIr, opts);
  const vacuity = checkVacuity(ir, { maxStates: opts?.maxStates });
  const result = vacuity.result ?? verify(ir, { maxStates: opts?.maxStates });
  if (result.ok === false) {
    const first = result.errors?.[0];
    throw new Error(`cannot generate a handoff for an invalid spec${first ? `: ${first.path} ${first.message}` : ''}`);
  }
  const open = result.branchOn;
  const base = result.branches[0].assign;
  const fixed: Record<string, boolean> = Object.create(null);
  for (const a of ir.assumptions) if (!open.includes(a.id)) fixed[a.id] = base[a.id];
  const worldKey = (assign: Record<string, boolean>) => open.map((id) => assign[id]);
  const violations: Record<string, boolean[][]> = Object.create(null);
  for (const inv of ir.invariants) violations[inv.id] = [];
  for (const b of result.branches) {
    for (const inv of ir.invariants) {
      if (b.traces[inv.id] || b.errorTraces[inv.id]) violations[inv.id].push(worldKey(b.assign));
    }
  }
  const status: Record<string, Verdict> = Object.create(null);
  for (const v of result.invariants) status[v.id] = v.status;
  const lock = contractStatementLock(ir);
  const baseSnap: BaseSnapshot = { ir, result, vacuity, open, fixed, worldKey, violations, status, lock };
  const draftSpecMd = renderSpecMarkdown(baseSnap, opts, '0'.repeat(16));
  const specExtracted = extractSpecDigest(draftSpecMd);
  const specMdSha256 = sha256Hex(specExtracted.ok ? specExtracted.canonicalSpec : draftSpecMd);
  const testModelBody = renderPytestBody(baseSnap, specMdSha256);
  const contractSha256 = sha256Hex(testModelBody);
  const contractShort = contractSha256.slice(0, 16);
  const specMd = renderSpecMarkdown(baseSnap, opts, contractShort);
  return { ...baseSnap, specMd, specMdSha256, testModelBody, contractSha256, contractShort };
}

const STATUS_WORD = { proven: 'PROVEN', bounded: 'BOUNDED', broken: 'BROKEN', ambiguous: 'AMBIGUOUS', error: 'ERROR', incomplete: 'INCOMPLETE' };
const HARDENING_BLOCKING_VACUITY = new Set(['vacuous_invariant', 'dead_model']);

function isHardened(result: CheckedModel, vacuity?: ReturnType<typeof checkVacuity> | null) {
  if (!(result.verdict === 'proven' && result.exhaustive && result.complete && !result.truncated && !result.hasEvalErrors)) {
    return false;
  }
  if (result.invariants.some((inv) => inv.vacuous)) return false;
  if (vacuity?.issues.some((i) => HARDENING_BLOCKING_VACUITY.has(i.code))) return false;
  return true;
}

export interface HandoffOptions extends VerifyOptions {
  omittedSentences?: string[];
  auditWarnings?: string[];
  provenance?: Pick<Provenance, 'faithfulnessAudit' | 'roundTripCheck'> | null;
}

/** Collect unresolved faithfulness and round-trip translation audit caveats for export into SPEC.md. */
export function collectAuditWarnings(provenance?: Pick<Provenance, 'faithfulnessAudit' | 'roundTripCheck'> | null): string[] {
  if (!provenance) return [];
  const out: string[] = [];
  const audit = provenance.faithfulnessAudit;
  if (audit) {
    if (audit.skipped) out.push(`Faithfulness audit did not finish (${audit.skipped}).`);
    if (audit.truncated) out.push('Faithfulness audit ran out of budget before every rule was probed.');
    const unresolved = Array.isArray(audit.unresolved) && audit.unresolved.length
      ? audit.unresolved
      : [
          ...(audit.unverifiedQuotes ?? []).map((u) => ({ actionId: u.actionId, guard: u.guard, reason: 'unverified_quote', detail: u.reason })),
          ...(audit.rejected ?? []).map((r) => ({ actionId: null as string | null, guard: null as string | null, reason: 'conversion_rejected', detail: r.reason })),
        ];
    for (const u of unresolved) {
      const target = 'invariantId' in u && u.invariantId ? `invariant ${u.invariantId}` : u.actionId ? `action ${u.actionId}` : 'rule';
      const guard = u.guard ? `, guard \`${u.guard}\`` : '';
      const detail = 'detail' in u && u.detail ? ` (${u.detail})` : '';
      out.push(`Faithfulness audit unresolved (${target}${guard}): ${u.reason}${detail}.`);
    }
  }
  const rt = provenance.roundTripCheck;
  if (rt) {
    if (rt.error) out.push(`Round-trip audit did not finish (${rt.error}).`);
    for (const d of rt.unresolved ?? []) {
      const loc = `${d.ref || 'model'}${d.clauseId ? `, ${d.clauseId}` : ''}`;
      out.push(`Round-trip audit discrepancy (${loc}, ${d.kind}): ${d.detail}`);
    }
  }
  return out;
}

function boundPhrase(result: CheckedModel) {
  if (result.truncated && result.assumptionsTruncated) {
    return `the first ${result.maxBranchStates.toLocaleString('en-US')} states and ${result.branches.length} of the open-assumption combinations (state limit reached and some open assumptions omitted; results are not a proof)`;
  }
  if (result.truncated) return `the first ${result.maxBranchStates.toLocaleString('en-US')} states (state limit reached; results are a lower bound on problems, not a proof)`;
  if (result.assumptionsTruncated) return `${result.branches.length} explored combinations of open assumptions (more than 6 open assumptions; omitted worlds are not covered, so this is not a proof)`;
  if (result.exhaustive) return `the entire reachable state space (${result.statesExplored.toLocaleString('en-US')} states; exhaustive, no depth cut-off was needed)`;
  if (result.rangeClipped && !result.depthTruncated) return `the explored state space (${result.statesExplored.toLocaleString('en-US')} states; at least one integer effect was clipped by a declared range bound, so this is not a proof)`;
  return `every behavior of up to ${result.depth} steps (${result.statesExplored.toLocaleString('en-US')} states; longer runs are not covered)`;
}

// ---------------------------------------------------------------------------
// SPEC.md
// ---------------------------------------------------------------------------

function stateLine(ir: IR, state: Record<string, Value>, only: string[] | null = null) {
  return ir.vars
    .filter((v) => !only || only.includes(v.name))
    .map((v) => `${mdLine(v.label || v.name)} = ${mdLine(formatValue(state[v.name], v.unit))}`)
    .join(', ');
}

function renderSpecMarkdown(baseSnap: BaseSnapshot, opts: HandoffOptions, contractShort: string) {
  const { ir, result, vacuity, open, status } = baseSnap;
  const L = [];
  const hardened = isHardened(result, vacuity);
  const vacuityWarnings = vacuity.issues.filter((i) => i.severity !== 'info' && i.code !== 'range_clipped' && i.code !== 'eval_error');
  const blockingVacuity = vacuityWarnings.filter((i) => HARDENING_BLOCKING_VACUITY.has(i.code));
  const omittedSentences = (opts.omittedSentences ?? []).filter((s) => typeof s === 'string' && s.trim().length > 0);
  const excludedCount = ir.unsupportedClauses.length + omittedSentences.length;
  const unsupportedIds = new Set(ir.unsupportedClauses.map((u) => u.clauseId));
  const resolved = ir.assumptions.filter((a) => a.defaultState === 'yes' || a.defaultState === 'no');
  const unresolved = ir.assumptions.filter((a) => a.defaultState === 'unknown');

  L.push(`# ${mdLine(ir.title)} — specification`);
  L.push('');
  if (ir.summary) { L.push(mdLine(ir.summary)); L.push(''); }
  const countBits = [
    `${result.counts.broken} invariant(s) broken`,
    result.counts.error ? `${result.counts.error} error` : null,
    `${result.counts.ambiguous} ambiguous`,
    result.counts.incomplete ? `${result.counts.incomplete} incomplete` : null,
    result.counts.bounded ? `${result.counts.bounded} bounded` : null,
    `${result.counts.proven} proven`,
    blockingVacuity.length ? `${blockingVacuity.length} vacuity issue(s)` : null,
  ].filter(Boolean).join(', ');
  L.push(hardened
    ? (excludedCount > 0
      ? `**Status: HARDENED (modeled rules only — ${excludedCount} excluded ${excludedCount === 1 ? 'rule requires' : 'rules require'} separate verification).** All ${result.invariants.length} modeled invariants hold over ${boundPhrase(result)}.`
      : `**Status: HARDENED.** All ${result.invariants.length} invariants hold over ${boundPhrase(result)}.`)
    : `**Status: NOT HARDENED.** ${countBits} over ${boundPhrase(result)}. Resolve the items under "Open problems" before implementing.`);
  L.push('');
  L.push(`Contract digest: \`${contractShort}\` (locks both \`SPEC.md\` and \`test_model.py\` — rules, resolved assumptions, variables, parameters, actions, invariants, and test harness).`);
  L.push('');
  L.push('Checked by Claude Proof: the rules below were compiled to a transition system and model-checked by explicit-state breadth-first search. `model_z3.py` re-checks the same model with Z3, `test_model.py` is the locked executable contract test suite, and `sut_adapter.py` is the editable adapter where you plug in your implementation.');
  L.push('');

  L.push('## 1. Rules');
  L.push('');
  ir.sourceClauses.forEach((c, i) => {
    const tag = unsupportedIds.has(c.id) ? ' _(not formalized, see section 3)_' : '';
    L.push(`${i + 1}. **[${mdLine(c.id)}]** ${mdLine(renderClause(ir, c.text))}${tag}`);
    for (const a of resolved.filter((x) => x.clauseId === c.id)) {
      L.push(`   - **Clarification:** ${mdLine(a.defaultState === 'yes' ? a.yesLabel : a.noLabel)}`);
    }
    for (const a of unresolved.filter((x) => x.clauseId === c.id)) {
      L.push(`   - **Open question:** ${mdLine(a.question)}`);
    }
  });
  const orphan = resolved.filter((a) => !ir.sourceClauses.some((c) => c.id === a.clauseId));
  if (orphan.length) {
    L.push('');
    L.push('Further clarifications:');
    for (const a of orphan) L.push(`- ${mdLine(a.defaultState === 'yes' ? a.yesLabel : a.noLabel)}`);
  }
  L.push('');

  L.push('## 2. Open problems');
  L.push('');
  const problems = result.invariants.filter((v) => v.status !== 'proven');
  if (!problems.length && !unresolved.length && !result.hasEvalErrors && !vacuityWarnings.length) {
    L.push(excludedCount > 0
      ? `None in the modeled rules: every modeled invariant is proven and every assumption is resolved. However, ${excludedCount} excluded ${excludedCount === 1 ? 'rule' : 'rules'} in section 3 ${excludedCount === 1 ? 'was' : 'were'} not formalized and ${excludedCount === 1 ? 'requires' : 'require'} separate verification.`
      : 'None. Every invariant is proven and every assumption is resolved.');
  } else {
    if (unresolved.length) {
      L.push('### Unanswered questions');
      L.push('');
      for (const a of unresolved) {
        const hinged = result.invariants.filter((v) => v.hinges.some((h) => h.id === a.id));
        const partialDeps = !hinged.length && open.includes(a.id)
          ? result.invariants
            .map((v) => {
              let yes = 0;
              let no = 0;
              result.branches.forEach((b) => {
                if (b.assign[a.id] !== true) return;
                const twin = result.branches.find((o) => o.assign[a.id] === false && open.every((x) => x === a.id || o.assign[x] === b.assign[x]));
                if (!twin) return;
                const vi = Boolean(b.traces[v.id]);
                const vj = Boolean(twin.traces[v.id]);
                if (vi === vj) return;
                if (vi) yes++; else no++;
              });
              if (!yes && !no) return null;
              return { v, breaksIf: yes && no ? 'either' : yes ? 'yes' : 'no' };
            })
            .filter((x): x is { v: typeof result.invariants[number]; breaksIf: string } => x !== null)
          : [];
        L.push(`- **${mdLine(a.question)}**`);
        L.push(`  - If yes: ${mdLine(a.yesLabel)}`);
        L.push(`  - If no: ${mdLine(a.noLabel)}`);
        L.push(hinged.length
          ? `  - Decides: ${hinged.map((v) => `"${mdLine(v.name)}" (breaks if the answer is ${v.hinges.find((h) => h.id === a.id)!.breaksIf})`).join('; ')}`
          : partialDeps.length
            ? `  - Affects (alternate reading unproven): ${partialDeps.map(({ v, breaksIf }) => `"${mdLine(v.name)}" (breaks if the answer is ${breaksIf}; alternate reading was bounded/unproven)`).join('; ')}`
            : (open.includes(a.id)
              ? (result.exhaustive && !result.hasEvalErrors
                ? '  - No invariant currently depends on the answer.'
                : '  - No explored violation depends on the answer (alternate readings were not checked exhaustively).')
              : (result.droppedAssumptions?.includes(a.id) ? '  - Omitted from branching because more than 6 assumptions are open.' : '  - Not referenced by the formal model.')));
      }
      L.push('');
    }
    if (problems.length) {
      L.push('### Counterexamples');
      L.push('');
      for (const inv of problems) {
        const cx = inv.counterexample;
        L.push(`#### ${STATUS_WORD[inv.status]}: ${mdLine(inv.name)}`);
        L.push('');
        L.push(`> ${mdLine(inv.english)}`);
        L.push('');
        const errMessage = mdLine(inv.error?.message || 'runtime evaluation error');
        if (!cx && inv.status === 'error') {
          L.push(`Not proven: a runtime evaluation error (${errMessage}) occurred in a reading where this invariant was not violated. An expression that cannot be evaluated silently disables its transition, so the states behind it were never checked and \`${inv.expr}\` cannot be certified.`);
          L.push('');
          continue;
        }
        if (!cx && inv.status === 'bounded') {
          L.push(result.rangeClipped && !result.depthTruncated
            ? `Not proven: no explored state violates \`${inv.expr}\`, but at least one integer effect was blocked by a declared \`[min, max]\` range bound. Widen the variable range to prove this invariant.`
            : `Not proven: no run of up to ${result.depth} steps violates \`${inv.expr}\`, but the search stopped at that depth bound before exhausting the reachable states. Longer runs are not covered.`);
          L.push('');
          continue;
        }
        if (!cx && inv.vacuous) {
          L.push(inv.evaluatedIn === 0
            ? (inv.kind === 'terminal'
              ? `Not proven (vacuous): terminal invariant \`${inv.expr}\` was never evaluated because no terminal state (a state with no enabled actions) was reached.`
              : `Not proven (vacuous): step invariant \`${inv.expr}\` was never evaluated because no transition ever fired.`)
            : `Not proven (vacuous): \`${inv.expr}\` was never evaluated in ${inv.branches - inv.evaluatedIn} of ${inv.branches} explored readings, so it cannot be certified as holding.`);
          L.push('');
          continue;
        }
        if (!cx) {
          L.push(`Not proven: exploration was incomplete (${boundPhrase(result)}). No violation was found in the explored portion, but omitted states or assumption worlds could still violate \`${inv.expr}\`.`);
          L.push('');
          continue;
        }
        // `cx` is an error trace only when no concrete violation exists for this invariant.
        const isErrorRun = inv.status === 'error' && !inv.violation;
        const withAssign = open.length
          ? ` (with ${open.map((id) => `${mdLine(ir.assumptions.find((a) => a.id === id)?.label ?? id)} = ${cx.assign[id] ? 'yes' : 'no'}`).join(', ')})`
          : '';
        if (isErrorRun) {
          L.push(`Evaluation error (${errMessage}) after ${cx.steps.length - 1} step${cx.steps.length === 2 ? '' : 's'}:`);
        } else if (inv.status === 'error') {
          L.push(`Violated in ${inv.brokenIn} of ${inv.branches} explored readings; another reading hit a runtime evaluation error (${errMessage}), so no reading is certified as holding. Shortest violating run${withAssign}:`);
        } else if (inv.status === 'incomplete') {
          L.push(`Violated in ${inv.brokenIn} of ${inv.branches} explored readings; exploration was incomplete (${boundPhrase(result)}), so omitted states or assumption worlds were not checked. Shortest violating run${withAssign}:`);
        } else if (inv.status === 'bounded') {
          L.push(result.rangeClipped && !result.depthTruncated
            ? `Violated in ${inv.brokenIn} of ${inv.branches} explored readings; the other readings hit a declared range bound, so none is certified as holding. Shortest violating run${withAssign}:`
            : `Violated in ${inv.brokenIn} of ${inv.branches} explored readings; the other readings were only checked up to ${result.depth} steps, so none is certified as holding. Shortest violating run${withAssign}:`);
        } else if (inv.status === 'ambiguous') {
          const assignBits = open.map((id) => `${mdLine(ir.assumptions.find((a) => a.id === id)?.label ?? id)} = ${cx.assign[id] ? 'yes' : 'no'}`);
          L.push(`Violated in ${inv.brokenIn} of ${inv.branches} explored readings. Shortest violating run (with ${assignBits.join(', ')}):`);
        } else if (inv.status === 'broken' && inv.brokenIn < inv.branches) {
          const altReason = inv.error?.tainted
            ? `another reading hit a runtime evaluation error (${errMessage})`
            : result.truncated
              ? `exploration hit the state cap (${boundPhrase(result)})`
              : result.rangeClipped && !result.depthTruncated
                ? 'the alternate reading(s) hit a declared range bound'
                : `the alternate reading(s) were only checked up to ${result.depth} steps (bounded/unproven)`;
          L.push(`Violated in ${inv.brokenIn} of ${inv.branches} explored readings; ${altReason}, so no alternate reading is certified as safe. Shortest violating run${withAssign}:`);
        } else {
          L.push(`Shortest violating run (${cx.steps.length - 1} step${cx.steps.length === 2 ? '' : 's'}):`);
        }
        L.push('');
        const story = narrate(ir, cx.steps);
        cx.steps.forEach((s, i) => {
          if (i === 0) L.push(`0. Start: ${stateLine(ir, s.state)}`);
          else L.push(`${i}. **${mdLine(story[i].title)}**: ${stateLine(ir, s.state, s.changed) || 'no change'}`);
        });
        L.push('');
        L.push(isErrorRun
          ? `Could not evaluate \`${inv.expr}\` (${mdLine(inv.error?.message || 'runtime error')})${inv.kind === 'step' ? ' on the last step' : inv.kind === 'terminal' ? ' in the final state' : ' in the last state'}.`
          : `Violates \`${inv.expr}\`${inv.kind === 'step' ? ' on the last step' : inv.kind === 'terminal' ? ' in the final state (no further action is possible)' : ' in the last state'}.`);
        L.push('');
      }
    }
    if (vacuityWarnings.length) {
      L.push('### Vacuity and model warnings');
      L.push('');
      for (const w of vacuityWarnings) {
        L.push(`- **${mdLine(w.code)}**${w.target ? ` (\`${mdLine(w.target)}\`)` : ''}: ${mdLine(w.message)}`);
      }
      L.push('');
    }
  }
  L.push('');

  L.push('## 3. Rules not formalized');
  L.push('');
  if (excludedCount === 0) L.push('None. Every rule above is represented in the model.');
  else {
    L.push('These rules are part of the spec but outside what the model checker verified. They are **not verified** and need review by other means.');
    L.push('');
    for (const u of ir.unsupportedClauses) L.push(`- **[${mdLine(u.clauseId)}]** ${mdLine(u.text)}\n  - Why: ${mdLine(u.reason)}`);
    for (const sentence of omittedSentences) {
      L.push(`- **[omitted]** ${mdLine(sentence)}\n  - Why: Omitted from the formal clause list because the model reached the clause limit; not verified.`);
    }
  }
  L.push('');

  L.push('## 4. Formal model');
  L.push('');
  L.push('### State');
  L.push('');
  L.push('| Variable | Meaning | Type | Initial |');
  L.push('|---|---|---|---|');
  const initRes = resolveInitValues(ir);
  const resolvedInit = initRes.ok ? initRes.values : ir.vars.map((v) => v.init);
  for (let i = 0; i < ir.vars.length; i++) {
    const v = ir.vars[i];
    const type = v.type === 'int' ? `int ${v.min}..${v.max}` : v.type === 'enum' ? v.values.map(mdCell).join(' \\| ') : 'bool';
    const initCell = isInitExpr(v) ? `\`${mdCell(v.init)}\` (= \`${mdCell(resolvedInit[i])}\`)` : `\`${mdCell(v.init)}\``;
    L.push(`| \`${v.name}\` | ${mdCell(v.label)} | ${type} | ${initCell} |`);
  }
  L.push('');
  if (ir.params.length) {
    L.push('### Parameters');
    L.push('');
    L.push('| Parameter | Meaning | Value | Rule |');
    L.push('|---|---|---|---|');
    for (const p of ir.params) L.push(`| \`${p.name}\` | ${mdCell(p.label)} | ${mdCell(formatValue(p.value, p.unit))} | ${mdCell(p.clauseId)} |`);
    L.push('');
  }
  if (ir.assumptions.length) {
    L.push('### Assumptions');
    L.push('');
    L.push('| Assumption | Question | Answer |');
    L.push('|---|---|---|');
    for (const a of ir.assumptions) L.push(`| \`${a.id}\` | ${mdCell(a.question)} | ${a.defaultState === 'unknown' ? '**unanswered**' : a.defaultState} |`);
    L.push('');
  }
  L.push('### Actions');
  L.push('');
  for (const a of ir.actions) {
    L.push(`- **${mdLine(a.label || a.id)}** (\`${a.id}\`${a.clauseId ? `, rule ${mdLine(a.clauseId)}` : ''})${a.description ? `: ${mdLine(a.description)}` : ''}`);
    L.push(`  - when: \`${mdLine(a.guardExpr)}\``);
    for (const eff of a.effects) L.push(`  - then: \`${eff.var} := ${mdLine(eff.expr)}\``);
  }
  L.push('');
  L.push('An action cannot fire when its result would leave a variable\'s declared range. Effects of one action are applied simultaneously.');
  L.push('');
  L.push('### Invariants');
  L.push('');
  L.push('| Verdict | Invariant | Checked | Formal statement | Rule |');
  L.push('|---|---|---|---|---|');
  const when = { state: 'in every reachable state', step: 'on every transition', terminal: 'where no action is possible' };
  for (const inv of result.invariants) {
    L.push(`| ${STATUS_WORD[status[inv.id]]} | ${mdCell(inv.name)}: ${mdCell(inv.english)} | ${when[inv.kind]} | \`${mdCell(inv.expr)}\` | ${mdCell(inv.clauseId)} |`);
  }
  L.push('');

  L.push('## 5. Verification record');
  L.push('');
  L.push(`- Search: breadth-first over ${boundPhrase(result)}.`);
  L.push(`- Depth bound: ${result.depth}. Transitions examined: ${result.transitions.toLocaleString('en-US')}.`);
  L.push(open.length
    ? `- Unanswered assumptions explored both ways: ${open.map((id) => `\`${id}\``).join(', ')} (${result.branches.length} combinations).`
    : '- No unanswered assumptions: a single model was checked.');
  for (const w of result.warnings) L.push(`- Warning: ${w.message}`);
  const auditWarnings = [...new Set([
    ...(opts.auditWarnings ?? []),
    ...collectAuditWarnings(opts.provenance),
  ].map((s) => mdLine(s)).filter(Boolean))];
  if (auditWarnings.length) {
    L.push('- Translation audit caveats (unresolved — review before implementing):');
    for (const w of auditWarnings) L.push(`  - ${w}`);
  }
  L.push('');

  L.push('## 6. Instructions for Claude Code');
  L.push('');
  if (!hardened) {
    L.push('This spec is **not ready to implement as written**. Do not pick an interpretation silently:');
    L.push('');
    L.push('1. Ask the spec owner the unanswered questions in section 2, or fix the rules that the counterexamples break.');
    L.push('2. Re-run Claude Proof until every invariant is proven, then regenerate this handoff.');
    L.push('');
    L.push('If you must start now, treat each counterexample in section 2 as a required regression test.');
  } else {
    L.push('1. Implement the actions in section 4 exactly: same guards, same effects, effects applied together.');
    L.push('2. Keep `test_model.py` in the repository untouched (100% locked by `# CONTRACT_SHA256`). Point `SystemUnderTest` in `sut_adapter.py` at an adapter around your real implementation and run `pytest test_model.py`. The state machine drives random action sequences and asserts every invariant.');
    L.push('3. Run `python model_z3.py` to re-prove the invariants independently with Z3 (bounded BMC + sound `k`-induction) whenever a rule or parameter changes.');
    L.push('4. Never weaken an invariant or edit `test_model.py` to make a test pass. If the implementation needs different behavior, change the rule in section 1, re-verify, and regenerate these files.');
  }
  if (excludedCount > 0) {
    L.push('');
    L.push('The rules in section 3 are not covered by any of the generated checks. Implement and test them separately.');
  }
  L.push('');
  return L.join('\n').replace(/\n{3,}/g, '\n\n');
}

export function generateSpecMarkdown(sourceIr: IR, opts: HandoffOptions = {}, snap: ReturnType<typeof snapshot> | null = null) {
  return (snap ?? snapshot(sourceIr, opts)).specMd;
}

// ---------------------------------------------------------------------------
// model_z3.py
// ---------------------------------------------------------------------------

function header(ir: IR, lines: string[]) {
  return ['"""', ...lines.map((l) => l.replace(/\\/g, '/').replace(/"""/g, "'''")), '"""'];
}

export function generateZ3(sourceIr: IR, opts: VerifyOptions = {}, snap: ReturnType<typeof snapshot> | null = null) {
  const { ir, result, open, fixed, status, worldKey } = snap ?? snapshot(sourceIr, opts);
  const sources = [
    ...ir.vars.filter(isInitExpr).map((v) => String(v.init)),
    ...ir.actions.flatMap((a) => [a.guardExpr, ...a.effects.map((e) => e.expr)]),
    ...ir.invariants.map((v) => v.expr),
  ];
  const names: string[] = [];
  const intern = (s: string) => { if (!names.includes(s)) names.push(s); };
  for (const v of ir.vars) if (v.type === 'enum') v.values.forEach(intern);
  for (const a of ir.actions) intern(a.id);
  for (const src of sources) for (const lit of stringLiterals(parse(src))) intern(lit);
  const mode = sources.some((src) => isNonlinear(src, ir)) ? 'explicit' : 'symbolic';
  const maxExplicitStates = opts?.maxStates ?? MAX_STATES;

  const L = [];
  L.push('#!/usr/bin/env python3');
  L.push(...header(ir, [
    `${oneLine(ir.title)}: bounded model check with Z3.`,
    '',
    'Generated by Claude Proof from the declarative transition-system IR. This is',
    'an independent re-check: the JavaScript solver enumerates states explicitly,',
    'this script unrolls the same transition relation symbolically.',
    '',
    '    pip install z3-solver',
    '    python model_z3.py [--symbolic | --explicit | --inductive]',
    '',
    'Strategies over the same Z3 encoding of guards, effects and invariants:',
    '  symbolic   bounded model checking (DEPTH steps) plus sound k-induction (k=1..3)',
    '             when a world is depth- or state-capped. Best for linear arithmetic.',
    '  inductive  always runs k-induction (k=1..3) over arbitrary domain-valid states',
    '             to prove invariants unboundedly when possible.',
    '  explicit   forward reachability: Z3 evaluates the transition relation on',
    '             concrete states. Always terminates, whatever the arithmetic.',
    `Default here: ${mode}${mode === 'explicit' ? ' (the model multiplies or divides by state variables, which SMT solvers handle poorly)' : ', falling back to explicit if the solver gives up'}.`,
    '',
    'Verdicts: "proven" needs either exhaustive closure or a sound k-induction proof',
    'with zero runtime evaluation errors and zero range/domain clipping. A world that',
    'stops at DEPTH without an inductive proof gives "bounded" (not a proof).',
    '',
    'Exit status 0: Z3 reaches (or soundly upgrades via k-induction) the verdicts',
    'recorded in EXPECTED. 1: soundness discrepancy or mismatch.',
  ]));
  L.push('import itertools');
  L.push('import json');
  L.push('import sys');
  L.push('import time');
  L.push('');
  L.push('from z3 import (And, Bool, BoolVal, If, Int, IntVal, IsInt, Not, Or, RealVal, Solver, ToInt, ToReal,');
  L.push('                is_bool, is_expr, is_false, is_int_value, is_rational_value, is_true, sat, simplify, unknown, unsat)');
  L.push('');
  L.push(`DEPTH = ${result.depth}  # longest run considered, in steps`);
  L.push(`DEFAULT_MODE = ${pyStr(mode)}`);
  L.push(`SYMBOLIC_BUDGET_S = ${Z3_SYMBOLIC_BUDGET_S}  # per world, before falling back to the explicit strategy`);
  L.push('INDUCTIVE_MAX_K = 3  # maximum k for unbounded k-induction');
  L.push('INDUCTIVE_CHECK_MS = 1500  # per-query timeout (ms) for k-induction');
  L.push(`MAX_EXPLICIT_STATES = ${maxExplicitStates}  # state cap for explicit reachability`);
  L.push('');
  L.push('# Enum values and action ids are interned as integers.');
  L.push(`NAMES = [${names.map(pyStr).join(', ')}]`);
  L.push('CODE = {name: i for i, name in enumerate(NAMES)}');
  L.push('');
  L.push('');
  L.push('def E(name):');
  L.push('    return IntVal(CODE[name])');
  L.push('');
  L.push('');
  L.push('# -- expression helpers (same semantics as the Claude Proof expression DSL) --');
  L.push('def _z(x):');
  L.push('    if is_expr(x):');
  L.push('        return x');
  L.push('    if isinstance(x, bool):');
  L.push('        return BoolVal(x)');
  L.push('    return IntVal(x) if isinstance(x, int) else RealVal(repr(x))');
  L.push('');
  L.push('');
  L.push('def _real(x):');
  L.push('    x = _z(x)');
  L.push('    return ToReal(x) if x.is_int() else x');
  L.push('');
  L.push('');
  L.push('def _div(x, y):  # true division');
  L.push('    return _real(x) / _real(y)');
  L.push('');
  L.push('');
  L.push('def _floor(x):');
  L.push('    x = _z(x)');
  L.push('    return x if x.is_int() else ToInt(x)');
  L.push('');
  L.push('');
  L.push('def _ceil(x):');
  L.push('    x = _z(x)');
  L.push('    return x if x.is_int() else -ToInt(-x)');
  L.push('');
  L.push('');
  L.push('def _mod(x, y):  # floored modulo: the result takes the sign of the divisor');
  L.push('    return _z(x) - _z(y) * ToInt(_div(x, y))');
  L.push('');
  L.push('');
  L.push('def _ite(c, a, b):');
  L.push('    return If(_z(c), _z(a), _z(b))');
  L.push('');
  L.push('');
  L.push('def _eq(a, b):');
  L.push('    return _z(a) == _z(b)');
  L.push('');
  L.push('');
  L.push('def _nonzero(x):');
  L.push('    return _z(x) != 0');
  L.push('');
  L.push('');
  L.push('def _min(*xs):');
  L.push('    out = _z(xs[0])');
  L.push('    for x in xs[1:]:');
  L.push('        out = If(_z(x) < out, _z(x), out)');
  L.push('    return out');
  L.push('');
  L.push('');
  L.push('def _max(*xs):');
  L.push('    out = _z(xs[0])');
  L.push('    for x in xs[1:]:');
  L.push('        out = If(_z(x) > out, _z(x), out)');
  L.push('    return out');
  L.push('');
  L.push('');
  L.push('def _abs(x):');
  L.push('    x = _z(x)');
  L.push('    return If(x >= 0, x, -x)');
  L.push('');
  L.push('');
  L.push('def _fits_int(x, lo, hi):');
  L.push('    """The value is a whole number inside the variable\'s declared range."""');
  L.push('    x = _z(x)');
  L.push('    whole = IsInt(x) if x.is_real() else BoolVal(True)');
  L.push('    return And(whole, x >= lo, x <= hi)');
  L.push('');
  L.push('');
  L.push('def _fits_enum(x, names):');
  L.push('    return Or([_z(x) == E(n) for n in names])');
  L.push('');
  L.push('');
  L.push('# -- parameters ---------------------------------------------------------------');
  L.push('P = {');
  for (const p of ir.params) {
    L.push(`    ${pyStr(p.name)}: ${p.type === 'bool' ? `BoolVal(${pyVal(p.value)})` : `IntVal(${p.value})`},${p.label ? `  # ${oneLine(p.label)}` : ''}`);
  }
  L.push('}');
  L.push('');
  L.push('# -- assumptions --------------------------------------------------------------');
  L.push('# FIXED: answered (or not referenced by the model). OPEN: unanswered, checked both ways.');
  L.push(`FIXED = ${pyDict(fixed)}`);
  L.push(`OPEN = [${open.map(pyStr).join(', ')}]`);
  L.push('A = {}  # filled in per combination of open answers');
  L.push('');
  L.push('');
  L.push('# -- state --------------------------------------------------------------------');
  L.push('def new_state(k):');
  L.push('    return {');
  for (const v of ir.vars) L.push(`        ${pyStr(v.name)}: ${v.type === 'bool' ? 'Bool' : 'Int'}(${pyStr(`${v.name}@`)} + str(k)),${v.label ? `  # ${oneLine(v.label)}` : ''}`);
  L.push('    }');
  L.push('');
  L.push('');
  L.push('# Initial value expressions (enum values as their interned Z3 code).');
  L.push('INIT_EXPRS = {');
  for (const v of ir.vars) {
    const zInit = isInitExpr(v)
      ? toZ3(String(v.init), ir).code
      : v.type === 'enum' ? `E(${pyStr(v.init)})`
        : v.type === 'bool' ? `BoolVal(${pyVal(v.init)})`
          : `IntVal(${v.init})`;
    L.push(`    ${pyStr(v.name)}: ${zInit},`);
  }
  L.push('}');
  L.push(`ENUM_VARS = {${ir.vars.filter((v) => v.type === 'enum').map((v) => pyStr(v.name)).join(', ')}}`);
  L.push('');
  L.push('');
  L.push('def init(s):');
  L.push('    return And([_eq(s[name], expr) for name, expr in INIT_EXPRS.items()])');
  L.push('');
  L.push('');
  L.push('def domain(s):');
  L.push('    """Domain validity for an arbitrary symbolic state (without constraining to Init)."""');
  L.push('    return And(');
  L.push('        BoolVal(True),');
  for (const v of ir.vars) {
    if (v.type === 'int') L.push(`        s[${pyStr(v.name)}] >= ${v.min}, s[${pyStr(v.name)}] <= ${v.max},`);
    else if (v.type === 'enum') L.push(`        _fits_enum(s[${pyStr(v.name)}], [${v.values.map(pyStr).join(', ')}]),`);
  }
  L.push('    )');
  L.push('');
  L.push('');
  L.push('# -- actions ------------------------------------------------------------------');
  const byName = new Map(ir.vars.map((v) => [v.name, v]));
  const faultFns = [];
  const clipFns = [];
  for (const a of ir.actions) {
    const fn = pyName(a.id);
    const guard = toZ3(a.guardExpr, ir);
    const effects = a.effects.map((eff) => ({ eff, z: toZ3(eff.expr, ir), v: byName.get(eff.var)! }));
    const head = comment(`${a.label || a.id}${a.clauseId ? ` (rule ${a.clauseId})` : ''}${a.description ? `: ${a.description}` : ''}`);
    if (head) L.push(head);
    L.push(`def enabled_${fn}(s):`);
    L.push('    return And(');
    L.push('        BoolVal(True),');
    if (guard.def) L.push(`        ${guard.def},  # the guard can be evaluated`);
    L.push(`        ${guard.code},`);
    for (const { eff, z, v } of effects) {
      if (z.def) L.push(`        ${z.def},  # ${eff.var} can be computed`);
      if (v.type === 'int') L.push(`        _fits_int(${z.code}, ${v.min}, ${v.max}),  # ${eff.var} stays in range`);
      else if (v.type === 'enum') L.push(`        _fits_enum(${z.code}, [${v.values.map(pyStr).join(', ')}]),`);
    }
    L.push('    )');
    L.push('');
    L.push('');
    L.push(`def effects_${fn}(s):`);
    L.push('    return {');
    for (const { eff, z } of effects) L.push(`        ${pyStr(eff.var)}: ${z.code},`);
    L.push('    }');
    L.push('');
    L.push('');
    // Where evaluating the action raises a runtime error (not merely "guard false" or
    // "out of range"): the guard is undefined, or the guard holds and the first effect that
    // stops the step is undefined rather than out of range. Mirrors the explicit-state solver.
    const faultTerms = [];
    const clipTerms = [];
    if (guard.def) faultTerms.push(`Not(${guard.def})`);
    const before = [guard.def, guard.code].filter(Boolean);
    for (const { z, v } of effects) {
      if (z.def) faultTerms.push(`And(${[...before, `Not(${z.def})`].join(', ')})`);
      if (z.def) before.push(z.def);
      if (v.type === 'int') {
        clipTerms.push(`And(${[...before, `Not(_fits_int(${z.code}, ${v.min}, ${v.max}))`].join(', ')})`);
        before.push(`_fits_int(${z.code}, ${v.min}, ${v.max})`);
      } else if (v.type === 'enum') {
        const fitsEnum = `_fits_enum(${z.code}, [${v.values.map(pyStr).join(', ')}])`;
        clipTerms.push(`And(${[...before, `Not(${fitsEnum})`].join(', ')})`);
        before.push(fitsEnum);
      }
    }
    if (faultTerms.length) {
      faultFns.push([a.id, `faults_${fn}`]);
      L.push(`def faults_${fn}(s):`);
      L.push('    # True where evaluating this action raises a runtime error (e.g. division by zero).');
      L.push('    return Or(');
      L.push('        BoolVal(False),');
      for (const t of faultTerms) L.push(`        ${t},`);
      L.push('    )');
      L.push('');
      L.push('');
    }
    if (clipTerms.length) {
      clipFns.push([a.id, `clips_${fn}`]);
      L.push(`def clips_${fn}(s):`);
      L.push('    # True where an int/enum effect is blocked by its declared domain or a non-integer result.');
      L.push('    return Or(');
      L.push('        BoolVal(False),');
      for (const t of clipTerms) L.push(`        ${t},`);
      L.push('    )');
      L.push('');
      L.push('');
    }
  }
  L.push('ACTIONS = [');
  for (const a of ir.actions) L.push(`    (${pyStr(a.id)}, enabled_${pyName(a.id)}, effects_${pyName(a.id)}),`);
  L.push(']');
  L.push('# Actions whose guard or effects can fail to evaluate. A world where that happens in a');
  L.push('# reachable state is "tainted": nothing in it is certified as holding.');
  L.push(`ACTION_FAULTS = [${faultFns.map(([id, fn]) => `(${pyStr(id)}, ${fn})`).join(', ')}]`);
  L.push('# Actions with int/enum effects that may clip on declared domains or non-integer rationals.');
  L.push('# A world where that happens in a reachable state is bounded, never proven.');
  L.push(`ACTION_CLIPS = [${clipFns.map(([id, fn]) => `(${pyStr(id)}, ${fn})`).join(', ')}]`);
  L.push('');
  L.push('');
  L.push('def trans(s, s2, act):');
  L.push('    """One step: exactly one enabled action fires; untouched variables keep their value."""');
  L.push('    options = []');
  L.push('    for action_id, enabled, effects in ACTIONS:');
  L.push('        updates = effects(s)');
  L.push('        frame = [_eq(s2[v], updates.get(v, s[v])) for v in s]');
  L.push('        options.append(And(act == E(action_id), enabled(s), *frame))');
  L.push('    return Or(options)');
  L.push('');
  L.push('');
  L.push('def is_terminal(s):');
  L.push('    """Genuine terminal: no action fires AND none was blocked only by domain clipping or eval error."""');
  L.push('    return And(');
  L.push('        BoolVal(True),');
  L.push('        *[Not(enabled(s)) for _, enabled, _ in ACTIONS],');
  L.push('        *[Not(clips(s)) for _, clips in ACTION_CLIPS],');
  L.push('        *[Not(faults(s)) for _, faults in ACTION_FAULTS],');
  L.push('    )');
  L.push('');
  L.push('');
  L.push('# -- invariants ---------------------------------------------------------------');
  L.push('# Each function returns the condition under which the invariant HOLDS (failing closed if undefined).');
  const groups: Record<'state' | 'step' | 'terminal', [string, string][]> = { state: [], step: [], terminal: [] };
  const defFns = [];
  for (const inv of ir.invariants) {
    const z = toZ3(inv.expr, ir);
    const fn = `inv_pred_${pyName(inv.id)}`;
    groups[inv.kind].push([inv.id, fn]);
    const c = comment(`${inv.name}: ${inv.english}${inv.clauseId ? ` (rule ${inv.clauseId})` : ''}`);
    if (c) L.push(c);
    const sig = inv.kind === 'step' ? 'p, s, act' : 's';
    L.push(`def ${fn}(${sig}):`);
    L.push(z.def ? `    return And(${z.def}, ${z.code})  # undefined evaluation fails closed` : `    return _z(${z.code})`);
    L.push('');
    L.push('');
    if (z.def) {
      const dfn = `inv_def_${pyName(inv.id)}`;
      defFns.push([inv.id, dfn]);
      L.push(`def ${dfn}(${sig}):`);
      L.push(`    return _z(${z.def})`);
      L.push('');
      L.push('');
    }
  }
  for (const kind of ['state', 'step', 'terminal'] as const) {
    L.push(`${kind.toUpperCase()}_INVARIANTS = [${groups[kind].map(([id, fn]) => `(${pyStr(id)}, ${fn})`).join(', ')}]`);
  }
  L.push(`INV_DEFINED = {${defFns.map(([id, fn]) => `${pyStr(id)}: ${fn}`).join(', ')}}`);
  L.push('');
  L.push('# Verdicts reached by the Claude Proof explicit-state solver for this exact model.');
  L.push(`EXPECTED = ${pyDict(status)}`);
  L.push(`EXPECTED_IS_COMPLETE = ${result.complete ? 'True' : 'False  # the explicit-state search was incomplete'}`);
  L.push(`ASSUMPTIONS_TRUNCATED = ${result.assumptionsTruncated ? 'True' : 'False'}`);
  L.push('# Worlds (answers to OPEN, in order) where that search stopped at DEPTH with states still');
  L.push('# unexplored: verdicts there are bounded checks ("no violation within DEPTH steps"), not proofs.');
  L.push(`DEPTH_LIMITED_WORLDS = [${result.branches.filter((b) => !b.truncated && !b.exhaustive).map((b) => pyTuple(worldKey(b.assign).map(pyVal))).join(', ')}]`);
  L.push('# Worlds (answers to OPEN, in order) where the explicit-state search hit MAX_EXPLICIT_STATES:');
  L.push('# closure beyond DEPTH is unknown, so symbolic BMC reports bounded (never proven).');
  L.push(`TRUNCATED_WORLDS = [${result.branches.filter((b) => b.truncated).map((b) => pyTuple(worldKey(b.assign).map(pyVal))).join(', ')}]`);
  L.push('# Worlds (answers to OPEN, in order) where an int/enum effect hit a domain bound or non-integer result:');
  L.push('# verdicts there are bounded checks (never silently upgraded to proven).');
  L.push(`RANGE_CLIPPED_WORLDS = [${result.branches.filter((b) => b.rangeClipped).map((b) => pyTuple(worldKey(b.assign).map(pyVal))).join(', ')}]`);
  const partiallyBrokenIds = result.invariants.filter((v) => v.status === 'broken' && v.brokenIn < v.branches).map((v) => pyStr(v.id));
  L.push('# Invariants violated in some assumption reading(s) while alternate reading(s) were bounded/unproven:');
  L.push(`PARTIALLY_BROKEN = ${partiallyBrokenIds.length ? `{${partiallyBrokenIds.join(', ')}}` : 'set()'}`);
  L.push('');
  L.push('');
  L.push('def show(name, value):');
  L.push('    """A stored value in the vocabulary of the spec."""');
  L.push('    return NAMES[value] if name in ENUM_VARS else value');
  L.push('');
  L.push('');
  L.push('def concrete(expr):');
  L.push('    """Evaluate a closed Z3 term to a Python bool or int."""');
  L.push('    value = simplify(_z(expr))');
  L.push('    if is_true(value):');
  L.push('        return True');
  L.push('    if is_false(value):');
  L.push('        return False');
  L.push('    if is_int_value(value):');
  L.push('        return value.as_long()');
  L.push('    if is_rational_value(value) and value.denominator_as_long() == 1:');
  L.push('        return value.numerator_as_long()');
  L.push('    if is_bool(value):  # not reduced by rewriting alone: decide it with the solver');
  L.push('        solver = Solver()');
  L.push('        solver.add(value)');
  L.push('        return solver.check() == sat');
  L.push('    raise RuntimeError("could not evaluate %s" % value)');
  L.push('');
  L.push('');
  L.push('# Concrete initial values (evaluated from INIT_EXPRS via Z3).');
  L.push('INIT = {name: concrete(expr) for name, expr in INIT_EXPRS.items()}');
  L.push('');
  L.push('');
  L.push('class TooHard(Exception):');
  L.push('    """The SMT solver gave up or ran out of budget."""');
  L.push('');
  L.push('');
  L.push('def set_world(world):');
  L.push('    A.clear()');
  L.push('    A.update({k: BoolVal(v) for k, v in {**FIXED, **world}.items()})');
  L.push('');
  L.push('');
  L.push('def check_world_symbolic(world):');
  L.push('    """Bounded model checking: unroll DEPTH steps, look for the shortest violation of each invariant."""');
  L.push('    set_world(world)');
  L.push('    deadline = time.monotonic() + SYMBOLIC_BUDGET_S');
  L.push('    solver = Solver()');
  L.push('    states = [new_state(0)]');
  L.push('    acts = []');
  L.push('    solver.add(init(states[0]))');
  L.push('    found = {}');
  L.push('    found_errors = {}');
  L.push('    evaluated = {iid for iid, _ in STATE_INVARIANTS}');
  L.push('    saw_terminal = False');
  L.push('    saw_transition = False');
  L.push('    taint = []');
  L.push('    range_clipped = False');
  L.push('');
  L.push('    def ask(condition):');
  L.push('        remaining = deadline - time.monotonic()');
  L.push('        if remaining <= 0:');
  L.push('            raise TooHard("budget of %ds used up" % SYMBOLIC_BUDGET_S)');
  L.push('        solver.set("timeout", max(1, int(remaining * 1000)))');
  L.push('        solver.push()');
  L.push('        solver.add(condition)');
  L.push('        outcome = solver.check()');
  L.push('        model = solver.model() if outcome == sat else None');
  L.push('        solver.pop()');
  L.push('        if outcome == unknown:');
  L.push('            raise TooHard(solver.reason_unknown())');
  L.push('        return model');
  L.push('');
  L.push('    def witness(m, upto):');
  L.push('        value = lambda term: concrete(m.evaluate(term, model_completion=True))  # noqa: E731');
  L.push('        return {');
  L.push('            "actions": [NAMES[value(a)] for a in acts[:upto]],');
  L.push('            "final": {name: show(name, value(term)) for name, term in states[upto].items()},');
  L.push('        }');
  L.push('');
  L.push('    def probe(inv_id, holds, args, upto, when=None):');
  L.push('        """A violation needs a state where the invariant is defined and false; an undefined one is an error."""');
  L.push('        defined = INV_DEFINED[inv_id](*args) if inv_id in INV_DEFINED else None');
  L.push('        scope = [] if when is None else [when]');
  L.push('        if inv_id not in found:');
  L.push('            m = ask(And(*scope, *([] if defined is None else [defined]), Not(holds(*args))))');
  L.push('            if m is not None:');
  L.push('                found[inv_id] = witness(m, upto)');
  L.push('        if defined is not None and inv_id not in found_errors:');
  L.push('            m = ask(And(*scope, Not(defined)))');
  L.push('            if m is not None:');
  L.push('                found_errors[inv_id] = witness(m, upto)');
  L.push('                taint.append("invariant %s cannot be evaluated" % inv_id)');
  L.push('');
  L.push('    for k in range(DEPTH + 1):');
  L.push('        for action_id, faults in ACTION_FAULTS:');
  L.push('            if not taint and ask(faults(states[k])) is not None:');
  L.push('                taint.append("action %s cannot be evaluated" % action_id)');
  L.push('        if not range_clipped and ACTION_CLIPS:');
  L.push('            if ask(Or(BoolVal(False), *[clips(states[k]) for _, clips in ACTION_CLIPS])) is not None:');
  L.push('                range_clipped = True');
  L.push('        for inv_id, holds in STATE_INVARIANTS:');
  L.push('            probe(inv_id, holds, (states[k],), k)');
  L.push('        for inv_id, holds in TERMINAL_INVARIANTS:');
  L.push('            probe(inv_id, holds, (states[k],), k, is_terminal(states[k]))');
  L.push('        if TERMINAL_INVARIANTS and not saw_terminal:');
  L.push('            if any(iid in found or iid in found_errors for iid, _ in TERMINAL_INVARIANTS) or ask(is_terminal(states[k])) is not None:');
  L.push('                saw_terminal = True');
  L.push('                for iid, _ in TERMINAL_INVARIANTS:');
  L.push('                    evaluated.add(iid)');
  L.push('        if k == DEPTH:');
  L.push('            break');
  L.push('        states.append(new_state(k + 1))');
  L.push('        acts.append(Int("action@" + str(k)))');
  L.push('        solver.add(trans(states[k], states[k + 1], acts[k]))');
  L.push('        if STEP_INVARIANTS and not saw_transition:');
  L.push('            if ask(BoolVal(True)) is not None:');
  L.push('                saw_transition = True');
  L.push('                for iid, _ in STEP_INVARIANTS:');
  L.push('                    evaluated.add(iid)');
  L.push('        for inv_id, holds in STEP_INVARIANTS:');
  L.push('            probe(inv_id, holds, (states[k], states[k + 1], acts[k]), k + 1)');
  L.push('    # BMC cannot tell "the state space closed" from "the unrolling stopped": take the horizon');
  L.push('    # from the explicit-state record (run with --explicit to re-derive it independently).');
  L.push('    world_key = tuple(world[k] for k in OPEN)');
  L.push('    depth_limited = world_key in DEPTH_LIMITED_WORLDS or world_key in TRUNCATED_WORLDS');
  L.push('    return {"found": found, "errors": found_errors, "evaluated": evaluated, "truncated": False, "taint": taint, "depth_limited": depth_limited, "range_clipped": range_clipped, "horizon": "recorded", "inductive": {}}');
  L.push('');
  L.push('');
  L.push('def check_world_kinduction(world, bmc_run, max_k=INDUCTIVE_MAX_K, per_check_ms=INDUCTIVE_CHECK_MS):');
  L.push('    """Sound k-induction (k = 1..max_k) over arbitrary domain-valid states (no Init in step).');
  L.push('');
  L.push('    Returns a dict mapping invariant id -> k for invariants proven unboundedly with zero');
  L.push('    runtime evaluation errors and zero range/domain clipping in both base and step.');
  L.push('    """');
  L.push('    if bmc_run["taint"] or bmc_run["range_clipped"]:');
  L.push('        return {}');
  L.push('    set_world(world)');
  L.push('    holding_state = [(iid, fn) for iid, fn in STATE_INVARIANTS if iid not in bmc_run["found"] and iid not in bmc_run["errors"]]');
  L.push('    # Never certify step/terminal invariants inductively unless BMC witnessed at least one reachable transition/terminal state.');
  L.push('    holding_step = [(iid, fn) for iid, fn in STEP_INVARIANTS if iid not in bmc_run["found"] and iid not in bmc_run["errors"] and iid in bmc_run["evaluated"]]');
  L.push('    holding_term = [(iid, fn) for iid, fn in TERMINAL_INVARIANTS if iid not in bmc_run["found"] and iid not in bmc_run["errors"] and iid in bmc_run["evaluated"]]');
  L.push('    if not holding_state and not holding_step and not holding_term:');
  L.push('        return {}');
  L.push('');
  L.push('    def is_unsat(solver, cond):');
  L.push('        solver.set("timeout", per_check_ms)');
  L.push('        solver.push()');
  L.push('        solver.add(cond)');
  L.push('        outcome = solver.check()');
  L.push('        solver.pop()');
  L.push('        return outcome == unsat');
  L.push('');
  L.push('    def base_ok(steps_needed, state_invs, step_invs, term_invs):');
  L.push('        # BMC already verified depths 0..DEPTH with zero faults, clips, or undefined invariants.');
  L.push('        if steps_needed <= DEPTH:');
  L.push('            return True');
  L.push('        base = Solver()');
  L.push('        bs = [new_state("b%d" % i) for i in range(steps_needed + 1)]');
  L.push('        ba = [Int("ba@%d" % i) for i in range(steps_needed)]');
  L.push('        base.add(init(bs[0]))');
  L.push('        for i in range(steps_needed + 1):');
  L.push('            for _, faults in ACTION_FAULTS:');
  L.push('                if not is_unsat(base, faults(bs[i])):');
  L.push('                    return False');
  L.push('            for _, clips in ACTION_CLIPS:');
  L.push('                if not is_unsat(base, clips(bs[i])):');
  L.push('                    return False');
  L.push('            for iid, _ in STATE_INVARIANTS:');
  L.push('                if iid in INV_DEFINED and not is_unsat(base, Not(INV_DEFINED[iid](bs[i]))):');
  L.push('                    return False');
  L.push('            for iid, fn in state_invs:');
  L.push('                if not is_unsat(base, Not(fn(bs[i]))):');
  L.push('                    return False');
  L.push('            for iid, _ in TERMINAL_INVARIANTS:');
  L.push('                if iid in INV_DEFINED and not is_unsat(base, And(is_terminal(bs[i]), Not(INV_DEFINED[iid](bs[i])))):');
  L.push('                    return False');
  L.push('            for iid, fn in term_invs:');
  L.push('                if not is_unsat(base, And(is_terminal(bs[i]), Not(fn(bs[i])))):');
  L.push('                    return False');
  L.push('            if i < steps_needed:');
  L.push('                base.add(trans(bs[i], bs[i + 1], ba[i]))');
  L.push('                for iid, _ in STEP_INVARIANTS:');
  L.push('                    if iid in INV_DEFINED and not is_unsat(base, Not(INV_DEFINED[iid](bs[i], bs[i + 1], ba[i]))):');
  L.push('                        return False');
  L.push('                for iid, fn in step_invs:');
  L.push('                    if not is_unsat(base, Not(fn(bs[i], bs[i + 1], ba[i]))):');
  L.push('                        return False');
  L.push('        return True');
  L.push('');
  L.push('    proven = {}');
  L.push('    for k in range(1, max_k + 1):');
  L.push('        if not base_ok(k - 1, holding_state, holding_step, holding_term):');
  L.push('            break');
  L.push('        # Fixed-point (Houdini) refinement over state invariants that stay inductive together.');
  L.push('        active_state = list(holding_state)');
  L.push('        active_step = list(holding_step)');
  L.push('        while True:');
  L.push('            solver = Solver()');
  L.push('            ks = [new_state("k%d_%d" % (k, i)) for i in range(k + 1)]');
  L.push('            ka = [Int("ka@%d_%d" % (k, i)) for i in range(k)]');
  L.push('            for i in range(k + 1):');
  L.push('                solver.add(domain(ks[i]))');
  L.push('            for i in range(k):');
  L.push('                solver.add(trans(ks[i], ks[i + 1], ka[i]))');
  L.push('                for _, fn in active_state:');
  L.push('                    solver.add(fn(ks[i]))');
  L.push('                if i < k - 1:');
  L.push('                    for _, fn in active_step:');
  L.push('                        solver.add(fn(ks[i], ks[i + 1], ka[i]))');
  L.push('            # Safety side-conditions: zero action faults, zero clipping, zero undefined invariants.');
  L.push('            safe = True');
  L.push('            for i in range(k + 1):');
  L.push('                if ACTION_FAULTS and not is_unsat(solver, Or(*[f(ks[i]) for _, f in ACTION_FAULTS])):');
  L.push('                    safe = False');
  L.push('                    break');
  L.push('                if ACTION_CLIPS and not is_unsat(solver, Or(*[c(ks[i]) for _, c in ACTION_CLIPS])):');
  L.push('                    safe = False');
  L.push('                    break');
  L.push('                for iid, _ in STATE_INVARIANTS:');
  L.push('                    if iid in INV_DEFINED and not is_unsat(solver, Not(INV_DEFINED[iid](ks[i]))):');
  L.push('                        safe = False');
  L.push('                        break');
  L.push('                if not safe:');
  L.push('                    break');
  L.push('                for iid, _ in TERMINAL_INVARIANTS:');
  L.push('                    if iid in INV_DEFINED and not is_unsat(solver, And(is_terminal(ks[i]), Not(INV_DEFINED[iid](ks[i])))):');
  L.push('                        safe = False');
  L.push('                        break');
  L.push('                if not safe:');
  L.push('                    break');
  L.push('            if safe:');
  L.push('                for i in range(k):');
  L.push('                    for iid, _ in STEP_INVARIANTS:');
  L.push('                        if iid in INV_DEFINED and not is_unsat(solver, Not(INV_DEFINED[iid](ks[i], ks[i + 1], ka[i]))):');
  L.push('                            safe = False');
  L.push('                            break');
  L.push('                    if not safe:');
  L.push('                        break');
  L.push('            if not safe:');
  L.push('                active_state = []');
  L.push('                active_step = []');
  L.push('                break');
  L.push('            next_state = [(iid, fn) for iid, fn in active_state if is_unsat(solver, Not(fn(ks[k])))]');
  L.push('            next_step = [(iid, fn) for iid, fn in active_step if is_unsat(solver, Not(fn(ks[k - 1], ks[k], ka[k - 1])))]');
  L.push('            if len(next_state) == len(active_state) and len(next_step) == len(active_step):');
  L.push('                for iid, _ in active_state:');
  L.push('                    proven.setdefault(iid, k)');
  L.push('                for iid, _ in active_step:');
  L.push('                    proven.setdefault(iid, k)');
  L.push('                for iid, fn in holding_term:');
  L.push('                    if is_unsat(solver, And(is_terminal(ks[k]), Not(fn(ks[k])))):');
  L.push('                        proven.setdefault(iid, k)');
  L.push('                break');
  L.push('            active_state = next_state');
  L.push('            active_step = next_step');
  L.push('        all_holding = {iid for iid, _ in holding_state + holding_step + holding_term}');
  L.push('        if all_holding.issubset(proven):');
  L.push('            break');
  L.push('    return proven');
  L.push('');
  L.push('');
  L.push('def check_world_explicit(world):');
  L.push('    """Forward reachability to DEPTH; Z3 evaluates guards, effects and invariants on concrete states."""');
  L.push('    set_world(world)');
  L.push('    names = list(INIT)');
  L.push('    lift = lambda key: {n: _z(v) for n, v in zip(names, key)}  # noqa: E731');
  L.push('    root = tuple(INIT[n] for n in names)');
  L.push('    parent = {root: None}');
  L.push('    found = {}');
  L.push('    found_errors = {}');
  L.push('    evaluated = set()');
  L.push('    taint = []');
  L.push('    truncated = False');
  L.push('    depth_limited = False');
  L.push('    range_clipped = False');
  L.push('');
  L.push('    def record(bucket, inv_id, key, extra=None):');
  L.push('        actions = [] if extra is None else [extra[0]]');
  L.push('        final = key if extra is None else extra[1]');
  L.push('        while parent[key] is not None:');
  L.push('            key, action_id = parent[key]');
  L.push('            actions.append(action_id)');
  L.push('        bucket[inv_id] = {"actions": actions[::-1], "final": {n: show(n, v) for n, v in zip(names, final)}}');
  L.push('');
  L.push('    def check_inv(inv_id, holds, args, key, extra=None):');
  L.push('        evaluated.add(inv_id)');
  L.push('        if inv_id in INV_DEFINED and not concrete(INV_DEFINED[inv_id](*args)):');
  L.push('            if inv_id not in found_errors:');
  L.push('                record(found_errors, inv_id, key, extra)');
  L.push('                taint.append("invariant %s cannot be evaluated" % inv_id)');
  L.push('        elif inv_id not in found and not concrete(holds(*args)):');
  L.push('            record(found, inv_id, key, extra)');
  L.push('');
  L.push('    for inv_id, holds in STATE_INVARIANTS:');
  L.push('        check_inv(inv_id, holds, (lift(root),), root)');
  L.push('    frontier = [root]');
  L.push('    for depth in range(DEPTH + 1):');
  L.push('        if not frontier:');
  L.push('            break  # the reachable state space closed: this world is exhaustive');
  L.push('        if depth == DEPTH:');
  L.push('            depth_limited = True  # states remain at the bound: longer runs are not covered');
  L.push('        upcoming = []');
  L.push('        for key in frontier:');
  L.push('            s = lift(key)');
  L.push('            successors = []');
  L.push('            for action_id, faults in ACTION_FAULTS:');
  L.push('                if not taint and concrete(faults(s)):');
  L.push('                    taint.append("action %s cannot be evaluated" % action_id)');
  L.push('            if not range_clipped:');
  L.push('                for _, clips in ACTION_CLIPS:');
  L.push('                    if concrete(clips(s)):');
  L.push('                        range_clipped = True');
  L.push('                        break');
  L.push('            for action_id, enabled, effects in ACTIONS:');
  L.push('                if concrete(enabled(s)):');
  L.push('                    updates = effects(s)');
  L.push('                    successors.append((action_id, tuple(concrete(updates[n]) if n in updates else v for n, v in zip(names, key))))');
  L.push('            if not successors and concrete(is_terminal(s)):');
  L.push('                for inv_id, holds in TERMINAL_INVARIANTS:');
  L.push('                    check_inv(inv_id, holds, (s,), key)');
  L.push('            if depth == DEPTH:');
  L.push('                continue');
  L.push('            for action_id, after in successors:');
  L.push('                for inv_id, holds in STEP_INVARIANTS:');
  L.push('                    check_inv(inv_id, holds, (s, lift(after), E(action_id)), key, (action_id, after))');
  L.push('                if after in parent:');
  L.push('                    continue');
  L.push('                if len(parent) >= MAX_EXPLICIT_STATES:');
  L.push('                    truncated = True');
  L.push('                    continue');
  L.push('                parent[after] = (key, action_id)');
  L.push('                for inv_id, holds in STATE_INVARIANTS:');
  L.push('                    check_inv(inv_id, holds, (lift(after),), after)');
  L.push('                upcoming.append(after)');
  L.push('        frontier = upcoming');
  L.push('    return {"found": found, "errors": found_errors, "evaluated": evaluated, "truncated": truncated, "taint": taint, "depth_limited": depth_limited and not truncated, "range_clipped": range_clipped, "horizon": "rederived", "inductive": {}}');
  L.push('');
  L.push('');
  L.push('def check_world(world, mode, force_inductive=False):');
  L.push('    if mode in ("symbolic", "inductive"):');
  L.push('        try:');
  L.push('            run = check_world_symbolic(world)');
  L.push('            if not ASSUMPTIONS_TRUNCATED and not run["taint"] and not run["range_clipped"] and (force_inductive or run["depth_limited"] or run["truncated"]):');
  L.push('                ind = check_world_kinduction(world, run)');
  L.push('                if ind:');
  L.push('                    run["inductive"] = ind');
  L.push('                    holding = [iid for iid in EXPECTED if iid not in run["found"] and iid not in run["errors"]]');
  L.push('                    if holding and all(iid in ind for iid in holding):');
  L.push('                        run["depth_limited"] = False');
  L.push('                        run["horizon"] = "k-inductive"');
  L.push('            return run, ("inductive" if run["inductive"] else "symbolic")');
  L.push('        except TooHard as exc:');
  L.push('            print("  symbolic search gave up (%s); switching to explicit reachability" % exc)');
  L.push('    return check_world_explicit(world), "explicit"');
  L.push('');
  L.push('');
  L.push('def classify(runs):');
  L.push('    """Combine per-world results into one verdict per invariant (same rules as the explicit-state solver)."""');
  L.push('    verdicts = {}');
  L.push('    for inv_id in EXPECTED:');
  L.push('        hit = [inv_id in r["found"] for r in runs]');
  L.push('        err = [inv_id in r["errors"] for r in runs]');
  L.push('        evaluated = [inv_id in r["evaluated"] for r in runs]');
  L.push('        # A world backs a "holds" claim only when exhaustive or k-inductive, evaluated at least once, with zero taint and zero clipping.');
  L.push('        sound_holding = any(');
  L.push('            not hit[i] and not err[i] and evaluated[i] and not r["taint"] and not r["range_clipped"]');
  L.push('            and (inv_id in r["inductive"] or (not r["truncated"] and not r["depth_limited"]))');
  L.push('            for i, r in enumerate(runs)');
  L.push('        )');
  L.push('        any_unevaluated_holding = any(not hit[i] and not err[i] and not evaluated[i] for i in range(len(runs)))');
  L.push('        tainted_holding = any(not hit[i] and bool(r["taint"]) for i, r in enumerate(runs))');
  L.push('        inv_truncated = any(r["truncated"] and inv_id not in r["inductive"] for r in runs)');
  L.push('        inv_bounded = any((r["depth_limited"] and inv_id not in r["inductive"]) or r["range_clipped"] for r in runs)');
  L.push('        if any(err):');
  L.push('            verdicts[inv_id] = ("incomplete" if ASSUMPTIONS_TRUNCATED else "broken") if any(hit) and not sound_holding else "error"');
  L.push('        elif all(hit):');
  L.push('            verdicts[inv_id] = "incomplete" if ASSUMPTIONS_TRUNCATED else "broken"');
  L.push('        elif any(hit):');
  L.push('            verdicts[inv_id] = "ambiguous" if sound_holding else ("incomplete" if ASSUMPTIONS_TRUNCATED else "broken")');
  L.push('        elif tainted_holding:');
  L.push('            verdicts[inv_id] = "error"');
  L.push('        elif inv_truncated or ASSUMPTIONS_TRUNCATED:');
  L.push('            verdicts[inv_id] = "incomplete"');
  L.push('        elif inv_bounded:');
  L.push('            verdicts[inv_id] = "bounded"');
  L.push('        elif any_unevaluated_holding:');
  L.push('            verdicts[inv_id] = "incomplete"');
  L.push('        else:');
  L.push('            verdicts[inv_id] = "proven"');
  L.push('    return verdicts');
  L.push('');
  L.push('');
  L.push('def consistent(verdict, expected, proved_inductively=False, inv_id=None):');
  L.push('    """Z3 may strengthen a bound only when soundly justified (never upgrading clipped or assumption-dropped worlds)."""');
  L.push('    if verdict == expected:');
  L.push('        return True');
  L.push('    if expected == "broken" and verdict == "ambiguous" and inv_id in PARTIALLY_BROKEN and proved_inductively and not RANGE_CLIPPED_WORLDS and not ASSUMPTIONS_TRUNCATED:');
  L.push('        return True');
  L.push('    if expected == "bounded" and verdict in ("proven", "ambiguous") and not RANGE_CLIPPED_WORLDS and not ASSUMPTIONS_TRUNCATED and (not TRUNCATED_WORLDS or proved_inductively):');
  L.push('        return True');
  L.push('    if expected == "incomplete" and verdict in ("proven", "ambiguous") and proved_inductively and not RANGE_CLIPPED_WORLDS and not ASSUMPTIONS_TRUNCATED:');
  L.push('        return True');
  L.push('    if expected == "incomplete" and verdict == "bounded" and not ASSUMPTIONS_TRUNCATED:');
  L.push('        return True');
  L.push('    if expected == "incomplete" and verdict == "broken" and not ASSUMPTIONS_TRUNCATED:');
  L.push('        return True');
  L.push('    return False');
  L.push('');
  L.push('');
  L.push('def main():');
  L.push('    force_inductive = "--inductive" in sys.argv');
  L.push('    mode = "inductive" if force_inductive else "explicit" if "--explicit" in sys.argv else "symbolic" if "--symbolic" in sys.argv else DEFAULT_MODE');
  L.push('    worlds = [dict(zip(OPEN, bits)) for bits in itertools.product([False, True], repeat=len(OPEN))]');
  L.push('    runs = []');
  L.push('    used = set()');
  L.push('    for world in worlds:');
  L.push('        label = ", ".join("%s=%s" % (k, "yes" if v else "no") for k, v in world.items()) or "all assumptions answered"');
  L.push('        print("world: " + label)');
  L.push('        run, strategy = check_world(world, mode, force_inductive=force_inductive)');
  L.push('        runs.append(run)');
  L.push('        used.add(strategy)');
  L.push('        for reason in run["taint"][:1]:');
  L.push('            print("  TAINTED  %s: nothing in this world is certified as holding" % reason)');
  L.push('        if run["depth_limited"]:');
  L.push('            print("  BOUNDED  states remain at depth %d (%s horizon): holds below means no violation within %d steps" % (DEPTH, run["horizon"], DEPTH))');
  L.push('        if run["range_clipped"]:');
  L.push('            print("  BOUNDED  an integer effect was blocked by its declared range or non-integer result: holds below is bounded, not proven")');
  L.push('        for inv_id in EXPECTED:');
  L.push('            for kind, bucket in (("VIOLATED", run["found"]), ("ERROR   ", run["errors"])):');
  L.push('                if inv_id in bucket:');
  L.push('                    cx = bucket[inv_id]');
  L.push('                    print("  %s %s%s after %d step(s): %s" % (kind, inv_id, "" if kind == "VIOLATED" else " (undefined)", len(cx["actions"]), " > ".join(cx["actions"]) or "(initial state)"))');
  L.push('                    print("           final state: %s" % json.dumps(cx["final"], sort_keys=True))');
  L.push('            if inv_id not in run["found"] and inv_id not in run["errors"]:');
  L.push('                if inv_id in run["inductive"]:');
  L.push('                    print("  PROVEN (%d-inductive, unbounded)  %s" % (run["inductive"][inv_id], inv_id))');
  L.push('                elif inv_id not in run["evaluated"]:');
  L.push('                    print("  VACUOUS (never evaluated)  %s" % inv_id)');
  L.push('                else:');
  L.push('                    print("  holds    %s" % inv_id)');
  L.push('    verdicts = classify(runs)');
  L.push('    inductive_summary = {}');
  L.push('    if not ASSUMPTIONS_TRUNCATED:');
  L.push('        for inv_id in EXPECTED:');
  L.push('            holding_runs = [r for r in runs if inv_id not in r["found"] and inv_id not in r["errors"]]');
  L.push('            if holding_runs and all(inv_id in r["inductive"] for r in holding_runs):');
  L.push('                inductive_summary[inv_id] = max(r["inductive"][inv_id] for r in holding_runs)');
  L.push('    any_truncated = any(r["truncated"] for r in runs)');
  L.push('    agrees = all(consistent(verdicts[inv_id], EXPECTED[inv_id], inv_id in inductive_summary, inv_id) for inv_id in EXPECTED)');
  L.push('    stronger = sorted(inv_id for inv_id in EXPECTED if verdicts[inv_id] != EXPECTED[inv_id] and consistent(verdicts[inv_id], EXPECTED[inv_id], inv_id in inductive_summary, inv_id))');
  L.push('    print()');
  L.push('    for inv_id, verdict in verdicts.items():');
  L.push('        mark = "ok" if verdict == EXPECTED[inv_id] else "ok (stronger than the recorded %s)" % EXPECTED[inv_id] if inv_id in stronger else "MISMATCH (explicit-state solver said %s)" % EXPECTED[inv_id]');
  L.push('        vlabel = "PROVEN (%d-inductive, unbounded)" % inductive_summary[inv_id] if verdict == "proven" and inv_id in inductive_summary else verdict.upper()');
  L.push('        print("%-34s %-40s %s" % (vlabel, inv_id, mark))');
  L.push('    bounded_worlds = sum(1 for r in runs if r["depth_limited"])');
  L.push('    clipped_worlds = sum(1 for r in runs if r["range_clipped"])');
  L.push('    vacuous_invs = sorted(inv_id for inv_id in EXPECTED if any(inv_id not in r["found"] and inv_id not in r["errors"] and inv_id not in r["evaluated"] for r in runs))');
  L.push('    horizon = sorted({r["horizon"] for r in runs})');
  L.push('    print("RESULT " + json.dumps({"verdicts": verdicts, "expected": EXPECTED, "agrees": agrees, "depth": DEPTH, "worlds": len(worlds), "strategies": sorted(used), "truncated": any_truncated, "assumptions_truncated": ASSUMPTIONS_TRUNCATED, "depth_limited_worlds": bounded_worlds, "range_clipped_worlds": clipped_worlds, "tainted_worlds": sum(1 for r in runs if r["taint"]), "vacuous": vacuous_invs, "horizon": horizon, "inductive": inductive_summary, "stronger_than_recorded": stronger}, sort_keys=True))');
  L.push('    if ASSUMPTIONS_TRUNCATED:');
  L.push('        print("note: more than 6 open assumptions were truncated; omitted assumption worlds are not covered, so INCOMPLETE is not a proof")');
  L.push('    if bounded_worlds:');
  L.push('        print("note: %d of %d world(s) stop at the depth bound of %d steps: BOUNDED means no violation within that horizon, not a proof" % (bounded_worlds, len(worlds), DEPTH))');
  L.push('        if "recorded" in horizon:');
  L.push('            print("note: the symbolic strategy takes that horizon from the explicit-state record; run with --explicit to re-derive it")');
  L.push('    if clipped_worlds:');
  L.push('        print("note: %d of %d world(s) clipped an int/enum effect (out-of-domain or non-integer): BOUNDED means blocked transitions may hide violations, not a proof" % (clipped_worlds, len(worlds)))');
  L.push('    proved_stronger = [inv_id for inv_id in stronger if verdicts[inv_id] in ("proven", "ambiguous")]');
  L.push('    bounded_stronger = [inv_id for inv_id in stronger if verdicts[inv_id] == "bounded"]');
  L.push('    broken_stronger = [inv_id for inv_id in stronger if verdicts[inv_id] == "broken"]');
  L.push('    if proved_stronger:');
  L.push('        print("note: Z3 proved %s outright where the explicit-state search was only depth-bounded" % ", ".join(proved_stronger))');
  L.push('    if bounded_stronger:');
  L.push('        print("note: Z3 symbolically covered all paths up to depth %d for %s where the explicit-state search hit its state cap (closure remains unknown)" % (DEPTH, ", ".join(bounded_stronger)))');
  L.push('    if broken_stronger:');
  L.push('        print("note: Z3 found a counterexample within depth %d for %s where the explicit-state search hit its state cap" % (DEPTH, ", ".join(broken_stronger)))');
  L.push('    return 0 if agrees else 1');
  L.push('');
  L.push('');
  L.push('if __name__ == "__main__":');
  L.push('    sys.exit(main())');
  L.push('');
  return L.filter((l) => l !== null).join('\n');
}

// ---------------------------------------------------------------------------
// test_model.py
// ---------------------------------------------------------------------------

function renderPytestBody({ ir, result, vacuity, open, fixed, worldKey, violations, lock }: BaseSnapshot, specMdSha256: string) {
  const hardened = isHardened(result, vacuity);
  const L: (string | null)[] = [];
  L.push(...header(ir, [
    `${oneLine(ir.title)}: executable contract (pytest + Hypothesis).`,
    '',
    'Generated by Claude Proof from the declarative transition-system IR.',
    'This entire file is locked by the line-1 # CONTRACT_SHA256 header — do NOT edit it.',
    'Plug your real implementation into the companion sut_adapter.py file instead.',
    '',
    '    pip install pytest hypothesis',
    '    pytest test_model.py',
    '',
    'What is in here',
    '  ReferenceModel      the spec as runnable Python: guards, effects, ranges.',
    '  ContractMachine     a Hypothesis RuleBasedStateMachine. It fires random',
    '                      sequences of enabled actions against sut_adapter.SystemUnderTest',
    '                      and asserts every invariant.',
    '  test_contract_statements_locked',
    '                      verifies full-file SHA-256 lock, clauses, invariants, and SPEC.md digest.',
    '  test_counterexample_reproduces / test_bounded_search_matches_solver',
    '                      cross-checks against the verdicts of the Claude Proof solver.',
    '',
    hardened
      ? 'Spec status when generated: HARDENED. Every invariant is asserted.'
      : 'Spec status when generated: NOT HARDENED. Invariants the spec itself violates are listed in KNOWN_VIOLATIONS and are not asserted in the worlds where the spec breaks them; each has a reproducing test instead.',
  ]));
  L.push('import base64');
  L.push('from fractions import Fraction  # noqa: F401  (used for exact rational arithmetic parity with JS and Z3)');
  L.push('import hashlib');
  L.push('import inspect');
  L.push('import json');
  L.push('import math  # noqa: F401  (used by generated expressions that call floor/ceil)');
  L.push('from pathlib import Path');
  L.push('import re');
  L.push('import sys');
  L.push('');
  L.push('import pytest');
  L.push('from hypothesis import HealthCheck, settings');
  L.push('from hypothesis import strategies as st');
  L.push('from hypothesis.stateful import RuleBasedStateMachine, initialize, invariant, precondition, rule');
  L.push('');
  L.push(`CONTRACT_STATEMENTS_B64 = ${pyStr(lock.b64)}`);
  L.push('CONTRACT_STATEMENTS_JSON = base64.b64decode(CONTRACT_STATEMENTS_B64).decode("utf-8")');
  L.push(`SPEC_MD_SHA256 = ${pyStr(specMdSha256)}`);
  L.push('');
  L.push(`DEPTH = ${result.depth}  # the solver's bound: longest run it examined, in steps`);
  L.push('');
  L.push('# -- parameters ---------------------------------------------------------------');
  L.push('PARAMS = {');
  for (const p of ir.params) L.push(`    ${pyStr(p.name)}: ${pyVal(p.value)},${p.label ? `  # ${oneLine(p.label)}` : ''}`);
  L.push('}');
  L.push('');
  L.push('# -- assumptions --------------------------------------------------------------');
  L.push('# Answered assumptions are fixed. Unanswered ones stay open: every test runs in');
  L.push('# each combination of answers ("world").');
  L.push(`FIXED_ASSUMPTIONS = ${pyDict(fixed)}`);
  L.push(`OPEN_ASSUMPTIONS = [${open.map(pyStr).join(', ')}]`);
  L.push('');
  L.push('# -- state --------------------------------------------------------------------');
  L.push('DOMAIN = {');
  for (const v of ir.vars) {
    const dom = v.type === 'int' ? `("int", ${v.min}, ${v.max})` : v.type === 'bool' ? '("bool",)' : `("enum", ${pyTuple(v.values.map(pyStr))})`;
    L.push(`    ${pyStr(v.name)}: ${dom},`);
  }
  L.push('}');
  L.push('');
  L.push('');
  L.push('class Blocked(Exception):');
  L.push('    """The action cannot fire in the current state."""');
  L.push('');
  L.push('    def __init__(self, message="", reason="guard"):');
  L.push('        super().__init__(message)');
  L.push('        self.reason = reason');
  L.push('');
  L.push('');
  L.push('def _fit(var, value):');
  L.push('    """Return the value as stored, or raise Blocked when it leaves the variable\'s range."""');
  L.push('    domain = DOMAIN[var]');
  L.push('    if domain[0] == "int":');
  L.push('        if isinstance(value, Fraction):');
  L.push('            if value.denominator != 1:');
  L.push('                raise Blocked("%s would become the non-integer %r" % (var, value), reason="domain")');
  L.push('            value = int(value)');
  L.push('        elif isinstance(value, float):');
  L.push('            if not math.isfinite(value) or not value.is_integer():');
  L.push('                raise Blocked("%s would become the non-integer %r" % (var, value), reason="domain")');
  L.push('            value = int(value)');
  L.push('        if isinstance(value, bool) or not isinstance(value, int) or not domain[1] <= value <= domain[2]:');
  L.push('            raise Blocked("%s would leave its range: %r" % (var, value), reason="domain")');
  L.push('    elif domain[0] == "bool":');
  L.push('        if not isinstance(value, bool):');
  L.push('            raise Blocked("%s must be a boolean: %r" % (var, value), reason="domain")');
  L.push('    elif value not in domain[1]:');
  L.push('        raise Blocked("%s cannot take the value %r" % (var, value), reason="domain")');
  L.push('    return value');
  L.push('');
  L.push('');
  L.push('def _init_state(P):');
  L.push('    return {');
  for (const v of ir.vars) {
    const rhs = isInitExpr(v) ? `_fit(${pyStr(v.name)}, ${toPython(String(v.init), ir)})` : pyVal(v.init);
    L.push(`        ${pyStr(v.name)}: ${rhs},${v.label ? `  # ${oneLine(v.label)}` : ''}`);
  }
  L.push('    }');
  L.push('');
  L.push('');
  L.push('INIT = _init_state(PARAMS)');
  L.push('');
  L.push('');
  L.push('# -- actions: guard(s, P, A) -> bool, effects(s, P, A) -> {variable: new value} --');
  L.push('# s = state, P = parameters, A = assumptions. Effects read the state before the step.');
  for (const a of ir.actions) {
    const fn = pyName(a.id);
    const head = comment(`${a.label || a.id}${a.clauseId ? ` (rule ${a.clauseId})` : ''}${a.description ? `: ${a.description}` : ''}`);
    if (head) L.push(head);
    L.push(`def guard_${fn}(s, P, A):`);
    L.push(`    return ${toPython(a.guardExpr, ir)}`);
    L.push('');
    L.push('');
    L.push(`def effects_${fn}(s, P, A):`);
    L.push('    return {');
    for (const eff of a.effects) L.push(`        ${pyStr(eff.var)}: _fit(${pyStr(eff.var)}, ${toPython(eff.expr, ir)}),`);
    L.push('    }');
    L.push('');
    L.push('');
  }
  L.push('ACTIONS = {');
  for (const a of ir.actions) L.push(`    ${pyStr(a.id)}: (guard_${pyName(a.id)}, effects_${pyName(a.id)}),`);
  L.push('}');
  L.push('');
  L.push('');
  L.push('def apply_action(state, action_id, A):');
  L.push('    """The state after `action_id`, or raise Blocked. Never mutates `state`."""');
  L.push('    guard, effects = ACTIONS[action_id]');
  L.push('    try:');
  L.push('        if guard(state, PARAMS, A) is not True:');
  L.push('            raise Blocked("guard of %s is false" % action_id, reason="guard")');
  L.push('        updates = effects(state, PARAMS, A)');
  L.push('    except (ZeroDivisionError, OverflowError, ValueError) as exc:');
  L.push('        raise Blocked("%s: %s" % (action_id, exc), reason="error") from exc');
  L.push('    after = dict(state)');
  L.push('    for var, value in updates.items():');
  L.push('        after[var] = _fit(var, value)');
  L.push('    return after');
  L.push('');
  L.push('');
  L.push('def enabled_actions(state, A):');
  L.push('    out = []');
  L.push('    for action_id in ACTIONS:');
  L.push('        try:');
  L.push('            out.append((action_id, apply_action(state, action_id, A)))');
  L.push('        except Blocked:');
  L.push('            pass');
  L.push('    return out');
  L.push('');
  L.push('');
  L.push('def is_genuine_terminal(state, A):');
  L.push('    """True iff no action is enabled AND none was blocked only by domain clipping or eval error."""');
  L.push('    for action_id in ACTIONS:');
  L.push('        try:');
  L.push('            apply_action(state, action_id, A)');
  L.push('            return False');
  L.push('        except Blocked as exc:');
  L.push('            if exc.reason != "guard":');
  L.push('                return False');
  L.push('    return True');
  L.push('');
  L.push('');
  L.push('class ReferenceModel:');
  L.push('    """The specification, executable."""');
  L.push('');
  L.push('    def __init__(self, world=None):');
  L.push('        self.A = dict(FIXED_ASSUMPTIONS)');
  L.push('        self.A.update(world or {})');
  L.push('        self.state = dict(INIT)');
  L.push('');
  L.push('    def enabled(self, action_id):');
  L.push('        try:');
  L.push('            apply_action(self.state, action_id, self.A)');
  L.push('        except Blocked:');
  L.push('            return False');
  L.push('        return True');
  L.push('');
  L.push('    def step(self, action_id):');
  L.push('        self.state = apply_action(self.state, action_id, self.A)');
  L.push('');
  L.push('    def is_terminal(self):');
  L.push('        return is_genuine_terminal(self.state, self.A)');
  L.push('');
  L.push('');
  L.push('# -- invariants ---------------------------------------------------------------');
  const groups: Record<'state' | 'step' | 'terminal', [string, string][]> = { state: [], step: [], terminal: [] };
  for (const inv of ir.invariants) {
    const fn = `inv_${pyName(inv.id)}`;
    groups[inv.kind].push([inv.id, fn]);
    const c = comment(`${inv.name}: ${inv.english}${inv.clauseId ? ` (rule ${inv.clauseId})` : ''}`);
    if (c) L.push(c);
    L.push(`def ${fn}(${inv.kind === 'step' ? 'prev, s, action, P, A' : 's, P, A'}):`);
    L.push(`    return ${toPython(inv.expr, ir, { step: inv.kind === 'step' })}`);
    L.push('');
    L.push('');
  }
  for (const kind of ['state', 'step', 'terminal'] as const) {
    L.push(`${kind.toUpperCase()}_INVARIANTS = {${groups[kind].map(([id, fn]) => `${pyStr(id)}: ${fn}`).join(', ')}}`);
  }
  L.push('');
  L.push('');
  L.push('def _holds(fn, *args):');
  L.push('    try:');
  L.push('        return fn(*args) is True');
  L.push('    except (ZeroDivisionError, OverflowError, ValueError):');
  L.push('        return False  # an expression that cannot be evaluated fails closed');
  L.push('');
  L.push('');
  L.push('# -- what the Claude Proof solver concluded ------------------------------------');
  L.push('# For each invariant: the worlds (answers to OPEN_ASSUMPTIONS, in order) in which');
  L.push('# the SPEC ITSELF allows a violation. Empty everywhere means the spec is hardened.');
  L.push('KNOWN_VIOLATIONS = {');
  for (const inv of ir.invariants) {
    const worlds = violations[inv.id].map((w) => pyTuple(w.map(pyVal)));
    L.push(`    ${pyStr(inv.id)}: ${worlds.length ? `{${worlds.join(', ')}}` : 'set()'},`);
  }
  L.push('}');
  L.push('EXPECTED_STATES = {');
  for (const b of result.branches) L.push(`    ${pyTuple(worldKey(b.assign).map(pyVal))}: ${b.states},`);
  L.push('}');
  L.push(`SEARCH_WAS_COMPLETE = ${result.complete ? 'True' : 'False'}`);
  const cxs = [];
  for (const inv of result.invariants) {
    if (!inv.counterexample) continue;
    const cx = inv.counterexample;
    cxs.push({ id: inv.id, kind: inv.kind, world: cx.assign, actions: cx.steps.slice(1).map((s) => s.actionId), states: cx.steps.map((s) => s.state) });
  }
  L.push('COUNTEREXAMPLES = [');
  for (const cx of cxs) {
    L.push('    {');
    L.push(`        "invariant": ${pyStr(cx.id)},`);
    L.push(`        "kind": ${pyStr(cx.kind)},`);
    L.push(`        "world": ${pyDict(cx.world)},`);
    L.push(`        "actions": [${cx.actions.map(pyStr).join(', ')}],`);
    L.push('        "states": [');
    for (const s of cx.states) L.push(`            ${pyDict(s)},`);
    L.push('        ],');
    L.push('    },');
  }
  L.push(']');
  L.push('');
  L.push('');
  L.push('def all_worlds():');
  L.push('    worlds = [()]');
  L.push('    for _ in OPEN_ASSUMPTIONS:');
  L.push('        worlds = [w + (bit,) for w in worlds for bit in (False, True)]');
  L.push('    return worlds');
  L.push('');
  L.push('');
  L.push('def _load_sut():');
  L.push('    """Import editable SystemUnderTest from sibling sut_adapter.py (outside the locked file)."""');
  L.push('    here = str(Path(__file__).resolve().parent)');
  L.push('    if here not in sys.path:');
  L.push('        sys.path.insert(0, here)');
  L.push('    sys.modules.setdefault("test_model", sys.modules[__name__])');
  L.push('    import sut_adapter');
  L.push('    return sut_adapter.SystemUnderTest');
  L.push('');
  L.push('');
  L.push('# -- property-based contract ---------------------------------------------------');
  L.push('def _assert_state_match(actual, expected, context="SUT state"):');
  L.push('    """Strict state dict equality checking exact keys, exact Python types (bool vs int), and values."""');
  L.push('    assert isinstance(actual, dict), (');
  L.push('        "%s disagreed with ReferenceModel: expected dict, got %s (%r)"');
  L.push('        % (context, type(actual).__name__, actual))');
  L.push('    assert set(actual.keys()) == set(expected.keys()), (');
  L.push('        "%s disagreed with ReferenceModel: keys %r vs %r"');
  L.push('        % (context, sorted(actual.keys()), sorted(expected.keys())))');
  L.push('    for k, exp_val in expected.items():');
  L.push('        act_val = actual[k]');
  L.push('        assert type(act_val) is type(exp_val) and act_val == exp_val, (');
  L.push('            "%s disagreed with ReferenceModel on %r (%r [%s] vs %r [%s])"');
  L.push('            % (context, k, act_val, type(act_val).__name__, exp_val, type(exp_val).__name__))');
  L.push('');
  L.push('');
  L.push('class ContractMachine(RuleBasedStateMachine):');
  L.push('    """Random walks over the enabled actions; invariants are asserted throughout."""');
  L.push('');
  L.push('    def __init__(self):');
  L.push('        super().__init__()');
  L.push('        self.world = tuple(False for _ in OPEN_ASSUMPTIONS)');
  L.push('        self.A = dict(FIXED_ASSUMPTIONS)');
  L.push('        self.A.update(zip(OPEN_ASSUMPTIONS, self.world))');
  L.push('        self.ref = ReferenceModel(dict(zip(OPEN_ASSUMPTIONS, self.world)))');
  L.push('        self.sut = _load_sut()(dict(zip(OPEN_ASSUMPTIONS, self.world)))');
  L.push('        self.steps = 0');
  L.push('');
  L.push('    @initialize(answers=st.tuples(*[st.booleans() for _ in OPEN_ASSUMPTIONS]))');
  L.push('    def choose_world(self, answers):');
  L.push('        self.world = tuple(answers)');
  L.push('        self.A = dict(FIXED_ASSUMPTIONS)');
  L.push('        self.A.update(zip(OPEN_ASSUMPTIONS, self.world))');
  L.push('        self.ref = ReferenceModel(dict(zip(OPEN_ASSUMPTIONS, self.world)))');
  L.push('        self.sut = _load_sut()(dict(zip(OPEN_ASSUMPTIONS, self.world)))');
  L.push('        _assert_state_match(self.sut.state, self.ref.state, "SUT initial state")');
  L.push('        self._check_enabledness()');
  L.push('        self._probe_disabled_actions()');
  L.push('        self.steps = 0');
  L.push('');
  L.push('    def _ref_enabled(self, action_id):');
  L.push('        return self.ref.enabled(action_id)');
  L.push('');
  L.push('    def _ref_is_terminal(self):');
  L.push('        return self.ref.is_terminal()');
  L.push('');
  L.push('    def _check_enabledness(self):');
  L.push('        _assert_state_match(self.sut.state, self.ref.state, "SUT state")');
  L.push('        for aid in ACTIONS:');
  L.push('            ref_enabled = self._ref_enabled(aid)');
  L.push('            sut_enabled = self.sut.enabled(aid)');
  L.push('            assert type(sut_enabled) is bool and sut_enabled == ref_enabled, (');
  L.push('                "SUT enabled(%r) disagreed with ReferenceModel (%r vs %r) in state %r"');
  L.push('                % (aid, sut_enabled, ref_enabled, self.sut.state))');
  L.push('        ref_term = self._ref_is_terminal()');
  L.push('        sut_term = self.sut.is_terminal()');
  L.push('        assert type(sut_term) is bool and sut_term == ref_term, (');
  L.push('            "SUT is_terminal() disagreed with ReferenceModel (%r vs %r) in state %r"');
  L.push('            % (sut_term, ref_term, self.sut.state))');
  L.push('');
  L.push('    def _probe_disabled_actions(self):');
  L.push('        """Calling step(action) on any disabled action must never mutate SUT state."""');
  L.push('        for aid in ACTIONS:');
  L.push('            if not self._ref_enabled(aid):');
  L.push('                try:');
  L.push('                    self.sut.step(aid)');
  L.push('                except Exception:');
  L.push('                    pass');
  L.push('                _assert_state_match(');
  L.push('                    self.sut.state,');
  L.push('                    self.ref.state,');
  L.push('                    "SUT state after disabled action %r" % (aid,),');
  L.push('                )');
  L.push('');
  L.push('    def _can(self, action_id):');
  L.push('        return self.steps < DEPTH and self.sut.enabled(action_id)');
  L.push('');
  L.push('    def _fire(self, action_id):');
  L.push('        self._check_enabledness()');
  L.push('        prev = dict(self.ref.state)');
  L.push('        self.ref.step(action_id)');
  L.push('        self.sut.step(action_id)');
  L.push('        _assert_state_match(');
  L.push('            self.sut.state,');
  L.push('            self.ref.state,');
  L.push('            "SUT state after %r from %r" % (action_id, prev),');
  L.push('        )');
  L.push('        self.steps += 1');
  L.push('        for inv_id, fn in STEP_INVARIANTS.items():');
  L.push('            if self.world in KNOWN_VIOLATIONS[inv_id]:');
  L.push('                continue');
  L.push('            assert _holds(fn, prev, self.sut.state, action_id, PARAMS, self.A), (');
  L.push('                "step invariant %s violated by %s: %r -> %r" % (inv_id, action_id, prev, self.sut.state))');
  L.push('        self._probe_disabled_actions()');
  L.push('');
  L.push('    def _check(self, inv_id, table):');
  L.push('        if self.world in KNOWN_VIOLATIONS[inv_id]:');
  L.push('            return  # the spec itself breaks this here; see test_counterexample_reproduces');
  L.push('        assert _holds(table[inv_id], self.sut.state, PARAMS, self.A), (');
  L.push('            "invariant %s violated in state %r" % (inv_id, self.sut.state))');
  L.push('');
  L.push('    @rule()');
  L.push('    def observe(self):');
  L.push('        """No action: lets Hypothesis re-check invariants, enabledness, and disabled-action rejection."""');
  L.push('        self._check_enabledness()');
  L.push('        self._probe_disabled_actions()');
  L.push('');
  L.push('    @invariant()');
  L.push('    def inv_sut_enabledness(self):');
  L.push('        self._check_enabledness()');
  L.push('');
  for (const a of ir.actions) {
    L.push(`    @precondition(lambda self: self._can(${pyStr(a.id)}))`);
    L.push('    @rule()');
    L.push(`    def act_${pyName(a.id)}(self):`);
    const c = comment(a.label || a.id, '        ');
    if (c) L.push(c);
    L.push(`        self._fire(${pyStr(a.id)})`);
    L.push('');
  }
  for (const [id] of groups.state) {
    L.push('    @invariant()');
    L.push(`    def inv_${pyName(id)}(self):`);
    L.push(`        self._check(${pyStr(id)}, STATE_INVARIANTS)`);
    L.push('');
  }
  for (const [id] of groups.terminal) {
    L.push('    @invariant()');
    L.push(`    def inv_${pyName(id)}(self):`);
    L.push('        if self._ref_is_terminal():');
    L.push(`            self._check(${pyStr(id)}, TERMINAL_INVARIANTS)`);
    L.push('');
  }
  L.push('');
  L.push('ContractMachine.TestCase.settings = settings(');
  L.push('    max_examples=120,');
  L.push('    stateful_step_count=DEPTH + 2,');
  L.push('    deadline=None,');
  L.push('    database=None,');
  L.push('    suppress_health_check=list(HealthCheck),');
  L.push(')');
  L.push('TestContract = ContractMachine.TestCase');
  L.push('');
  L.push('');
  L.push('# -- cross-checks against the solver -------------------------------------------');
  L.push('def bounded_search(world):');
  L.push('    """Breadth-first search of ReferenceModel to DEPTH. Returns (violated ids, states seen)."""');
  L.push('    A = dict(FIXED_ASSUMPTIONS)');
  L.push('    A.update(zip(OPEN_ASSUMPTIONS, world))');
  L.push('    freeze = lambda s: tuple(s[name] for name in INIT)  # noqa: E731');
  L.push('    thaw = lambda key: dict(zip(INIT, key))  # noqa: E731');
  L.push('    violated = set()');
  L.push('    root = dict(INIT)');
  L.push('    for inv_id, fn in STATE_INVARIANTS.items():');
  L.push('        if not _holds(fn, root, PARAMS, A):');
  L.push('            violated.add(inv_id)');
  L.push('    seen = {freeze(root)}');
  L.push('    frontier = [freeze(root)]');
  L.push('    for depth in range(DEPTH + 1):');
  L.push('        upcoming = []');
  L.push('        for key in frontier:');
  L.push('            state = thaw(key)');
  L.push('            successors = enabled_actions(state, A)');
  L.push('            if not successors and is_genuine_terminal(state, A):');
  L.push('                for inv_id, fn in TERMINAL_INVARIANTS.items():');
  L.push('                    if not _holds(fn, state, PARAMS, A):');
  L.push('                        violated.add(inv_id)');
  L.push('            if depth == DEPTH:');
  L.push('                continue');
  L.push('            for action_id, after in successors:');
  L.push('                for inv_id, fn in STEP_INVARIANTS.items():');
  L.push('                    if not _holds(fn, state, after, action_id, PARAMS, A):');
  L.push('                        violated.add(inv_id)');
  L.push('                frozen = freeze(after)');
  L.push('                if frozen in seen:');
  L.push('                    continue');
  L.push('                seen.add(frozen)');
  L.push('                for inv_id, fn in STATE_INVARIANTS.items():');
  L.push('                    if not _holds(fn, after, PARAMS, A):');
  L.push('                        violated.add(inv_id)');
  L.push('                upcoming.append(frozen)');
  L.push('        frontier = upcoming');
  L.push('    return violated, len(seen)');
  L.push('');
  L.push('');
  L.push('def test_contract_statements_locked():');
  L.push('    """Frozen clauses, assumptions, vars, params, actions, invariants, and harness match CONTRACT_SHA256 and SPEC.md."""');
  L.push('    statements_json = base64.b64decode(CONTRACT_STATEMENTS_B64).decode("utf-8")');
  L.push('    assert statements_json == CONTRACT_STATEMENTS_JSON, "CONTRACT_STATEMENTS_JSON was modified"');
  L.push('    locked = json.loads(statements_json)');
  L.push('    expected_params = {p["name"]: p["value"] for p in locked["params"]}');
  L.push('    assert set(PARAMS) == set(expected_params), "locked PARAMS keys were modified"');
  L.push('    for name, expected_val in expected_params.items():');
  L.push('        actual_val = PARAMS[name]');
  L.push('        assert type(actual_val) is type(expected_val) and actual_val == expected_val, "locked param %s was modified" % name');
  L.push('    expected_init = {v["name"]: v["init"] for v in locked["vars"]}');
  L.push('    assert set(INIT) == set(expected_init), "locked INIT keys were modified"');
  L.push('    for name, expected_val in expected_init.items():');
  L.push('        actual_val = INIT[name]');
  L.push('        assert type(actual_val) is type(expected_val) and actual_val == expected_val, "locked INIT %s was modified" % name');
  L.push('    expected_domain = {');
  L.push('        v["name"]: ("int", v["min"], v["max"]) if v["type"] == "int" else ("bool",) if v["type"] == "bool" else ("enum", tuple(v["values"]))');
  L.push('        for v in locked["vars"]');
  L.push('    }');
  L.push('    assert DOMAIN == expected_domain, "locked DOMAIN was modified"');
  L.push('    assert set(ACTIONS) == {a["id"] for a in locked["actions"]}, "locked ACTIONS keys were modified"');
  L.push('    for act in locked["actions"]:');
  L.push('        guard_fn, effects_fn = ACTIONS[act["id"]]');
  L.push('        guard_lines = [line.strip() for line in inspect.getsource(guard_fn).splitlines() if line.strip()]');
  L.push('        assert len(guard_lines) == 2 and guard_lines[1] == "return " + act["guardPy"], "locked action guard %s was modified" % act["id"]');
  L.push('        eff_lines = [line.strip() for line in inspect.getsource(effects_fn).splitlines() if line.strip()]');
  L.push('        expected_eff = ["return {"] + ["%s: _fit(%s, %s)," % (json.dumps(e["var"]), json.dumps(e["var"]), e["py"]) for e in act["effects"]] + ["}"]');
  L.push('        assert eff_lines[1:] == expected_eff, "locked action effects %s was modified" % act["id"]');
  L.push('    by_kind = {"state": STATE_INVARIANTS, "step": STEP_INVARIANTS, "terminal": TERMINAL_INVARIANTS}');
  L.push('    for kind, table in by_kind.items():');
  L.push('        want_ids = {inv["id"] for inv in locked["invariants"] if inv["kind"] == kind}');
  L.push('        assert set(table) == want_ids, "locked %s invariant table was modified" % kind');
  L.push('    for inv in locked["invariants"]:');
  L.push('        lines = [line.strip() for line in inspect.getsource(by_kind[inv["kind"]][inv["id"]]).splitlines() if line.strip()]');
  L.push('        assert len(lines) == 2 and lines[1] == "return " + inv["py"], "locked invariant %s was modified" % inv["id"]');
  L.push('    assert ContractMachine.TestCase.settings.max_examples == 120, "locked ContractMachine max_examples was modified"');
  L.push('    src_lines = Path(__file__).read_text(encoding="utf-8").replace("\\r\\n", "\\n").split("\\n")');
  L.push('    header_idxs = [i for i, line in enumerate(src_lines) if line.startswith("# CONTRACT_SHA256:")]');
  L.push('    assert header_idxs == [0], "test_model.py must have a single # CONTRACT_SHA256 header on line 1"');
  L.push('    m = re.match(r"^# CONTRACT_SHA256: ([0-9a-f]{64})$", src_lines[0])');
  L.push('    assert m is not None, "invalid # CONTRACT_SHA256 header format"');
  L.push('    header_digest = m.group(1)');
  L.push('    body_without_header = "\\n".join(src_lines[1:])');
  L.push('    computed_digest = hashlib.sha256(body_without_header.encode("utf-8")).hexdigest()');
  L.push('    assert computed_digest == header_digest, "locked test_model.py file was modified"');
  L.push('    spec_md = Path(__file__).with_name("SPEC.md")');
  L.push('    if spec_md.exists():');
  L.push('        spec_lines = spec_md.read_text(encoding="utf-8").replace("\\r\\n", "\\n").split("\\n")');
  L.push('        digest_idxs = [i for i, line in enumerate(spec_lines) if line.startswith("Contract digest:")]');
  L.push('        assert len(digest_idxs) == 1, "SPEC.md must have a single Contract digest line"');
  L.push('        dm = re.match(r"^(Contract digest: `)([0-9a-f]{16})(`.*)$", spec_lines[digest_idxs[0]])');
  L.push('        assert dm is not None and dm.group(2) == header_digest[:16], "SPEC.md Contract digest does not match test_model.py"');
  L.push('        canon_lines = list(spec_lines)');
  L.push('        canon_lines[digest_idxs[0]] = dm.group(1) + "<CONTRACT_DIGEST>" + dm.group(3)');
  L.push('        computed_spec_sha256 = hashlib.sha256("\\n".join(canon_lines).encode("utf-8")).hexdigest()');
  L.push('        assert computed_spec_sha256 == SPEC_MD_SHA256, "SPEC.md content was modified"');
  L.push('');
  L.push('');
  L.push('@pytest.mark.parametrize("world", all_worlds(), ids=lambda w: "-".join("yes" if b else "no" for b in w) or "single-world")');
  L.push('def test_bounded_search_matches_solver(world):');
  L.push('    """An independent Python search reaches the same verdicts and the same state count."""');
  L.push('    if not SEARCH_WAS_COMPLETE:');
  L.push('        pytest.skip("the solver hit its state limit; there is no complete result to compare with")');
  L.push('    violated, states = bounded_search(world)');
  L.push('    expected = {inv_id for inv_id, worlds in KNOWN_VIOLATIONS.items() if world in worlds}');
  L.push('    assert violated == expected');
  L.push('    assert states == EXPECTED_STATES[world]');
  if (cxs.length) {
    L.push('');
    L.push('');
    L.push('@pytest.mark.parametrize("cx", COUNTEREXAMPLES, ids=lambda cx: cx["invariant"])');
    L.push('def test_counterexample_reproduces(cx):');
    L.push('    """Each counterexample the solver reported is a real run of the spec that breaks the invariant."""');
    L.push('    model = ReferenceModel(cx["world"])');
    L.push('    assert model.state == cx["states"][0]');
    L.push('    prev = dict(model.state)');
    L.push('    for action_id, expected in zip(cx["actions"], cx["states"][1:]):');
    L.push('        prev = dict(model.state)');
    L.push('        model.step(action_id)  # raises Blocked if the run is not executable');
    L.push('        assert model.state == expected');
    L.push('    inv_id = cx["invariant"]');
    L.push('    if cx["kind"] == "step":');
    L.push('        holds = _holds(STEP_INVARIANTS[inv_id], prev, model.state, cx["actions"][-1], PARAMS, model.A)');
    L.push('    elif cx["kind"] == "terminal":');
    L.push('        assert model.is_terminal()');
    L.push('        holds = _holds(TERMINAL_INVARIANTS[inv_id], model.state, PARAMS, model.A)');
    L.push('    else:');
    L.push('        holds = _holds(STATE_INVARIANTS[inv_id], model.state, PARAMS, model.A)');
    L.push('    assert not holds, "the run no longer violates %s" % inv_id');
  }
  L.push('');
  return L.filter((l) => l !== null).join('\n');
}

export function generatePytest(sourceIr: IR, opts: HandoffOptions = {}, snap: ReturnType<typeof snapshot> | null = null) {
  const { testModelBody, contractSha256 } = snap ?? snapshot(sourceIr, opts);
  return `${CONTRACT_SHA256_HEADER_PREFIX}${contractSha256}\n${testModelBody}`;
}

export function generateSutAdapter(sourceIr: IR, opts: VerifyOptions = {}, snap: ReturnType<typeof snapshot> | null = null) {
  const { ir } = snap ?? snapshot(sourceIr, opts);
  const L = [
    ...header(ir, [
      `${oneLine(ir.title)}: editable SystemUnderTest adapter for test_model.py.`,
      '',
      'test_model.py is 100% locked by its line-1 # CONTRACT_SHA256 header and must NOT',
      'be edited. Wire your real implementation here instead by replacing SystemUnderTest',
      'with an adapter class implementing four members:',
      '',
      '  state              dict mapping every state variable name to its current value',
      '                     (exact Python types: bool for bools, int for ints, str for enums;',
      '                     0/1 may not substitute for False/True or vice versa)',
      '  enabled(action_id) bool: whether action_id can fire in the current state',
      '  step(action_id)    execute action_id and update state; when action_id is disabled,',
      '                     step(action_id) MUST leave state unchanged (either raise',
      '                     Blocked/ValueError without mutating state, or no-op)',
      '  is_terminal()      bool: true iff no action fires and none was clipped/errored',
      '',
      'Run the locked contract tests against your adapter:',
      '',
      '  pytest test_model.py',
    ]),
    'from test_model import ReferenceModel as SystemUnderTest',
    '',
    '# Swap SystemUnderTest above for an adapter wrapping your real implementation.',
    '__all__ = ["SystemUnderTest"]',
    '',
  ];
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// Bundle
// ---------------------------------------------------------------------------

/**
 * Generate the full handoff for the current configuration of a spec.
 * Returns { files: [{ name, language, content }], result, hardened, contractDigest, contractDigestShort }.
 */
export function generateHandoff(sourceIr: IR, opts: HandoffOptions = {}) {
  const snap = snapshot(sourceIr, opts);
  return {
    hardened: isHardened(snap.result, snap.vacuity),
    result: snap.result,
    contractDigest: snap.contractSha256,
    contractDigestShort: snap.contractShort,
    files: [
      { name: 'SPEC.md', language: 'markdown', content: generateSpecMarkdown(sourceIr, opts, snap) },
      { name: 'model_z3.py', language: 'python', content: generateZ3(sourceIr, opts, snap) },
      { name: 'test_model.py', language: 'python', content: generatePytest(sourceIr, opts, snap) },
      { name: 'sut_adapter.py', language: 'python', content: generateSutAdapter(sourceIr, opts, snap) },
    ],
  };
}

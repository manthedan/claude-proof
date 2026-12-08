import type { IR, VarDef } from './types.ts';
import { type Expression, parse } from './expr.ts';
import { resolvedInits, renderClause, isInitExpr } from './ir.ts';

const ESC: Record<string, string> = { '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t' };
export function pyStr(s: unknown) {
  let out = '"';
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0)!;
    out += ESC[ch] ?? (cp < 0x20 || cp === 0x7f ? `\\x${cp.toString(16).padStart(2, '0')}` : cp < 0x7f ? ch : cp <= 0xffff ? `\\u${cp.toString(16).padStart(4, '0')}` : `\\U${cp.toString(16).padStart(8, '0')}`);
  }
  return `${out}"`;
}
export const pyVal = (v: unknown) => (typeof v === 'boolean' ? (v ? 'True' : 'False') : typeof v === 'number' ? String(v) : pyStr(v));
export const pyName = (id: string) => String(id).replace(/[^A-Za-z0-9_]/g, '_');
export const oneLine = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();
export const mdCell = (s: unknown) => String(s ?? '').replace(/\r?\n+/g, ' ').replace(/\|/g, '\\|').trim();
export const mdLine = (s: unknown) => String(s ?? '').replace(/\r?\n+/g, ' ').trim();
export const comment = (s: unknown, indent = '') => (oneLine(s) ? `${indent}# ${oneLine(s)}` : null);
export const pyDict = (obj: Record<string, unknown>) => `{${Object.entries(obj).map(([k, v]) => `${pyStr(k)}: ${pyVal(v)}`).join(', ')}}`;
export const pyTuple = (items: string[]) => (items.length === 1 ? `(${items[0]},)` : `(${items.join(', ')})`);
export const header = (lines: string[]) => ['"""', ...lines.map((l) => l.replace(/\\/g, '/').replace(/"""/g, "'''")), '"""'];

function unwrap(code: string) {
  if (!code.startsWith('(') || !code.endsWith(')')) return code;
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && --depth === 0 && i < code.length - 1) return code;
  }
  return code.slice(1, -1);
}

function classify(ir: IR) {
  type Ref = { kind: 'var' | 'prev' | 'next'; v: VarDef } | { kind: 'param' | 'assumption' | 'action' | 'unknown' };
  const kinds = new Map<string, Ref>([
    ...ir.vars.map((v): [string, Ref] => [v.name, { kind: 'var', v }]),
    ...ir.params.map((p): [string, Ref] => [p.name, { kind: 'param' }]),
    ...ir.assumptions.map((a): [string, Ref] => [a.id, { kind: 'assumption' }]),
  ]);
  return (name: string): Ref => {
    if (name === 'action') return { kind: 'action' };
    const direct = kinds.get(name);
    if (direct) return direct;
    const m = /^(prev|next)_(.+)$/.exec(name), base = m && kinds.get(m[2]);
    return m && base?.kind === 'var' ? { kind: m[1] === 'prev' ? 'prev' : 'next', v: base.v } : { kind: 'unknown' };
  };
}

function referenceEmitter(ir: IR, previous: string, action: string) {
  const kindOf = classify(ir);
  return (name: string) => {
    const k = kindOf(name);
    if (k.kind === 'var') return `s[${pyStr(name)}]`;
    if (k.kind === 'param') return `P[${pyStr(name)}]`;
    if (k.kind === 'assumption') return `A[${pyStr(name)}]`;
    if (k.kind === 'prev') return `${previous}[${pyStr(k.v.name)}]`;
    if (k.kind === 'next') return `s[${pyStr(k.v.name)}]`;
    if (k.kind === 'action') return action;
    throw new Error(`cannot generate code for unknown identifier "${name}"`);
  };
}

const numericLiteral = (n: Extract<Expression, { t: 'num' }>, ctor: 'Fraction' | 'RealVal') => {
  const raw = n.raw ?? String(n.v);
  return /^-?[0-9]+$/.test(raw) ? BigInt(raw).toString() : `${ctor}(${pyStr(raw)})`;
};

export function toPython(src: string, ir: IR, { step = false } = {}) {
  void step;
  const ref = referenceEmitter(ir, 'prev', 'action');
  const e = (n: Expression): string => {
    if (n.t === 'num') return numericLiteral(n, 'Fraction');
    if (n.t === 'bool') return n.v ? 'True' : 'False';
    if (n.t === 'str') return pyStr(n.v);
    if (n.t === 'id') return ref(n.name);
    if (n.t === 'un') return n.op === '-' ? `(-${e(n.a)})` : `(not ${e(n.a)})`;
    if (n.t === 'bin') {
      const a = e(n.a), b = e(n.b);
      if (n.op === '&&' || n.op === '||') return `(${a} ${n.op === '&&' ? 'and' : 'or'} ${b})`;
      if (n.op === '/') return `(Fraction(${unwrap(a)}) / Fraction(${unwrap(b)}))`;
      return `(${a} ${n.op} ${b})`;
    }
    if (n.t === 'cond') return `(${e(n.a)} if ${e(n.c)} else ${e(n.b)})`;
    if (n.t === 'call') {
      const args = n.args.map(e);
      if (n.fn === 'if') return `(${args[1]} if ${args[0]} else ${args[2]})`;
      return n.fn === 'floor' || n.fn === 'ceil' ? `math.${n.fn}(${unwrap(args[0])})` : `${n.fn}(${args.map(unwrap).join(', ')})`;
    }
    throw new Error('malformed expression node');
  };
  return unwrap(e(parse(src)));
}

const z3And = (...parts: (string | null)[]) => {
  const xs = parts.filter(Boolean) as string[];
  return !xs.length ? null : xs.length === 1 ? xs[0] : `And(${xs.join(', ')})`;
};

export function toZ3(src: string, ir: IR) {
  const ref = referenceEmitter(ir, 'p', 'act');
  const kindOf = classify(ir);
  const intParams = new Map(ir.params.filter(p => p.type === 'int').map(p => [p.name, p]));
  const integerLiteral = (n: Expression) => {
    if (n.t !== 'num') return null;
    const raw = n.raw ?? String(n.v);
    return /^-?[0-9]+$/.test(raw) ? BigInt(raw) : null;
  };
  const isInteger = (n: Expression): boolean => {
    if (n.t === 'num') return integerLiteral(n) !== null;
    if (n.t === 'id') {
      const k = kindOf(n.name);
      return 'v' in k ? k.v.type === 'int' : k.kind === 'param' && intParams.has(n.name);
    }
    if (n.t === 'un') return n.op === '-' && isInteger(n.a);
    if (n.t === 'bin') return ['+', '-', '*', '%'].includes(n.op) && isInteger(n.a) && isInteger(n.b);
    if (n.t === 'cond') return isInteger(n.a) && isInteger(n.b);
    if (n.t !== 'call') return false;
    return n.fn === 'ceil' || n.fn === 'floor' || (n.fn === 'if' ? n.args.slice(1) : n.args).every(isInteger);
  };
  const e = (n: Expression): { code: string; def: string | null } => {
    if (n.t === 'num') return { code: numericLiteral(n, 'RealVal'), def: null };
    if (n.t === 'bool') return { code: `BoolVal(${n.v ? 'True' : 'False'})`, def: null };
    if (n.t === 'str') return { code: `E(${pyStr(n.v)})`, def: null };
    if (n.t === 'id') return { code: ref(n.name), def: null };
    if (n.t === 'un') {
      const a = e(n.a);
      return { code: n.op === '-' ? `(-${a.code})` : `Not(${unwrap(a.code)})`, def: a.def };
    }
    if (n.t === 'bin') {
      const a = e(n.a), b = e(n.b), ua = unwrap(a.code), ub = unwrap(b.code);
      if (n.op === '&&') return { code: `And(${ua}, ${ub})`, def: z3And(a.def, b.def && `Or(Not(${ua}), ${b.def})`) };
      if (n.op === '||') return { code: `Or(${ua}, ${ub})`, def: z3And(a.def, b.def && `Or(${ua}, ${b.def})`) };
      if (n.op === '/' || n.op === '%') return { code: `_${n.op === '/' ? 'div' : 'mod'}(${ua}, ${ub})`, def: z3And(a.def, b.def, `_nonzero(${ub})`) };
      if (n.op === '==' || n.op === '!=') return { code: n.op === '==' ? `_eq(${ua}, ${ub})` : `Not(_eq(${ua}, ${ub}))`, def: z3And(a.def, b.def) };
      return { code: `(${a.code} ${n.op} ${b.code})`, def: z3And(a.def, b.def) };
    }
    if (n.t === 'cond' || n.t === 'call') {
      if (n.t === 'cond' || n.fn === 'if') {
        const [c, a, b] = (n.t === 'cond' ? [n.c, n.a, n.b] : n.args).map(e);
        const branchDef = a.def || b.def ? `If(${unwrap(c.code)}, ${a.def ?? 'True'}, ${b.def ?? 'True'})` : null;
        return { code: `_ite(${unwrap(c.code)}, ${unwrap(a.code)}, ${unwrap(b.code)})`, def: z3And(c.def, branchDef) };
      }
      if (n.fn === 'floor' || n.fn === 'ceil') {
        let num = n.args[0], denominator = 1n;
        while (num.t === 'bin' && num.op === '/') {
          const p = num.b.t === 'id' ? intParams.get(num.b.name) : undefined;
          const divisor = p && p.min > 0 ? BigInt(p.value) : integerLiteral(num.b);
          if (divisor === null || divisor <= 0n) break;
          denominator *= divisor;
          num = num.a;
        }
        if (num !== n.args[0] && isInteger(num)) {
          const numerator = e(num);
          const z = `_z(${unwrap(numerator.code)})`;
          const dividend = n.fn === 'floor' ? z : `(${z} + ${denominator - 1n})`;
          return { code: `(${dividend} / ${denominator})`, def: numerator.def };
        }
      }
      const args = n.args.map(e);
      return { code: `_${n.fn}(${args.map((x) => unwrap(x.code)).join(', ')})`, def: z3And(...args.map((x) => x.def)) };
    }
    throw new Error('malformed expression node');
  };
  const out = e(parse(src));
  return { code: unwrap(out.code), def: out.def };
}

export function isNonlinear(src: string, ir: IR) {
  const kindOf = classify(ir);
  let nonlinear = false;
  const dependsOnState = (n: Expression): boolean => {
    if (n.t === 'id') return !['param', 'assumption'].includes(kindOf(n.name).kind);
    if (n.t === 'un') return dependsOnState(n.a);
    if (n.t === 'bin') {
      const a = dependsOnState(n.a), b = dependsOnState(n.b);
      if ((n.op === '*' && a && b) || ((n.op === '/' || n.op === '%') && b)) nonlinear = true;
      return a || b;
    }
    if (n.t === 'cond') return [n.c, n.a, n.b].map(dependsOnState).some(Boolean);
    return n.t === 'call' && n.args.map(dependsOnState).some(Boolean);
  };
  dependsOnState(parse(src));
  return nonlinear;
}

const SHA256_H0 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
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

export function sha256Hex(text: string) {
  const bytes = new TextEncoder().encode(String(text)), bitLen = bytes.length * 8;
  const total = Math.ceil((bytes.length + 9) / 64) * 64, buf = new Uint8Array(total);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(total - 4, bitLen >>> 0, false);
  const H = SHA256_H0.slice(), W = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      W[i] = (W[i - 16] + (rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3))
        + W[i - 7] + (rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10))) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i] + W[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, (d + t1) >>> 0, c, b, a, (t1 + t2) >>> 0];
    }
    [a, b, c, d, e, f, g, h].forEach((v, i) => { H[i] = (H[i] + v) >>> 0; });
  }
  return H.map((x) => x.toString(16).padStart(8, '0')).join('');
}

export const CONTRACT_SHA256_HEADER_PREFIX = '# CONTRACT_SHA256: ';

export function extractSpecDigest(specMd: string): { ok: true; specDigest: string; canonicalSpec: string } | { ok: false; reason: string } {
  const lines = specMd.replace(/\r\n/g, '\n').split('\n'), idxs = lines.flatMap((line, i) => (/^Contract digest:/.test(line) ? [i] : []));
  if (idxs.length !== 1) return { ok: false, reason: 'SPEC.md must have a single Contract digest line.' };
  const m = /^(Contract digest: `)([0-9a-f]{16})(`.*)$/.exec(lines[idxs[0]]);
  if (!m) return { ok: false, reason: 'SPEC.md is missing a 16-hex Contract digest marker.' };
  lines[idxs[0]] = `${m[1]}<CONTRACT_DIGEST>${m[3]}`;
  return { ok: true, specDigest: m[2], canonicalSpec: lines.join('\n') };
}

export const utf8ToBase64 = (text: string): string => btoa(Array.from(new TextEncoder().encode(String(text)), (b) => String.fromCharCode(b)).join(''));
export const base64ToUtf8 = (b64: string): string => new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0)));

export function extractContractDigestHeader(src: string): { ok: true; recordedDigest: string; bodyWithoutHeader: string } | { ok: false; reason: string } {
  const lines = src.replace(/\r\n/g, '\n').split('\n'), idxs = lines.flatMap((line, i) => (/^(?:#|\/\/) CONTRACT_SHA256:/.test(line) ? [i] : []));
  if (idxs.length !== 1 || idxs[0] !== 0) return { ok: false, reason: 'The locked test must have a single CONTRACT_SHA256 header on line 1.' };
  const m = /^(?:#|\/\/) CONTRACT_SHA256: ([0-9a-f]{64})$/.exec(lines[0]);
  return m ? { ok: true, recordedDigest: m[1], bodyWithoutHeader: lines.slice(1).join('\n') } : { ok: false, reason: 'The CONTRACT_SHA256 header requires a 64-hex digest.' };
}

export function contractStatementLock(ir: IR) {
  const resolvedInit = resolvedInits(ir);
  const payload = {
    sourceClauses: ir.sourceClauses.map((c) => ({ id: c.id, text: renderClause(ir, c.text) })),
    assumptions: ir.assumptions
      .filter((a) => a.defaultState === 'yes' || a.defaultState === 'no')
      .map((a) => ({ id: a.id, state: a.defaultState, label: a.defaultState === 'yes' ? a.yesLabel : a.noLabel })),
    vars: ir.vars.map((v, i) => {
      const base = { name: v.name, type: v.type, init: resolvedInit[i], ...(isInitExpr(v) ? { initExpr: String(v.init), initPy: toPython(String(v.init), ir) } : {}) };
      return v.type === 'int' ? { ...base, type: v.type, min: v.min, max: v.max } : v.type === 'enum' ? { ...base, type: v.type, values: v.values } : { ...base, type: v.type };
    }),
    params: ir.params.map((p) => ({ name: p.name, type: p.type, value: p.value })),
    actions: ir.actions.map((a) => ({
      id: a.id, guardExpr: a.guardExpr, guardPy: toPython(a.guardExpr, ir),
      effects: a.effects.map((e) => ({ var: e.var, expr: e.expr, py: toPython(e.expr, ir) })),
    })),
    invariants: ir.invariants.map((v) => ({ id: v.id, kind: v.kind, expr: v.expr, py: toPython(v.expr, ir, { step: v.kind === 'step' }) })),
  };
  const json = JSON.stringify(payload), sha256 = sha256Hex(json);
  return { payload, json, b64: utf8ToBase64(json), sha256, short: sha256.slice(0, 16) };
}

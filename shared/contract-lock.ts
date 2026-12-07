import type { IR } from './types.ts';
import { resolveInitValues, renderClause, isInitExpr } from './ir.ts';
import { toPython } from './codegen-expressions.ts';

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

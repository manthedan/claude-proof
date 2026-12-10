#!/usr/bin/env node
import { IR_AUTHORING_GUIDE, IR_INPUT_SCHEMA, arr, s, b, obj, n, en } from './mcp-guide.ts';
import type { CheckedModel, Provenance, IR } from '../shared/types.ts';
import { MAX_SPEC_CHARS, formalizePipeline, type FormalizeProgressEvent } from '../server/lib/formalize.ts';
import { isLive, callClaude } from '../server/lib/claude.ts';
import type { ModelCall } from '../server/lib/roundtrip.ts';
import { createSpecStore, specsDir as defaultSpecsDir } from '../server/lib/spec-store.ts';
import {
  extractContractDigestHeader, extractSpecDigest, base64ToUtf8, sha256Hex,
} from '../shared/codegen.ts';
import { typescriptPrefix } from '../shared/codegen-ts.ts';
import { pyName, pyVal } from '../shared/codegen-expressions.ts';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { isZ3Available, runZ3Async } from '../server/lib/z3-service.ts';
import path from 'node:path';
import { remember, recall, type Source } from './mcp-sessions.ts';
import { compute, prepareIr, MAX_SCENARIOS, type OperationName } from './mcp-operations.ts';
import { remoteCompute } from '../server/lib/mcp-compute.ts';
import { createInterface } from 'node:readline';

export { MCP_Z3_TIMEOUT_MS } from './z3-runner.ts';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const UI_URI = 'ui://claude-proof/workbench';
const UI_MIME = 'text/html;profile=mcp-app';
const uiMeta = { ui: { resourceUri: UI_URI } };
const GUIDE_URI = 'claude-proof://guide/ir-authoring';
const SPEC_URI_PREFIX = 'claude-proof://specs/';
const SPEC_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const verifyOpts = {
  assumptions: { type: 'object', description: 'Assumption overrides (id -> "yes" | "no" | "unknown").' },
  params: { type: 'object', description: 'Parameter overrides (name -> int | bool).' },
  depth: n('Optional BFS depth bound (1..40).'),
};

const scenarioSchema = obj({ label: s(), params: { type: 'object', additionalProperties: { type: ['integer', 'boolean'] } },
  assumptions: { type: 'object', additionalProperties: en(['yes', 'no', 'unknown']) } }, ['label']);
const source = { ir: IR_INPUT_SCHEMA, specId: s('Bundled ID or session handle returned by an earlier call.') };
const tool = (name: string, description: string, required: string[], properties: Record<string, unknown>) => ({
  name, description,
  ...(name === 'formalize_spec' ? {} : { annotations: { readOnlyHint: true, idempotentHint: true } }),
  ...(name === 'open_workbench' ? { _meta: uiMeta } : {}),
  inputSchema: obj(properties, required, 'specId' in properties ? 'Supply exactly one of ir or specId.' : undefined),
});

export const MCP_TOOLS = [
  tool('verify_ir', 'Validate and model-check a Claude Proof IR JSON; set useZ3: true to reconcile with Z3 k-induction.',
    [], { ...source, ...verifyOpts, compact: b('Return state changes per step and share identical scenario traces.'), scenarios: arr(scenarioSchema, MAX_SCENARIOS), useZ3: b('Run Z3 (--inductive) and reconcile verdicts.') }),
  tool('gate_spec', 'Run structural, coverage, parameter-faithfulness, unused-param, and vacuity gates on an IR JSON.',
    [], { ...source, compact: b(), sourceText: s('Optional English source text.'), ...verifyOpts }),
  tool('propose_fix', 'Deterministically search for the smallest verified rule edit that proves all invariants.',
    [], { ...source, ...verifyOpts }),
  tool('formalize_spec', 'Compile English spec using the server API key, or supply authored ir to check it locally. Supply exactly one of spec or ir.',
    [], { ir: IR_INPUT_SCHEMA, spec: s(`Plain-English spec (max ${MAX_SPEC_CHARS} chars).`), maxRepairs: n('0..4, default 2.'), checkFaithfulness: b(), includeDiagram: b() }),
  tool('generate_handoff', 'Generate SPEC.md, model_z3.py, a locked Python (default) or TypeScript contract, its editable adapter, and SHA-256 contractDigest.',
    [], { ...source, ...verifyOpts, language: en(['python', 'typescript']), omittedSentences: arr(s()) }),
  tool('verify_contract_digest', 'Cross-check SPEC.md and a locked Python or TypeScript test against CONTRACT_SHA256 and optional expectedDigest.',
    ['specMd'], { specMd: s(), testModel: s(), testModelTs: s(), testModelPy: s(), expectedDigest: s('Optional 16-hex or 64-hex pinned digest.') }),
  tool('diff_specs', 'Semantically diff two IR revisions over guards, observable state, and invariants via product-IR model checking. Supply irA or beforeSpecId, and irB or afterSpecId.',
    [], { beforeSpecId: s(), afterSpecId: s(), irA: IR_INPUT_SCHEMA, irB: IR_INPUT_SCHEMA, observableVars: arr(s()), ...verifyOpts }),
  tool('must_reach', 'Check existential reachability of a boolean state predicate via !(expr) safety duality.',
    ['expr'], { ...source, compact: b(), expr: s('Boolean state expression.'), ...verifyOpts }),
  tool('open_workbench', 'Open a check in the interactive workbench. Supply exactly one of specId or ir.', [], { specId: s(), ir: IR_INPUT_SCHEMA }),
  tool('run_faithfulness_probes', 'Probe guard sensitivity, atomic folds and invariant mutation resistance.', [], { ...source, compact: b() }),
  tool('get_ir_guide', 'Read the complete IR authoring guide.', [], {}),
];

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

export function verifyContractDigest(specMd: string, testModel: string, expectedDigestOpt?: string) {
  const reasons: string[] = [];
  const req = (cond: unknown, msg: string) => { if (!cond) reasons.push(msg); };
  const model = testModel.replace(/\r\n/g, '\n');
  const pinned = typeof expectedDigestOpt === 'string' && expectedDigestOpt.trim().length > 0;
  const note = pinned ? undefined
    : 'Self-consistency check only: no expectedDigest was supplied. Pass expectedDigest from generate_handoff to pin these files against a prior handoff.';
  const reply = (valid: boolean, recordedDigest: string | null, computedDigest: string | null, specDigest: string | null, errs = reasons) => ({
    ok: true, valid, pinned, verificationMode: pinned ? ('pinned' as const) : ('self_consistency_only' as const),
    ...(note ? { note } : {}), expectedDigest: pinned ? expectedDigestOpt!.trim().toLowerCase() : recordedDigest,
    recordedDigest, computedDigest, specDigest, reasons: errs,
  });

  const header = extractContractDigestHeader(model);
  const ts = model.startsWith('// CONTRACT_SHA256: ');
  const filename = ts ? 'test_model.test.ts' : 'test_model.py';
  const b64 = (ts ? /^const CONTRACT_STATEMENTS_B64 = "([A-Za-z0-9+/=]+)";$/m : /^CONTRACT_STATEMENTS_B64 = "([A-Za-z0-9+/=]+)"$/m).exec(model)?.[1];
  const specSha = (ts ? /^const SPEC_MD_SHA256 = "([0-9a-f]{64})";$/m : /^SPEC_MD_SHA256 = "([0-9a-f]{64})"$/m).exec(model)?.[1];
  const specInfo = extractSpecDigest(specMd);
  if (!header.ok) reasons.push(header.reason);
  req(b64, `${filename} is missing CONTRACT_STATEMENTS_B64.`);
  req(specSha, `${filename} is missing SPEC_MD_SHA256.`);
  if (!specInfo.ok) reasons.push(specInfo.reason);
  if (reasons.length) return reply(false, header.ok ? header.recordedDigest : null, null, specInfo.ok ? specInfo.specDigest : null);

  const { recordedDigest, bodyWithoutHeader: body } = header as { ok: true; recordedDigest: string; bodyWithoutHeader: string };
  const { specDigest, canonicalSpec } = specInfo as { ok: true; specDigest: string; canonicalSpec: string };
  let locked: LockedContract & Partial<Parameters<typeof typescriptPrefix>[0]>;
  try { locked = JSON.parse(base64ToUtf8(b64!)); }
  catch { return reply(false, recordedDigest, null, specDigest, ['CONTRACT_STATEMENTS_B64 does not decode to valid UTF-8 JSON.']); }

  const computedDigest = sha256Hex(body), computedSpec = sha256Hex(canonicalSpec);
  req(computedDigest === recordedDigest, `CONTRACT_SHA256 mismatch: header ${recordedDigest} vs computed ${computedDigest} (${filename} was modified).`);
  req(computedSpec === specSha, `SPEC.md content mismatch: SPEC_MD_SHA256 ${specSha} vs ${computedSpec} (SPEC.md was modified).`);
  req(specDigest === computedDigest.slice(0, 16), `SPEC.md digest ${specDigest} does not match computed contract digest ${computedDigest.slice(0, 16)}.`);
  req(specDigest === recordedDigest.slice(0, 16), `SPEC.md digest ${specDigest} does not match ${filename} ${recordedDigest.slice(0, 16)}.`);

  if (pinned) {
    const want = expectedDigestOpt!.trim().toLowerCase();
    if (!/^[0-9a-f]{16}$|^[0-9a-f]{64}$/.test(want)) reasons.push(`expectedDigest must be 16 or 64 lowercase hex characters, got "${expectedDigestOpt}".`);
    else {
      const eq = (d: string) => (want.length === 64 ? d === want : d.startsWith(want));
      req(eq(computedDigest), `expectedDigest ${want} does not match computed digest ${computedDigest}.`);
      req(eq(recordedDigest), `expectedDigest ${want} does not match ${filename} CONTRACT_SHA256 ${recordedDigest}.`);
      req(specDigest === want.slice(0, 16), `expectedDigest ${want.slice(0, 16)} does not match SPEC.md digest ${specDigest}.`);
    }
  }

  if (ts) {
    try {
      const prefix = typescriptPrefix(locked as Parameters<typeof typescriptPrefix>[0], b64!, specSha!);
      req(body.startsWith(prefix), 'TypeScript declarations differ from CONTRACT_STATEMENTS_B64.');
    } catch { reasons.push('Malformed locked TypeScript statements.'); }
    return reply(reasons.length === 0, recordedDigest, computedDigest, specDigest);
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
export type RpcNotify = (notification: Record<string, unknown>) => void;
export interface RpcOptions {
  namespace?: string;
  signal?: AbortSignal;
  chargeZ3?: () => void;
  demoAccess?: boolean;
  remote?: boolean;
  notify?: RpcNotify;
  callModel?: ModelCall;
  specsDir?: string;
}

type Args = Record<string, unknown>;
interface ToolContext extends RpcOptions { progressToken?: string | number }
type Handler = (args: Args, ctx: ToolContext) => Promise<Record<string, unknown>> | Record<string, unknown>;
async function resolveIr(args: Args, ctx: ToolContext, field: 'ir' | 'irA' | 'irB' = 'ir', allowInvalid = false) {
  const key = field === 'ir' ? 'specId' : field === 'irA' ? 'beforeSpecId' : 'afterSpecId';
  const id = args[key];
  if (id === undefined) return prepareIr(args, field, allowInvalid);
  if (args[field] !== undefined) return { ok: false as const, error: `Supply either ${key} or ${field}.` };
  let source: Source | undefined;
  if (typeof id === 'string' && /^spec_[A-Za-z0-9_-]{22}$/.test(id)) {
    source = recall(id, ctx.namespace);
  } else {
    if (typeof id !== 'string' || !SPEC_ID_RE.test(id)) return { ok: false as const, error: 'Invalid specId.' };
    const record = (await createSpecStore({ dir: ctx.specsDir ?? defaultSpecsDir }).list(id)).specs[0];
    if (record) source = { ir: record.ir, base: record.ir, provenance: record.provenance };
  }
  if (!source) return { ok: false as const, error: 'Unknown specId.' };
  const prep = prepareIr({ ...args, [field]: source.ir }, field, allowInvalid);
  return prep.ok ? { ...prep, base: source.base, provenance: source.provenance } : prep;
}
const withIr = (name: OperationName, allowInvalid = false): Handler => async (args, ctx) => {
  const prep = await resolveIr(args, ctx, 'ir', allowInvalid);
  if (!prep.ok) return prep;
  const specId = args.specId && !Object.keys(prep.opts).length ? args.specId : remember(prep, ctx.namespace);
  const run = ctx.remote ? remoteCompute : compute;
  const context = { remote: ctx.remote };
  let out;
  if (name === 'verify_ir' && args.useZ3 === true) {
    const batch = args.scenarios === undefined ? undefined : await run({ name: 'scenarios', prep, args, context }, ctx.signal);
    if (batch && !batch.ok) return { ...batch, specId };
    // The Z3 service runs baseline BFS in its own worker and manages the Python subprocess.
    const z3 = await runZ3Async(prep.ir, { includeModelCheck: true, signal: ctx.signal });
    out = await compute({ name, prep, args, context: { z3, batch, signal: ctx.signal } });
  } else {
    const z3Available = name === 'open_workbench' && ctx.demoAccess !== false && await isZ3Available();
    out = await run({ name, prep, args, context: { ...context, z3Available } }, ctx.signal);
  }
  return { ...out, specId, ...(isPlain(out.structuredContent) ? { structuredContent: { ...out.structuredContent, specId } } : {}) };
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
  get_ir_guide: () => ({ ok: true, guide: IR_AUTHORING_GUIDE }),
  open_workbench: withIr('open_workbench'),
  run_faithfulness_probes: withIr('run_faithfulness_probes'),
  verify_ir: withIr('verify_ir'),
  gate_spec: withIr('gate_spec', true),
  propose_fix: withIr('propose_fix'),
  async formalize_spec(args, ctx) {
    if (args.ir !== undefined) {
      if (args.spec !== undefined) return { ok: false, error: 'Supply either spec or ir.' };
      return TOOL_HANDLERS.open_workbench(args, ctx);
    }
    if (typeof args.spec !== 'string' || !args.spec.trim()) return { ok: false, error: 'invalid_spec', message: '"spec" must be a non-empty plain-English specification string.' };
    if (args.spec.length > MAX_SPEC_CHARS) return { ok: false, error: 'spec_too_long', message: `"spec" must be at most ${MAX_SPEC_CHARS} characters (got ${args.spec.length}).` };
    if (!ctx.callModel && !isLive()) return { ok: false, error: 'no_api_key', message: 'ANTHROPIC_API_KEY is not set in the server environment. Configure ANTHROPIC_API_KEY to use formalize_spec.' };
    if (ctx.remote) return { ok: false, error: 'host_formalization', message: 'Call get_ir_guide or read claude-proof://guide/ir-authoring to author IR in Claude.' };
    const maxRepairs = typeof args.maxRepairs === 'number' && Number.isInteger(args.maxRepairs) ? Math.max(0, Math.min(4, args.maxRepairs)) : undefined;
    const checkFaithfulness = typeof args.checkFaithfulness === 'boolean' ? args.checkFaithfulness : true;
    const includeDiagram = typeof args.includeDiagram === 'boolean' ? args.includeDiagram : false;
    const callModel = ctx.callModel ?? callClaude;
    const onProgress = ctx.notify && ctx.progressToken !== undefined
      ? makeProgressReporter(ctx.notify, ctx.progressToken, { maxRepairs: maxRepairs ?? 2, checkFaithfulness, includeDiagram, roundTrip: callModel === callClaude && isLive() })
      : undefined;
    const output = await formalizePipeline({
      spec: args.spec, callModel, maxRepairs, checkFaithfulness, includeDiagram, onProgress,
    });
    if (!output.ok || !output.ir) return output;
    const { ir, ...summary } = output;
    const provenance: Provenance = { kind: 'live_generated', model: output.model ?? undefined, prompt: args.spec,
      passes: output.passes, usage: output.usage, faithfulnessAudit: output.faithfulnessProbe,
      roundTripCheck: output.roundTripCheck, specTeeth: output.specTeeth };
    const specId = remember({ ir, base: ir, provenance }, ctx.namespace);
    return { ...summary, specId, structuredContent: { ...output, base: ir, provenance, specId } };
  },
  generate_handoff: withIr('generate_handoff'),
  verify_contract_digest(args) {
    const model = args.testModelPy ?? args.testModelTs ?? args.testModel;
    if (typeof args.specMd !== 'string' || typeof model !== 'string') return { ok: false, error: 'Supply specMd and a testModelPy, testModelTs, or testModel string.' };
    return verifyContractDigest(args.specMd, model, typeof args.expectedDigest === 'string' ? args.expectedDigest : undefined);
  },
  async diff_specs(args, ctx) {
    const prepA = await resolveIr(args, ctx, 'irA'), prepB = await resolveIr(args, ctx, 'irB');
    if (!prepA.ok) return prepA;
    if (!prepB.ok) return prepB;
    const run = ctx.remote ? remoteCompute : compute;
    return run({ name: 'diff_specs', prep: prepA, args: { observableVars: args.observableVars, irB: prepB.ir }, context: {} }, ctx.signal);
  },
  must_reach: withIr('must_reach'),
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
        result: { instructions: `Call get_ir_guide first (or read ${GUIDE_URI}) before authoring IR. Follow author IR → gate_spec → run_faithfulness_probes → verify_ir (plus diff_specs on non-hinging open assumptions to catch observable-outcome divergence) → open_workbench.`, protocolVersion: negotiateProtocolVersion(params), capabilities: { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [UI_MIME] } } }, serverInfo: { name: 'claude-proof', version: '0.1.0' } },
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
    if (rpcOpts.remote && name === 'verify_ir' && args.useZ3 === true) {
      try {
        if (!rpcOpts.chargeZ3) throw new Error('Missing HTTP verification policy.');
        rpcOpts.chargeZ3();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, message }) }] } };
      }
    }
    const { structuredContent, ...out } = await handler(args, { ...rpcOpts, progressToken });
    const payload = structuredContent ?? (name === 'formalize_spec' && out.ok ? out : undefined);
    let text: string;
    if (name === 'open_workbench' && out.ok) {
      const { ir, result } = structuredContent as { ir: IR; result: CheckedModel };
      const counts = Object.entries(result.counts).map(([status, count]) => `${count} ${status}`).join(', ');
      const questions = ir.assumptions.filter(a => a.defaultState === 'unknown').length;
      const title = ir.title.replace(/\s+/g, ' ');
      text = `${title}${out.specId ? ' (specId: ' + out.specId + ')' : ''}\n${counts}, ${questions} open questions.\nFull model loaded in the interactive workbench.`;
    } else {
      text = typeof out.guide === 'string' ? out.guide : JSON.stringify(out, null, 2);
    }
    return { jsonrpc: '2.0', id, result: {
      ...(name === 'open_workbench' && out.ok ? { _meta: uiMeta } : {}),
      ...(payload ? { structuredContent: payload } : {}),
      content: [{ type: 'text', text }], isError: !out.ok,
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

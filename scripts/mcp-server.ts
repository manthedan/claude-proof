#!/usr/bin/env node
import type { VerifyOptions, Diagnostic, Reading, IR } from '../shared/types.ts';
import { normalizeIR, validateIR, validateParamOverrides, applyConfig } from '../shared/ir.ts';
import { checkVacuity, verify, findDistinguishingQuestion, proposeFix } from '../shared/solver.ts';
import { reconcileZ3, runZ3InductiveCheck } from './z3-runner.ts';
import { type BackendResult, type ReconcileVerdict, diffIR, mustReach } from '../shared/algebra.ts';
import { runGate } from '../shared/gate.ts';
import { MAX_SPEC_CHARS, formalizePipeline } from '../server/lib/formalize.ts';
import { isLive, callClaude } from '../server/lib/claude.ts';
import { type HandoffOptions, generateHandoff } from '../shared/codegen.ts';
import { verifyContractDigest } from './verify-contract.ts';
import { MCP_TOOLS } from './mcp-tools.ts';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { createInterface } from 'node:readline';
export { MCP_TOOLS } from './mcp-tools.ts';
export { verifyContractDigest } from './verify-contract.ts';
export { MCP_Z3_TIMEOUT_MS } from './z3-runner.ts';

interface RpcRequest { jsonrpc?: unknown; id?: string | number | null; method?: unknown; params?: Record<string, unknown> }
interface RpcResponse { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } }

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
        const jsExhaustive = result.exhaustive && !result.rangeClipped && !result.hasEvalErrors;
        const reconciledInvs = result.invariants.map((v) => {
          const z3v = out.verdicts?.[v.id];
          if (!z3v || v.status === 'error') return v.status as string;
          const isInd = Boolean(out.inductive && Object.hasOwn(out.inductive, v.id));
          const z3Item: BackendResult = {
            backend: isInd ? 'z3-kinduction' : 'z3-bmc',
            verdict: z3v,
            basis: isInd ? 'inductive' : z3Bounded ? 'bounded' : 'exhaustive',
          };
          return reconcileZ3(result, v, z3Item, jsExhaustive).verdict;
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
          const overallRec = reconcileZ3(result, null, {
            backend: anyInductive ? 'z3-kinduction' : 'z3-bmc', verdict: z3Overall,
            basis: anyInductive ? 'inductive' : z3Bounded ? 'bounded' : 'exhaustive',
          }, jsExhaustive);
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

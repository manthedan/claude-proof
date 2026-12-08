import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCP_Z3_TIMEOUT_MS, SUPPORTED_PROTOCOL_VERSIONS, handleRpc, verifyContractDigest } from '../scripts/mcp-server.ts';
import { Z3_SYMBOLIC_BUDGET_S } from '../shared/codegen.ts';
import { normalizeIR } from '../shared/ir.ts';
import { runGate } from '../shared/gate.ts';
import { verify } from '../shared/solver.ts';
import type { IR } from '../shared/types.ts';
import { setClaudeTransport } from '../server/lib/claude.ts';
import { MAX_SPEC_CHARS } from '../server/lib/formalize.ts';
import { fixedOverrides, getPreset } from '../shared/presets/index.ts';
import { getStressCase } from '../evals/stress-cases.ts';
import { findPython } from '../scripts/python-env.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_PATH = path.join(ROOT, 'scripts', 'mcp-server.ts');

function parseToolPayload(reply: Awaited<ReturnType<typeof handleRpc>>) {
  assert.ok(reply && 'result' in reply && reply.result && typeof reply.result === 'object');
  const content = (reply.result as { content: { type: string; text: string }[] }).content;
  return JSON.parse(content[0].text);
}

test('MCP server handles initialize, notifications, tools/list, and unknown methods', async () => {
  const init = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init?.id, 1);
  assert.equal((init?.result as { serverInfo: { name: string } }).serverInfo.name, 'claude-proof');

  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

  const list = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const tools = (list?.result as { tools: { name: string; description: string; inputSchema: { properties: Record<string, { properties?: Record<string, unknown>; description?: string }> } }[] }).tools;
  assert.deepEqual(
    tools.map((t) => t.name),
    ['verify_ir', 'gate_spec', 'propose_fix', 'formalize_spec', 'generate_handoff', 'verify_contract_digest', 'diff_specs', 'must_reach', 'open_workbench', 'run_faithfulness_probes', 'get_ir_guide'],
  );
  for (const name of ['verify_ir', 'gate_spec', 'propose_fix', 'generate_handoff', 'must_reach']) {
    const tool = tools.find((t) => t.name === name)!;
    const irProps = tool.inputSchema.properties.ir.properties ?? {};
    for (const field of ['title', 'sourceClauses', 'vars', 'params', 'assumptions', 'actions', 'invariants']) {
      assert.ok(field in irProps, `${name} inputSchema.ir documents "${field}"`);
    }
  }
  const verifyTool = tools.find((t) => t.name === 'verify_ir')!;
  assert.ok('useZ3' in verifyTool.inputSchema.properties, 'verify_ir documents optional useZ3');
  const verifyDigestTool = tools.find((t) => t.name === 'verify_contract_digest')!;
  assert.ok('expectedDigest' in verifyDigestTool.inputSchema.properties, 'verify_contract_digest documents optional expectedDigest');
  const diffSpecsTool = tools.find((t) => t.name === 'diff_specs')!;
  assert.ok('irA' in diffSpecsTool.inputSchema.properties && 'irB' in diffSpecsTool.inputSchema.properties, 'diff_specs documents irA and irB');
  assert.match(diffSpecsTool.description, /invariants/i, 'diff_specs description documents invariant comparison');
  const mustReachTool = tools.find((t) => t.name === 'must_reach')!;
  assert.ok('expr' in mustReachTool.inputSchema.properties, 'must_reach documents expr');

  const unknown = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'no/such' });
  assert.equal(unknown?.error?.code, -32601);
});

test('MCP tools verify_ir, gate_spec, propose_fix, formalize_spec, generate_handoff, and verify_contract_digest work end-to-end', async () => {
  const payments = getPreset('payments');
  const fixed = fixedOverrides(payments);
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'verify_ir', arguments: { ir: payments } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'generate_handoff', arguments: { ir: payments, ...fixed } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'gate_spec', arguments: { ir: payments } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'propose_fix', arguments: { ir: payments } } },
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'formalize_spec', arguments: { spec: 'A counter starts at 0 and increments up to 3.' } } },
  ];

  // Run stdio with ANTHROPIC_API_KEY stripped to guarantee zero API spend and test structured no_api_key error.
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  const proc = spawnSync(process.execPath, [SERVER_PATH], {
    cwd: ROOT,
    env,
    input: `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`,
    encoding: 'utf8',
  });
  assert.equal(proc.status, 0, proc.stderr);
  const replies = proc.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(replies.length, 7, 'notification emits no reply');

  const verifyOut = parseToolPayload(replies[2]);
  assert.equal(verifyOut.ok, true);
  assert.equal(verifyOut.verdict, 'broken');
  assert.ok(verifyOut.question?.assumptionId);

  const handoffOut = parseToolPayload(replies[3]);
  assert.equal(handoffOut.ok, true);
  assert.equal(handoffOut.hardened, true);
  assert.equal(handoffOut.contractDigest.length, 64);
  assert.ok(handoffOut.files['SPEC.md']);
  assert.ok(handoffOut.files['model_z3.py']);
  assert.ok(handoffOut.files['test_model.py']);
  assert.ok(handoffOut.files['sut_adapter.py']);

  const gateOut = parseToolPayload(replies[4]);
  assert.equal(gateOut.ok, true);
  assert.equal(gateOut.valid, true);
  assert.equal(gateOut.blockingCount, 0);

  const fixOut = parseToolPayload(replies[5]);
  assert.equal(fixOut.ok, true);
  assert.equal(fixOut.found, true);
  assert.ok(fixOut.fix?.edits?.length > 0);

  const formOut = parseToolPayload(replies[6]);
  assert.equal(formOut.ok, false);
  assert.equal(formOut.error, 'no_api_key');
  assert.equal(replies[6].result.isError, true);

  // Valid digest without expectedDigest reports self_consistency_only mode clearly.
  const okCheck = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: {
      name: 'verify_contract_digest',
      arguments: { specMd: handoffOut.files['SPEC.md'], testModelPy: handoffOut.files['test_model.py'] },
    },
  }));
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.valid, true);
  assert.equal(okCheck.pinned, false);
  assert.equal(okCheck.verificationMode, 'self_consistency_only');
  assert.match(okCheck.note, /Self-consistency check only/);
  assert.deepEqual(okCheck.reasons, []);

  // Tampering with an invariant body or SPEC.md digest fails verify_contract_digest.
  const tamperedPy = handoffOut.files['test_model.py'].replace(
    'def inv_card_never_negative(s, P, A):\n    return s["card_net"] >= 0',
    'def inv_card_never_negative(s, P, A):\n    return True',
  );
  const badCheck = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: {
      name: 'verify_contract_digest',
      arguments: { specMd: handoffOut.files['SPEC.md'], testModelPy: tamperedPy },
    },
  }));
  assert.equal(badCheck.ok, true);
  assert.equal(badCheck.valid, false);
  assert.ok(badCheck.reasons.some((r: string) => /card_never_negative/.test(r)));

  const badSpec = handoffOut.files['SPEC.md'].replace(handoffOut.contractDigestShort, '0'.repeat(16));
  const badSpecCheck = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: {
      name: 'verify_contract_digest',
      arguments: { specMd: badSpec, testModelPy: handoffOut.files['test_model.py'] },
    },
  }));
  assert.equal(badSpecCheck.valid, false);
  assert.ok(badSpecCheck.reasons.some((r: string) => /SPEC\.md digest/.test(r)));

  // Optional expectedDigest reports verificationMode='pinned', succeeds when matching, fails when mismatched.
  const pinnedOk = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: {
      name: 'verify_contract_digest',
      arguments: { specMd: handoffOut.files['SPEC.md'], testModelPy: handoffOut.files['test_model.py'], expectedDigest: handoffOut.contractDigest },
    },
  }));
  assert.equal(pinnedOk.valid, true);
  assert.equal(pinnedOk.pinned, true);
  assert.equal(pinnedOk.verificationMode, 'pinned');
  assert.equal(pinnedOk.note, undefined);

  const pinnedBad = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: {
      name: 'verify_contract_digest',
      arguments: { specMd: handoffOut.files['SPEC.md'], testModelPy: handoffOut.files['test_model.py'], expectedDigest: 'f'.repeat(64) },
    },
  }));
  assert.equal(pinnedBad.valid, false);
  assert.equal(pinnedBad.pinned, true);
  assert.equal(pinnedBad.verificationMode, 'pinned');
  assert.ok(pinnedBad.reasons.some((r: string) => /expectedDigest/.test(r)));

  // Tampering with PARAMS, action guard, or action effects fails verify_contract_digest.
  const tamperedParams = handoffOut.files['test_model.py'].replace('"dedupe_webhooks": True,', '"dedupe_webhooks": False,');
  const badParamsCheck = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'verify_contract_digest', arguments: { specMd: handoffOut.files['SPEC.md'], testModelPy: tamperedParams } },
  }));
  assert.equal(badParamsCheck.valid, false);
  assert.ok(badParamsCheck.reasons.some((r: string) => /Locked param "dedupe_webhooks"/.test(r)));

  const tamperedGuard = handoffOut.files['test_model.py'].replace(/def guard_pay\(s, P, A\):\n {4}return .+/, 'def guard_pay(s, P, A):\n    return False');
  const badGuardCheck = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 11, method: 'tools/call',
    params: { name: 'verify_contract_digest', arguments: { specMd: handoffOut.files['SPEC.md'], testModelPy: tamperedGuard } },
  }));
  assert.equal(badGuardCheck.valid, false);
  assert.ok(badGuardCheck.reasons.some((r: string) => /Locked action guard "pay"/.test(r)));

  const tamperedEffects = handoffOut.files['test_model.py'].replace(/def effects_pay\(s, P, A\):\n {4}return \{[\s\S]*?\n {4}\}/, 'def effects_pay(s, P, A):\n    return {\n    }');
  const badEffectsCheck = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 12, method: 'tools/call',
    params: { name: 'verify_contract_digest', arguments: { specMd: handoffOut.files['SPEC.md'], testModelPy: tamperedEffects } },
  }));
  assert.equal(badEffectsCheck.valid, false);
  assert.ok(badEffectsCheck.reasons.some((r: string) => /Locked action effects "pay"/.test(r)));

  // Full-file lock: appending ANY code or comment to test_model.py (no mutable tail!) MUST fail verify_contract_digest.
  for (const [label, suffix] of [
    ['trailing comment', '\n# harmless comment\n'],
    ['monkey-patch', '\nglobals()["TestContract"] = object\n'],
  ]) {
    const res = parseToolPayload(await handleRpc({
      jsonrpc: '2.0', id: `tail-${label}`, method: 'tools/call',
      params: { name: 'verify_contract_digest', arguments: { specMd: handoffOut.files['SPEC.md'], testModelPy: handoffOut.files['test_model.py'] + suffix, expectedDigest: handoffOut.contractDigest } },
    }));
    assert.equal(res.valid, false, `appending ${label} to test_model.py must fail full-file lock`);
    assert.ok(res.reasons.some((r: string) => /CONTRACT_SHA256 mismatch/.test(r)));
  }

  // Mutating max_examples, ReferenceModel.is_terminal, KNOWN_VIOLATIONS, INIT, DOMAIN, or moving an invariant must fail verify_contract_digest.
  const mutations: [string, string][] = [
    ['max_examples', handoffOut.files['test_model.py'].replace('max_examples=120,', 'max_examples=1,')],
    ['ReferenceModel.is_terminal', handoffOut.files['test_model.py'].replace('return is_genuine_terminal(self.state, self.A)', 'return False')],
    ['KNOWN_VIOLATIONS', handoffOut.files['test_model.py'].replace('"card_never_negative": set(),', '"card_never_negative": {()},')],
    ['INIT', handoffOut.files['test_model.py'].replace('"card_net": 0,', '"card_net": 1,')],
    ['DOMAIN', handoffOut.files['test_model.py'].replace('("int", -1000, 400)', '("int", 0, 400)')],
    ['moved invariant', handoffOut.files['test_model.py']
      .replace('"card_never_negative": inv_card_never_negative, ', '')
      .replace('TERMINAL_INVARIANTS = {', 'TERMINAL_INVARIANTS = {"card_never_negative": inv_card_never_negative, ')],
  ];
  for (const [label, mutatedPy] of mutations) {
    assert.notEqual(mutatedPy, handoffOut.files['test_model.py'], `mutation "${label}" must actually alter test_model.py`);
    const res = parseToolPayload(await handleRpc({
      jsonrpc: '2.0', id: `mut-${label}`, method: 'tools/call',
      params: { name: 'verify_contract_digest', arguments: { specMd: handoffOut.files['SPEC.md'], testModelPy: mutatedPy } },
    }));
    assert.equal(res.valid, false, `mutation "${label}" must fail verify_contract_digest`);
  }
});

test('MCP verify_contract_digest handles literal \\x41 in sourceClauses without escape corruption', async () => {
  const ir = getPreset('payments');
  ir.sourceClauses[0].text = 'Escape check literal \\x41 and \\U0001f600 stay verbatim.';
  const handoff = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'generate_handoff', arguments: { ir, ...fixedOverrides(ir) } },
  }));
  assert.equal(handoff.ok, true);
  const check = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: {
      name: 'verify_contract_digest',
      arguments: {
        specMd: handoff.files['SPEC.md'],
        testModelPy: handoff.files['test_model.py'],
        expectedDigest: handoff.contractDigest,
      },
    },
  }));
  assert.equal(check.ok, true);
  assert.equal(check.valid, true, JSON.stringify(check.reasons));
  assert.deepEqual(check.reasons, []);
});

test('MCP validates effective config overrides consistently and enforces strict JSON-RPC 2.0 envelopes', async () => {
  const payments = getPreset('payments');
  for (const toolName of ['verify_ir', 'generate_handoff', 'propose_fix']) {
    const reply = await handleRpc({
      jsonrpc: '2.0', id: `oor-${toolName}`, method: 'tools/call',
      params: { name: toolName, arguments: { ir: payments, params: { refund_amount: 999999 } } },
    });
    assert.ok(reply && 'result' in reply && reply.result && typeof reply.result === 'object');
    assert.equal((reply.result as { isError: boolean }).isError, true, `${toolName} must return isError=true`);
    const payload = parseToolPayload(reply);
    assert.equal(payload.ok, false, `${toolName} must reject out-of-range param override`);
    assert.ok(Array.isArray(payload.diagnostics) && payload.diagnostics.length > 0, `${toolName} must include diagnostics`);
  }

  // gate_spec catches Astra's param value mismatch via MCP.
  const badParamIr = getPreset('payments');
  const intParam = badParamIr.params.find((p) => p.type === 'int')!;
  const origVal = Number(intParam.value);
  intParam.value = origVal === (intParam.min ?? 0) ? origVal + 1 : origVal - 1;
  const gateReply = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 'gate-mismatch', method: 'tools/call',
    params: {
      name: 'gate_spec',
      arguments: {
        ir: badParamIr,
        sourceText: badParamIr.sourceClauses.map((c) => c.text.replaceAll(`{${intParam.name}}`, `$${origVal}`)).join('\n'),
      },
    },
  }));
  assert.equal(gateReply.ok, true);
  assert.equal(gateReply.valid, false);
  assert.ok(gateReply.diagnostics.some((d: { code: string }) => d.code === 'param_value_mismatch'));

  // Strict JSON-RPC 2.0 envelope validation (even without id -> id: null).
  const missingVersion = await handleRpc({ id: 1, method: 'ping' });
  assert.equal(missingVersion?.id, 1);
  assert.equal(missingVersion?.error?.code, -32600);

  const wrongVersion = await handleRpc({ jsonrpc: '1.0', method: 'ping' });
  assert.equal(wrongVersion?.id, null);
  assert.equal(wrongVersion?.error?.code, -32600);

  const missingMethodNoId = await handleRpc({ jsonrpc: '2.0' });
  assert.equal(missingMethodNoId?.id, null);
  assert.equal(missingMethodNoId?.error?.code, -32600);

  const badIdType = await handleRpc({ jsonrpc: '2.0', id: { bad: true }, method: 'ping' });
  assert.equal(badIdType?.id, null);
  assert.equal(badIdType?.error?.code, -32600);

  // Stdio loop stays alive after invalid envelopes and out-of-range overrides, answering subsequent valid requests.
  const lines = [
    JSON.stringify({ jsonrpc: '1.0', method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0' }),
    JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'generate_handoff', arguments: { ir: payments, params: { refund_amount: 999999 } } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }),
  ].join('\n') + '\n';
  const proc = spawnSync(process.execPath, [SERVER_PATH], { cwd: ROOT, input: lines, encoding: 'utf8' });
  assert.equal(proc.status, 0, proc.stderr);
  const replies = proc.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(replies.length, 4);
  assert.equal(replies[0].error.code, -32600);
  assert.equal(replies[0].id, null);
  assert.equal(replies[1].error.code, -32600);
  assert.equal(replies[1].id, null);
  assert.equal(replies[2].result.isError, true);
  assert.deepEqual(replies[3], { jsonrpc: '2.0', id: 11, result: {} });
});

test('MCP diff_specs detects divergence, proves equivalence, and reports too_large cleanly', async () => {
  const agentMisfix = getStressCase('agent-approval-misfix')!.ir;
  const agentFixed = getStressCase('agent-approval-fixed')!.ir;
  const leaseMisfix = getStressCase('lease-misfix')!.ir;
  const leaseFixed = getStressCase('lease-fixed')!.ir;

  const divAgent = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 'diff-agent', method: 'tools/call',
    params: { name: 'diff_specs', arguments: { irA: agentMisfix, irB: agentFixed } },
  }));
  assert.equal(divAgent.ok, true);
  assert.equal(divAgent.status, 'diverges');
  assert.equal(divAgent.divergenceKind, 'state');
  assert.deepEqual(divAgent.actions, ['request_approval', 'revise_target']);

  const divLease = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 'diff-lease', method: 'tools/call',
    params: { name: 'diff_specs', arguments: { irA: leaseMisfix, irB: leaseFixed } },
  }));
  assert.equal(divLease.ok, true);
  assert.equal(divLease.status, 'diverges');
  assert.equal(divLease.divergenceKind, 'state');
  assert.equal(divLease.actions.length, 1);

  const eq = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 'diff-eq', method: 'tools/call',
    params: { name: 'diff_specs', arguments: { irA: agentFixed, irB: agentFixed } },
  }));
  assert.equal(eq.ok, true);
  assert.equal(eq.status, 'equivalent');

  const big = {
    title: 'Big',
    vars: Array.from({ length: 9 }, (_, i) => ({ name: `v${i}`, type: 'bool', init: false })),
    actions: [{ id: 'go', guardExpr: '!v0', effects: [{ var: 'v0', expr: 'true' }] }],
    invariants: [{ id: 'ok', kind: 'state', expr: 'v0 || !v0' }],
  };
  const tooLargeReply = await handleRpc({
    jsonrpc: '2.0', id: 'diff-big', method: 'tools/call',
    params: { name: 'diff_specs', arguments: { irA: big, irB: big } },
  });
  assert.equal((tooLargeReply?.result as { isError: boolean }).isError, true);
  const tooLarge = parseToolPayload(tooLargeReply);
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.status, 'incompatible');
  assert.equal(tooLarge.code, 'too_large');

  // Astra invariant-weakening repro via MCP diff_specs: !x vs x || !x must report divergenceKind='invariant'.
  const invA = {
    title: 'Inv A',
    vars: [{ name: 'x', type: 'bool', init: false }],
    actions: [{ id: 'submit', guardExpr: '!x', effects: [{ var: 'x', expr: 'true' }] }],
    invariants: [{ id: 'no_x', kind: 'state', expr: '!x' }],
  };
  const invB = { ...invA, invariants: [{ id: 'no_x', kind: 'state', expr: 'x || !x' }] };
  const invDiff = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 'diff-inv', method: 'tools/call',
    params: { name: 'diff_specs', arguments: { irA: invA, irB: invB } },
  }));
  assert.equal(invDiff.ok, true);
  assert.equal(invDiff.status, 'diverges');
  assert.equal(invDiff.divergenceKind, 'invariant');
  assert.equal(invDiff.invariantId, 'no_x');
  assert.deepEqual(invDiff.actions, ['submit']);
});

test('MCP must_reach and verify_ir(useZ3) validate inputs, find reachability witnesses, and reconcile Z3 k-induction', async () => {
  const payments = getPreset('payments');
  const fixed = fixedOverrides(payments);

  const reached = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 'mr-1', method: 'tools/call',
    params: { name: 'must_reach', arguments: { ir: payments, ...fixed, expr: "status == 'refunded' && refunds_applied == 1" } },
  }));
  assert.equal(reached.ok, true);
  assert.equal(reached.status, 'reachable');
  assert.deepEqual(reached.actions, ['pay', 'request_refund', 'webhook_refund_succeeded']);

  const unreached = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 'mr-2', method: 'tools/call',
    params: { name: 'must_reach', arguments: { ir: payments, ...fixed, expr: 'refunds_applied == 2' } },
  }));
  assert.equal(unreached.ok, true);
  assert.equal(unreached.status, 'unreachable');

  const badExprReply = await handleRpc({
    jsonrpc: '2.0', id: 'mr-bad', method: 'tools/call',
    params: { name: 'must_reach', arguments: { ir: payments, expr: '   ' } },
  });
  assert.equal((badExprReply?.result as { isError: boolean }).isError, true);
  const badExpr = parseToolPayload(badExprReply);
  assert.equal(badExpr.ok, false);
  assert.equal(badExpr.error, 'invalid_expr');

  // verify_ir with useZ3: true reconciles JS BFS bounded + Z3 k=2 induction -> proven on deployment-gate-k-inductive.
  const kGate = getStressCase('deployment-gate-k-inductive')!.ir;
  const jsOnly = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 'vz-js', method: 'tools/call',
    params: { name: 'verify_ir', arguments: { ir: kGate } },
  }));
  assert.equal(jsOnly.ok, true);
  assert.equal(jsOnly.verdict, 'bounded');

  const withZ3 = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 'vz-z3', method: 'tools/call',
    params: { name: 'verify_ir', arguments: { ir: kGate, useZ3: true } },
  }));
  assert.equal(withZ3.ok, true);
  assert.equal(withZ3.reconciliation.usedZ3, true);
  if (findPython()?.z3) {
    assert.equal(withZ3.reconciliation.z3Available, true);
    assert.equal(withZ3.verdict, 'proven');
    assert.equal(withZ3.invariants[0].status, 'proven');
    assert.equal(withZ3.reconciliation.inductive.serving_requires_eval, 2);
  } else {
    assert.equal(withZ3.reconciliation.z3Available, false);
    assert.equal(withZ3.verdict, 'bounded');
  }
});

test('MCP verify_contract_digest fails when SPEC.md prose is mutated ("must not exceed" -> "may exceed")', async () => {
  const ir = getPreset('payments');
  ir.sourceClauses[0].text = 'A refund must not exceed the original captured payment.';
  const handoff = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 'prose-handoff', method: 'tools/call',
    params: { name: 'generate_handoff', arguments: { ir, ...fixedOverrides(ir) } },
  }));
  assert.equal(handoff.ok, true);
  const originalMd: string = handoff.files['SPEC.md'];
  const originalPy: string = handoff.files['test_model.py'];
  assert.ok(originalMd.includes('must not exceed'));

  const editedMd = originalMd.replace('must not exceed', 'may exceed');
  assert.notEqual(editedMd, originalMd);

  // Fails both with pinned expectedDigest and in self-consistency mode!
  for (const expectedDigest of [handoff.contractDigest, undefined]) {
    const res = verifyContractDigest(editedMd, originalPy, expectedDigest);
    assert.equal(res.ok, true);
    assert.equal(res.valid, false, 'mutated SPEC.md prose must fail verifyContractDigest');
    assert.ok(res.reasons.some((r) => /SPEC\.md content mismatch/.test(r)), JSON.stringify(res.reasons));
  }
});

test('MCP formalize_spec enforces MAX_SPEC_CHARS (6000) before touching Claude transport', async () => {
  const prevKey = process.env.ANTHROPIC_API_KEY;
  let transportCalled = false;
  process.env.ANTHROPIC_API_KEY = 'test-key-should-not-be-used';
  setClaudeTransport(async () => {
    transportCalled = true;
    throw new Error('Claude transport must not be called for oversized spec');
  });
  try {
    const oversized = 'A'.repeat(MAX_SPEC_CHARS + 1);
    const reply = await handleRpc({
      jsonrpc: '2.0', id: 'oversized-spec', method: 'tools/call',
      params: { name: 'formalize_spec', arguments: { spec: oversized } },
    });
    assert.equal((reply?.result as { isError: boolean }).isError, true);
    const payload = parseToolPayload(reply);
    assert.equal(payload.ok, false);
    assert.equal(payload.error, 'spec_too_long');
    assert.match(payload.message, /6000/);
    assert.equal(transportCalled, false, 'Claude transport must never be invoked for oversized spec');
  } finally {
    setClaudeTransport(null);
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
  }
});

test('Codex P2-5 & P2-10 repro: MCP verify_ir reconciles partiallyBroken + Z3 inductive to ambiguous and rejects unknown param overrides', async () => {
  // P2-10: unknown param key rejected cleanly via MCP verify_ir.
  const badParam = await handleRpc({
    jsonrpc: '2.0', id: 'bad-param-mcp', method: 'tools/call',
    params: { name: 'verify_ir', arguments: { ir: getPreset('payments'), params: { pirce: 20 } } },
  });
  const badPayload = parseToolPayload(badParam);
  assert.equal(badPayload.ok, false);
  assert.ok(badPayload.diagnostics.some((d: { code: string; path: string }) => d.code === 'unknown_parameter' && d.path === 'params.pirce'));

  // P2-5: loose || n < 3 partiallyBroken JS + Z3 k-induction -> ambiguous (NOT disagreement).
  const py = findPython();
  if (!py?.z3) return;
  const looseIr = {
    id: 'mcp_loose_partial', title: 'Loose vs bounded cap', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Counter increments up to 3 (or unboundedly if loose); ticks advance up to 100000; n must stay <= 3.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'n', type: 'int', init: 0, min: 0, max: 100, label: 'N', clauseId: 'c1' },
      { name: 'step', type: 'int', init: 0, min: 0, max: 100000, label: 'Step', clauseId: 'c1' },
    ],
    params: [],
    assumptions: [
      { id: 'loose', clauseId: 'c1', label: 'Loose cap', question: 'May n exceed 3?', yesLabel: 'Yes.', noLabel: 'No.', lean: true },
    ],
    actions: [
      { id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: '(loose || n < 3) && n < 100', effects: [{ var: 'n', expr: 'n + 1' }] },
      { id: 'tick', label: 'Tick', clauseId: 'c1', guardExpr: 'step < 100000', effects: [{ var: 'step', expr: 'step + 1' }] },
    ],
    invariants: [
      { id: 'cap', name: 'N <= 3', kind: 'state', english: 'n <= 3', clauseId: 'c1', expr: 'n <= 3' },
    ],
  };
  const reply = await handleRpc({
    jsonrpc: '2.0', id: 'loose-z3-mcp', method: 'tools/call',
    params: { name: 'verify_ir', arguments: { ir: looseIr, useZ3: true } },
  });
  const payload = parseToolPayload(reply);
  assert.equal(payload.ok, true);
  assert.equal(payload.verdict, 'ambiguous', 'partiallyBroken JS + inductive ambiguous Z3 must reconcile to ambiguous, never disagreement');
  assert.equal(payload.invariants[0].status, 'ambiguous');
  assert.equal(payload.reconciliation.jsVerdict, 'broken');
  assert.equal(payload.reconciliation.reconciledVerdict, 'ambiguous');
});

test('Fable #4 & Neon #3 repros: MCP must_reach rejects expression injection and gate_spec validates param overrides', async () => {
  const payments = getPreset('payments');
  for (const expr of ['false) && (false', 'true) || (true', 'card_net + 1']) {
    const reply = await handleRpc({
      jsonrpc: '2.0', id: `mr-inj-${expr}`, method: 'tools/call',
      params: { name: 'must_reach', arguments: { ir: payments, expr } },
    });
    assert.equal((reply?.result as { isError: boolean }).isError, true, `must_reach must return isError=true for "${expr}"`);
    const out = parseToolPayload(reply);
    assert.equal(out.ok, false);
    assert.equal(out.error, 'invalid_expr');
    assert.ok(typeof out.message === 'string' && out.message.length > 0);
  }

  for (const [label, params, code] of [
    ['unknown param', { pirce: 100 }, 'unknown_parameter'],
    ['out-of-range param', { refund_amount: 999999 }, 'domain'],
  ] as const) {
    const reply = await handleRpc({
      jsonrpc: '2.0', id: `gate-${label}`, method: 'tools/call',
      params: { name: 'gate_spec', arguments: { ir: payments, params } },
    });
    assert.equal((reply?.result as { isError: boolean }).isError, true, `gate_spec must reject ${label}`);
    const out = parseToolPayload(reply);
    assert.equal(out.ok, false);
    assert.ok(out.diagnostics.some((d: { code: string }) => d.code === code), `gate_spec diagnostics must include ${code}`);
  }
});

test('Codex P2-7 repro: MCP tools reject non-plain-object params and assumptions containers before filtering', async () => {
  const payments = getPreset('payments');
  const badContainers: unknown[] = [[], null, 'bad', 42, true];
  const toolSpecs: { name: string; baseArgs: Record<string, unknown> }[] = [
    { name: 'gate_spec', baseArgs: { ir: payments } },
    { name: 'diff_specs', baseArgs: { irA: payments, irB: payments } },
    { name: 'verify_ir', baseArgs: { ir: payments } },
    { name: 'generate_handoff', baseArgs: { ir: payments } },
    { name: 'must_reach', baseArgs: { ir: payments, expr: 'card_net > 0' } },
  ];

  for (const tool of toolSpecs) {
    for (const field of ['params', 'assumptions'] as const) {
      for (const bad of badContainers) {
        const reply = await handleRpc({
          jsonrpc: '2.0',
          id: `${tool.name}-${field}-${JSON.stringify(bad)}`,
          method: 'tools/call',
          params: { name: tool.name, arguments: { ...tool.baseArgs, [field]: bad } },
        });
        assert.equal((reply?.result as { isError: boolean }).isError, true, `${tool.name} must reject ${field}=${JSON.stringify(bad)}`);
        const out = parseToolPayload(reply);
        assert.equal(out.ok, false, `${tool.name} must return ok:false for ${field}=${JSON.stringify(bad)}`);
        assert.ok(
          Array.isArray(out.diagnostics) && out.diagnostics.some((d: { code: string; path: string }) => d.code === 'schema' && d.path === field),
          `${tool.name} must return schema diagnostic on "${field}" for ${JSON.stringify(bad)}: ${JSON.stringify(out)}`,
        );
      }
    }
  }
});

test('MCP verify_ir (with and without useZ3) and generate_handoff never return proven or hardened on vacuous terminal/step invariants', async () => {
  const livelock = {
    id: 'mcp_livelock_term', title: 'MCP livelock terminal', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Phase flips forever; settled at rest.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'phase', type: 'enum', values: ['review', 'hold'], init: 'review', label: 'Phase' },
      { name: 'settled', type: 'bool', init: false, label: 'Settled' },
    ],
    params: [],
    assumptions: [],
    actions: [
      { id: 'to_hold', label: 'To hold', clauseId: 'c1', guardExpr: "phase == 'review'", effects: [{ var: 'phase', expr: "'hold'" }] },
      { id: 'to_review', label: 'To review', clauseId: 'c1', guardExpr: "phase == 'hold'", effects: [{ var: 'phase', expr: "'review'" }] },
    ],
    invariants: [
      { id: 'must_settle', name: 'Settled at rest', kind: 'terminal', english: 'At rest, settled is true.', clauseId: 'c1', expr: 'settled' },
    ],
  };

  const deadlockedStep = {
    id: 'mcp_deadlock_step', title: 'MCP deadlocked step', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'No transition fires.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 5, label: 'N' }],
    params: [],
    assumptions: [],
    actions: [
      { id: 'never', label: 'Never', clauseId: 'c1', guardExpr: 'n > 3', effects: [{ var: 'n', expr: 'n + 1' }] },
    ],
    invariants: [
      { id: 'step_ok', name: 'Step ok', kind: 'step', english: 'next_n > prev_n', clauseId: 'c1', expr: 'next_n > prev_n' },
    ],
  };

  const hasZ3 = Boolean(findPython()?.z3);

  for (const [label, ir, invId] of [
    ['livelock terminal', livelock, 'must_settle'],
    ['deadlocked step', deadlockedStep, 'step_ok'],
  ] as const) {
    const vOut = parseToolPayload(await handleRpc({
      jsonrpc: '2.0', id: `verify-${invId}`, method: 'tools/call',
      params: { name: 'verify_ir', arguments: { ir, useZ3: hasZ3 } },
    }));
    assert.equal(vOut.ok, true, label);
    assert.equal(vOut.verdict, 'incomplete', `${label}: verify_ir must return incomplete, never proven`);
    assert.equal(vOut.invariants[0].status, 'incomplete', `${label}: invariant status must be incomplete`);
    assert.ok(vOut.diagnostics.some((d: { code: string }) => d.code === 'vacuous_invariant'), `${label}: diagnostics must flag vacuous_invariant`);
    if (hasZ3) {
      assert.equal(vOut.reconciliation?.reconciledVerdict, 'incomplete', `${label}: Z3 reconciliation must be incomplete`);
      assert.equal(vOut.reconciliation?.z3Verdicts?.[invId], 'incomplete', `${label}: Z3 verdict must be incomplete`);
      assert.deepEqual(vOut.reconciliation?.inductive, {}, `${label}: Z3 must not report inductive proof`);
    }

    const hOut = parseToolPayload(await handleRpc({
      jsonrpc: '2.0', id: `handoff-${invId}`, method: 'tools/call',
      params: { name: 'generate_handoff', arguments: { ir } },
    }));
    assert.equal(hOut.ok, true, label);
    assert.equal(hOut.hardened, false, `${label}: generate_handoff must return hardened: false`);
    assert.match(hOut.files['SPEC.md'], /\*\*Status: NOT HARDENED\.\*\*/);
    assert.match(hOut.files['SPEC.md'], /vacuous_invariant/);
  }
});

test('MCP IR-taking tools return crisp missing_ir error when ir (or irA/irB) is missing or non-object', async () => {
  const irTools = ['verify_ir', 'gate_spec', 'propose_fix', 'generate_handoff', 'must_reach'] as const;
  const badValues: unknown[] = [undefined, null, 'not-an-object', 42, []];

  for (const name of irTools) {
    for (const bad of badValues) {
      const args: Record<string, unknown> = name === 'must_reach' ? { expr: 'true' } : {};
      if (bad !== undefined) args.ir = bad;
      const reply = await handleRpc({
        jsonrpc: '2.0',
        id: `missing-ir-${name}-${JSON.stringify(bad)}`,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      assert.equal((reply?.result as { isError: boolean }).isError, true, `${name} with ir=${JSON.stringify(bad)} must set isError=true`);
      const out = parseToolPayload(reply);
      assert.equal(out.ok, false);
      assert.equal(out.error, 'missing_ir', `${name} with ir=${JSON.stringify(bad)} must return error="missing_ir": ${JSON.stringify(out)}`);
      assert.match(String(out.message), /"ir" is required/i);
      assert.doesNotMatch(JSON.stringify(out), /needs at least one state variable/i);
    }
  }

  // diff_specs with missing or non-object irA / irB also returns missing_ir crisply.
  const payments = getPreset('payments');
  for (const [label, args, field] of [
    ['missing irA', { irB: payments }, 'irA'],
    ['array irA', { irA: [], irB: payments }, 'irA'],
    ['missing irB', { irA: payments }, 'irB'],
    ['null irB', { irA: payments, irB: null }, 'irB'],
  ] as const) {
    const reply = await handleRpc({
      jsonrpc: '2.0',
      id: `missing-${label}`,
      method: 'tools/call',
      params: { name: 'diff_specs', arguments: args },
    });
    assert.equal((reply?.result as { isError: boolean }).isError, true, label);
    const out = parseToolPayload(reply);
    assert.equal(out.ok, false);
    assert.equal(out.error, 'missing_ir');
    assert.match(String(out.message), new RegExp(`"${field}" is required`, 'i'));
    assert.doesNotMatch(JSON.stringify(out), /needs at least one state variable/i);
  }
});

test('MCP Z3 inductive subprocess timeout leaves headroom above SYMBOLIC_BUDGET_S for explicit fallback', () => {
  assert.ok(
    MCP_Z3_TIMEOUT_MS >= Z3_SYMBOLIC_BUDGET_S * 1000 + 10_000,
    `MCP_Z3_TIMEOUT_MS (${MCP_Z3_TIMEOUT_MS}) must exceed SYMBOLIC_BUDGET_S (${Z3_SYMBOLIC_BUDGET_S}s) with fallback headroom`,
  );
});

test('MCP initialize negotiates supported protocol versions, falls back cleanly, and advertises resources capability', async () => {
  assert.deepEqual(SUPPORTED_PROTOCOL_VERSIONS, ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);

  for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
    const reply = await handleRpc({ jsonrpc: '2.0', id: `v-${version}`, method: 'initialize', params: { protocolVersion: version } });
    const res = reply?.result as { protocolVersion: string; capabilities: Record<string, unknown> };
    assert.equal(res.protocolVersion, version, `supported version ${version} must be echoed back`);
    assert.deepEqual(res.capabilities, { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } });
  }

  for (const unsupported of ['2099-01-01', '2024-01-01', 'unknown-ver']) {
    const reply = await handleRpc({ jsonrpc: '2.0', id: `u-${unsupported}`, method: 'initialize', params: { protocolVersion: unsupported } });
    const res = reply?.result as { protocolVersion: string; capabilities: Record<string, unknown> };
    assert.equal(res.protocolVersion, '2025-11-25', `unsupported version "${unsupported}" must fall back to latest supported`);
    assert.deepEqual(res.capabilities, { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } });
  }

  const omitted = await handleRpc({ jsonrpc: '2.0', id: 'no-ver', method: 'initialize', params: {} });
  const omittedRes = omitted?.result as { protocolVersion: string; capabilities: Record<string, unknown> };
  assert.equal(omittedRes.protocolVersion, '2024-11-05', 'omitted protocolVersion must default to 2024-11-05');
  assert.deepEqual(omittedRes.capabilities, { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } });
});

test('MCP resources/list and resources/read serve IR guide (whose example passes gate + verify), workspace specs, preset fallback, and reject traversal', async () => {
  const listReply = await handleRpc({ jsonrpc: '2.0', id: 'res-list', method: 'resources/list' });
  const resources = (listReply?.result as { resources: { uri: string; name: string; mimeType: string; description?: string }[] }).resources;
  assert.ok(Array.isArray(resources) && resources.length >= 6);

  const guideMeta = resources.find((r) => r.uri === 'claude-proof://guide/ir-authoring');
  assert.ok(guideMeta, 'resources/list must include claude-proof://guide/ir-authoring');
  assert.equal(guideMeta.mimeType, 'text/markdown');
  assert.match(guideMeta.name, /IR authoring guide/i);

  const paymentsMeta = resources.find((r) => r.uri === 'claude-proof://specs/payments');
  assert.ok(paymentsMeta, 'resources/list must include claude-proof://specs/payments');
  assert.equal(paymentsMeta.mimeType, 'application/json');

  // Read IR authoring guide and verify its embedded JSON example passes runGate() + verify() and MCP tools.
  const guideReply = await handleRpc({
    jsonrpc: '2.0', id: 'res-guide', method: 'resources/read',
    params: { uri: 'claude-proof://guide/ir-authoring' },
  });
  const guideContents = (guideReply?.result as { contents: { uri: string; mimeType: string; text: string }[] }).contents;
  assert.equal(guideContents.length, 1);
  assert.equal(guideContents[0].uri, 'claude-proof://guide/ir-authoring');
  assert.equal(guideContents[0].mimeType, 'text/markdown');
  const md = guideContents[0].text;
  for (const needle of ['vars', 'params', 'assumptions', 'actions', 'invariants', 'sourceClauses', 'unsupportedClauses', 'prev_', 'next_', 'action', 'state', 'step', 'terminal']) {
    assert.ok(md.includes(needle), `guide must document "${needle}"`);
  }

  const jsonMatch = /```json\s*([\s\S]*?)\s*```/.exec(md);
  assert.ok(jsonMatch, 'guide must embed a fenced JSON worked example');
  const rawExample = JSON.parse(jsonMatch[1]) as Record<string, unknown>;
  const normalizedExample = normalizeIR(rawExample);
  const gate = runGate(normalizedExample);
  assert.equal(gate.ok, true, `guide example must pass runGate(): ${JSON.stringify(gate.diagnostics)}`);
  assert.equal(gate.clean, true, `guide example should be clean in runGate(): ${JSON.stringify(gate.diagnostics)}`);
  const verified = verify(normalizedExample as IR);
  assert.equal(verified.ok, true);
  assert.equal(verified.verdict, 'proven');
  assert.equal(verified.exhaustive, true);

  const mcpGate = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 'guide-gate', method: 'tools/call',
    params: { name: 'gate_spec', arguments: { ir: rawExample } },
  }));
  assert.equal(mcpGate.ok, true);
  assert.equal(mcpGate.valid, true);
  assert.equal(mcpGate.blockingCount, 0);

  const mcpVerify = parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 'guide-verify', method: 'tools/call',
    params: { name: 'verify_ir', arguments: { ir: rawExample } },
  }));
  assert.equal(mcpVerify.ok, true);
  assert.equal(mcpVerify.verdict, 'proven');

  // Read workspace spec claude-proof://specs/payments.
  const specReply = await handleRpc({
    jsonrpc: '2.0', id: 'res-payments', method: 'resources/read',
    params: { uri: 'claude-proof://specs/payments' },
  });
  const specContents = (specReply?.result as { contents: { uri: string; mimeType: string; text: string }[] }).contents;
  assert.equal(specContents.length, 1);
  assert.equal(specContents[0].uri, 'claude-proof://specs/payments');
  assert.equal(specContents[0].mimeType, 'application/json');
  const parsedSpec = JSON.parse(specContents[0].text) as { id: string; provenance: { kind: string }; ir: Record<string, unknown> };
  assert.equal(parsedSpec.id, 'payments');
  assert.ok(parsedSpec.ir && Array.isArray(parsedSpec.ir.vars));

  // Empty data/specs directory falls back cleanly to built-in presets.
  const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'cp-mcp-empty-specs-'));
  try {
    const fbList = await handleRpc({ jsonrpc: '2.0', id: 'fb-list', method: 'resources/list' }, { specsDir: emptyDir });
    const fbRes = (fbList?.result as { resources: { uri: string }[] }).resources;
    assert.ok(fbRes.some((r) => r.uri === 'claude-proof://specs/payments'));
    const fbRead = await handleRpc(
      { jsonrpc: '2.0', id: 'fb-read', method: 'resources/read', params: { uri: 'claude-proof://specs/payments' } },
      { specsDir: emptyDir },
    );
    const fbSpec = JSON.parse((fbRead?.result as { contents: { text: string }[] }).contents[0].text) as { id: string; provenance: { kind: string } };
    assert.equal(fbSpec.id, 'payments');
    assert.equal(fbSpec.provenance.kind, 'reference_fixture');
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }

  // Missing, unknown, and path-traversal URIs return JSON-RPC -32602 without leaking filesystem paths.
  const badParamsList: Record<string, unknown>[] = [
    {},
    { uri: '' },
    { uri: 123 },
    { uri: 'claude-proof://specs/does-not-exist' },
    { uri: 'claude-proof://guide/other' },
    { uri: 'claude-proof://specs/../package.json' },
    { uri: 'claude-proof://specs/../../etc/passwd' },
    { uri: 'claude-proof://specs/payments/../iam' },
    { uri: 'claude-proof://specs/%2e%2e/package.json' },
    { uri: 'file:///etc/passwd' },
  ];
  for (const params of badParamsList) {
    const bad = await handleRpc({ jsonrpc: '2.0', id: `bad-${JSON.stringify(params)}`, method: 'resources/read', params });
    assert.equal(bad?.error?.code, -32602, `expected -32602 for ${JSON.stringify(params)}`);
    assert.doesNotMatch(bad?.error?.message ?? '', /data\/specs|package\.json|etc\/passwd|\/home\//i);
  }
});

test('MCP formalize_spec emits live notifications/progress frames across FSM phases via handleRpc', async () => {
  const specText = 'The wallet starts open with balance 60 and cap 40. While open and balance is at least 40, withdraw 40 or close the wallet. Balance must never go negative.';
  const validWire = {
    title: 'Wallet',
    domain: 'finance',
    summary: 'Bounded wallet withdrawals.',
    depth: 6,
    sourceClauses: [
      { id: 'c1', text: 'The wallet starts open with balance {initial_balance} and cap {daily_cap}.' },
      { id: 'c2', text: 'While open and balance is at least {daily_cap}, withdraw {daily_cap} or close the wallet.' },
      { id: 'c3', text: 'Balance must never go negative.' },
    ],
    unsupportedClauses: [],
    vars: [
      { name: 'status', type: 'enum', init: 'open', min: 0, max: 0, values: ['open', 'closed'], label: 'Status', clauseId: 'c1' },
      { name: 'balance', type: 'int', init: 'initial_balance', min: -100, max: 100, values: [], label: 'Balance', clauseId: 'c1' },
    ],
    params: [
      { name: 'initial_balance', label: 'Initial balance', type: 'int', value: '60', min: 20, max: 100, step: 20, unit: '', clauseId: 'c1' },
      { name: 'daily_cap', label: 'Daily cap', type: 'int', value: '40', min: 10, max: 60, step: 10, unit: '', clauseId: 'c1' },
    ],
    assumptions: [],
    actions: [
      { id: 'withdraw', label: 'Withdraw', clauseId: 'c2', guardExpr: "status == 'open' && balance >= daily_cap", effects: [{ var: 'balance', expr: 'balance - daily_cap' }], description: 'Withdraw cap' },
      { id: 'close', label: 'Close', clauseId: 'c2', guardExpr: "status == 'open'", effects: [{ var: 'status', expr: "'closed'" }], description: 'Close wallet' },
    ],
    invariants: [
      { id: 'non_neg', name: 'Non-negative', kind: 'state', english: 'Balance >= 0', clauseId: 'c3', expr: 'balance >= 0' },
    ],
  };
  // Pass 0 omits invariant c3 so repair pass 1 triggers cleanly.
  const brokenPass0Wire = { ...validWire, invariants: [] };
  const diagramWire = {
    entities: [{ id: 'wallet', label: 'Wallet', vars: ['status', 'balance'] }],
    edges: [{ action: 'withdraw', from: 'wallet', to: 'wallet', label: 'Withdraw' }],
  };

  let formalizeCalls = 0;
  const mockCallModel = async (req: { schema?: Record<string, unknown> | null }) => {
    const props = (req.schema?.properties ?? {}) as Record<string, unknown>;
    const base = { text: '{}', model: 'mock-model', stopReason: 'end_turn', truncated: false, fallback: false, usage: { input: 10, output: 10 }, ms: 1 };
    if ('entities' in props) return { ...base, json: diagramWire };
    if ('judgements' in props) return { ...base, json: { judgements: [] } };
    if ('discrepancies' in props) return { ...base, json: { discrepancies: [] } };
    if (!('vars' in props)) return { ...base, json: { summary: 'Wallet spec', clauses: [] } };
    formalizeCalls++;
    return { ...base, json: formalizeCalls === 1 ? brokenPass0Wire : validWire };
  };

  const notifications: Record<string, unknown>[] = [];
  const reply = await handleRpc(
    {
      jsonrpc: '2.0',
      id: 'prog-1',
      method: 'tools/call',
      params: {
        name: 'formalize_spec',
        arguments: { spec: specText, maxRepairs: 1, checkFaithfulness: true, includeDiagram: true },
        _meta: { progressToken: 'tok-alpha' },
      },
    },
    { notify: (n) => notifications.push(n), callModel: mockCallModel },
  );

  const out = parseToolPayload(reply);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.ok((reply?.result as { structuredContent: { ir: IR } }).structuredContent.ir.title);
  assert.equal(out.ir, undefined);
  assert.match(out.specId, /^spec_[A-Za-z0-9_-]{22}$/);
  assert.ok(notifications.length >= 7, `expected progress notifications, got ${notifications.length}`);

  let prevProgress = 0;
  const messages: string[] = [];
  for (const frame of notifications) {
    assert.equal(frame.jsonrpc, '2.0');
    assert.equal(frame.method, 'notifications/progress');
    const p = frame.params as { progressToken: unknown; progress: number; total: number; message: string };
    assert.equal(p.progressToken, 'tok-alpha');
    assert.ok(typeof p.progress === 'number' && p.progress > prevProgress, `progress must strictly increase (${prevProgress} -> ${p.progress})`);
    assert.ok(typeof p.total === 'number' && p.total >= p.progress, `total (${p.total}) must be >= progress (${p.progress})`);
    assert.ok(typeof p.message === 'string' && p.message.length > 0);
    prevProgress = p.progress;
    messages.push(p.message);
  }

  for (const expectedPhase of ['formalize', 'repair', 'abstain', 'faithfulness_probe', 'faithfulness_audit', 'spec_teeth', 'ir_ready', 'diagram']) {
    assert.ok(messages.some((m) => m.startsWith(expectedPhase)), `expected "${expectedPhase}" in progress messages: ${JSON.stringify(messages)}`);
  }

  // Without _meta.progressToken, no notifications are emitted.
  const silent: Record<string, unknown>[] = [];
  formalizeCalls = 0;
  const silentReply = await handleRpc(
    {
      jsonrpc: '2.0',
      id: 'prog-silent',
      method: 'tools/call',
      params: { name: 'formalize_spec', arguments: { spec: specText, maxRepairs: 1, checkFaithfulness: false, includeDiagram: false } },
    },
    { notify: (n) => silent.push(n), callModel: mockCallModel },
  );
  assert.equal(parseToolPayload(silentReply).ok, true);
  assert.equal(silent.length, 0);

  // Numeric progressToken + direct notify callback + setClaudeTransport exercises round_trip phase too.
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key-for-progress';
  const liveNotifications: Record<string, unknown>[] = [];
  setClaudeTransport(async (req) => {
    const base = { text: '{}', model: 'mock-live', stopReason: 'end_turn', truncated: false, fallback: false, usage: { input: 10, output: 10 }, ms: 1 };
    if (req.schema && 'properties' in req.schema && 'judgements' in (req.schema.properties as Record<string, unknown>)) {
      return { ...base, json: { judgements: [] } };
    }
    if (req.schema && 'properties' in req.schema && 'discrepancies' in (req.schema.properties as Record<string, unknown>)) {
      return { ...base, json: { discrepancies: [] } };
    }
    if (req.schema && 'properties' in req.schema && 'summary' in (req.schema.properties as Record<string, unknown>) && !('vars' in (req.schema.properties as Record<string, unknown>))) {
      return { ...base, json: { summary: 'Wallet spec', clauses: [] } };
    }
    return { ...base, json: validWire };
  });
  try {
    const liveReply = await handleRpc(
      {
        jsonrpc: '2.0',
        id: 'prog-live',
        method: 'tools/call',
        params: {
          name: 'formalize_spec',
          arguments: { spec: specText, maxRepairs: 0, checkFaithfulness: true, includeDiagram: false },
          _meta: { progressToken: 42 },
        },
      },
      (n) => liveNotifications.push(n),
    );
    assert.equal(parseToolPayload(liveReply).ok, true);
    const liveMsgs = liveNotifications.map((f) => (f.params as { message: string }).message);
    assert.ok(liveNotifications.every((f) => (f.params as { progressToken: unknown }).progressToken === 42));
    assert.ok(liveMsgs.some((m) => m.startsWith('round_trip')), `expected round_trip in live progress messages: ${JSON.stringify(liveMsgs)}`);
  } finally {
    setClaudeTransport(null);
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
  }
});

test('Workbench resources, UI tools and probe summaries are usable without model calls', async () => {
  const uri = 'ui://claude-proof/workbench';
  const rpc = async (method: string, params = {}) => (await handleRpc({ jsonrpc: '2.0', id: 1, method, params }))?.result as any;
  const { resources } = await rpc('resources/list');
  assert.equal(resources.find((r: { uri: string }) => r.uri === uri).mimeType, 'text/html;profile=mcp-app');
  const { contents: [app] } = await rpc('resources/read', { uri });
  assert.match(app.text, /<html data-mcp-app="1"/);
  assert.match(app.text, /<script type="module">/);
  assert.doesNotMatch(app.text, /<script[^>]* src=|<link rel="(?:stylesheet|icon)"/i);
  assert.deepEqual(app._meta.ui.csp, { connectDomains: [], resourceDomains: [] });
  const { tools } = await rpc('tools/list');
  assert.equal(tools.find((t: { name: string }) => t.name === 'open_workbench')._meta.ui.resourceUri, uri);
  assert.equal(tools.find((t: { name: string }) => t.name === 'verify_ir')._meta, undefined);
  assert.equal(tools.find((t: { name: string }) => t.name === 'formalize_spec')._meta, undefined);
  const ir = getPreset('iam');
  for (const args of [{ ir }, { specId: 'medicaid-ex-parte' }]) {
    const response = await rpc('tools/call', { name: 'open_workbench', arguments: args });
    assert.ok(response.structuredContent.ir.title);
    const summary = JSON.parse(response.content[0].text);
    assert.deepEqual(summary.openQuestions.map((q: { id: string }) => q.id),
      response.structuredContent.ir.assumptions.filter((a: { defaultState: string }) => a.defaultState === 'unknown').map((a: { id: string }) => a.id));
    assert.deepEqual(summary.counterexamples.map((v: { id: string }) => v.id),
      response.structuredContent.result.invariants.filter((v: { violation: unknown }) => v.violation).map((v: { id: string }) => v.id));
    assert.equal(response.structuredContent.specId, args.specId ?? summary.specId);
    assert.equal(response.structuredContent.result.ok, true);
  }
  const probes = async () => JSON.parse((await rpc('tools/call', { name: 'run_faithfulness_probes', arguments: { ir } })).content[0].text);
  const findings = await probes();
  assert.ok(Array.isArray(findings.guards.findings) && Array.isArray(findings.folds.findings) && Array.isArray(findings.specTeeth.invariants));
  const repeated = await probes();
  assert.deepEqual({ ...repeated, specId: findings.specId }, findings);
});

test('MCP guide tool matches the authoring resource and advertises exact caps', async () => {
  const rpc = async (method: string, params = {}) => (await handleRpc({ jsonrpc: '2.0', id: 1, method, params }))?.result as any;
  const guide = (await rpc('tools/call', { name: 'get_ir_guide' })).content[0].text;
  assert.equal(guide, (await rpc('resources/read', { uri: 'claude-proof://guide/ir-authoring' })).contents[0].text);
  for (const rule of [/pre-action state simultaneously/i, /Params select/, /Assumptions represent/, /vars <= 16/, /actions <= 24/]) assert.match(guide, rule);
  const { tools } = await rpc('tools/list');
  assert.deepEqual(tools.find((t: any) => t.name === 'get_ir_guide').annotations, { readOnlyHint: true, idempotentHint: true });
  const schema = tools.find((t: any) => t.name === 'verify_ir').inputSchema.properties.ir.properties;
  assert.equal(schema.vars.maxItems, 16);
  assert.equal(schema.actions.maxItems, 24);
  assert.match((await rpc('initialize')).instructions, /Call get_ir_guide first/);
});

test('session handles preserve defaults and report the shortest violation across scenario worlds', async () => {
  const ir = {
    title: 'Bounded counter', vars: [{ name: 'n', type: 'int', min: 0, max: 2, init: 0 }],
    params: [{ name: 'enabled', type: 'bool', value: false }],
    assumptions: [{ id: 'slow', question: 'Advance by one?', lean: true }],
    actions: [{ id: 'advance', guardExpr: 'enabled && n < 2', effects: [{ var: 'n', expr: 'slow ? n + 1 : 2' }] }],
    invariants: [{ id: 'below_two', kind: 'state', expr: 'n < 2' }],
  };
  const call = async (name: string, args: object) => parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  }));
  const { specId, warnings } = await call('gate_spec', { ir });
  assert.match(specId, /^spec_[A-Za-z0-9_-]{22}$/);
  assert.ok(warnings.some((w: any) => w.code === 'dead_action_under_default_params' && w.actionId === 'advance'));
  for (const name of ['open_workbench', 'run_faithfulness_probes', 'generate_handoff']) {
    const out = await call(name, { specId });
    assert.equal(out.ok, true, name);
    assert.equal(out.specId, specId);
    assert.equal(out.ir, undefined);
  }
  const params = { enabled: true };
  const checked = await call('verify_ir', { specId, scenarios: [
    { label: 'default' }, { label: 'active', params }, { label: 'slow', params, assumptions: { slow: 'yes' } },
  ] });
  // n = 0 is closed, but unreachable n = 1..4 can lead to 5, defeating k <= 3.
  const exhaustive = await call('verify_ir', { useZ3: true, ir: {
    title: 'Unreachable chain', vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 5 }],
    actions: [{ id: 'advance', guardExpr: 'n > 0 && n < 5', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'safe', kind: 'state', expr: 'n < 5' }],
  } });
  assert.deepEqual(exhaustive.reconciliation.inductive, {});
  assert.match(exhaustive.z3Note, /exhausted completely.*k-induction was unnecessary/);
  assert.ok(checked.warnings.some((w: any) => w.actionId === 'advance'));
  assert.deepEqual(checked.scenarioResults.map((r: any) => [r.label, r.verdict]), [
    ['default', 'proven'], ['active', 'broken'], ['slow', 'broken'],
  ]);
  assert.ok(checked.scenarioResults.every((scenario: any) => scenario.solver === 'bfs'));
  assert.deepEqual(checked.scenarioResults[0].brokenInvariants, []);
  const [failure] = checked.scenarioResults[1].brokenInvariants;
  assert.equal(failure.id, 'below_two');
  assert.deepEqual(failure.trace.steps.map((s: any) => [s.actionId, s.state.n, s.changed]), [[null, 0, []], ['advance', 2, ['n']]]);
  assert.equal(checked.scenarioResults[2].brokenInvariants[0].trace.steps.length, 3);
  for (const name of ['verify_ir', 'gate_spec']) {
    const out = await call(name, { specId, params });
    assert.deepEqual(out.brokenInvariants, [failure]);
  }
  assert.equal((await call('verify_ir', { specId, scenarios: Array(13).fill({ label: 'x' }) })).ok, false);
  assert.equal((await call('verify_ir', { specId })).verdict, 'proven');
});

test('session handles are opaque and evict the least recently used model', async () => {
  const ir = { title: 'Cache entry', vars: [{ name: 'x', type: 'bool', init: false }],
    actions: [{ id: 'toggle', effects: [{ var: 'x', expr: '!x' }] }],
    invariants: [{ id: 'safe', expr: '!x' }] };
  const open = async (args: object) => parseToolPayload(await handleRpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'open_workbench', arguments: args },
  }));
  const first = (await open({ ir })).specId;
  assert.match(first, /^spec_[A-Za-z0-9_-]{22}$/);
  const second = (await open({ ir: { ...ir, title: 'Second' } })).specId;
  for (let i = 0; i < 62; i++) await open({ ir: { ...ir, title: String(i) } });
  assert.equal((await open({ specId: first })).ok, true);
  await open({ ir: { ...ir, title: 'Last' } });
  assert.equal((await open({ specId: second })).error, 'Unknown specId.');
  assert.equal((await open({ specId: first })).ok, true);
  assert.notEqual((await open({ ir: Object.fromEntries(Object.entries(ir).reverse()) })).specId, first);
});

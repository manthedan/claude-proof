import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { handleRpc, verifyContractDigest } from '../scripts/mcp-server.ts';
import { setClaudeTransport } from '../server/lib/claude.ts';
import { MAX_SPEC_CHARS } from '../server/lib/formalize.ts';
import { fixedOverrides, getPreset } from '../shared/presets/index.ts';
import { getStressCase } from '../evals/stress-cases.ts';
import { findPython } from '../scripts/python-env.ts';
import { z3TimeoutMessage } from '../scripts/z3-runner.ts';
import { parseToolPayload, ROOT, SERVER_PATH } from './mcp-test-helpers.ts';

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

test('compact verification preserves verdicts and shares identical scenario traces', async () => {
  const ir = { title: 'Long trace', vars: [
    { name: 'x', type: 'int', min: 0, max: 10, init: 0 }, { name: 'stable', type: 'bool', init: true },
  ], actions: [{ id: 'advance', guardExpr: 'x < 10', effects: [{ var: 'x', expr: 'x + 1' }] }],
  invariants: [{ id: 'below_limit', kind: 'state', expr: 'x < 10' }] };
  const run = (compact: boolean) => handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'verify_ir', arguments: { ir, compact, scenarios: [{ label: 'again' }, { label: 'repeat' }] } },
  }).then(parseToolPayload);
  const plain = await run(false), small = await run(true);
  assert.equal(small.verdict, plain.verdict);
  const { init, steps } = small.brokenInvariants[0].trace;
  assert.deepEqual(init, { x: 0, stable: true });
  assert.deepEqual(steps, plain.brokenInvariants[0].trace.steps.slice(1).map((s: any) =>
    ({ step: s.index, action: s.actionId, changes: { x: s.state.x } })));
  for (const scenario of small.scenarioResults) assert.equal(scenario.brokenInvariants[0].sameTraceAs, 'baseline');
  assert.ok(JSON.stringify(small).length < JSON.stringify(plain).length * 0.65);
});

test('compact MCP gate, reachability and probes retain replay information', async () => {
  const ir = { title: 'Guarded toggle', vars: [{ name: 'on', type: 'bool', init: false },
    { name: 'locked', type: 'bool', init: true }],
    actions: [{ id: 'toggle', guardExpr: '!on', effects: [{ var: 'on', expr: 'true' }] },
      { id: 'unlock', guardExpr: '!locked', effects: [{ var: 'locked', expr: 'false' }] }],
    invariants: [{ id: 'off', kind: 'state', expr: '!on' }, { id: 'lock', kind: 'state', expr: 'locked' }] };
  const call = (name: string, args: Record<string, unknown> = {}) => handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name, arguments: { ir, compact: true, ...args } } }).then(parseToolPayload);
  const expected = [{ step: 1, action: 'toggle', changes: { on: true } }];
  assert.deepEqual((await call('gate_spec')).brokenInvariants[0].trace.steps, expected);
  assert.deepEqual((await call('must_reach', { expr: 'on' })).witness.steps, expected);
  for (const compact of [true, false]) {
    const probes = await call('run_faithfulness_probes', { compact });
    assert.deepEqual(probes.skipped, [{ id: 'off', status: 'broken' }]);
    assert.match(probes.summary, /1 broken invariant.*skipped/);
    const finding = probes.guards.findings[0];
    assert.deepEqual(finding.witnessTrace, ['unlock']);
    assert.equal('witnessFinalState' in finding, !compact);
  }
  const verified = await call('verify_ir', { useZ3: true });
  assert.equal(verified.invariants.length, 2);
  assert.equal(verified.z3.invariants, undefined);
  assert.ok(verified.diagnostics.some((d: any) => d.code === 'dead_action' && d.target === 'action:unlock'));
  assert.ok(!verified.warnings.some((w: any) => w.actionId === 'unlock'));
});

test('timeout advice reflects the number of worlds', () => {
  assert.match(z3TimeoutMessage(1000, 2), /settling open questions/);
  assert.match(z3TimeoutMessage(1000, 1), /reducing depth/);
  assert.doesNotMatch(z3TimeoutMessage(1000, 1), /open questions/);
});

test('compact verification identifies the earlier invariant within a scenario', async () => {
  const ir = { title: 'Parameterized bound', vars: [{ name: 'x', type: 'int', min: 0, max: 2, init: 0 }],
    params: [{ name: 'limit', type: 'int', min: 0, max: 2, value: 2 }],
    actions: [{ id: 'advance', guardExpr: 'x < 2', effects: [{ var: 'x', expr: 'x + 1' }] }],
    invariants: [{ id: 'first', kind: 'state', expr: 'x <= limit' }, { id: 'second', kind: 'terminal', expr: 'x <= limit' }] };
  const result = parseToolPayload(await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'verify_ir', arguments: { ir, compact: true, scenarios: [{ label: 'strict', params: { limit: 1 } }] } } }));
  for (const inv of result.invariants) {
    assert.equal(inv.status, 'proven');
    assert.ok(!('hinges' in inv) && !('shortestCounterexample' in inv));
  }
  const [first, second] = result.scenarioResults[0].brokenInvariants;
  assert.equal(first.kind, 'state');
  assert.equal(second.kind, 'terminal');
  assert.ok(first.trace);
  assert.equal(second.sameTraceAs, 'strict');
  assert.equal(second.scenarioIndex, 0);
  assert.equal(second.invariantId, first.id);
});

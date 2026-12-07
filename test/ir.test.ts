import { present } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateIR, normalizeIR, WIRE_SCHEMA, DIAGRAM_SCHEMA, resolveConfig, applyConfig, typeEnv, formatDiagnostics, cloneIR } from '../shared/ir.ts';
import { PRESETS, getPreset } from '../shared/presets/index.ts';

const codes = (ir: unknown) => validateIR(ir).errors.map((e) => e.code);
const mutate = (fn: (model: ReturnType<typeof normalizeIR>) => void) => { const ir = normalizeIR(getPreset('payments')); fn(ir); return ir; };

test('all presets are valid IR with no warnings', () => {
  assert.equal(PRESETS.length, 5);
  for (const p of PRESETS) {
    const v = validateIR(p);
    assert.deepEqual(v.errors, [], p.id);
    assert.deepEqual(v.warnings, [], p.id);
    assert.ok(['primary', 'secondary'].includes(p.group ?? ''), `${p.id} has a group`);
    assert.ok(p.unsupportedClauses.length >= 1, `${p.id} abstains on at least one clause`);
    assert.ok(p.assumptions.some((a) => a.defaultState === 'unknown'), `${p.id} starts with an open assumption`);
  }
  assert.deepEqual(PRESETS.map((p) => p.id), ['payments', 'iam', 'benefits', 'accounting', 'contract']);
});

test('structural problems are rejected', () => {
  assert.deepEqual(codes(null), ['schema']);
  assert.ok(codes({}).includes('schema'));
  assert.ok(codes(mutate((ir) => { ir.actions = []; })).includes('empty'));
  assert.ok(codes(mutate((ir) => { ir.invariants = []; })).includes('empty'));
  assert.ok(codes(mutate((ir) => { ir.depth = 0; })).includes('schema'));
  assert.ok(codes(mutate((ir) => { ir.depth = 1000; })).includes('schema'));
  assert.ok(codes(mutate((ir) => { ir.vars[1].min = 5; ir.vars[1].max = 1; })).includes('schema'));
  assert.ok(codes(mutate((ir) => { ir.vars[1].init = 99999; })).includes('domain'));
  assert.ok(codes(mutate((ir) => { ir.vars[0].init = 'shipped'; })).includes('domain'));
  assert.ok(codes(mutate((ir) => { Object.assign(ir.params[0], { value: 'lots' }); })).includes('schema'));
  assert.ok(codes(mutate((ir) => { ir.invariants[0].kind = 'eventually'; })).includes('schema'));
  assert.ok(codes(mutate((ir) => { ir.unsupportedClauses[0].reason = ''; })).includes('schema'));
});

test('identifier rules: syntax, reserved words, uniqueness', () => {
  assert.ok(codes(mutate((ir) => { ir.vars[1].name = 'card-net'; })).includes('identifier'));
  assert.ok(codes(mutate((ir) => { ir.vars[1].name = 'min'; })).includes('identifier'));
  assert.ok(codes(mutate((ir) => { ir.vars[1].name = 'action'; })).includes('identifier'));
  assert.ok(codes(mutate((ir) => { ir.vars[1].name = 'prev_total'; })).includes('identifier'));
  assert.ok(codes(mutate((ir) => { ir.params[0].name = 'status'; })).includes('duplicate'));
  assert.ok(codes(mutate((ir) => { ir.actions[1].id = ir.actions[0].id; })).includes('duplicate'));
  assert.ok(codes(mutate((ir) => { ir.actions[0].effects.push({ var: 'status', expr: "'paid'" }); })).includes('duplicate'));
});

test('expression problems carry precise codes and paths', () => {
  let v = validateIR(mutate((ir) => { ir.actions[0].guardExpr = 'status == '; }));
  assert.equal(v.errors[0].code, 'parse');
  assert.equal(v.errors[0].path, 'actions[0].guardExpr');

  v = validateIR(mutate((ir) => { ir.invariants[0].expr = 'ghost >= 0'; }));
  assert.equal(v.errors[0].code, 'unknown_identifier');
  assert.equal(v.errors[0].path, 'invariants[0].expr');

  v = validateIR(mutate((ir) => { ir.invariants[0].expr = 'card_net + 1'; }));
  assert.equal(v.errors[0].code, 'type');

  v = validateIR(mutate((ir) => { ir.actions[0].effects[1].expr = 'true'; }));
  assert.equal(v.errors[0].code, 'type');

  v = validateIR(mutate((ir) => { ir.actions[0].guardExpr = "status == 'shipped'"; }));
  assert.equal(v.errors[0].code, 'enum_literal');

  v = validateIR(mutate((ir) => { ir.actions[0].effects[0].expr = "dedupe_webhooks ? 'paid' : 'shipped'"; }));
  assert.equal(v.errors[0].code, 'enum_literal');

  v = validateIR(mutate((ir) => { ir.actions[0].effects[0].var = 'nope'; }));
  assert.equal(v.errors[0].code, 'unknown_identifier');
});

test('prev_/next_/action exist only in step invariants', () => {
  const bad = validateIR(mutate((ir) => { ir.invariants[0].expr = 'prev_card_net <= next_card_net'; }));
  assert.equal(bad.errors[0].code, 'unknown_identifier');
  assert.match(bad.errors[0].message, /only available in step invariants/);
  const ok = validateIR(mutate((ir) => { ir.invariants[2].expr = "action != 'pay' || next_card_net >= prev_card_net"; }));
  assert.deepEqual(ok.errors, []);
  const badAction = validateIR(mutate((ir) => { ir.invariants[2].expr = "action != 'teleport' || true"; }));
  assert.equal(badAction.errors[0].code, 'enum_literal');
});

test('unknown clause references are warnings, not errors', () => {
  const v = validateIR(mutate((ir) => { ir.actions[0].clauseId = 'c99'; }));
  assert.equal(v.ok, true);
  assert.equal(v.warnings[0].code, 'unknown_clause');
});

test('the wire and diagram schemas stay inside the structured-output subset with zero optional fields', () => {
  type Schema = { [keyword: string]: unknown; type: string; additionalProperties?: boolean; required?: string[]; properties?: Record<string, Schema>; items?: Schema };
  const visit = (node: Schema, path: string) => {
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false, `${path} must forbid extra properties`);
      assert.ok(node.required && node.properties);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), path);
      for (const [k, child] of Object.entries(node.properties)) visit(child, `${path}.${k}`);
    } else if (node.type === 'array') {
      visit(present(node.items), `${path}[]`);
    } else {
      assert.ok(['string', 'integer', 'boolean'].includes(node.type), `${path} has a scalar type`);
      for (const banned of ['minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'anyOf', 'oneOf']) {
        assert.equal(node[banned], undefined, `${path} must not use ${banned}`);
      }
    }
  };
  assert.equal(Object.hasOwn(WIRE_SCHEMA.properties, 'diagram'), false, 'WIRE_SCHEMA omits diagram to stay within Anthropic grammar size limits');
  visit(WIRE_SCHEMA, '$');
  visit(DIAGRAM_SCHEMA, '$diagram');
});

test('normalizeIR coerces model wire output into canonical IR', () => {
  const wire = {
    title: 'Coupon Rule', domain: 'payments', summary: 's', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'A coupon may be used once.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'uses', type: 'int', init: '0', min: 0, max: 3, values: [], label: 'Uses' },
      { name: 'open', type: 'bool', init: 'true', min: 0, max: 0, values: [], label: 'Open' },
      { name: 'phase', type: 'enum', init: 'new', min: 0, max: 0, values: ['new', 'used'], label: 'Phase' },
    ],
    params: [
      { name: 'limit', label: 'Limit', type: 'int', value: '1', min: 1, max: 3, step: 1, unit: '', clauseId: 'c1' },
      { name: 'strict', label: 'Strict', type: 'bool', value: 'false', min: 0, max: 0, step: 0, unit: '', clauseId: 'c1' },
    ],
    assumptions: [{ id: 'stackable', clauseId: 'c1', label: 'Stackable', question: 'Can coupons stack?', yesLabel: 'Yes', noLabel: 'No', lean: false }],
    actions: [{ id: 'redeem', label: 'Redeem', clauseId: 'c1', guardExpr: 'open && (stackable || uses < limit)', effects: [{ var: 'uses', expr: 'uses + 1' }, { var: 'phase', expr: "'used'" }], description: '' }],
    invariants: [{ id: 'once', name: 'Once', kind: 'state', english: 'Used at most limit times.', clauseId: 'c1', expr: 'uses <= limit' }],
  };
  const ir = normalizeIR(wire);
  assert.equal(ir.id, 'coupon_rule');
  assert.strictEqual(ir.vars[0].init, 0);
  assert.strictEqual(ir.vars[1].init, true);
  assert.strictEqual(ir.vars[2].init, 'new');
  assert.strictEqual(ir.params[0].value, 1);
  assert.strictEqual(ir.params[1].value, false);
  assert.equal(ir.params[0].id, 'limit');
  assert.equal(ir.assumptions[0].defaultState, 'unknown');
  assert.equal(ir.actions[0].name, 'redeem');
  assert.deepEqual(validateIR(ir).errors, []);
  assert.doesNotThrow(() => normalizeIR(null));
  assert.equal(validateIR(normalizeIR({ vars: 'nope' })).ok, false);
});

test('resolveConfig and applyConfig honour overrides and clamp depth', () => {
  const ir = getPreset('iam');
  const cfg = resolveConfig(ir, { params: { max_delegation_depth: 2 }, assumptions: { expiry_cascades: 'yes' }, depth: 500 });
  assert.equal(cfg.params.max_delegation_depth, 2);
  assert.equal(cfg.params.cascade_on_revoke, false);
  assert.equal(cfg.assume.expiry_cascades, 'yes');
  assert.equal(cfg.depth, 40);
  const baked = applyConfig(ir, { params: { cascade_on_revoke: true }, assumptions: { expiry_cascades: 'no' } });
  assert.equal(baked.params[1].value, true);
  assert.equal(baked.assumptions[0].defaultState, 'no');
  assert.equal(ir.params[1].value, false, 'original untouched');
});

test('typeEnv and diagnostics formatting', () => {
  const ir = getPreset('payments');
  const env = typeEnv(ir, { step: true });
  assert.equal(env.card_net, 'num');
  assert.equal(env.prev_status, 'str');
  assert.equal(env.promo_clawback, 'bool');
  assert.equal(env.action, 'str');
  assert.equal(typeEnv(ir).action, undefined);
  const text = formatDiagnostics([{ path: 'a.b', code: 'parse', message: 'boom' }]);
  assert.equal(text, '1. [parse] a.b: boom');
  assert.notEqual(cloneIR(ir), ir);
});

test('prototype keys are rejected across vars, params, assumptions, actions and invariants; safe integers and Object.hasOwn enforced', () => {
  for (const bad of ['__proto__', 'prototype', 'constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
    assert.ok(codes(mutate((ir) => { ir.vars[0].name = bad; })).includes('identifier'), `var ${bad}`);
    assert.ok(codes(mutate((ir) => { ir.params[0].name = bad; })).includes('identifier'), `param ${bad}`);
    assert.ok(codes(mutate((ir) => { ir.assumptions[0].id = bad; })).includes('identifier'), `assumption ${bad}`);
    assert.ok(codes(mutate((ir) => { ir.actions[0].id = bad; })).includes('identifier'), `action ${bad}`);
    assert.ok(codes(mutate((ir) => { ir.invariants[0].id = bad; })).includes('identifier'), `invariant ${bad}`);
  }
  assert.ok(codes(mutate((ir) => { ir.vars[1].max = 1e20; })).includes('schema'), 'unsafe int var max rejected');
  assert.ok(codes(mutate((ir) => { ir.params[0].value = 1e20; })).includes('schema'), 'unsafe int param value rejected');

  // resolveConfig ignores inherited properties from Object.prototype / prototype chains
  const protoParams = Object.create({ price: 999 });
  const cfg = resolveConfig(getPreset('payments'), { params: protoParams });
  assert.equal(cfg.params.price, 100);
});

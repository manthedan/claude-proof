import { present } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasTrailingUnit, normalizeIR, renderClause } from '../shared/ir.ts';
import { runGate, abstainOnUnaccounted, splitSentences, clauseAccounting, uncoveredSentences, isNormativeRequirementClause } from '../shared/gate.ts';
import { LIMITS } from '../shared/ir.ts';
import { FORMALIZE_EXAMPLE, FORMALIZE_SYSTEM } from '../server/lib/prompts.ts';
import { PRESETS } from '../shared/presets/index.ts';
import { CASES } from '../evals/cases.ts';
import { STRESS_CASES } from '../evals/stress-cases.ts';
import { WIRE_SCHEMA } from '../shared/ir.ts';

const example = () => normalizeIR(JSON.parse(JSON.stringify(FORMALIZE_EXAMPLE.ir)));
const codes = (gate: ReturnType<typeof runGate>) => gate.diagnostics.map((d) => d.code);

test('the worked example in the prompt passes the gate with nothing to repair', () => {
  const gate = runGate(example(), { sourceText: FORMALIZE_EXAMPLE.spec });
  assert.deepEqual(gate.diagnostics, []);
  assert.equal(gate.ok, true);
  assert.equal(gate.clean, true);
  assert.equal(present(gate.result).invariants[0].status, 'ambiguous', 'as the prompt claims');
  assert.ok(FORMALIZE_SYSTEM.includes(JSON.stringify(FORMALIZE_EXAMPLE.ir)));
});

test('the example matches the wire schema exactly (required fields present, none extra)', () => {
  interface Schema { type: string; items?: Schema; required?: readonly string[]; properties?: Record<string, Schema>; additionalProperties?: boolean }
  const checkObject = (value: unknown, schema: Schema, where: string) => {
    if (schema.type === 'array') { assert.ok(Array.isArray(value)); const items = present(schema.items); value.forEach((v, i) => checkObject(v, items, `${where}[${i}]`)); return; }
    if (schema.type !== 'object') return;
    assert.ok(value && typeof value === 'object' && schema.required && schema.properties);
    for (const key of schema.required) assert.ok(Object.hasOwn(value, key), where);
    assert.equal(schema.additionalProperties, false, where);
    for (const [k, field] of Object.entries(value)) checkObject(field, schema.properties[k], `${where}.${k}`);
  };
  checkObject(FORMALIZE_EXAMPLE.ir, WIRE_SCHEMA, 'ir');
});

test('every preset passes the gate', () => {
  for (const p of PRESETS) {
    const gate = runGate(p);
    assert.equal(gate.ok, true, p.id);
    assert.deepEqual(gate.diagnostics.filter((d) => d.blocking), [], p.id);
    assert.deepEqual(clauseAccounting(p).unaccounted, [], `${p.id}: every clause is formalised or declared unsupported`);
  }
});

test('schema, identifier, parse and type errors block', () => {
  const ir = example();
  ir.actions[0].guardExpr = 'balance >= cost';       // unknown identifier
  ir.actions[1].effects[0].expr = 'balance +';       // parse error
  ir.invariants[0].expr = 'balance + 1';             // not boolean
  ir.vars.push({ name: 'balance', type: 'bool', init: true, label: 'dup' });
  const gate = runGate(ir);
  assert.equal(gate.ok, false);
  assert.equal(gate.result, null, 'an invalid model is never explored');
  assert.ok(codes(gate).includes('unknown_identifier'));
  assert.ok(codes(gate).includes('parse'));
  assert.ok(codes(gate).includes('type'));
  assert.ok(codes(gate).includes('duplicate'));
  assert.ok(gate.diagnostics.every((d) => d.blocking));
  assert.ok(present(gate.diagnostics.find((d) => d.code === 'unknown_identifier')).path.startsWith('actions[0]'));
});

test('vacuity: unreachable actions and vacuous invariants are reported for repair', () => {
  const ir = example();
  ir.actions.push({ id: 'audit', name: 'audit', label: 'Audit', clauseId: 'c4', guardExpr: 'balance > 500', effects: [{ var: 'refunds', expr: '0' }], description: '' });
  ir.invariants.push({ id: 'big', name: 'Big', kind: 'state', english: 'huge balances are capped', clauseId: 'c4', expr: 'balance < 500 || balance == cap' });
  ir.invariants.push({ id: 'const', name: 'Const', kind: 'state', english: 'parameters only', clauseId: 'c4', expr: 'price <= cap' });
  const gate = runGate(ir);
  assert.equal(gate.ok, true, 'warnings do not block');
  assert.equal(gate.clean, false);
  assert.deepEqual(codes(gate).sort(), ['dead_action', 'trivial_invariant', 'vacuous_invariant']);
  assert.match(present(gate.diagnostics.find((d) => d.code === 'dead_action')).message, /audit/);
});

test('a model in which nothing can happen is blocking', () => {
  const ir = example();
  for (const a of ir.actions) a.guardExpr = 'balance > 500';
  const gate = runGate(ir);
  assert.equal(gate.ok, false);
  assert.ok(codes(gate).includes('dead_model'));
});

test('a model without invariants is blocking', () => {
  const ir = example();
  ir.invariants = [];
  const gate = runGate(ir);
  assert.equal(gate.ok, false);
  assert.ok(gate.diagnostics.some((d) => d.blocking && /invariant/.test(d.message)));
});

test('clauses must be formalised or declared unsupported', () => {
  const ir = example();
  ir.unsupportedClauses = [];
  const gate = runGate(ir, { sourceText: FORMALIZE_EXAMPLE.spec });
  assert.deepEqual(codes(gate), ['unaccounted_clause']);
  assert.match(gate.diagnostics[0].message, /Clause c5/);
});

test('sentences of the source text may not vanish', () => {
  const ir = example();
  ir.sourceClauses = ir.sourceClauses.filter((c) => c.id !== 'c5');
  ir.unsupportedClauses = [];
  const gate = runGate(ir, { sourceText: FORMALIZE_EXAMPLE.spec });
  assert.deepEqual(codes(gate), ['dropped_sentence']);
  assert.match(gate.diagnostics[0].message, /Cards expire after 12 months/);
  assert.deepEqual(codes(runGate(ir)), [], 'without the source text there is nothing to compare with');
});

test('parameter placeholders match verbatim values and reject value mismatches as blocking', () => {
  const ir = example();
  // Matching literal values pass with zero diagnostics.
  assert.deepEqual(codes(runGate(ir, { sourceText: FORMALIZE_EXAMPLE.spec })), []);
  // Mismatched numeric literal ($35 in source vs price=20) is blocked as param_value_mismatch (not dropped_sentence).
  const mismatch = runGate(ir, { sourceText: FORMALIZE_EXAMPLE.spec.replace('$20', '$35') });
  assert.equal(mismatch.ok, false);
  assert.deepEqual(codes(mismatch), ['param_value_mismatch']);
  assert.equal(mismatch.diagnostics[0].blocking, true);
  assert.match(mismatch.diagnostics[0].message, /price.*\$35.*20/);
});

test('Astra probe: param faithfulness catches "3 times" vs max_retries: 2, decimals, currency, and percentages', () => {
  const retryIr = normalizeIR({
    id: 'retry_probe', title: 'Retry probe', depth: 6,
    sourceClauses: [
      { id: 'c1', text: 'The bank can deliver the reversal notice up to {max_retries} times.' },
      { id: 'c2', text: 'Total fee is {fee} and tax is {tax_pct}.' },
    ],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 10, label: 'Notices', clauseId: 'c1' }],
    params: [
      { name: 'max_retries', label: 'Max retries', type: 'int', value: 2, min: 1, max: 5, step: 1, unit: 'times', clauseId: 'c1' },
      { name: 'fee', label: 'Fee', type: 'int', value: 100, min: 10, max: 200, step: 10, unit: '$', clauseId: 'c2' },
      { name: 'tax_pct', label: 'Tax', type: 'int', value: 15, min: 0, max: 50, step: 1, unit: '%', clauseId: 'c2' },
    ],
    assumptions: [],
    actions: [{ id: 'deliver', label: 'Deliver', clauseId: 'c1', guardExpr: 'n < max_retries && fee > 0 && tax_pct >= 0', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'bounded', name: 'Bounded', kind: 'state', english: 'n <= max_retries', clauseId: 'c1', expr: 'n <= max_retries' }],
  });

  // Exact match (including $100.00 and 15%) passes cleanly.
  const exactSpec = 'The bank can deliver the reversal notice up to 2 times.\nTotal fee is $100.00 and tax is 15%.';
  const okGate = runGate(retryIr, { sourceText: exactSpec });
  assert.equal(okGate.ok, true, JSON.stringify(okGate.diagnostics));
  assert.deepEqual(codes(okGate), []);

  // Astra's probe: "3 times" in prose with max_retries: 2 is rejected as blocking.
  const astraSpec = 'The bank can deliver the reversal notice up to 3 times.\nTotal fee is $100 and tax is 15%.';
  const astraGate = runGate(retryIr, { sourceText: astraSpec });
  assert.equal(astraGate.ok, false);
  assert.ok(astraGate.diagnostics.some((d) => d.code === 'param_value_mismatch' && d.blocking && d.path === 'params.max_retries'));

  // Decimal mismatch ($100.50 vs fee: 100) and percentage mismatch (20% vs tax_pct: 15) are also blocking.
  const decSpec = 'The bank can deliver the reversal notice up to 2 times.\nTotal fee is $100.50 and tax is 20%.';
  const decGate = runGate(retryIr, { sourceText: decSpec });
  assert.equal(decGate.ok, false);
  assert.ok(decGate.diagnostics.some((d) => d.code === 'param_value_mismatch' && d.blocking && d.path === 'params.fee'));
  assert.ok(decGate.diagnostics.some((d) => d.code === 'param_value_mismatch' && d.blocking && d.path === 'params.tax_pct'));
});

test('unused-param gate blocks dead sliders unless referenced in vars[].init, guards, effects, or invariants', () => {
  const ir = example();
  ir.params.push({ id: 'dead_knob', name: 'dead_knob', label: 'Dead knob', type: 'int', value: 50, min: 10, max: 100, step: 10, unit: '$', clauseId: 'c1' });
  const dead = runGate(ir);
  assert.equal(dead.ok, false);
  assert.ok(dead.diagnostics.some((d) => d.code === 'unused_param' && d.blocking && d.path === 'param:dead_knob'));

  // Wiring dead_knob into vars[].init makes it live and passes runGate cleanly.
  ir.vars[0].init = 'dead_knob';
  const live = runGate(ir);
  assert.equal(live.ok, true, JSON.stringify(live.diagnostics));
  assert.ok(!codes(live).includes('unused_param'));
});

test('abstainOnUnaccounted turns silent drops into explicit, honest abstentions', () => {
  const ir = example();
  ir.sourceClauses = ir.sourceClauses.filter((c) => c.id !== 'c5');
  ir.unsupportedClauses = [];
  ir.invariants = ir.invariants.filter((v) => v.clauseId !== 'c4');
  ir.params = ir.params.filter((p) => p.clauseId !== 'c4');
  present(ir.sourceClauses.find((c) => c.id === 'c4')).text = 'The balance must never exceed $50.';
  const { ir: out, added } = abstainOnUnaccounted(ir, { sourceText: FORMALIZE_EXAMPLE.spec });
  assert.deepEqual(added, ['c4', 'c5']);
  assert.equal(out.unsupportedClauses.length, 2);
  assert.match(out.unsupportedClauses[0].reason, /not verified/);
  assert.equal(present(out.sourceClauses.at(-1)).text, 'Cards expire after 12 months without activity.');
  assert.deepEqual(clauseAccounting(out).unaccounted, []);
  assert.equal(ir.unsupportedClauses.length, 0, 'input untouched');
});

test('splitSentences handles lists and inline sentences', () => {
  assert.deepEqual(splitSentences('1. First rule here. Second rule follows!\n- A bullet rule\n\nOk.'), ['First rule here.', 'Second rule follows!', 'A bullet rule']);
});

test('splitSentences leaves out titles and list labels, but never an unpunctuated rule', () => {
  const text = 'Refund policy for online orders\n\nRules for refunds:\n- Refunds never exceed the charge\nEvery refund is logged\n\n## Notes for reviewers\nA refund is applied once.';
  assert.deepEqual(splitSentences(text), ['Refunds never exceed the charge', 'Every refund is logged', 'A refund is applied once.']);
  // Only the first line can be a title, and only when a blank line sets it off.
  assert.deepEqual(splitSentences('Refunds never exceed the charge\nA refund is applied once'), ['Refunds never exceed the charge', 'A refund is applied once']);
  assert.deepEqual(splitSentences('Intro\n\nRefunds never exceed the charge\n\nA refund is applied once'), ['Refunds never exceed the charge', 'A refund is applied once']);
  assert.deepEqual(splitSentences('Refunds never exceed the charge.\n\nA refund is applied once'), ['Refunds never exceed the charge.', 'A refund is applied once']);
});

test('a title above the rules is not reported as a dropped sentence', () => {
  const text = `Gift cards at the till\n\n${FORMALIZE_EXAMPLE.spec}`;
  assert.deepEqual(codes(runGate(example(), { sourceText: text })), []);
});

test('clause coverage catches numeric changes and negation flips on non-parameterized clauses', () => {
  const ir = example();
  // c1 is "A gift card starts with a balance of $50." (no {param} placeholder)
  const changedNum = FORMALIZE_EXAMPLE.spec.replace('$50.', '$500.');
  assert.ok(codes(runGate(ir, { sourceText: changedNum })).includes('dropped_sentence'));

  // Flipping negation polarity on c5 ("Cards expire after 12 months without activity." -> removing "without")
  const flippedNeg = FORMALIZE_EXAMPLE.spec.replace('without activity.', 'with activity.');
  assert.ok(codes(runGate(ir, { sourceText: flippedNeg })).includes('dropped_sentence'));
});

test('multi-sentence sourceClauses with mixed negation polarity cover each sentence', () => {
  const ir = example();
  ir.sourceClauses = [
    ...ir.sourceClauses.slice(0, 3),
    { id: 'c4', text: 'A receipt is issued on every purchase. The balance must never exceed {cap}.' },
    ir.sourceClauses[4],
  ];
  const specWithCombined = FORMALIZE_EXAMPLE.spec.replace(
    'The balance must never exceed $50.',
    'A receipt is issued on every purchase. The balance must never exceed $50.',
  );
  assert.deepEqual(codes(runGate(ir, { sourceText: specWithCombined })), []);
});

test('abstainOnUnaccounted respects LIMITS.clauses and keeps the IR valid', () => {
  const ir = example();
  const manyLines = Array.from({ length: 80 }, (_, i) => `Extra unmodeled policy rule number ${i + 1} applies here.`).join('\n');
  const sourceText = `${FORMALIZE_EXAMPLE.spec}\n${manyLines}`;
  const { ir: out, added, omitted } = abstainOnUnaccounted(ir, { sourceText });
  assert.equal(out.sourceClauses.length, 60);
  assert.equal(runGate(out).ok, true);
  // The 25 sentences that did not fit are reported, not dropped quietly.
  assert.equal(added.length, 55);
  assert.equal(omitted.length, 25);
  assert.equal(omitted[0], 'Extra unmodeled policy rule number 56 applies here.');
  const gate = runGate(out, { sourceText });
  assert.equal(gate.ok, true, 'incomplete, but not invalid');
  assert.equal(gate.clean, false);
  assert.equal(codes(gate).filter((c: string) => c === 'dropped_sentence').length, 25);
  const incomplete = gate.diagnostics.filter((d) => d.code === 'source_incomplete');
  assert.equal(incomplete.length, 1);
  assert.match(incomplete[0].message, /25 sentences .* maximum of 60 clauses/);
  assert.equal(LIMITS.clauses, 60);
  // Below the cap nothing is omitted and no such diagnostic exists.
  const roomy = abstainOnUnaccounted(example(), { sourceText: `${FORMALIZE_EXAMPLE.spec}\nExtra unmodeled policy rule applies here.` });
  assert.deepEqual(roomy.omitted, []);
  assert.ok(!codes(runGate(roomy.ir, { sourceText })).includes('source_incomplete'));
});

// --- source coverage is exact, not a share of common words -------------------------

const refundModel = (clauseText: string, params: object[] = []) => {
  const ir = example();
  ir.sourceClauses.push({ id: 'c6', text: clauseText });
  ir.unsupportedClauses.push({ clauseId: 'c6', text: clauseText, reason: 'Where a refund goes is outside the model.' });
  return normalizeIR({ ...ir, params: [...ir.params, ...params] });
};
const withRule = (rule: string) => `${FORMALIZE_EXAMPLE.spec}\n${rule}`;
const dropped = (ir: ReturnType<typeof normalizeIR>, text: string) => runGate(ir, { sourceText: text }).diagnostics.filter((d) => d.code === 'dropped_sentence');

test('a clause with a substituted noun does not cover the sentence it was made from', () => {
  const ir = refundModel('Refunds must go to the original card.');
  assert.deepEqual(dropped(ir, withRule('Refunds must go to the original card.')), [], 'verbatim is covered');
  // 6 of the 8 words agree, which used to pass as covered.
  const swapped = dropped(ir, withRule('Refunds must go to the original bank account.'));
  assert.equal(swapped.length, 1);
  assert.match(swapped[0].message, /original bank account/);
  assert.deepEqual(uncoveredSentences(ir, withRule('Refunds must go to the original bank account.')), ['Refunds must go to the original bank account.']);
  // The altered sentence is then carried as unsupported, in the author's words.
  const { ir: out, added } = abstainOnUnaccounted(ir, { sourceText: withRule('Refunds must go to the original bank account.') });
  assert.equal(added.length, 1);
  assert.equal(present(out.unsupportedClauses.at(-1)).text, 'Refunds must go to the original bank account.');
  assert.match(present(out.unsupportedClauses.at(-1)).reason, /not carried/);
  assert.deepEqual(dropped(out, withRule('Refunds must go to the original bank account.')), []);

  for (const [clause, sentence] of [
    ['Refunds must go to the original card.', 'Refunds must go to the original card within 5 days.'],   // a dropped qualifier
    ['Refunds must go to the original card.', 'Refunds must not go to the original card.'],              // a dropped negation
    ['Refunds must never go to the original card.', 'Refunds must go to the original card.'],            // an added one
    ['Card refunds go to the original buyer.', 'Buyer refunds go to the original card.'],                // the same words, reordered
    ['Partial refunds are allowed only once.', 'Refunds are allowed.'],                                  // a short rule inside a different one
    ['Refunds must go to the original card or account.', 'Refunds must go to the original card.'],       // words the author never wrote
  ]) {
    assert.equal(dropped(refundModel(clause), withRule(sentence)).length, 1, `${clause} / ${sentence}`);
  }
});

test('coverage tolerates only case, punctuation, articles, labels, line wrapping and verified placeholders', () => {
  for (const [clause, sentence] of [
    ['Refunds must go to the original card.', 'refunds must go to an original card'],
    ['Refunds must go to the original card.', 'Rule 6: Refunds must go to the original card.'],
    ['Refunds must go to the original card.', '- Refunds must go\nto the original card.'],              // hard-wrapped text
    ['Refunds must go to the original card. Managers approve them.', 'Refunds must go to the original card.\nManagers approve them.'],
    ['Refunds must go to the original card.', 'Refunds must go to the original card.\nRefunds must go to the original card.'],
  ]) {
    assert.deepEqual(dropped(refundModel(clause), withRule(sentence)), [], `${clause} / ${sentence}`);
  }
  // One sentence carried by two clauses is covered; lose a part of it and it is not.
  const split = refundModel('Refunds must go to the original card');
  split.sourceClauses.push({ id: 'c7', text: 'whenever the buyer asks.' });
  split.unsupportedClauses.push({ clauseId: 'c7', text: 'whenever the buyer asks.', reason: 'Outside the model.' });
  assert.deepEqual(dropped(split, withRule('Refunds must go to the original card whenever the buyer asks.')), []);
  assert.equal(dropped(split, withRule('Refunds must go to the original card whenever the buyer asks in writing.')).length, 1);

  // A placeholder stands for a number with its sign or declared unit, whatever the value, and for nothing else.
  const days = { name: 'refund_window', type: 'int', value: 30, min: 1, max: 90, unit: 'days', label: 'Refund window', clauseId: 'c6' };
  const windowed = refundModel('Refunds are accepted within {refund_window} of purchase.', [days]);
  for (const ok of ['Refunds are accepted within 30 days of purchase.', 'Refunds are accepted within 45 days of purchase.', 'Refunds are accepted within 1 day of purchase.', 'Refunds are accepted within thirty days of purchase.']) {
    assert.deepEqual(dropped(windowed, withRule(ok)), [], ok);
  }
  for (const bad of ['Refunds are accepted within 30 business days of purchase.', 'Refunds are accepted within a month of purchase.', 'Refunds are accepted within 30 days of delivery.', 'Refunds are accepted within 30 weeks of purchase.']) {
    assert.equal(dropped(windowed, withRule(bad)).length, 1, bad);
  }
  // A {name} that is not a declared parameter is just a word.
  assert.equal(dropped(refundModel('Refunds are accepted within {nobody_declared_this} of purchase.'), withRule('Refunds are accepted within 30 days of purchase.')).length, 1);
  // A switch may ride on a clause as yes / no.
  const flag = { name: 'to_card', type: 'bool', value: true, label: 'To card', clauseId: 'c6' };
  const switched = refundModel('Refunds must go to the original card: {to_card}', [flag]);
  assert.deepEqual(dropped(switched, withRule('Refunds must go to the original card: yes')), []);
  assert.deepEqual(dropped(switched, withRule('Refunds must go to the original card.')), []);
  assert.equal(dropped(switched, withRule('Refunds must go to the original card: maybe')).length, 1);
});

test('runGate emits non-blocking depth_truncated diagnostic when BFS hits depth bound without exhausting states', () => {
  const ir = example();
  ir.depth = 1;
  const g = runGate(ir);
  assert.equal(g.ok, true);
  assert.equal(g.clean, false);
  assert.ok(codes(g).includes('depth_truncated'));
});

test('numeric faithfulness catches separated negatives (- 1), leading decimals (.5), fractions (1/2), unparseables, and parses "one hundred and one"', () => {
  const makeCapIr = (capVal: number) => normalizeIR({
    id: 'cap_num_probe', title: 'Cap numeric probe', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'The counter cap is {cap}.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: Math.max(250, capVal), label: 'N', clauseId: 'c1' }],
    params: [{ name: 'cap', label: 'Cap', type: 'int', value: capVal, min: 0, max: Math.max(250, capVal), step: 1, unit: '', clauseId: 'c1' }],
    assumptions: [],
    actions: [{ id: 'fill', label: 'Fill to cap', clauseId: 'c1', guardExpr: 'n < cap', effects: [{ var: 'n', expr: 'cap' }] }],
    invariants: [{ id: 'bounded', name: 'Bounded', kind: 'state', english: 'n <= cap', clauseId: 'c1', expr: 'n <= cap' }],
  });

  // 1. Codex repro: cap=1 with "- 1" must fail with blocking param_value_mismatch.
  const negGate = runGate(makeCapIr(1), { sourceText: 'The counter cap is - 1.' });
  assert.equal(negGate.ok, false);
  assert.ok(negGate.diagnostics.some((d) => d.code === 'param_value_mismatch' && d.blocking && d.path === 'params.cap'));

  // 2. Codex repro: cap=5 with ".5" must fail with blocking param_value_mismatch.
  const dotGate = runGate(makeCapIr(5), { sourceText: 'The counter cap is .5.' });
  assert.equal(dotGate.ok, false);
  assert.ok(dotGate.diagnostics.some((d) => d.code === 'param_value_mismatch' && d.blocking && d.path === 'params.cap'));

  // 3. Codex repro: cap=1 with "1/2" must fail with blocking param_value_mismatch (never silently split on '/').
  const fracGate = runGate(makeCapIr(1), { sourceText: 'The counter cap is 1/2.' });
  assert.equal(fracGate.ok, false);
  assert.ok(fracGate.diagnostics.some((d) => d.code === 'param_value_mismatch' && d.blocking && d.path === 'params.cap'));

  // 4. Codex repro: cap=101 with "one hundred and one" must pass cleanly!
  const word101 = runGate(makeCapIr(101), { sourceText: 'The counter cap is one hundred and one.' });
  assert.equal(word101.ok, true, JSON.stringify(word101.diagnostics));
  assert.deepEqual(codes(word101), []);

  // Compound "two hundred and fifty" -> 250 passes too.
  const word250 = runGate(makeCapIr(250), { sourceText: 'The counter cap is two hundred and fifty.' });
  assert.equal(word250.ok, true, JSON.stringify(word250.diagnostics));
  assert.deepEqual(codes(word250), []);

  // Unparseable numeric spans (e.g. "1/0", "1abc", "1.2.3") must NEVER silently pass — always emit param_value_mismatch!
  for (const badProse of ['The counter cap is 1/0.', 'The counter cap is 1abc.', 'The counter cap is 1.2.3.']) {
    const g = runGate(makeCapIr(1), { sourceText: badProse });
    assert.equal(g.ok, false, `${badProse} must be rejected`);
    assert.ok(g.diagnostics.some((d) => d.code === 'param_value_mismatch' && d.blocking), `${badProse}: ${JSON.stringify(g.diagnostics)}`);
  }
});

test('Fable repro: normative requirement clause tagged only on var/param/action without an invariant blocks with missing_requirement_invariant', () => {
  // Fable's exact repro: gift-card spec with balance tagged clauseId='c4' ("The balance must never exceed $50") and NO cap invariant.
  const ir = example();
  ir.vars[0].clauseId = 'c4'; // balance tagged with c4
  ir.invariants = ir.invariants.filter((v) => v.clauseId !== 'c4'); // drop the cap invariant
  ir.params = ir.params.filter((p) => p.name !== 'cap');
  present(ir.sourceClauses.find((c) => c.id === 'c4')).text = 'The balance must never exceed $50.';
  const gate = runGate(ir, { sourceText: FORMALIZE_EXAMPLE.spec });
  assert.equal(gate.ok, false, 'omitting an invariant for a normative requirement must be blocking');
  assert.ok(
    gate.diagnostics.some((d) => d.code === 'missing_requirement_invariant' && d.blocking && d.path === 'sourceClauses.c4'),
    JSON.stringify(gate.diagnostics),
  );

  // Declaring c4 in unsupportedClauses satisfies the requirement gate honestly.
  ir.unsupportedClauses.push({ clauseId: 'c4', text: 'The balance must never exceed $50.', reason: 'Explicitly abstained for test.' });
  const abstained = runGate(ir, { sourceText: FORMALIZE_EXAMPLE.spec });
  assert.ok(!abstained.diagnostics.some((d) => d.code === 'missing_requirement_invariant'));

  // Zero false positives across all 28 eval + stress cases!
  for (const c of [...CASES, ...STRESS_CASES]) {
    const g = runGate(c.ir);
    assert.equal(g.ok, true, `${c.id}: ${JSON.stringify(g.diagnostics)}`);
    assert.ok(!g.diagnostics.some((d) => d.code === 'missing_requirement_invariant'), `${c.id}: false positive missing_requirement_invariant`);
  }
});

test('Codex P1-4 repro: catches ordinary safety/limit phrasing while excluding conditional action-precondition guards', () => {
  // Repro 1: "The counter must stay below two." fails with missing_requirement_invariant when no invariant backs it.
  for (const phrase of [
    'The counter must stay below two.',
    'The counter must remain below two.',
    'The counter must stay within two.',
    'The counter must remain at or below two.',
    'The counter must be at most two.',
    'The counter must be at least zero.',
  ]) {
    const ir = normalizeIR({
      id: 'limit_req', title: 'Limit req', depth: 4,
      sourceClauses: [
        { id: 'c1', text: 'A counter starts at 0 and increments by 1.' },
        { id: 'c2', text: phrase },
      ],
      unsupportedClauses: [],
      vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 3, label: 'N', clauseId: 'c1' }],
      params: [], assumptions: [],
      actions: [{ id: 'inc', label: 'Increment', clauseId: 'c2', guardExpr: 'n < 2', effects: [{ var: 'n', expr: 'n + 1' }] }],
      invariants: [{ id: 'other', name: 'Other', kind: 'state', english: 'n >= 0', clauseId: 'c1', expr: 'n >= 0' }],
    });
    const gate = runGate(ir);
    assert.equal(gate.ok, false, `"${phrase}" must require an invariant`);
    assert.ok(
      gate.diagnostics.some((d) => d.code === 'missing_requirement_invariant' && d.blocking && d.path === 'sourceClauses.c2'),
      `"${phrase}": ${JSON.stringify(gate.diagnostics)}`,
    );
  }

  // Repro 2: "To increment, the counter must not already be at two." is an action precondition guard -> passes cleanly!
  for (const guardClause of [
    'To increment, the counter must not already be at two.',
    'Before incrementing, the counter must not exceed one.',
    'When incrementing, the counter must remain below two.',
    'If the counter increments, it must not already be at two.',
    'Only when the counter is below two may it increment.',
  ]) {
    const ir = normalizeIR({
      id: 'guard_precond', title: 'Guard precond', depth: 4,
      sourceClauses: [
        { id: 'c1', text: 'A counter starts at 0 and can increment.' },
        { id: 'c2', text: guardClause },
      ],
      unsupportedClauses: [],
      vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 3, label: 'N', clauseId: 'c1' }],
      params: [], assumptions: [],
      actions: [{ id: 'inc', label: 'Increment', clauseId: 'c2', guardExpr: 'n < 2', effects: [{ var: 'n', expr: 'n + 1' }] }],
      invariants: [{ id: 'bound', name: 'Bound', kind: 'state', english: 'n <= 2', clauseId: 'c1', expr: 'n <= 2' }],
    });
    const gate = runGate(ir);
    assert.equal(gate.ok, true, `"${guardClause}" should pass as an action guard: ${JSON.stringify(gate.diagnostics)}`);
    assert.ok(!gate.diagnostics.some((d) => d.code === 'missing_requirement_invariant'), `"${guardClause}" must not false-flag`);
  }
});

test('Codex P2-8 repro: hasTrailingUnit handles multiword units and does not treat / as a word boundary', () => {
  // Multiword units deduplicate cleanly without doubling.
  assert.equal(hasTrailingUnit('business days', ' business days.'), true);
  assert.equal(hasTrailingUnit('business days', ' business   days to settle'), true);
  assert.equal(
    renderClause({ params: [{ name: 'n', value: 2, unit: 'business days' }] }, 'Refund settles in {n} business days.'),
    'Refund settles in 2 business days.',
  );
  assert.equal(
    renderClause({ params: [{ name: 'n', value: 2, unit: 'business days' }] }, 'Maximum {n}.'),
    'Maximum 2 business days.',
  );

  // `/` is NOT treated as a word boundary (compound rate units stay distinct).
  assert.equal(hasTrailingUnit('days', ' days/year'), false);
  assert.equal(hasTrailingUnit('business days', ' business days/month'), false);
  assert.equal(hasTrailingUnit('days/year', ' days/year.'), true);
  assert.equal(hasTrailingUnit('days', ' days.'), true);
});

test('isNormativeRequirementClause catches conditional prohibitions and everyday bounds without flagging action-precondition guards', () => {
  for (const normative of [
    'When a contractor is removed, no job must read project files.',
    'When a contractor is removed, no job may read project files.',
    'When a contractor is removed, no job can read project files.',
    'If a contractor is removed, jobs must never read project files.',
    'When the period is closed, the total must always match the reported total.',
    'The balance cannot go below $0.',
    'When an account is active, the balance cannot go below $0.',
    'At most 3 retries are allowed.',
    'When locked, at most 3 retries are allowed.',
    'Total disbursed is capped at $400.',
    'If the contract is terminated, total disbursed is capped at $400.',
    'Refunds never exceed the order price.',
    'When a claim is disputed, the payout cannot exceed $500.',
    'No job must read project files.',
    'No job can read project files.',
  ]) {
    assert.equal(isNormativeRequirementClause(normative), true, `should require invariant: "${normative}"`);
  }

  for (const nonNormative of [
    'To increment, the counter must not already be at two.',
    'Before incrementing, the counter must not exceed one.',
    'When incrementing, the counter must remain below two.',
    'If the counter increments, it must not already be at two.',
    'Only when the counter is below two may it increment.',
    'After paying, the customer may request a refund of $90, never more than the order price.',
    'When no worker holds the lease and the epoch is below 2, Worker A or Worker B may acquire the lease.',
    'A customer may submit a $11 partial payment (at most 3 times) if total paid would not exceed $100.',
  ]) {
    assert.equal(isNormativeRequirementClause(nonNormative), false, `should not false-flag: "${nonNormative}"`);
  }

  // End-to-end runGate check: conditional safety obligation without an invariant blocks with missing_requirement_invariant.
  const ir = normalizeIR({
    id: 'cond_norm', title: 'Conditional obligation', depth: 4,
    sourceClauses: [
      { id: 'c1', text: 'A contractor can be removed and jobs can read files.' },
      { id: 'c2', text: 'When a contractor is removed, no job must read project files.' },
    ],
    unsupportedClauses: [],
    vars: [
      { name: 'removed', type: 'bool', init: false, label: 'Removed', clauseId: 'c1' },
      { name: 'read', type: 'bool', init: false, label: 'Read', clauseId: 'c1' },
    ],
    params: [], assumptions: [],
    actions: [
      { id: 'remove', label: 'Remove', clauseId: 'c2', guardExpr: '!removed', effects: [{ var: 'removed', expr: 'true' }] },
      { id: 'job_read', label: 'Read', clauseId: 'c1', guardExpr: '!read', effects: [{ var: 'read', expr: 'true' }] },
    ],
    invariants: [{ id: 'other', name: 'Other', kind: 'state', english: 'removed or !removed', clauseId: 'c1', expr: 'removed || !removed' }],
  });
  const gate = runGate(ir);
  assert.equal(gate.ok, false);
  assert.ok(
    gate.diagnostics.some((d) => d.code === 'missing_requirement_invariant' && d.blocking && d.path === 'sourceClauses.c2'),
    JSON.stringify(gate.diagnostics),
  );
});

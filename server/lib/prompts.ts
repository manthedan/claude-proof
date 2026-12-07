import type { IR, CheckedModel } from '../../shared/types.ts';
import type { Candidate } from './formalize.ts';
// Prompts for the four Claude-backed endpoints. Each endpoint is a single
// turn: one system prompt, one user message, no conversation state.

import { LIMITS, formatValue, sanitizeUnit, renderClause, isInitExpr, evalVarInit } from '../../shared/ir.ts';
import { FUNCTIONS } from '../../shared/expr.ts';

const DSL = `Expression language (the only language allowed in guardExpr, effect expr and invariant expr):
- numbers (12, 0.5), booleans true / false, string literals in single quotes ('paid') used only for enum values and action ids
- identifiers: variable names, parameter names, assumption ids (assumptions are booleans)
- arithmetic + - * / %   ("/" is true division: 7 / 2 is 3.5; use floor(x / y) for whole numbers)
- comparison < <= > >= == !=
- logic && || !   (also "and", "or", "not")
- conditional  cond ? a : b
- functions ${Object.keys(FUNCTIONS).join(', ')}   (if(cond, a, b) is the same as cond ? a : b)
- nothing else: no assignment, no property access, no arrays, no other functions, no comments
- there is no implication operator: write "A implies B" as  !A || B`;

/** A complete worked example. It is validated by the test suite. */
export const FORMALIZE_EXAMPLE = {
  spec: `A gift card starts with a balance of $50.
A purchase of $20 can be made whenever the balance covers it.
A refund puts $20 back on the card.
The balance must never exceed $50.
Cards expire after 12 months without activity.`,
  ir: {
    title: 'Gift card balance',
    domain: 'payments',
    summary: 'Purchases draw down a gift card and refunds top it back up.',
    depth: 8,
    sourceClauses: [
      { id: 'c1', text: 'A gift card starts with a balance of $50.' },
      { id: 'c2', text: 'A purchase of {price} can be made whenever the balance covers it.' },
      { id: 'c3', text: 'A refund puts {price} back on the card.' },
      { id: 'c4', text: 'The balance must never exceed {cap}.' },
      { id: 'c5', text: 'Cards expire after 12 months without activity.' },
    ],
    unsupportedClauses: [
      { clauseId: 'c5', text: 'Cards expire after 12 months without activity.', reason: 'Expiry depends on elapsed calendar time. The model has events but no clock, so this rule is not checked.' },
    ],
    vars: [
      { name: 'balance', type: 'int', init: '50', min: 0, max: 200, values: [], label: 'Card balance ($)', clauseId: 'c1' },
      { name: 'purchases', type: 'int', init: '0', min: 0, max: 3, values: [], label: 'Purchases made', clauseId: 'c2' },
      { name: 'refunds', type: 'int', init: '0', min: 0, max: 3, values: [], label: 'Refunds issued', clauseId: 'c3' },
    ],
    params: [
      { name: 'price', label: 'Purchase amount', type: 'int', value: '20', min: 5, max: 50, step: 5, unit: '$', clauseId: 'c2' },
      { name: 'cap', label: 'Maximum balance', type: 'int', value: '50', min: 20, max: 100, step: 10, unit: '$', clauseId: 'c4' },
    ],
    assumptions: [
      {
        id: 'refund_needs_purchase', clauseId: 'c3', label: 'Refunds need a matching purchase',
        question: 'Can a refund only be issued for a purchase that has not already been refunded?',
        yesLabel: 'A refund is only possible for a purchase that has not been refunded yet.',
        noLabel: 'A refund can be issued at any time, with or without a matching purchase.',
        lean: true,
      },
    ],
    actions: [
      {
        id: 'purchase', label: 'Customer makes a purchase', clauseId: 'c2',
        guardExpr: 'balance >= price && purchases < 3',
        effects: [{ var: 'balance', expr: 'balance - price' }, { var: 'purchases', expr: 'purchases + 1' }],
        description: 'Spends the purchase amount. The model stops after three purchases to stay finite.',
      },
      {
        id: 'refund', label: 'Merchant issues a refund', clauseId: 'c3',
        guardExpr: 'refunds < 3 && (refund_needs_purchase ? refunds < purchases : true)',
        effects: [{ var: 'balance', expr: 'balance + price' }, { var: 'refunds', expr: 'refunds + 1' }],
        description: 'Puts the purchase amount back on the card.',
      },
    ],
    invariants: [
      { id: 'balance_within_cap', name: 'Balance never exceeds the cap', kind: 'state', english: 'The card balance is never more than the maximum balance.', clauseId: 'c4', expr: 'balance <= cap' },
      { id: 'purchase_spends', name: 'A purchase always spends money', kind: 'step', english: 'Every purchase lowers the balance by exactly the purchase amount.', clauseId: 'c2', expr: "action != 'purchase' || next_balance == prev_balance - price" },
    ],
  },
};

export const FORMALIZE_SYSTEM = `You turn a plain-English specification of rules into a small formal model that a model checker will explore exhaustively. Your output is checked by a deterministic validator and then by the model checker itself, so it has to be precise, not just plausible.

# What you produce
A transition system:
- sourceClauses: the spec split into one clause per rule or sentence, ids c1, c2, ... in order. Keep the author's wording verbatim. The one change you make: where you turned a literal value into a parameter, replace that literal (the number together with its currency sign or unit) by the placeholder {param_name}.
- vars: the state. Types int (with inclusive min and max), bool, enum (with values).
- params: the constants the rules mention (amounts, limits, counts, on/off switches), so the author can change them. Types int or bool.
- assumptions: yes/no questions the spec does not answer but the behaviour depends on. Each has an id that you use as a boolean inside guards and effects.
- actions: the events that can happen. Each has a guard (when it may fire) and effects (new values for variables).
- invariants: the properties the spec demands ("must", "never", "always", "at most", "only if").
- unsupportedClauses: clauses you could not model, each with the reason.

# The model checker
It starts from the initial values and fires every enabled action in every order, breadth-first, up to "depth" steps, over every combination of answers to the assumptions. So:
- Keep the state space small: a handful of variables, tight integer ranges, counters that stop after 2-4 repetitions. Use representative amounts from the spec rather than wide ranges.
- If a process could repeat forever, bound it with a counter and say so in the action's description.
- depth must be large enough to reach the interesting behaviour (usually 6-14).
- An action whose effect would push an int outside its min..max simply cannot fire. Do not rely on that to enforce a rule: put the rule in the guard.
- All effects of one action are applied at once, reading the values from before the action. An effect cannot see another effect of the same action.

# Be faithful, not helpful
- Model what the text says, including its mistakes. If the rules as written allow a bad outcome, the model must allow it too: finding that outcome is the point. Never add a guard that the text does not state just to make an invariant hold.
- When the text leaves a genuine policy or mechanism gap — two reasonable engineers reading all clauses together could implement different behaviour, and that difference changes whether an invariant holds — do not pick a reading. Add an assumption and use its id in the guard or effect, e.g. (refund_needs_purchase ? refunds < purchases : true). Set "lean" to the answer the author most probably intends. Every assumption must actually be used in an expression.
- An empty assumptions list ([]) is the right answer when the spec already settles how the rules work. Do not invent assumptions to question something already stated or clarified elsewhere in the spec, to permit absurd behaviour (such as acting on an item or record that was never created or is already closed, or repeating a single-lifecycle event the spec describes in the singular), or merely to make a parameter-disabled action fire. Keep assumptions to the 0–3 genuinely open policy questions, if any.
- Never drop a rule. A clause that cannot be expressed here (wall-clock time, probabilities, human discretion, quality goals, anything about systems outside the model) goes into unsupportedClauses with a specific reason. Do not model it loosely instead.
- Every clause must be referenced by at least one variable, action, invariant, parameter or assumption (through clauseId), or appear in unsupportedClauses. A clause that only sets a starting value is referenced by the variable it initialises.

# Invariants
- kind "state": must hold in every reachable state. Use variables, parameters, assumptions.
- kind "step": must hold for every transition. Use prev_<var> and next_<var> for the values before and after, and "action" (compare it with an action id in quotes) for which action fired.
- kind "terminal": must hold in every state where no action can fire (end states).
- Make them bite: an invariant that mentions only parameters, or whose "if" part can never be true, proves nothing and will be rejected.

# Sanity rules the validator enforces
- Names are identifiers ([A-Za-z_][A-Za-z0-9_]*), unique across variables, parameters and assumptions. Not allowed: names starting with prev_ or next_, and the words true, false, and, or, not, action, ${Object.keys(FUNCTIONS).join(', ')}.
- Expressions may only use names you declared. Guards and invariants must be boolean. An effect must produce the variable's type (an enum effect produces one of its values, in single quotes).
- Every action must be able to fire somewhere in the reachable state space — except an action intentionally disabled by a stated limit or switch parameter at its current value (for example, a cap set below that step or a feature toggle set to false), which becomes reachable if that parameter is changed.
- Limits: at most ${LIMITS.vars} variables, ${LIMITS.params} parameters, ${LIMITS.assumptions} assumptions, ${LIMITS.actions} actions, ${LIMITS.invariants} invariants; depth ${LIMITS.depthMin}-${LIMITS.depthMax}.

${DSL}

# Output format details
Typed values travel as strings: a variable's "init" and a parameter's "value" are "12", "true" or "pending". A variable's "init" may also be an expression referencing declared parameters (e.g. "starting_cash") so every parameter is live. Every declared parameter must be referenced in at least one variable init, action guard, effect, or invariant, and must match the literal number in the source text verbatim. Fields that do not apply still have to be present: use 0 for min/max of non-int variables, [] for values of non-enum variables, 1 for step, "" for an empty unit or clauseId. For int parameters give a sensible min, max and step for a slider. Use unit "$" for money and "%" for percentages; otherwise a short word such as "days".

# Example
Spec:
${FORMALIZE_EXAMPLE.spec}

Formalisation:
${JSON.stringify(FORMALIZE_EXAMPLE.ir)}

In that example the model checker reports the cap invariant as ambiguous: it holds if refunds need a matching purchase, and breaks after a single refund if they do not. That is the kind of finding the author needs. If the spec had already stated that refunds require an unrefunded purchase, no assumption would be needed (assumptions: []) and the model checker would prove the invariant outright.`;

export function formalizeUser(spec: string) {
  return `<spec>\n${spec}\n</spec>\n\nFormalise this spec.`;
}

export function repairUser(spec: string, previousWire: unknown, diagnosticsText: string) {
  return `<spec>\n${spec}\n</spec>\n\n<previous_attempt>\n${JSON.stringify(previousWire)}\n</previous_attempt>\n\n<problems>\n${diagnosticsText}\n</problems>\n\nThe previous attempt was checked by the deterministic validator and the model checker, which reported the problems above. Return a corrected, complete formalisation of the spec. Fix every listed problem and keep everything that was not criticised. Do not fix a problem by deleting the rule it concerns, and do not weaken an invariant to make it pass.`;
}

// ---------------------------------------------------------------------------
// Post-gate system diagram layout
// ---------------------------------------------------------------------------

export const DIAGRAM_SYSTEM = `You produce a compact system diagram for a verified transition-system model.

Group the model's state variables into 2-5 concrete domain entities (actors, accounts, ledgers, resources, or components). Give each entity a unique snake_case id, a recognizable plain-English label, and the names of the state variables it holds (use [] if an entity has no state variables of its own).
Map EVERY declared action id to an edge (action, from, to, label) between entity ids, where "from" and "to" are entity ids (self-loops are allowed when an entity updates its own state) and "label" is a short plain-English verb phrase.
Use only declared variable names and action ids verbatim.`;

export function diagramUser(ir: IR) {
  const vars = ir.vars.map((v) => `- ${v.name}: ${v.label || v.name}`).join('\n') || '(none)';
  const actions = ir.actions.map((a) => `- ${a.id}: ${a.label}${a.description ? ` — ${a.description}` : ''}`).join('\n') || '(none)';
  return [
    `Title: ${ir.title}`,
    ir.summary ? `Summary: ${ir.summary}` : '',
    `Variables:\n${vars}`,
    `Actions:\n${actions}`,
    'Return 2-5 entities and an edge for every action id.',
  ].filter(Boolean).join('\n\n');
}

// ---------------------------------------------------------------------------
// Counterfactual guard-faithfulness audit
// ---------------------------------------------------------------------------

export const GUARD_FAITHFULNESS_SCHEMA = {
  type: 'object',
  properties: {
    judgements: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          candidate_id: { type: 'string' },
          verdict: { type: 'string', enum: ['explicitly_mandated', 'physically_absurd', 'unstated_open'] },
          supporting_quote: { type: 'string' },
          assumption_id: { type: 'string' },
          clause_id: { type: 'string' },
          label: { type: 'string' },
          question: { type: 'string' },
          yes_label: { type: 'string' },
          no_label: { type: 'string' },
          explanation: { type: 'string' },
        },
        required: [
          'candidate_id', 'verdict', 'supporting_quote', 'assumption_id', 'clause_id',
          'label', 'question', 'yes_label', 'no_label', 'explanation',
        ],
        additionalProperties: false,
      },
    },
  },
  required: ['judgements'],
  additionalProperties: false,
};

export const GUARD_FAITHFULNESS_SYSTEM = `You audit whether sensitive guard conditions or atomic multi-effect steps in a formal model were explicitly mandated by the English specification or silently assumed by the formaliser.

A model checker has already identified a small list of sensitive modeling choices of two kinds:
- kind "guard_drop": dropping guard conjunct G from action(s) A causes at least one currently proven invariant V to fail along a concrete witness trace T.
- kind "atomic_fold": splitting multi-effect action A into a 2-step pending/commit pair lets an intervening action B happen in between, causing a currently proven invariant V to fail along a concrete witness trace T.

For each candidate_id decide ONE of three verdicts:
- "explicitly_mandated": the English specification (reading all rules and clarifications together) explicitly states this precondition, dependency, prohibition, or atomicity rule (e.g. "only after ...", "cannot ... while ...", "once ... is closed", "in a single atomic step", or an explicit Clarification settling the point). You MUST copy a verbatim substring (at least 3 words) from <spec> into "supporting_quote". Leave assumption_id, clause_id, label, question, yes_label, no_label as "".
- "physically_absurd": the prose does not explicitly write a separate guard sentence for this check, BUT relaxing the guard or splitting the step would permit logically or physically absurd behaviour that no reasonable engineer would implement (such as acting on a record or item that was never created or is already closed/finished, repeating a single-lifecycle event described in the singular, or interleaving inside a single instantaneous state update). Leave "supporting_quote" and assumption fields as "", and briefly explain why in "explanation".
- "unstated_open": the English specification does NOT explicitly state that action A must check/wait for G (or that A's phases must happen atomically without B intervening), AND relaxing G / allowing B to interleave is NOT absurd — two reasonable engineers reading all clauses together could implement different behaviour, and that difference flips invariant V.

Calibration (crucial — avoid false alarms):
- Distinguish a stated REQUIREMENT/PROPERTY ("X must never happen", "no finalization may occur while...") from an IMPLEMENTATION RULE/MECHANISM ("action A only runs when G holds", "finalization cannot run while..."): a requirement states what is being checked, not an unstated guard or atomicity guarantee that prevents it.
- Treat single-event atomic state updates explicitly described as one transition — such as closing a ticket and recording its outcome, or updating a record's fields in a single step in a settled spec — as "physically_absurd" (or "explicitly_mandated" when stated verbatim), NOT "unstated_open". Reserve "unstated_open" for genuine multi-actor or cross-step race ambiguities where two reasonable engineers reading the spec together could disagree on interleaving or gating.
- Do NOT fabricate or paraphrase "supporting_quote": if you choose "explicitly_mandated", "supporting_quote" must appear verbatim in <spec> (checked deterministically). If no verbatim mechanism rule exists and the relaxed behaviour is absurd, choose "physically_absurd". If no verbatim mechanism rule exists and the relaxed/interleaved behaviour is a plausible reading, choose "unstated_open".
- When judging "unstated_open", provide a short snake_case "assumption_id" (valid identifier, not colliding with <existing_names>), the relevant "clause_id" from <clauses>, a short "label", a plain-English yes/no "question", "yes_label" (meaning the guard IS enforced / step IS atomic), and "no_label" (meaning the guard is NOT enforced / intervening event MAY happen in between). Keep "explanation" to one or two sentences.

Return one judgement per candidate_id, using each candidate_id unchanged.`;

export function guardFaithfulnessUser(spec: string, ir: IR, candidates: Candidate[]) {
  const clauses = ir.sourceClauses.map((c) => `- ${c.id}: ${renderClause(ir, c.text)}`).join('\n');
  const vars = ir.vars.map((v) => {
    const type = v.type === 'int' ? `int ${v.min}..${v.max}` : v.type === 'bool' ? 'bool' : `enum(${v.values.join('|')})`;
    return `- ${v.name} (${type}, init=${v.init}): ${v.label || v.name}`;
  }).join('\n');
  const existing = [
    ...ir.vars.map((v) => v.name),
    ...ir.params.map((p) => p.name),
    ...ir.assumptions.map((a) => a.id),
  ].join(', ');
  const items = candidates.map((c) => {
    const invs = c.flippedInvariants.map((f) => `${f.id} ("${f.name}"${f.clauseId ? `, ${f.clauseId}` : ''}) via [${f.witnessTrace.join(' -> ')}]`).join('; ');
    if (c.kind === 'atomic_fold') {
      return [
        `candidate_id: ${c.candidateId}`,
        '  kind: atomic_fold',
        `  action: ${c.actionId} ("${c.actionLabel}"${c.actionClauseId ? `, ${c.actionClauseId}` : ''})`,
        `  full_guard: ${c.guardExpr}`,
        `  phase1_vars: ${c.phase1Vars?.length ? c.phase1Vars.join(', ') : '(trigger condition met)'}`,
        `  phase2_vars: ${c.phase2Vars?.join(', ') || '(effects)'}`,
        `  intervening_actions: ${c.interveningActions.join(', ')}`,
        `  effect_of_splitting: splitting into pending + commit lets [${c.interveningActions.join(', ')}] happen in between and breaks proven invariant(s): ${invs}`,
      ].join('\n');
    }
    return [
      `candidate_id: ${c.candidateId}`,
      `  kind: guard_drop${c.multiSite ? ' (multi-site across: ' + c.actionIds.join(', ') + ')' : ''}`,
      `  action: ${c.actionId} ("${c.actionLabel}"${c.actionClauseId ? `, ${c.actionClauseId}` : ''})`,
      `  full_guard: ${c.guardExpr}`,
      `  dropped_conjunct: ${c.droppedConjunct}`,
      `  effect_of_dropping: breaks proven invariant(s): ${invs}`,
    ].join('\n');
  }).join('\n\n');
  return [
    `<spec>\n${spec}\n</spec>`,
    `<clauses>\n${clauses}\n</clauses>`,
    `<variables>\n${vars}\n</variables>`,
    `<existing_names>${existing}</existing_names>`,
    `<sensitive_items>\n${items}\n</sensitive_items>`,
    'For each candidate_id, judge whether it is "explicitly_mandated" (with a verbatim supporting_quote from <spec>), "physically_absurd", or "unstated_open".',
  ].join('\n\n');
}

// ---------------------------------------------------------------------------
// Back-translation (fresh context: sees the formulas, never the source text)
// ---------------------------------------------------------------------------

export const BACKTRANSLATE_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: { ref: { type: 'string' }, english: { type: 'string' } },
        required: ['ref', 'english'],
        additionalProperties: false,
      },
    },
  },
  required: ['items'],
  additionalProperties: false,
};

export const BACKTRANSLATE_SYSTEM = `You translate formal rules into plain English so that a non-programmer can check them against what they meant.

You are given the variables, constants and yes/no assumptions of a small state machine, then a list of formal items: actions (a guard and effects) and invariants (a condition). For each item write one or two plain sentences saying exactly what the formula says.

- Translate literally. Do not guess the intent, do not soften, do not add conditions that are not in the formula, do not leave conditions out.
- Use the constants' values in the sentence (say "$20", not "price"). Where an assumption appears, spell out both cases ("if X is assumed ... otherwise ...").
- If a formula says something odd or surprising, say that odd thing plainly. Surfacing it is the point.
- In step invariants prev_x is the value before the step, next_x the value after, and action is the event that happened.
- Return one entry per item, using the item's ref unchanged.

${DSL}`;

function resolvedInitOf(ir: IR, v: IR['vars'][number]) {
  if (!isInitExpr(v)) return v.init;
  const pVals: Record<string, number | boolean> = Object.create(null);
  for (const p of ir.params) pVals[p.name] = p.value;
  const ev = evalVarInit(v, pVals);
  return ev.ok ? ev.value : v.init;
}

function describeVars(ir: IR) {
  return ir.vars.map((v) => {
    const type = v.type === 'int' ? `whole number ${v.min}..${v.max}` : v.type === 'bool' ? 'true/false' : `one of ${v.values.map((x) => `'${x}'`).join(', ')}`;
    const init = isInitExpr(v) ? `${v.init} (= ${resolvedInitOf(ir, v)})` : typeof v.init === 'string' ? `'${v.init}'` : v.init;
    return `- ${v.name}: ${type}, starts at ${init}`;
  }).join('\n');
}

/** Formal content only: no clause text, no English labels written by the formaliser. */
export function backtranslateUser(ir: IR) {
  const params = ir.params.map((p) => `- ${p.name} = ${formatValue(p.value, sanitizeUnit(p.unit))}`).join('\n') || '(none)';
  const assumptions = ir.assumptions.map((a) => `- ${a.id}: ${a.defaultState === 'unknown' ? 'not decided (could be true or false)' : a.defaultState === 'yes' ? 'true' : 'false'}`).join('\n') || '(none)';
  const actions = ir.actions.map((a) => `ref: action:${a.id}\n  can happen when: ${a.guardExpr}\n  then: ${a.effects.map((e) => `${e.var} becomes ${e.expr}`).join('; ') || '(nothing changes)'}`).join('\n');
  const invariants = ir.invariants.map((v) => `ref: invariant:${v.id}\n  ${v.kind === 'state' ? 'must be true in every state' : v.kind === 'step' ? 'must be true for every step' : 'must be true whenever nothing more can happen'}: ${v.expr}`).join('\n');
  return `Variables:\n${describeVars(ir)}\n\nConstants:\n${params}\n\nAssumptions:\n${assumptions}\n\nActions:\n${actions}\n\nInvariants:\n${invariants}`;
}

export const ROUNDTRIP_DIFF_SCHEMA = {
  type: 'object',
  properties: {
    discrepancies: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          kind: { type: 'string', enum: ['wrong_rule', 'missing_condition', 'hardcoded_ambiguity', 'wrong_invariant'] },
          detail: { type: 'string' },
          clause_id: { type: 'string' },
        },
        required: ['ref', 'kind', 'detail', 'clause_id'],
        additionalProperties: false,
      },
    },
  },
  required: ['discrepancies'],
  additionalProperties: false,
};

export const ROUNDTRIP_DIFF_SYSTEM = `You compare an original plain-English specification against a blind literal back-translation of its formal model.

Flag ONLY concrete, high-confidence semantic discrepancies:
- "wrong_rule": an action guard or effect contradicts the spec (e.g. inverted condition, wrong operator or comparison direction, wrong arithmetic sign, or wrong state update).
- "missing_condition": an explicit rule condition, trigger, or effect from the spec was dropped from the model (and not listed as unsupported).
- "hardcoded_ambiguity": the model hard-codes a policy choice that the original prose explicitly leaves open or unspecified, instead of modelling it as an open assumption.
- "wrong_invariant": a stated requirement is negated, weakened, or checks the wrong condition.

Do NOT flag stylistic paraphrasing, wording differences, harmless variable or action naming, finite repetition counters added solely to keep exploration bounded, or clauses explicitly marked unsupported.

Return {"discrepancies": []} when the back-translation is semantically faithful. Otherwise cite each item's ref (e.g. "action:x" or "invariant:y") and matching clause_id (or "" if none).`;

export function roundTripDiffUser(
  spec: string,
  backtranslation: { ref: string; english: string }[],
  unsupportedClauses: { clauseId: string; text: string; reason: string }[] = [],
) {
  const rendered = backtranslation.map((item) => `- [${item.ref}] ${item.english}`).join('\n');
  const unsupported = unsupportedClauses.length
    ? unsupportedClauses.map((u) => `- [${u.clauseId || 'unsupported'}] ${u.text}${u.reason ? ` — ${u.reason}` : ''}`).join('\n')
    : '(none)';
  return `<spec>\n${spec}\n</spec>\n\n<unsupported_clauses>\n${unsupported}\n</unsupported_clauses>\n\n<backtranslation>\n${rendered}\n</backtranslation>\n\nReport only concrete semantic discrepancies between <spec> and <backtranslation>. Do not flag clauses already listed in <unsupported_clauses>.`;
}

// ---------------------------------------------------------------------------
// Plain-Claude baseline
// ---------------------------------------------------------------------------

export const NAIVE_REVIEW_SYSTEM = `You are a Staff engineer reviewing a specification before the team implements it.

Read the rules and the stated requirements. Tell the author whether the rules, exactly as written, can lead to a state that violates any requirement. If they can, give the shortest concrete sequence of events that does it, with the numbers. If something is ambiguous in a way that changes the answer, say what the ambiguity is and how each reading plays out. If you believe the spec is sound, say so plainly.

Be direct and specific. Under 250 words. Plain text, no headings. Do not rewrite the spec.`;

export const NAIVE_VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    requirements: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          verdict: { type: 'string', enum: ['holds', 'violated', 'depends'] },
          events: { type: 'array', items: { type: 'string' } },
          depends_on: { type: 'string' },
          explanation: { type: 'string' },
        },
        required: ['id', 'verdict', 'events', 'depends_on', 'explanation'],
        additionalProperties: false,
      },
    },
    unverifiable_rules: { type: 'array', items: { type: 'string' } },
  },
  required: ['requirements', 'unverifiable_rules'],
  additionalProperties: false,
};

export const NAIVE_VERDICT_SYSTEM = `You are a Staff engineer reviewing a specification before the team implements it. You answer from careful reading alone.

Read all rules and clarifications together and trace concrete sequences of the listed events from the initial state (tracking exact values and preconditions at each step) before deciding each requirement.

For each requirement decide:
- "violated": the rules as written allow a sequence of events that breaks it. Give that sequence in "events", shortest first, using only the event ids listed in the spec, in order from the start.
- "holds": no sequence of the listed events can break it. Leave "events" empty.
- "depends": the answer depends on a genuine policy or mechanism gap the spec leaves open — two reasonable engineers reading all clauses together could implement different behaviour, and that difference changes whether the requirement holds. Name that gap in "depends_on" and give in "events" a sequence that breaks the requirement under one reading.

Calibration on "depends" vs "holds"/"violated":
- Do not invent speculative ambiguities to question something already stated or clarified elsewhere in the spec, to allow absurd behaviour (such as acting on an item or record that was never created or is already closed, or repeating a single-lifecycle event described in the singular), or because a listed event is disabled by a stated limit or switch rule (if a rule's cap or switch forbids an event, that event cannot happen).
- Conversely, when the text genuinely leaves open how two stated rules interact (so one reasonable reading makes the requirement hold and another breaks it), use "depends" rather than silently picking one reading.

Leave "depends_on" empty unless the verdict is "depends". Keep "explanation" to one or two sentences.

In "unverifiable_rules" quote verbatim the exact sentence(s) from the specification (or clause ids when numbered) for rules that cannot be checked by reasoning about sequences of the listed events at all (for example rules about wall-clock deadlines, discretion or quality). List none if every rule can be.

Return one entry per requirement, with the requirement's id unchanged.`;

/** The spec as plain English: what a reviewer would be handed. No formulas.
 *  Separates mechanism rules from pure requirement/guarantee clauses so a
 *  reviewer never mistakes a property being verified for an already-implemented guard. */
export function specAsEnglish(ir: IR, { withEvents = false } = {}) {
  const lines = [`${ir.title}`, '', 'Rules:'];
  const clauseIds = new Set(ir.sourceClauses.map((c) => c.id));
  const mechanismClauses = new Set<string>();
  for (const g of [ir.vars, ir.params, ir.actions, ir.assumptions]) {
    for (const item of g ?? []) if (item.clauseId) mechanismClauses.add(item.clauseId);
  }
  const invariantClauses = new Set((ir.invariants ?? []).map((v) => v.clauseId).filter(Boolean));
  const unsupportedSet = new Set((ir.unsupportedClauses ?? []).map((u) => u.clauseId).filter(Boolean));
  const isPureRequirementClause = (cid: string) => invariantClauses.has(cid) && !mechanismClauses.has(cid) && !unsupportedSet.has(cid);

  for (const c of ir.sourceClauses) {
    if (isPureRequirementClause(c.id)) continue;
    lines.push(`${c.id}. ${renderClause(ir, c.text)}`);
    for (const a of ir.assumptions) {
      if (a.clauseId === c.id && a.defaultState !== 'unknown') lines.push(`    Clarification: ${a.defaultState === 'yes' ? a.yesLabel : a.noLabel}`);
    }
  }
  const orphanResolved = ir.assumptions.filter((a) => a.defaultState !== 'unknown' && (!clauseIds.has(a.clauseId) || isPureRequirementClause(a.clauseId)));
  if (orphanResolved.length) {
    lines.push('', 'Further clarifications:');
    for (const a of orphanResolved) lines.push(`- ${a.defaultState === 'yes' ? a.yesLabel : a.noLabel}`);
  }
  if (Number.isInteger(ir.depth)) {
    lines.push('', `Scope: consider sequences of up to ${ir.depth} events starting from the initial state.`);
  }
  lines.push('', 'Requirements:', '(Properties to verify — do not assume these are already enforced by unlisted guards.)');
  for (const v of ir.invariants) {
    const clause = v.clauseId ? ir.sourceClauses.find((c) => c.id === v.clauseId) : null;
    const extra = clause && isPureRequirementClause(clause.id) ? ` [${clause.id}: ${renderClause(ir, clause.text)}]` : '';
    lines.push(`${v.id}: ${v.english}${extra}`);
  }
  if (withEvents) {
    if (ir.vars?.length) {
      lines.push('', 'Initial state:');
      for (const v of ir.vars) lines.push(`- ${v.label || v.name}: ${formatValue(resolvedInitOf(ir, v), v.unit)}`);
    }
    lines.push('', 'Events that can happen (id: meaning):');
    for (const a of ir.actions) lines.push(`${a.id}: ${a.label}${a.description ? `. ${a.description}` : ''}`);
  }
  return lines.join('\n');
}

export type FairRequirement = string | { id: string; text?: string };

/**
 * Apples-to-apples Plain Claude verdict prompt for live eval: hands Plain Claude
 * the exact same raw English prose (`spec`) that Claude Proof receives, plus ONLY
 * the requirement IDs (optionally paired with their verbatim clause text already
 * present in `spec`) and bare event IDs needed for structured JSON scoring
 * (no Initial state variable dump, no oracle Scope depth hint, no action descriptions).
 */
export function fairVerdictPrompt(spec: string, requirements: FairRequirement[], eventIds: string[]) {
  const reqLines = requirements.map((r) => {
    if (typeof r === 'string') return `- ${r}`;
    const text = r.text?.trim();
    return text ? `- ${r.id}: ${text}` : `- ${r.id}`;
  });
  return [
    spec.trim(),
    '',
    'Requirement IDs to evaluate (return one entry per ID):',
    ...reqLines,
    '',
    'Event IDs for counterexample sequences (use only these IDs in "events"):',
    ...eventIds.map((id) => `- ${id}`),
    '',
    'For "unverifiable_rules", quote any out-of-scope rule sentence verbatim from the specification above (leave [] if every rule can be checked).',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Repair proposals
// ---------------------------------------------------------------------------

export const PROPOSE_FIX_SCHEMA = {
  type: 'object',
  properties: {
    proposals: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          english: { type: 'string' },
          edits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['guard', 'effect', 'param', 'assumption'] },
                target: { type: 'string' },
                var: { type: 'string' },
                expr: { type: 'string' },
                value: { type: 'string' },
                english: { type: 'string' },
              },
              required: ['kind', 'target', 'var', 'expr', 'value', 'english'],
              additionalProperties: false,
            },
          },
        },
        required: ['label', 'english', 'edits'],
        additionalProperties: false,
      },
    },
  },
  required: ['proposals'],
  additionalProperties: false,
};

export const PROPOSE_FIX_SYSTEM = `You repair a specification that a model checker found to be broken. You are given the rules in English, their formal model, and for each failing invariant the shortest sequence of events that violates it.

Propose up to three alternative repairs. Each repair is a small set of edits to the RULES so that every invariant holds. A model checker will test each proposal; proposals that do not make every invariant hold are discarded, so think the counterexamples through.

Allowed edits:
- kind "guard": replace the guard of an action. target = action id, expr = the new guard.
- kind "effect": replace (or add) the effect of an action on one variable. target = action id, var = variable name, expr = the new expression.
- kind "param": change a parameter. target = parameter name, value = the new value ("12", "true").
- kind "assumption": answer an open question. target = assumption id, value = "yes" or "no".
Fill fields that do not apply with "". In each edit's "english" write the change as a sentence the spec's author could paste into the spec.

Rules for a good repair:
- Change the rules, never the invariants.
- Change as little as possible, and do not disable an action outright (a guard of false is not a repair).
- Prefer a minimal, idiomatic repair that addresses the root cause of the counterexample rather than masking symptoms or weakening guarantees.
- "label" is a short name for the repair; "english" explains it in one or two sentences.

${DSL}`;

export function proposeFixUser(ir: IR, result: Pick<CheckedModel, 'invariants'>) {
  const lines = [specAsEnglish(ir), '', 'Formal model', '', 'Variables:', describeVars(ir), '', 'Parameters:'];
  for (const p of ir.params) lines.push(`- ${p.name} = ${p.value}${p.type === 'int' ? ` (allowed ${p.min}..${p.max})` : ''}: ${p.label}`);
  lines.push('', 'Assumptions:');
  for (const a of ir.assumptions) lines.push(`- ${a.id} = ${a.defaultState}: ${a.question}`);
  lines.push('', 'Actions:');
  for (const a of ir.actions) {
    lines.push(`- ${a.id} (${a.label})`, `    guard: ${a.guardExpr}`);
    for (const e of a.effects) lines.push(`    effect: ${e.var} := ${e.expr}`);
  }
  lines.push('', 'Invariants and verdicts:');
  for (const v of result.invariants) {
    lines.push(`- ${v.id} [${v.kind}] ${v.status.toUpperCase()}: ${v.expr}`);
    if (v.counterexample) {
      const cx = v.counterexample;
      const world = Object.entries(cx.assign).map(([k, val]) => `${k}=${val ? 'yes' : 'no'}`).join(', ');
      lines.push(`    violated by: ${cx.steps.slice(1).map((s) => s.actionId).join(' > ') || '(the initial state)'}${world ? `   [with ${world}]` : ''}`);
      lines.push(`    final state: ${JSON.stringify(cx.steps.at(-1)?.state)}`);
    }
  }
  return lines.join('\n');
}

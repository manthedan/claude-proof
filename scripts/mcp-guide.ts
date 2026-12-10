import { LIMITS, MAX_ID_LEN, MAX_BRANCH_ASSUMPTIONS, DIAGRAM_MAX_ENTITIES, DIAGRAM_MAX_EDGES } from '../shared/ir.ts';

export const IR_AUTHORING_GUIDE = `# Claude Proof IR Authoring Guide

Author transition-system IR JSON directly and validate/verify it locally with \`gate_spec\`, \`verify_ir\`, \`propose_fix\`, \`diff_specs\`, \`must_reach\`, and \`generate_handoff\` (no \`ANTHROPIC_API_KEY\` required).

1. Author IR from the user's English rules.
2. Run gate_spec and repair blocking diagnostics.
3. Run run_faithfulness_probes. Compare candidates against the prose and turn genuine unstated assumptions into A-vs-B questions.
4. Run verify_ir, then open_workbench so the user can settle those questions.
5. Before suppressing a question for an unsettled assumption that verify_ir marks non-hinging on safety invariants, check observable outcome divergence with diff_specs across the yes/no worlds (passing observableVars for payouts, eligibility, or statuses): two readings can both satisfy a safety ceiling while producing different observable outcomes for the same scenario. Suppress a question only when the spec text explicitly settles it or diff_specs confirms behavioral equivalence.

Save the specId returned by gate_spec. Pass it in place of ir on subsequent calls. Overrides leave the source handle intact and return a new handle for the configured model. HTTP clients should echo the Mcp-Session-Id from initialize. Each session retains its 64 most recently used handles. If a handle expires or the server restarts, resend the IR.

To compare configurations in one call, pass verify_ir a specId and up to 12 scenarios, each with a label and optional params and assumptions. Each scenario inherits the top-level settings. scenarioResults includes the shortest observed failing trace for each violated invariant.

For smaller replies, set compact: true on gate_spec, run_faithfulness_probes, verify_ir, and must_reach. Gate, reachability, and verification traces give the initial state and per-action changes. Probe findings summarize the affected IDs and witness actions. Repeated scenario traces reference the first occurrence.
Remote HTTP compute has a 12s deadline per tool call and an 8s faithfulness probe budget. Plan for up to 80,000 states per world, depth <= 40, 12 scenarios per call, and 8 batch messages.
For generate_handoff, language: 'python' (default) emits pytest and Hypothesis tests. Choose language: 'typescript' for a Node 24 contract runnable with node --test test_model.test.ts.

## Top-Level Fields

- \`title\` (required string), \`id\` (slug), \`domain\`, \`summary\`, \`depth\` (BFS bound \`1..40\`, default \`10\`).
- \`sourceClauses\`: \`[{ id, text }]\` — verbatim English clauses; literal values may use \`{param}\` placeholders. Every clause must be referenced by a \`clauseId\` or listed in \`unsupportedClauses\`.
- \`unsupportedClauses\`: \`[{ clauseId, text, reason }]\` — unmodeled rules with explicit reasons (never silently drop clauses).
- \`vars\`: \`[{ name, type, init, min?, max?, values?, label?, unit?, clauseId? }]\` — \`type\` is \`"int"\` (requires integer \`min\`/\`max\`; \`init\` may be an int or parameter expression), \`"bool"\`, or \`"enum"\` (requires \`values: string[]\`).
- \`params\`: \`[{ name, type, value, min?, max?, step?, label?, unit?, clauseId? }]\` — tunable \`"int"\` or \`"bool"\` constants; every declared param must be referenced in the model.
- \`assumptions\`: \`[{ id, question, clauseId?, label?, yesLabel?, noLabel?, defaultState?, lean? }]\` — boolean switches (\`"unknown" | "yes" | "no"\`, default \`"unknown"\`); up to 6 open assumptions are branched exhaustively.
- \`actions\`: \`[{ id, guardExpr, effects: [{ var, expr }], label?, clauseId?, description? }]\` — \`guardExpr\` must be boolean; \`effects\` evaluate simultaneously against pre-state and must stay within integer \`[min, max]\` without clipping.
- \`invariants\`: \`[{ id, kind, expr, name?, english?, clauseId? }]\` — \`kind\` is \`"state" | "step" | "terminal"\`.

## Semantics and limits

All effects in one action read the pre-action state simultaneously. For example, with alive initially true:
    alive = false
    live = alive ? live - 1 : live
The second effect reads the original alive and decrements live.

Use bare variable, parameter and assumption identifiers. Params select one numeric or boolean configuration per run and can be overridden. Assumptions represent underspecified policy forks. Each of k referenced open assumptions branches yes/no, producing 2^k worlds up to the branching cap.

Array caps: vars <= ${LIMITS.vars}, actions <= ${LIMITS.actions}, params <= ${LIMITS.params}, assumptions <= ${LIMITS.assumptions}, invariants <= ${LIMITS.invariants}, sourceClauses <= ${LIMITS.clauses}, effects per action <= ${LIMITS.effects}, enum values <= ${LIMITS.enumValues}. Diagram caps are ${DIAGRAM_MAX_ENTITIES} entities and ${DIAGRAM_MAX_EDGES} edges. The solver branches on at most ${MAX_BRANCH_ASSUMPTIONS} open assumptions. Identifiers matching the IR identifier grammar allow up to ${MAX_ID_LEN} characters. Integer variable max - min must be <= ${LIMITS.intSpan}.

Prefer threshold events (deadline_passes) over N single-day tick loops for fixed waiting windows.
Choose a depth that covers the longest relevant scenario, usually 10–18 actions. In guards, effects, and invariants use each assumption id directly as a boolean identifier. In prose, {param} includes its unit, so omit the unit word immediately after it.
Optional diagram: { entities: [{ id, label, vars }], edges: [{ actionId, from, to, label, kind }] }. Edge endpoints reference entity IDs.

## Expression Syntax (Exact Rational)

- **Arithmetic:** \`+\`, \`-\`, \`*\`, \`/\`, \`%\`, unary \`-\` (exact rational arithmetic; division/modulo by zero is an error; integer var effects must evaluate to exact integers within \`[min, max]\`).
- **Comparisons:** \`==\`, \`!=\`, \`<\`, \`<=\`, \`>\`, \`>=\` (\`=\` is forbidden; enum literals use single quotes, e.g. \`status == 'open'\`).
- **Logic:** \`&&\` / \`and\`, \`||\` / \`or\`, \`!\` / \`not\`.
- **Conditionals & built-ins:** \`c ? a : b\`, \`if(c, a, b)\`, \`min(a, b, ...)\`, \`max(a, b, ...)\`, \`abs(x)\`, \`floor(x)\`, \`ceil(x)\`.
- **Reserved names** (cannot name vars/params/assumptions): \`true\`, \`false\`, \`and\`, \`or\`, \`not\`, \`min\`, \`max\`, \`abs\`, \`floor\`, \`ceil\`, \`if\`, \`action\`.

## Invariant Conventions

- \`state\`: holds on the initial state and every reachable state. Uses current var names, params, and assumptions. Keep integer bounds wider than the safety threshold so the invariant is not domain-trapped.
- \`step\`: holds on every executed transition. Uses \`prev_<var>\` (pre-state), \`next_<var>\` (post-state), \`action\` (fired action id string, e.g. \`action == 'withdraw'\`), params, and assumptions. Requires at least one reachable transition (non-vacuous).
- \`terminal\`: holds in genuine terminal states (reachable states where no action guard is enabled). Uses current var names, params, and assumptions. Requires at least one reachable terminal state (non-vacuous).

## Worked Example (Passes \`gate_spec\` + \`verify_ir\`)

\`\`\`json
{
  "id": "wallet_withdrawal",
  "title": "Bounded Wallet Withdrawal",
  "domain": "finance",
  "summary": "An open wallet allows withdrawals of the daily cap while funds permit and can be closed at any time.",
  "depth": 6,
  "sourceClauses": [
    { "id": "c1", "text": "The wallet starts open with a balance of {initial_balance} and a withdrawal cap of {daily_cap}." },
    { "id": "c2", "text": "While open with balance at least {daily_cap}, the owner may withdraw {daily_cap}, or close the wallet." },
    { "id": "c3", "text": "Balance must never go negative, every withdrawal strictly reduces balance, and at rest the wallet is closed." },
    { "id": "c4", "text": "Audit logs are retained for 7 years." }
  ],
  "unsupportedClauses": [
    { "clauseId": "c4", "text": "Audit logs are retained for 7 years.", "reason": "Long-term log retention is outside the discrete transition model." }
  ],
  "vars": [
    { "name": "status", "label": "Status", "type": "enum", "values": ["open", "closed"], "init": "open", "clauseId": "c1" },
    { "name": "balance", "label": "Balance", "type": "int", "init": "initial_balance", "min": -100, "max": 100, "unit": "$", "clauseId": "c1" }
  ],
  "params": [
    { "name": "initial_balance", "label": "Initial balance", "type": "int", "value": 60, "min": 20, "max": 100, "step": 20, "unit": "$", "clauseId": "c1" },
    { "name": "daily_cap", "label": "Daily cap", "type": "int", "value": 40, "min": 10, "max": 60, "step": 10, "unit": "$", "clauseId": "c1" }
  ],
  "assumptions": [],
  "actions": [
    {
      "id": "withdraw",
      "label": "Withdraw daily cap",
      "clauseId": "c2",
      "guardExpr": "status == 'open' && balance >= daily_cap",
      "effects": [{ "var": "balance", "expr": "balance - daily_cap" }]
    },
    {
      "id": "close",
      "label": "Close wallet",
      "clauseId": "c2",
      "guardExpr": "status == 'open'",
      "effects": [{ "var": "status", "expr": "'closed'" }]
    }
  ],
  "invariants": [
    { "id": "non_negative", "name": "Balance stays non-negative", "kind": "state", "english": "Balance is never negative.", "clauseId": "c3", "expr": "balance >= 0" },
    { "id": "withdraw_reduces", "name": "Withdrawal reduces balance", "kind": "step", "english": "Every withdrawal strictly reduces balance.", "clauseId": "c3", "expr": "action != 'withdraw' || next_balance < prev_balance" },
    { "id": "closed_at_rest", "name": "Closed at rest", "kind": "terminal", "english": "When no actions remain, the wallet is closed.", "clauseId": "c3", "expr": "status == 'closed' && balance <= initial_balance" }
  ]
}
\`\`\`
`;

export const s = (description?: string, extra: Record<string, unknown> = {}) => ({ type: 'string', ...(description ? { description } : {}), ...extra });
export const en = (values: string[]) => s(undefined, { enum: values });
export const n = (description?: string) => ({ type: 'integer', ...(description ? { description } : {}) });
export const b = (description?: string) => ({ type: 'boolean', ...(description ? { description } : {}) });
export const arr = (items: Record<string, unknown>, maxItems?: number) => ({ type: 'array', items, ...(maxItems === undefined ? {} : { maxItems }) });
export const obj = (properties: Record<string, unknown>, required?: string[], description?: string) => ({
  type: 'object', ...(description ? { description } : {}), properties, ...(required ? { required } : {}),
});

export const IR_INPUT_SCHEMA = obj({
  id: s(), title: s('Specification title.'), domain: s(), summary: s(), depth: n('BFS depth bound (1..40, default 10).'),
  diagram: obj({
    entities: arr(obj({ id: s(), label: s(), vars: arr(s()) }), DIAGRAM_MAX_ENTITIES),
    edges: arr(obj({ actionId: s(), from: s(), to: s(), label: s(), kind: en(['flow', 'retry']) }), DIAGRAM_MAX_EDGES),
  }),
  sourceClauses: arr(obj({ id: s(), text: s() }, ['id', 'text']), LIMITS.clauses),
  unsupportedClauses: arr(obj({ clauseId: s(), text: s(), reason: s() }, ['clauseId', 'text', 'reason'])),
  vars: arr(obj({
    name: s(), label: s(), type: en(['int', 'bool', 'enum']), init: { description: 'Initial value (int, bool, or enum string).' },
    min: n(), max: n(), values: arr(s(), LIMITS.enumValues), unit: s(), clauseId: s(),
  }, ['name', 'type', 'init']), LIMITS.vars),
  params: arr(obj({
    name: s(), label: s(), type: en(['int', 'bool']), value: { description: 'Integer or boolean.' },
    min: n(), max: n(), step: n(), unit: s(), clauseId: s(),
  }, ['name', 'type', 'value']), LIMITS.params),
  assumptions: arr(obj({
    id: s(), clauseId: s(), label: s(), question: s(), yesLabel: s(), noLabel: s(), defaultState: en(['unknown', 'yes', 'no']), lean: b(),
  }, ['id', 'question']), LIMITS.assumptions),
  actions: arr(obj({
    id: s(), label: s(), clauseId: s(), description: s(), guardExpr: s(), effects: arr(obj({ var: s(), expr: s() }, ['var', 'expr']), LIMITS.effects),
  }, ['id', 'guardExpr', 'effects']), LIMITS.actions),
  invariants: arr(obj({
    id: s(), name: s(), kind: en(['state', 'step', 'terminal']), english: s(), clauseId: s(), expr: s(),
  }, ['id', 'kind', 'expr']), LIMITS.invariants),
}, ['title', 'vars', 'actions', 'invariants'], 'Claude Proof transition-system IR JSON.');

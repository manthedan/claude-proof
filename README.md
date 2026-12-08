# Claude Proof

Spell-check for rules. Write a specification in plain English; Claude Proof compiles it to a bounded transition system, model-checks it in your browser, shows you the shortest sequence of events that breaks a rule, asks the one question that would settle an ambiguity, and exports a hardened contract (spec, Z3 model, property-based tests) for Claude Code to implement against.

```
plain English ──Claude──▶ transition-system IR ──gate──▶ model checker ──▶ verdicts + counterexamples
                              ▲            │                                   │
                              └── repair ──┘ (exact diagnostics, ≤ 2 passes)   ▼
                                                  SPEC.md · model_z3.py · test_model.py · sut_adapter.py
```

## Quick start

```bash
npm install
npm start            # http://127.0.0.1:3000
```

Use Node 24. The only runtime dependency is `@anthropic-ai/sdk`; Node executes erasable TypeScript directly. The browser loads ES modules emitted by TypeScript. `npm start`, `npm run dev`, `npm test`, and `npm run verify:ui` build the browser assets before they run. After editing the UI or shared engine during a dev session, run `npm run build` and refresh the page.

Everything deterministic works without an API key: the five presets, the model checker, the time-travel scrubber, parameter and assumption edits, custom invariants, local fix search, loading an IR as JSON, the handoff export, and the Claude Code MCP server. With no key the app shows a banner saying which features are off. It never substitutes canned output for a model reply.

To turn on the live features, give the **server** a key:

```bash
cp .env.example .env     # then set ANTHROPIC_API_KEY
npm start
```

The key is read from the server's environment only. The browser has no field for it and never receives it.

| Variable | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | unset | Enables formalising your own spec, back-translation, the plain-Claude comparison and Claude-proposed fixes |
| `CLAUDE_MODEL` | `claude-opus-5-5` | Model for every live feature |
| `CLAUDE_EFFORT` | `medium` | Reasoning effort, or `none` to omit the parameter |
| `CLAUDE_TIMEOUT_MS` | `150000` | Deadline for one model call |
| `DEMO_ACCESS_TOKEN` | unset | Optional magic-link gate (`/?demo=<token>` sets an `HttpOnly` cookie; unauthorized callers see local-only mode and receive `403` on live Claude routes) |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS` | `20` / `60000` | Per-client-IP sliding window on the Claude-backed endpoints |
| `CLAUDE_PROOF_WRITABLE_SPECS` | unset | Set to `1` only on a private, single-user server to let `POST /api/specs` store specs in `data/specs/`. Unset (the default, and on Vercel) the server stores nothing and specs you write stay in your browser |
| `SPECS_RATE_LIMIT_MAX` / `SPECS_RATE_LIMIT_WINDOW_MS` | `10` / `60000` | Per-client-IP window on spec saves, when they are enabled |
| `TRUST_PROXY` | unset | Set to `1` behind a reverse proxy you control, so `X-Forwarded-For` is believed (automatic on Vercel) |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Local server address |

## What you can do in the app

- **Pick a spec** (payments and refunds, IAM delegation, benefits cliffs, period-close accounting, contract cure periods) or compose your own.
- **Read the verdicts** on the right: each guarantee is PROVEN, BROKEN, AMBIGUOUS, BOUNDED, INCOMPLETE, or ERROR, with states explored and solver time.
- **Scrub the counterexample** in the centre: step 0 to N through the state graph, with the variables that changed at each step. Or walk the system by hand, one allowed action at a time.
- **Answer the one sharp question** when a verdict hinges on something the spec leaves open. The card shows the shortest concrete scenario in which "yes" and "no" give opposite verdicts. Your answer is locked into the spec as a visible clarification and everything is re-checked.
- **Turn the knobs.** Numbers and switches inside the clauses are live parameters.
- **Add an invariant** in the expression language; it is validated as you type.
- **Propose a fix.** A local search, or Claude, proposes edits. Only edits under which the model checker proves every invariant are ever offered.
- **Compare with plain Claude.** A real single-turn review of the same rules, side by side with the checker's result.
- **Hand off to Claude Code.** `SPEC.md`, a runnable Z3 model (bounded BMC + sound `k`-induction via `--symbolic` / `--inductive`), a full-file-hashed Hypothesis `RuleBasedStateMachine` (`test_model.py`, whose line-1 `# CONTRACT_SHA256` header and `SPEC_MD_SHA256` binding are tamper-evident when the caller or CI pins `expectedDigest` externally via `verify_contract_digest` — without an external pin, checking the embedded header verifies self-consistency only), and an editable `sut_adapter.py` to plug in your real implementation.

## Claude Code MCP integration

Claude Proof ships a zero-dependency stdio JSON-RPC 2.0 MCP server (`npm run mcp`, configured in root `.mcp.json`) exposing eleven tools, including `get_ir_guide`, `run_faithfulness_probes`, `open_workbench`, `verify_ir` (with optional `useZ3: true` reconciling JS BFS + Z3 `k`-induction), `gate_spec`, `propose_fix`, `formalize_spec`, `generate_handoff`, `verify_contract_digest`, `diff_specs` (product-IR semantic diff over guards, observable state, and invariants), and `must_reach` (existential reachability via `!(expr)` duality). Call `get_ir_guide` before authoring IR. Send the model to `gate_spec` once and reuse its `specId` for verification, probes, and handoff. Pass up to 12 labeled `scenarios` to `verify_ir` to compare parameter and assumption settings. Root `.mcp.json` wires it automatically for Claude Code:

```json
{
  "mcpServers": {
    "claude-proof": { "command": "node", "args": ["scripts/mcp-server.ts"] }
  }
}
```

## How it works

### One IR for everything

Presets and specs compiled live from English are the same data structure (`shared/ir.ts`) and go through the same solver, the same canvas and the same code generator. Nothing is special-cased per preset.

| Field | Meaning |
|---|---|
| `sourceClauses` | The rules in English, with `{param}` placeholders |
| `unsupportedClauses` | Rules the model cannot express, each with a reason. They are shown as "not verified", never dropped |
| `vars` | State: `int` (bounded), `bool` or `enum`, with initial values |
| `params` | Editable constants referenced by clauses and expressions |
| `assumptions` | Open yes/no questions, each `yes`, `no` or `unknown` |
| `actions` | Guard expression plus effects (`var := expr`) |
| `invariants` | `state` (every reachable state), `step` (every transition, via `prev_x` / `next_x`) or `terminal` (states where nothing more can happen) |
| `suggestedFixes` | Optional hints for the fix search |

### Exact rational expression language, without `eval`

Guards, effects and invariants are written in a small language: `+ - * / %`, comparisons, `&& || !` (also `and or not`), `? :`, and the functions `min max abs floor ceil if`. `shared/expr.ts` tokenises, parses to an AST, type-checks, and evaluates with exact BigInt rational arithmetic (matching Python `fractions.Fraction` in `test_model.py` and `RealVal` in `model_z3.py` bit-for-bit). There is no `eval`, no `Function` constructor, no property access and no way to reach anything but the declared variables.

### Model checker

The solver in `shared/solver-core.ts`, exported through `shared/solver.ts`, uses bounded explicit-state breadth-first search (80,000 states per reading), so counterexamples are shortest. Each open assumption doubles the readings; with *k* open assumptions it checks 2^k of them (*k* ≤ 6, with a visible warning beyond that). An invariant is:

- **proven** when it holds in every reading, each explored exhaustively without runtime evaluation errors or integer range clipping,
- **broken** when it fails in every reading (and no open assumptions were truncated),
- **ambiguous** when the readings disagree, with the assumptions it hinges on named,
- **bounded** when no violation exists within the explored depth or when an integer effect hit a declared `[min, max]` range bound (never silently upgraded to `proven`),
- **incomplete** or **error** when the state or open-assumption cap cut the search short or an expression failed at run time.

### Composable IR algebra

`shared/algebra.ts` builds three pure verification primitives directly on top of the existing IR and solver (no schema changes):

- **`reconcile(results)`** — multi-backend verdict reconciliation lattice combining JS BFS, Z3 BMC, Z3 `k`-induction, and Python/Hypothesis results: a concrete counterexample contradicting a proof surfaces `disagreement` (never silently resolved), `bounded` + `inductive proven` upgrades cleanly to `proven`, and `bounded`/`sampled` runs never upgrade to `proven`.
- **`mustReach(ir, expr, options?)`** — existential reachability via `!(expr)` safety duality, returning `reachable` (with a replayed, error-free witness), `unreachable` (exhaustive closure), or `inconclusive`.
- **`diffIR(a, b, options?)`** — product-IR semantic diff (also exposed as MCP `diff_specs`) that checks guard agreement, observable state agreement, and invariant equivalence across two revisions, synthesizing a minimal divergence witness or proving equivalence.

### The gate and the repair loop

Nothing a model writes reaches the canvas unchecked. `shared/gate.ts` runs schema and identifier validation, parses and type-checks every expression, model-checks for vacuity, and accounts for every sentence of the source text. If anything is off, the exact diagnostics go back to Claude through the explicit validator-guided repair loop state machine (`server/lib/formalize-machine.ts` / `server/lib/formalize.ts`) for up to two repair passes, followed by abstention, faithfulness probing, and spec-teeth checks. Any excluded or omitted rules are carried into `SPEC.md` and qualify the status line honestly.

### Server

`server/server.ts` serves the compiled site in `dist/` and mounts the handlers in `api/`. Each handler is a plain `(req, res)` function, so the same files run as Vercel functions.

| Endpoint | Purpose |
|---|---|
| `GET /api/status` | Whether live features are on, and which model. Never the key (and reports `live: false` without valid demo access when `DEMO_ACCESS_TOKEN` is set) |
| `POST /api/formalize` | English → IR through the gate and repair loop |
| `POST /api/backtranslate` | Each formal rule read back in English, to check faithfulness |
| `POST /api/naive-check` | One single-turn review by plain Claude; no checker, nothing scripted |
| `POST /api/propose-fix` | Claude's proposed edits, filtered by the model checker under a bounded state budget |
| `GET /api/specs` | The catalog: the built-in fixtures merged by id with any records in `data/specs/`, and whether the server accepts saves |
| `POST /api/specs` | Off by default (`403 specs_read_only`). With `CLAUDE_PROOF_WRITABLE_SPECS=1`: rate-limited, re-checked through the gate under a bounded state budget, and create-if-absent (`409 spec_exists`) |

## Tests and evals

```bash
npm run check         # 6-stage loop: typecheck + lint + build + test + eval:local -- --strict + verify:ui
npm test              # unit, HTTP, FSM, MCP, Z3, and Hypothesis tests (node --test)
npm run eval:local    # deterministic eval (28 cases), skip-tolerant by default; add -- --strict for zero skips
npm run eval:live     # plain Claude vs Claude Proof; needs ANTHROPIC_API_KEY (add -- --stress for all 28 cases)
```

The eval suite contains **28 cases**: `16` paired/ambiguous/out-of-scope cases in `evals/cases.ts` (5 broken/fixed twin pairs, 5 ambiguous cases across all 5 domains, 1 out-of-scope policy) plus `12` hard out-of-distribution stress cases in `evals/stress-cases.ts` (deep 3-actor lease interleavings, grace-period mis-fix, multi-ambiguity orderbook, distractor ambiguity, compounding integer floor-rounding trap, AI agent approval TOCTOU broken/mis-fix/fixed, unbounded `k = 2` inductive deployment gate, 2-safety fairness hyperproperty, and bounded-liveness crisis-escalation SLA).

On the committed 28-case live run (`evals/results.md`, `claude-opus-5-5`, apples-to-apples raw English prose for both arms, domain-neutral prompts, and closed-loop blind back-translation):
- **Overall case verdict accuracy:** `25/28 (89%)` for Claude Proof vs `22/28 (79%)` for plain Claude. In the deterministic local suite (`npm run eval:local -- --strict`), the reference `deployment-gate-k-inductive` model verifies the Z3 `k = 2` unbounded upgrade (`JS bounded → Z3 k = 2 proven` via `reconcile()`); in the live run (`evals/results.md`), Claude formalized a finite-horizon model that proved directly without needing a Z3 upgrade.
- **Twin verdict accuracy (10 cases / 5 pairs):** `10/10 (100%)` cases (`5/5` pairs) for both Claude Proof and plain Claude.
- **Ambiguity catch rate & false alarms:** `3/6 (50%)` ambiguous cases caught by Claude Proof vs `1/6 (17%)` by plain Claude, with `0/22 (0%)` false ambiguity alarms on decided cases vs `1/22` for plain Claude.
- **False-green rate (unsafe specs called proven):** `1/18 (6%)` for both Claude Proof and plain Claude (both missed `contract-ambiguous`).
- **Per-requirement verdict accuracy:** `68/80 (85%)` for both Claude Proof and plain Claude.
- **Gate compilation, abstention, and repair:** `28/28 (100%)` first-try gate compilation for Claude Proof (`118` formalization calls across 28 specs including round-trip and audit steps; `158` total model calls across all arms when adding `28` plain Claude reviews and `12` repair proposals); `31/31 (100%)` out-of-scope abstention (`18/18` deduplicated) for both systems; `12/12 (100%)` repair pass rate for both (`pass@1` vs verifier-filtered `pass@3`).
- **Counterexamples (reported on separate denominators):** plain Claude achieved `15/27 (56%)` reference-model counterexample validity (failing trace replay on broken specs like `benefits-broken` and `contract-broken` as well as ambiguous cases); Claude Proof achieved `24/24 (100%)` mechanical self-replay and `21/24 (88%)` verdict-gated self-replay on compiled IRs.
- **Downstream Claude Code implementation eval (`evals/implement-results.md`, `npm run eval:implement`, `n = 6` settled specs):** Plain `claude-opus-5-5` implementing Python `SystemUnderTest` 1-shot from English + interface contract passed `3/6 (50%)` against locked `test_model.py` + Hypothesis conformance; iterating against the locked contract loop repaired `2` real bugs on Turn 2 (`benefits-fixed`, `lease-fixed`) to reach **`5/6 (83%)`** (+33pp) and blocked the remaining bug (`accounting-fixed`) from shipping silently, with `0/6` tampered contracts and `0/6` AST cheat attempts. Caveats: small sample (`n = 6`), contracts were generated from reference IRs rather than end-to-end auto-formalized prose, and Arm 2 gets up to 2 extra verifier-feedback turns without a separate non-verifier retry control.
- **Uncurated third-party specs (`evals/real-world-results.md`, 5 verbatim public specs from IETF RFC 6749 & RFC 9110, AWS IAM docs, Stripe Refunds docs, and 7 CFR § 273.9(a) SNAP):** `5/5` passed the deterministic gate, Z3 parity (3 with `k = 1..3` induction), and Hypothesis `pytest` (`31/31` tests). AWS IAM surfaced one hinging same-account RBP-vs-permissions-boundary ambiguity (`rb_bypasses_boundary`) plus one non-hinging SCP/RCP org-limits assumption (`org_limits_apply_with_rbp`, flagged by `non_hinging_assumption`) and Stripe reproduced the bank-debit double-credit race, while SNAP and If-Match exposed five concrete compiler/audit bugs (`status == 'pending'` setup-guard over-relaxation, `checkSpecTeeth` budget tracking, round-trip ordering, `isHardened` caveats, and domain-trapped/guard-echo diagnostics) that were fixed deterministically in `2d63e1c`.
Read `evals/results.md` as a single-run smoke test of those tradeoffs rather than a benchmark.

To run every Z3 and Hypothesis cross-check locally with zero skips:

```bash
python3 -m venv .venv && .venv/bin/pip install z3-solver hypothesis pytest
```

## Hosting & Deployment

For the full feature set — including live SSE formalization streaming (`POST /api/formalize`) and non-blocking async Z3 cross-checks / unbounded `k`-induction upgrades (`POST /api/verify-z3`) — deploy on any persistent Node 24 container host (Fly.io, Railway, Render, or Docker) with `.venv` Python + `z3-solver` installed. Set `ANTHROPIC_API_KEY` (and optionally `DEMO_ACCESS_TOKEN` for magic-link gating, `CLAUDE_MODEL` to override the default model, and `TRUST_PROXY=1` behind a reverse proxy). `vercel.json` and `api/` remain included for Node-only hosting (where browser BFS runs locally and `POST /api/verify-z3` gracefully reports `z3_unavailable`).

## Security notes

- The API key lives in the server's environment. There is no client-side key entry and no endpoint that returns it.
- Setting `DEMO_ACCESS_TOKEN` gates live Claude calls behind a timing-safe `?demo=<token>` magic link that issues an `HttpOnly; SameSite=Lax` cookie (`Secure` over HTTPS), strips `?demo=` from the URL on boot, and keeps unauthenticated visitors in `$0.00` local-solver mode. `public/index.html` sets `noindex, nofollow`.
- Model output and user input are data. Expressions go through the safe exact-rational parser; the UI builds DOM nodes with `textContent` and never parses HTML strings.
- Content Security Policy is `default-src 'self'` with no inline scripts or styles and no third-party origins.
- Static file serving resolves paths inside `dist/` only, with an extension whitelist.

## Scope & Scaling Path

- **Bounded finite-state IR:** Claude Proof targets discrete-step business rules, protocols, and state machines with bounded integers, booleans, and enums so BFS finishes in milliseconds in the browser and produces shortest counterexamples. Continuous time, probabilities, cryptographic assumptions, and human judgement calls are explicitly abstained rather than approximated silently.
- **Honest horizon & range discipline:** When state caps, depth limits, >6 open assumptions, or tight integer `[min, max]` ranges clip exploration, the engine refuses to emit `proven` and downgrades cleanly to `bounded` or `incomplete`.
- **Scaling path:** Models already export to symbolic Z3 (`model_z3.py`) with both bounded model checking and sound **unbounded `k`-induction** (`k = 1..3`, reconciling bounded JS BFS with unbounded Z3 proofs via `reconcile()`), plus composable IR transforms (`mustReach()`, `diffIR()`) over the same declarative IR and full-bundle contract lock. Relational/quantified properties (unbounded collections, `∀` actors, temporal liveness) intentionally sit at the prototype boundary for future Quint/TLA+/Lean backends.

## Layout

```
shared/     expr.ts  ir.ts  solver*.ts  probes.ts  algebra.ts  gate.ts  codegen*.ts  fsm.ts  types.ts  presets/
server/     server.ts  lib/{claude,formalize,formalize-machine,prompts,http,ratelimit,faithfulness,roundtrip,fixes,spec-store}.ts
api/        status.ts  specs.ts  formalize.ts  backtranslate.ts  naive-check.ts  propose-fix.ts
public/     index.html  favicon.svg  styles.css  src/{app,state,machines,api,dom,upload,words,view-*,overlays}.ts
evals/      cases.ts  stress-cases.ts  local.ts  live.ts  run.ts
scripts/    build.ts  lint.ts  verify-ui.ts  mcp-server.ts  z3-runner.ts  python-env.ts  curated-prompts.ts  generate-showcase-specs.ts
test/       node --test suites (expr, ir, solver, algebra, gate, codegen, parity-fuzz, presets, api, claude, formalize, ratelimit, spec-store, state, state-machines, ui, lint, evals, mcp)
```

Independent product-concept prototype created for an Anthropic interview — not an official Anthropic product.

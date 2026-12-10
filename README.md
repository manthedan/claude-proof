<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/readme-banner-dark.png">
  <img src="docs/brand/readme-banner-light.png" alt="Claude Proof: spell-check for rules. The Payments example breaks in three steps." width="100%">
</picture>

# Claude Proof

Spell-check for rules. Write a specification in plain English — or point Claude at a stateful protocol in your codebase — and Claude Proof compiles it to a bounded transition system, exhaustively model-checks it, surfaces the shortest sequence of events that breaks a guarantee, asks the single sharp question that settles an ambiguity, cross-checks with **Z3**, and exports a locked contract (`SPEC.md`, `model_z3.py`, plus Python (`test_model.py`, `sut_adapter.py`) or zero-dependency TypeScript (`test_model.test.ts`, `sut_adapter.ts`)) for **Claude Code** to implement against.

```
plain English / code ──Claude──▶ transition-system IR ──gate──▶ BFS + Z3 ──▶ verdicts & shortest traces
   (via /mcp or API)                 ▲            │                                 │
                                     └── repair ──┘                                 ▼
                                                SPEC.md · model_z3.py
                                                Python: test_model.py · sut_adapter.py
                                                Zero-dependency TypeScript: test_model.test.ts · sut_adapter.ts
```

---

## Try it live (zero setup, zero API key)

> **Architecture note:** Host-driven Claude over `/mcp` + `/proof` is the primary authoring surface (zero server API spend — and empirically outperformed our earlier fixed server pipeline in [`evals/mcp-host-driven-results.md`](evals/mcp-host-driven-results.md)).
> The hosted browser app serves as the zero-setup Interactive Workbench and MCP App UI; the optional server-key `/api/formalize` pipeline remains intact for reproducible batch evals (`npm run eval:live`) and self-hosted document review.

Two ways to try the deployed prototype right now — neither requires installing anything or providing an API key:

### 1. Interactive Browser Workbench (~30 seconds)

Open **[https://claude-proof.onrender.com](https://claude-proof.onrender.com)**.

The explicit-state model checker runs in milliseconds inside your browser, backed by live **Z3** cross-checking on the server:

1. Click **Medicaid *ex parte* renewal (`42 CFR § 435.916`)** or **FDA Ibrance dosing (§ 2.2)** under **Real-world** in the sidebar to inspect concrete 4-step counterexamples and open ambiguities synthesized from concise statutory excerpts (with zero planted assumption switches or failure hints).
2. Flip an open assumption on a *"These rules don't say"* card, scrub a parameter inline, step through the shortest counterexample in **Diagram**, or trigger an independent **Z3** verification.
3. Open **Hand off** to inspect the synchronized `SPEC.md`, runnable Z3 `k`-induction script, full-file-hashed Hypothesis `test_model.py`, and editable `sut_adapter.py`.

### 2. Live Claude Interactive Connector / MCP App (~60 seconds — try it on *your own* repo or spec)

<img src="docs/brand/in-claude.png" alt="The Claude Proof workbench open beside a Claude conversation" width="100%">

*Illustration: the workbench pane is a real capture of the Payments check in its MCP App layout; the conversation beside it is written to match what that check finds.*

Connect **[https://claude-proof.onrender.com/mcp](https://claude-proof.onrender.com/mcp)** directly to **Claude.ai** or **Claude Desktop**.

Because your own Claude session acts as the formalizer while the hosted server handles deterministic gating, faithfulness probing, BFS + Z3 verification, and renders the interactive workbench inline via MCP Apps (`ui://claude-proof/workbench`), **zero server-side Anthropic API key is needed**:

From the Claude Code CLI (add `-s user` for all repos):

```bash
claude mcp add --transport http claude-proof https://claude-proof.onrender.com/mcp
```

To register directly as a Claude.ai / Claude Desktop Interactive Connector from the CLI:

```bash
claude mcp add --web claude-proof https://claude-proof.onrender.com/mcp
```

1. In **Claude.ai** or **Claude Desktop**, open **Settings → Connectors → Add custom connector**.
2. Enter `https://claude-proof.onrender.com/mcp` with **No sign-in** and save.
3. Ask Claude to check any stateful policy, RFC, or file in your repo — for example:
   > *"Use Claude Proof (call `get_ir_guide` first) to model the core state machine in `<file or spec>`, check it with `gate_spec` and `run_faithfulness_probes`, verify the key safety and liveness properties with `verify_ir` (`useZ3: true`, `compact: true` for scenarios), verify findings against the implementation using tests from `generate_handoff` (`typescript` or `python`), and open the result with `open_workbench`."*
4. Click **`Expand ↗`** inside the embedded widget for the full side-by-side workbench.

*(If the server's tool catalog is updated after you connect, click **Refresh tools list** on the connector in Settings.)*

---

## Bundled checks (Real-world & Examples)

Every bundled check in `data/specs/` was compiled live by Claude (`claude-opus-5-5`) with zero hand-edited IR and gated in CI via `runGate()`. The four **Real-world** checks were compiled from concise statutory/documentation excerpts that state the target safety rule (with zero planted assumption switches; see `evals/bendep-results.md` and `evals/real-world-results.md` for exact inputs and caveats).

| Sidebar group | Spec (`id`) | What it checks |
|---|---|---|
| **Real-world** | **Medicaid *ex parte* renewal** (`medicaid-ex-parte`) | `42 CFR § 435.916` excerpt — synthesizes the household-vs.-individual renewal ambiguity and a 4-step trace terminating a data-confirmed child |
| **Real-world** | **FDA Ibrance dosing** (`fda-ibrance`) | Ibrance USPI § 2.2 excerpt — synthesizes the CYP3A-washout × Grade 4 toxicity ceiling re-escalation collision in 4 steps |
| **Real-world** | **AWS IAM Policy Evaluation** (`aws-iam`) | Verbatim AWS IAM excerpt — same-account RBP vs. permissions-boundary ambiguity (`rb_bypasses_boundary`), SCP/RCP evaluation, and recorded audit caveats |
| **Real-world** | **EPA Drinking-Water Retesting** (`epa-water-retest`) | `40 CFR § 141.858` excerpt — Revised Total Coliform Rule repeat-sampling and assessment triggers |
| **Examples** | **Payments & Refunds** (`payments`) | Partial refunds, disputes, and settlement invariants with live numeric knobs |
| **Examples** | **IAM Delegation** (`iam`) | Scoped role delegation and revocation rules (includes an honest unresolved audit caveat in `Audit` and `SPEC.md`) |
| **Examples** | **Benefits Cliffs** (`benefits`) | Tiered eligibility thresholds and cliff edge cases |

*(Two additional worked examples — `accounting` and `contract` — remain bundled in `data/specs/` and deep-linkable by ID.)*

---

## MCP server & Interactive Connector (11 tools)

Claude Proof exposes the same 11-tool JSON-RPC 2.0 MCP server over both **Streamable HTTP (`POST /mcp`, with embedded MCP App `ui://claude-proof/workbench`)** and **local stdio (`npm run mcp`, pre-wired in `.mcp.json` for Claude Code)**:

| Tool | Purpose |
|---|---|
| `get_ir_guide` | Read the complete IR authoring guide (syntax, simultaneous effects, `params` vs. `assumptions`, limits) |
| `gate_spec` | Run structural, coverage, parameter-faithfulness, unused-param, and vacuity gates; returns a reusable session `specId` |
| `run_faithfulness_probes` | Probe guard sensitivity, atomic folds, and invariant mutation resistance |
| `verify_ir` | Model-check an IR (or `specId`), compare up to 12 labeled `scenarios` (`compact: true` for diff-only, deduplicated traces), and set `useZ3: true` for Z3 `k`-induction reconciliation |
| `must_reach` | Check existential reachability of a boolean predicate via `!(expr)` safety duality |
| `diff_specs` | Semantically diff two IR revisions over guards, observable state, and invariants via product-IR model checking |
| `propose_fix` | Deterministically search for the smallest verified rule edit that proves all invariants |
| `open_workbench` | Render a check interactively in the embedded MCP App workbench |
| `generate_handoff` | Export `SPEC.md`, `model_z3.py`, a locked test and editable adapter for Python (`test_model.py` / `sut_adapter.py`) or zero-dependency Node 24 TypeScript (`test_model.test.ts` / `sut_adapter.ts`) using `language: "python" \| "typescript"`, and SHA-256 `contractDigest` |
| `verify_contract_digest` | Cross-check `SPEC.md` and the locked Python (`test_model.py`) or Node 24 TypeScript (`test_model.test.ts`) test against `CONTRACT_SHA256` and an externally pinned `expectedDigest` |
| `formalize_spec` | Compile English via the server's API key (when configured), or check caller-authored IR locally |

**Recommended agent workflow:** call `get_ir_guide` once → pass the IR to `gate_spec` → reuse the returned opaque `specId` across `run_faithfulness_probes`, `verify_ir` (with `useZ3: true` and counterfactual `scenarios`), `must_reach`, `open_workbench`, and `generate_handoff`.

For local **Claude Code** over stdio, root `.mcp.json` wires it automatically, and `.claude/skills/proof/SKILL.md` provides the `/proof` Claude Code skill:

```json
{
  "mcpServers": {
    "claude-proof": { "command": "node", "args": ["scripts/mcp-server.ts"] }
  }
}
```

---

## How it works

### One IR for everything

Bundled specs, live-compiled prose, and agent-authored MCP models share one declarative transition-system IR (`shared/ir.ts`) and run through the exact same gate, solver, UI canvas, and code generator.

| Field | Meaning |
|---|---|
| `sourceClauses` | Rules in plain English, with `{param}` placeholders |
| `unsupportedClauses` | Rules the model cannot express, each with a reason — always surfaced as *Not checked*, never dropped |
| `vars` | Bounded `int`, `bool`, or `enum` state variables with initial values |
| `params` | Editable constants referenced by clauses and expressions |
| `assumptions` | Open yes/no questions (`yes`, `no`, or `unknown`) |
| `actions` | Guard expression plus simultaneous effects (`var := expr`) |
| `invariants` | `state` (every reachable state), `step` (`prev_x` / `next_x`), or `terminal` (quiescent states) |
| `suggestedFixes` | Optional hints for bounded fix search |

### Exact rational expression language (no `eval`)

Guards, effects, and invariants use a small typed language (`+ - * / %`, comparisons, `&& || !` / `and or not`, `? :`, and `min max abs floor ceil if`). `shared/expr.ts` tokenizes, parses to an AST, type-checks, and evaluates with **exact BigInt rational arithmetic** — matching Python `fractions.Fraction` in `test_model.py` and Z3 `RealVal`/`ToInt` in `model_z3.py` bit-for-bit (verified by a 24-model differential parity fuzzer). There is no `eval`, no `Function` constructor, and no property access outside declared variables.

### Explicit BFS solver + independent Z3 `k`-induction

`shared/solver-core.ts` (exported via `shared/solver.ts`) runs bounded explicit-state BFS (80,000 states per reading) so counterexamples are always shortest. Each open assumption doubles the explored readings (*k* ≤ 6, with a visible warning beyond that). Every invariant receives an honest verdict:

- **`proven`** — holds in every reading, explored exhaustively with zero runtime errors and zero integer range clipping (or upgraded via sound Z3 `k`-induction),
- **`broken`** — fails in at least one reading and holds soundly in none (any remaining readings were clipped, erroring, or incomplete, with no truncated open assumptions; see `shared/solver-core.ts:317`),
- **`ambiguous`** — at least one reading passes soundly and at least one reading fails, naming the hinging assumptions and shortest distinguishing trace,
- **`bounded`** — no violation found within depth or integer `[min, max]` bounds (never silently upgraded to `proven`),
- **`incomplete` / `error`** — state/assumption cap reached or runtime expression error.

> **What `proven` does (and does not) mean:** `proven` certifies that a guarantee holds across every reachable state of the *formal model* — not that the model captures every nuance of the prose or production code. Claude Proof is designed as an authoring-time falsification and ambiguity-surfacing tool: pair `proven` with **Audit** (clause coverage, abstentions, and back-translation) and executable code testing before treating a result as sign-off.

### Composable IR algebra

`shared/algebra.ts` layers three pure primitives over the IR without schema changes:

- **`reconcile(results)`** — multi-backend reconciliation lattice combining JS BFS, Z3 BMC, Z3 `k`-induction, and Python/Hypothesis: contradictions surface `disagreement` (never silently resolved), `bounded` + `inductive proven` upgrades to `proven`, and `bounded`/`sampled` runs never upgrade to `proven`.
- **`mustReach(ir, expr)`** — existential reachability via `!(expr)` safety duality (`reachable` with replayed witness, `unreachable`, or `inconclusive`).
- **`diffIR(a, b)`** — product-IR semantic diff across two revisions over guards, observable state, and invariants.

### Gate & validator-guided repair loop

Nothing a model writes reaches the canvas unchecked. `shared/gate.ts` checks schema, identifiers, expression typing, vacuity, parameter faithfulness, and verbatim source coverage. On server-backed formalization, exact diagnostics loop back through an explicit state machine (`server/lib/formalize-machine.ts`) for up to two repair passes, followed by blind back-translation, faithfulness probes, and mutation `specTeeth` checks.

### HTTP endpoints

`server/server.ts` serves `dist/` and mounts plain `(req, res)` handlers in `api/`:

| Endpoint | Purpose |
|---|---|
| `GET /api/status` | Server mode, Z3 availability, and active model (never exposes keys) |
| `POST /mcp` | Streamable HTTP MCP server + MCP Apps resource (`ui://claude-proof/workbench`) |
| `POST /api/verify-z3` | Non-blocking async Z3 BMC + `k`-induction cross-check |
| `GET /api/specs` / `POST /api/specs` | Bundled spec catalog (`POST` disabled by default unless `CLAUDE_PROOF_WRITABLE_SPECS=1`) |
| `POST /api/formalize` | Server-side English → IR with SSE phase streaming (requires `ANTHROPIC_API_KEY`) |
| `POST /api/backtranslate` | Blind prose-free back-translation audit (requires `ANTHROPIC_API_KEY`) |
| `POST /api/naive-check` | Single-turn plain-Claude comparison (requires `ANTHROPIC_API_KEY`) |
| `POST /api/propose-fix` | Verifier-filtered fix proposals (local search always on; Claude hints optional) |

---

## Evidence: Committed evaluations & dogfooding notes

See [`evals/README.md`](evals/README.md) for the full chronological index separating current `/mcp` matched-budget benchmarks from historical build-stage ablations.

**Current host-driven `/mcp` surface (`9efd212`):**
- **[Matched-budget head-to-head: 66 runs / 33 pairs (`evals/matched-budget-results.md`, `evals/multistep-nohint-results.md`)](evals/README.md):** Pre-registered head-to-head comparing Plain Claude Code + Native Property Tests against the exact same model driving Claude Proof `/mcp` (`$0` server API spend) across `Sonnet 5.5`, `Opus 5.5`, and `Fable 5.2` on 11 TypeScript modules (payments, anonymized pre-fix `ratelimit.ts`/`mcp-sessions.ts`, RFC 9110 `If-Match`, Medicaid renewal, SaaS billing loopholes, RBAC revocation, clinical dosing, escrow auction, and 2 clean controls), independently graded by `gpt-6.2-astra`:
  - **Combined preference:** **`22–9–2`** for Claude Proof `/mcp` (`14–3–1` on the 6-case suite; `8–6–1` on the 5-case no-hint multi-step suite), with strong frozen-harness scaling (**`Fable 5.2`: `9–1–1` overall, `4–0–1` undefeated on the harder no-hint suite**).
  - **Honest scope:** On standalone ~80–140 LOC single-file modules, both arms tied at `100%` planted bug recall (`42/42` vs `42/42`, `0/12` false core bugs on clean controls); `/mcp` won on multi-world policy analysis, candidate-repair verification across policy worlds, and exhaustive bounded assurance.
- **[13 blind host-driven MCP runs (`evals/mcp-host-driven-results.md`)](evals/mcp-host-driven-results.md):** Sonnet 5.5, Opus 5.5, and Fable 5.2 achieved `13/13` try-1 valid `gate_spec` passes at `$0` server API spend (one SNAP phrasing retry), correcting the earlier fixed pipeline’s If-Match `MAY→MUST` and SNAP rounding/guard errors. Fable also ran the generated TypeScript contract with `node --test` against `server/lib/formalize-machine.ts`.
- **Self-dogfooding on Claude Proof's own `/mcp` server:** Pointing Claude Desktop at this repo through the hosted `/mcp` connector caught active-key eviction in `server/lib/ratelimit.ts` and shared session-pool exhaustion in `scripts/mcp-sessions.ts` — both now fixed with committed regression tests in `test/ratelimit.test.ts` and `test/mcp-sessions.test.ts`.

**Historical build-stage ablations (earlier fixed `/api/formalize` server pipeline — preserved in [`evals/README.md`](evals/README.md)):**
- **7-spec Beneficial Deployments run (`evals/bendep-results.md`, `claude-opus-5-5`):** Seven curated 6-sentence statutory/clinical excerpts achieved **`7/7` clean gate pass** (`35` invariants: `1` broken, `6` ambiguous, `28` proven) and **`6/7` Z3 agreement** (`who-sam-discharge` failed Z3 with `ok: false`). Three records (`medicaid-ex-parte`, `fda-ibrance`, `epa-water-retest`) are committed verbatim in `data/specs/`.
- **5-domain verbatim public spec run (`evals/real-world-results.md`, `047bc74`):** Verbatim OAuth 2.0, HTTP `If-Match`, AWS IAM, USDA SNAP, and Stripe Refunds achieved `5/5` gate pass and `5/5` Z3 parity, while human faithfulness audits honestly rated 3 of 5 `Low`/`Mixed` and exposed 5 real compiler/audit bugs fixed in `2d63e1c`.
- **Day-1 28-case spec smoke test (`evals/results.md`, `a6607e4`, `claude-opus-5-5`):** Early fixed-pipeline baseline (`25/28` vs. `22/28` verdicts; `3/6` vs. `1/6` ambiguity recall; `1/18` false green on `contract-ambiguous`).
- **Day-1 downstream implementation smoke test (`evals/implement-results.md`, `a6607e4`, `n = 6`):** Iterating against locked `test_model.py` + Hypothesis lifted conformance from **`3/6 (50%)` → `5/6 (83%)` (+33 pp)** on Turn 2 with `0/6` tampered contracts or AST cheat attempts (small sample; reference IRs; no non-verifier Turn-2 retry control).

---

## Local development & 6-stage CI

Requires **Node 24** (erasable TypeScript runs natively; the only runtime dependency is `@anthropic-ai/sdk`). For zero-skip local Z3 and Hypothesis checks, create `.venv` with the pinned versions from `Dockerfile`:

```bash
npm install
python3 -m venv .venv && .venv/bin/pip install z3-solver==5.5.0.0 hypothesis==6.170.29 pytest==9.2.0
npm start            # http://127.0.0.1:3000
```

Everything deterministic — the bundled specs, browser BFS, local Z3 cross-checks, handoff export, and the 11-tool MCP server — works with **no `ANTHROPIC_API_KEY`**. Only server-side English formalization (`POST /api/formalize`), back-translation, and plain-Claude comparison require setting `ANTHROPIC_API_KEY` in `.env`.

### 6-stage deterministic CI gate (`npm run check`)

```bash
npm run check         # runs all 6 stages offline with 0 skips
npm test              # 424 unit, parity, API, FSM, MCP, Z3, and Hypothesis tests
npm run eval:local    # 28-case deterministic eval (add -- --strict for zero skips)
npm run eval:live     # plain Claude vs Claude Proof (needs ANTHROPIC_API_KEY)
```

| Stage | Current offline result |
|---|---|
| `npm run typecheck` | `tsc --noEmit` — passes |
| `npm run lint` | `0` violations across `97` files (`11` architectural/FSM rules, including `<= 750 LOC`/file) |
| `npm run build` | Compiles browser ES modules + self-contained `public/dist/mcp-app.html` |
| `npm test` | `424/424` passed, `0` skips |
| `npm run eval:local -- --strict` | `146/146` Z3 + Hypothesis checks passed, `0` skips |
| `npm run verify:ui -- --strict` | `17/17` Chromium smoke checks + `388` invariant checks across 40 seeded actions, `0` violations |

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | unset | Optional: enables server-side `/api/formalize`, `/api/backtranslate`, `/api/naive-check`, and Claude fix hints (not needed for browser workbench or `/mcp` Interactive Connector) |
| `CLAUDE_MODEL` | `claude-opus-5-5` | Model for server-side Claude routes |
| `CLAUDE_EFFORT` | `medium` | Reasoning effort (`none` to omit) |
| `CLAUDE_TIMEOUT_MS` | `150000` | Per-call deadline for server-side Claude calls |
| `DEMO_ACCESS_TOKEN` | unset | Optional magic-link gate (`/?demo=<token>` issues an `HttpOnly; SameSite=Lax` cookie; gates live Claude routes and remote Z3 when set) |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS` | `20` / `60000` | Sliding window on Claude-backed endpoints |
| `CLAUDE_PROOF_WRITABLE_SPECS` | unset | Set to `1` only on a private single-user server to enable `POST /api/specs` |
| `TRUST_PROXY` | unset | Set to `1` behind a reverse proxy you control (enabled in `render.yaml`) |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Server bind address (`Dockerfile` binds `0.0.0.0:$PORT`) |

---

## Hosting, Docker & Security

`Dockerfile` and `render.yaml` package a non-root Node 24 + pinned Python `.venv` (`z3-solver==5.5.0.0`, `hypothesis==6.170.29`, `pytest==9.2.0`) image that auto-deploys to Render Starter (`healthCheckPath: /api/status`, `TRUST_PROXY=1`, `robots.txt` `Disallow: /`, `X-Robots-Tag: noindex, nofollow`). `.github/workflows/check.yml` pins the same Python versions in CI.

**Security & isolation highlights:**
- **No client-side API keys:** `ANTHROPIC_API_KEY` is read strictly from server env and never exposed to the browser; `/mcp` works with `$0` server API spend by letting the caller's own Claude drive formalization.
- **Off-thread compute & bounded admission on `/mcp`:** All remote HTTP `/mcp` analysis operations (`verify_ir`, `gate_spec`, `run_faithfulness_probes`, `propose_fix`, `diff_specs`, `must_reach`, `open_workbench`, `generate_handoff`) execute off the HTTP event loop in a bounded `worker_threads` pool (`2` active workers, `8` queued jobs, `12s` deadline including queue time) with immediate `worker.terminate()` on timeout or client disconnect, keeping `/api/status` responsive under load.
- **Hardened rate limiting & multi-client session isolation:** Enforces per-message batch rate-limiting and batch/scenario caps, shares Z3 quota and `DEMO_ACCESS_TOKEN` checks with `/api/verify-z3`, buckets IPv6 keys by `/64`, never evicts active rate-limited keys, caps negotiated `Mcp-Session-Id` sessions per client network (`16`/client), isolates sessionless `ip:` buckets in a separate LRU pool, and never leaks transient host models into `localStorage`.
- **Safe execution & CSP:** Exact-rational AST interpreter (no `eval`), DOM built via `textContent` (no HTML string parsing), strict CSP (`default-src 'self'`, `connectDomains: []` in the embedded MCP App), and extension-whitelisted static serving from `dist/` only.

---

## Scope & scaling path

- **Bounded finite-state IR:** Designed for discrete-step business rules, protocols, and state machines with bounded integers, booleans, and enums (`<= 16` vars, `<= 24` actions, depth `<= 40`, `80,000` states/world) so BFS finishes in milliseconds and produces shortest counterexamples. Continuous time, probabilities, cryptography, and open-textured human judgment are explicitly abstained rather than silently approximated.
- **Honest horizon & range discipline:** Whenever state caps, depth limits, >6 open assumptions, or integer `[min, max]` bounds clip exploration, the engine refuses to claim `proven` and downgrades to `bounded` or `incomplete`. In pure symbolic BMC mode (when `k`-induction does not close), Z3 checks up to the BFS-explored horizon rather than independently proving graph diameter; independent unbounded closure comes from `k`-induction.
- **Scaling path:** Models already export to symbolic Z3 (`model_z3.py`) with bounded BMC and sound unbounded `k`-induction (`k = 1..3`), composable IR transforms (`mustReach`, `diffIR`), and full-bundle contract locks. TypeScript handoff export uses `node:test`. Go/Rust handoffs, `file:line` drift detection, documented-vs.-inferred invariant intent provenance, explicit finitization-bound tracking, and unbounded relational/quantified backends (`Quint`/`TLA+`/`Lean`) sit at the Prototype → v1 boundary.

## Layout

```
shared/     expr.ts  ir.ts  solver*.ts  probes.ts  algebra.ts  gate.ts  codegen*.ts  fsm.ts  types.ts  presets/
server/     server.ts  lib/{claude,formalize,formalize-machine,prompts,http,ratelimit,faithfulness,roundtrip,fixes,spec-store,z3-service,mcp-compute*}.ts
api/        status.ts  mcp.ts  verify-z3.ts  specs.ts  formalize.ts  backtranslate.ts  naive-check.ts  propose-fix.ts
public/     index.html  favicon.svg  styles.css  src/{app,state,storage,machines,api,dom,upload,words,view-*,overlays,mcp-app-bridge}.ts
data/specs/ live-compiled Real-world & Example IR records (medicaid-ex-parte, fda-ibrance, aws-iam, epa-water-retest, payments, iam, benefits, …)
evals/      README.md  matched-budget-results.md  multistep-nohint-results.md  mcp-host-driven-results.md  results.md  implement-results.md  real-world-results.md  bendep-results.md  {cases,stress-cases,local,live,run,implement}.ts
scripts/    build.ts  build-mcp-app.ts  lint.ts  verify-ui.ts  mcp-server.ts  mcp-operations.ts  mcp-sessions.ts  mcp-guide.ts  z3-runner.ts  python-env.ts
.claude/skills/proof/SKILL.md  /proof Claude Code skill
test/       node --test suites (424 tests across expr, ir, solver, algebra, gate, codegen, codegen-ts, parity-fuzz, api, formalize, ratelimit, state, ui, lint, evals, mcp, mcp-host, mcp-sessions, mcp-compute, mcp-protocol)
```

---

*Independent product-concept prototype created for an Anthropic interview — not an official Anthropic product. Verification outputs are authoring-time logic checks and not clinical, legal, or regulatory certification.*

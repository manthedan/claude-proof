# Claude Proof

Spell-check for rules. Write a specification in plain English — or point Claude at a stateful protocol in your codebase — and Claude Proof compiles it to a bounded transition system, exhaustively model-checks it, surfaces the shortest sequence of events that breaks a guarantee, asks the single sharp question that settles an ambiguity, cross-checks with **Z3**, and exports a locked contract (`SPEC.md`, `model_z3.py`, `test_model.py`, `sut_adapter.py`) for **Claude Code** to implement against.

```
plain English / code ──Claude──▶ transition-system IR ──gate──▶ BFS + Z3 ──▶ verdicts & shortest traces
   (via /mcp or API)                 ▲            │                                 │
                                     └── repair ──┘                                 ▼
                                                SPEC.md · model_z3.py · test_model.py · sut_adapter.py
```

---

## Try it live (zero setup, zero API key)

Two ways to try the deployed prototype right now — neither requires installing anything or providing an API key:

### 1. Interactive Browser Workbench (~30 seconds)

Open **[https://claude-proof.onrender.com](https://claude-proof.onrender.com)**.

The explicit-state model checker runs in milliseconds inside your browser, backed by live **Z3** cross-checking on the server:

1. Click **Medicaid *ex parte* renewal (`42 CFR § 435.916`)** or **FDA Ibrance dosing (§ 2.2)** under **Real-world** in the sidebar to see organically discovered rule collisions (e.g. per-household vs. per-individual review terminating a data-confirmed child in 4 steps).
2. Flip an open assumption on a *"These rules don't say"* card, scrub a parameter inline, step through the shortest counterexample in **Diagram**, or trigger an independent **Z3** verification.
3. Open **Hand off** to inspect the synchronized `SPEC.md`, runnable Z3 `k`-induction script, full-file-hashed Hypothesis `test_model.py`, and editable `sut_adapter.py`.

### 2. Live Claude Interactive Connector / MCP App (~60 seconds — try it on *your own* repo or spec)

Connect **[https://claude-proof.onrender.com/mcp](https://claude-proof.onrender.com/mcp)** directly to **Claude.ai** or **Claude Desktop**.

Because your own Claude session acts as the formalizer while the hosted server handles deterministic gating, faithfulness probing, BFS + Z3 verification, and renders the interactive workbench inline via MCP Apps (`ui://claude-proof/workbench`), **zero server-side Anthropic API key is needed**:

1. In **Claude.ai** or **Claude Desktop**, open **Settings → Connectors → Add custom connector**.
2. Enter `https://claude-proof.onrender.com/mcp` with **No sign-in** and save.
3. Ask Claude to check any stateful policy, RFC, or file in your repo — for example:
   > *"Use Claude Proof (call `get_ir_guide` first) to model the core state machine in `<file or spec>`, check it with `gate_spec` and `run_faithfulness_probes`, verify the key safety and liveness properties with `verify_ir` (`useZ3: true`), and open the result with `open_workbench`."*
4. Click **`Expand ↗`** inside the embedded widget for the full side-by-side workbench.

*(If the server's tool catalog is updated after you connect, click **Refresh tools list** on the connector in Settings.)*

---

## Bundled checks (Real-world & Examples)

Every bundled check in `data/specs/` was compiled live by Claude (`claude-opus-5-5`) with zero hand-edited IR and gated in CI via `runGate()`.

| Sidebar group | Spec (`id`) | What it checks |
|---|---|---|
| **Real-world** | **Medicaid *ex parte* renewal** (`medicaid-ex-parte`) | `42 CFR § 435.916` — organically surfaces the 2023 household-vs.-individual renewal collision that terminates a data-confirmed child in 4 steps |
| **Real-world** | **FDA Ibrance dosing** (`fda-ibrance`) | Ibrance USPI § 2.2 — surfaces the CYP3A-washout × Grade 4 toxicity ceiling re-escalation collision in 4 steps |
| **Real-world** | **AWS IAM Policy Evaluation** (`aws-iam`) | Same-account RBP vs. permissions-boundary ambiguity (`rb_bypasses_boundary`), SCP/RCP evaluation, and recorded audit caveats |
| **Real-world** | **EPA Drinking-Water Retesting** (`epa-water-retest`) | `40 CFR § 141.858` — Revised Total Coliform Rule repeat-sampling and assessment triggers |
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
| `verify_ir` | Model-check an IR (or `specId`), compare up to 12 labeled `scenarios`, and set `useZ3: true` for Z3 `k`-induction reconciliation |
| `must_reach` | Check existential reachability of a boolean predicate via `!(expr)` safety duality |
| `diff_specs` | Semantically diff two IR revisions over guards, observable state, and invariants via product-IR model checking |
| `propose_fix` | Deterministically search for the smallest verified rule edit that proves all invariants |
| `open_workbench` | Render a check interactively in the embedded MCP App workbench |
| `generate_handoff` | Export `SPEC.md`, `model_z3.py`, full-file-locked `test_model.py`, `sut_adapter.py`, and SHA-256 `contractDigest` |
| `verify_contract_digest` | Cross-check `SPEC.md` and `test_model.py` against `# CONTRACT_SHA256` and an externally pinned `expectedDigest` |
| `formalize_spec` | Compile English via the server's API key (when configured), or check caller-authored IR locally |

**Recommended agent workflow:** call `get_ir_guide` once → pass the IR to `gate_spec` → reuse the returned opaque `specId` across `run_faithfulness_probes`, `verify_ir` (with `useZ3: true` and counterfactual `scenarios`), `must_reach`, `open_workbench`, and `generate_handoff`.

For local **Claude Code** over stdio, root `.mcp.json` wires it automatically:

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
- **`broken`** — fails in every reading (with no truncated open assumptions),
- **`ambiguous`** — readings disagree, naming the exact hinging assumptions and shortest distinguishing trace,
- **`bounded`** — no violation found within depth or integer `[min, max]` bounds (never silently upgraded to `proven`),
- **`incomplete` / `error`** — state/assumption cap reached or runtime expression error.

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

## Evidence: Benchmarks & real-codebase dogfooding

- **7-spec Beneficial Deployments benchmark (`claude-opus-5-5`, zero planted switches):** Compiling 7 primary-source public-interest rulebooks — Medicaid *ex parte* (`42 CFR § 435.916`), FDA Ibrance (§ 2.2), EPA drinking-water retesting (`40 CFR § 141.858`), CPUC extreme-heat shutoffs (`D.20-06-003`), Phase I 3+3 dose escalation, IDEA 10-day rule (`34 CFR § 300.530`), and WHO SAM discharge — achieved **`7/7` clean gate pass (`0` blocking, `0` survived mutations), `38/38` Hypothesis `pytest` tests passing, and `6/7` Z3 agreement** (the 55k-state WHO model timed out Z3 at 30s), organically finding the real 2023 Medicaid unwinding collision and FDA Ibrance CYP3A × Grade 4 collision.
- **Live `/mcp` dogfooding on real codebases:** Connecting Claude Desktop to the hosted `/mcp` server across three real repositories surfaced real defects and crisp prototype boundaries:
  1. **Emscripten Web Worker pool (`emscriptenUciEngine.ts`):** proved single-worker concurrency with Z3 and caught a genuinely redundant dispose check.
  2. **SweetSpot AWS Batch/SQS/S3 Spot worker (`worker.py`, `cli.py`):** checked 1,287 states in `<100ms`, proved 6 safety invariants and load-bearing guards, caught a 6-step stuck-task liveness gap (`worker.py:927` + missing `--retry-attempts` default in `cli.py:257`), and via `must_reach` surfaced a 13-step trace where a completed task lands in the DLQ and blocks `finish`.
  3. **Self-audit of Claude Proof's own MCP server (`api/mcp.ts`, `ratelimit.ts`, `mcp-server.ts`):** independently caught 3 of the exact same P1 security bugs as a parallel Codex review (batch rate-limit bypass, Z3 limiter bypass over `/mcp`, shared multi-client session eviction) **plus a 4th real bug Codex missed** (active rate-limited keys evicted when the key table filled under IPv6 `/64` rotation) — all 4 now fixed and regression-tested.
- **5-domain uncurated public spec benchmark (`evals/real-world-results.md`):** Verbatim OAuth 2.0 (RFC 6749), HTTP `If-Match` (RFC 9110), AWS IAM, USDA SNAP (`7 CFR § 273.9(a)`), and Stripe Refunds achieved **`5/5` gate pass, `5/5` Z3 parity (3 with `k = 1..3` induction), and `31/31` Hypothesis tests**, while exposing 5 real compiler/audit bugs fixed deterministically in `2d63e1c`.
- **28-case apples-to-apples spec eval (`evals/results.md`, `claude-opus-5-5`, single-run smoke test):** `25/28 (89%)` overall verdict accuracy for Claude Proof vs. `22/28 (79%)` for plain Claude; `3/6 (50%)` vs. `1/6 (17%)` ambiguity recall with `0/22` vs. `1/22` false alarms; `28/28 (100%)` first-try gate pass; `24/24 (100%)` mechanical trace replay (`21/24` verdict-gated) vs. `15/27 (56%)` reference-model trace validity for plain Claude.
- **Downstream implementation conformance smoke test (`evals/implement-results.md`, `n = 6`):** Iterating against locked `test_model.py` + Hypothesis lifted conformance from **`3/6 (50%)` → `5/6 (83%)` (+33 pp)** on Turn 2 with `0/6` tampered contracts and `0/6` AST cheat attempts (small sample; reference IRs; no non-verifier retry control).

---

## Local development & 6-stage CI

Requires **Node 24** (erasable TypeScript runs natively; the only runtime dependency is `@anthropic-ai/sdk`). For zero-skip local Z3 and Hypothesis checks, create `.venv`:

```bash
npm install
python3 -m venv .venv && .venv/bin/pip install z3-solver hypothesis pytest
npm start            # http://127.0.0.1:3000
```

Everything deterministic — the bundled specs, browser BFS, local Z3 cross-checks, handoff export, and the 11-tool MCP server — works with **no `ANTHROPIC_API_KEY`**. Only server-side English formalization (`POST /api/formalize`), back-translation, and plain-Claude comparison require setting `ANTHROPIC_API_KEY` in `.env`.

### 6-stage deterministic CI gate (`npm run check`)

```bash
npm run check         # runs all 6 stages offline with 0 skips
npm test              # 406 unit, parity, API, FSM, MCP, Z3, and Hypothesis tests
npm run eval:local    # 28-case deterministic eval (add -- --strict for zero skips)
npm run eval:live     # plain Claude vs Claude Proof (needs ANTHROPIC_API_KEY)
```

| Stage | Current offline result |
|---|---|
| `npm run typecheck` | `tsc --noEmit` — passes |
| `npm run lint` | `0` violations across `93` files (`11` architectural/FSM rules, including `<= 750 LOC`/file) |
| `npm run build` | Compiles browser ES modules + self-contained `public/dist/mcp-app.html` |
| `npm test` | `406/406` passed, `0` skips |
| `npm run eval:local -- --strict` | `146/146` Z3 + Hypothesis checks passed, `0` skips |
| `npm run verify:ui -- --strict` | `17/17` Chromium smoke checks + `385` invariant checks across 40 seeded actions, `0` violations |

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

`Dockerfile` and `render.yaml` package a non-root Node 24 + Python `.venv` (`z3-solver`, `hypothesis`, `pytest`) image that auto-deploys to Render Starter (`healthCheckPath: /api/status`, `TRUST_PROXY=1`, `robots.txt` `Disallow: /`, `X-Robots-Tag: noindex, nofollow`). `vercel.json` and `api/` remain included for Node-only hosting (where browser BFS runs locally and Z3 gracefully reports `z3_unavailable`).

**Security & isolation highlights:**
- **No client-side API keys:** `ANTHROPIC_API_KEY` is read strictly from server env and never exposed to the browser; `/mcp` works with `$0` server API spend by letting the caller's own Claude drive formalization.
- **Hardened `/mcp` & rate limiting:** Enforces per-message batch rate-limiting and batch/scenario caps, shares Z3 quota and `DEMO_ACCESS_TOKEN` checks with `/api/verify-z3`, yields/cancels on client disconnect, bounds remote probe runtime, buckets IPv6 keys by `/64`, and never evicts active rate-limited keys when the table is full.
- **Session-scoped opaque handles:** `specId` handles use 128-bit random tokens scoped to negotiated `Mcp-Session-Id` (or per-client fallback) with idle expiry; transient host models in the embedded widget never leak into `localStorage`.
- **Safe execution & CSP:** Exact-rational AST interpreter (no `eval`), DOM built via `textContent` (no HTML string parsing), strict CSP (`default-src 'self'`, `connectDomains: []` in the embedded MCP App), and extension-whitelisted static serving from `dist/` only.

---

## Scope & scaling path

- **Bounded finite-state IR:** Designed for discrete-step business rules, protocols, and state machines with bounded integers, booleans, and enums so BFS finishes in milliseconds and produces shortest counterexamples. Continuous time, probabilities, cryptography, and open-textured human judgment are explicitly abstained rather than silently approximated.
- **Honest horizon & range discipline:** Whenever state caps, depth limits, >6 open assumptions, or integer `[min, max]` bounds clip exploration, the engine refuses to claim `proven` and downgrades to `bounded` or `incomplete`.
- **Scaling path:** Models already export to symbolic Z3 (`model_z3.py`) with bounded BMC and sound unbounded `k`-induction (`k = 1..3`), composable IR transforms (`mustReach`, `diffIR`), and full-bundle contract locks. Multi-language (TypeScript/Go) counterexample replay wired to `file:line` anchors, documented-vs.-inferred invariant provenance, and unbounded relational/quantified backends (`Quint`/`TLA+`/`Lean`) sit at the Prototype → v1 boundary.

## Layout

```
shared/     expr.ts  ir.ts  solver*.ts  probes.ts  algebra.ts  gate.ts  codegen*.ts  fsm.ts  types.ts  presets/
server/     server.ts  lib/{claude,formalize,formalize-machine,prompts,http,ratelimit,faithfulness,roundtrip,fixes,spec-store,z3-service}.ts
api/        status.ts  mcp.ts  verify-z3.ts  specs.ts  formalize.ts  backtranslate.ts  naive-check.ts  propose-fix.ts
public/     index.html  favicon.svg  styles.css  src/{app,state,machines,api,dom,upload,words,view-*,overlays,mcp-app-bridge}.ts
data/specs/ live-compiled Real-world & Example IR records (medicaid-ex-parte, fda-ibrance, aws-iam, epa-water-retest, payments, iam, benefits, …)
evals/      cases.ts  stress-cases.ts  local.ts  live.ts  run.ts
scripts/    build.ts  build-mcp-app.ts  lint.ts  verify-ui.ts  mcp-server.ts  mcp-guide.ts  z3-runner.ts  python-env.ts
test/       node --test suites (406 tests across expr, ir, solver, algebra, gate, codegen, parity-fuzz, api, formalize, ratelimit, state, ui, lint, evals, mcp, mcp-host)
```

---

*Independent product-concept prototype created for an Anthropic interview — not an official Anthropic product. Verification outputs are authoring-time logic checks and not clinical, legal, or regulatory certification.*

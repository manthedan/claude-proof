<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/readme-banner-dark.png">
  <img src="docs/brand/readme-banner-light.png" alt="Claude Proof: spell-check for rules. The Payments example breaks in three steps." width="100%">
</picture>

# Claude Proof

**Spell-check for rules.** Describe a policy in plain English — or point Claude at a stateful module in your codebase — and Claude Proof compiles the decidable core into a small transition system, model-checks it with BFS + **Z3**, returns the shortest sequence of events that breaks a guarantee (or the single question where two readings disagree), and exports a hash-locked contract for **Claude Code**.

```text
Rule:  Medicaid ex parte renewal (paraphrase of 42 CFR § 435.916)
Trace: ex_parte_review -> mail_form -> deadline_expires -> terminate_child
       => data-confirmed child loses coverage (4 steps)
Ask:   Is ex parte confirmation decided per household, or separately per member?
```

---

## Try it live

### 1. Interactive Browser Workbench (explore pre-compiled checks)

Open the **[Medicaid *ex parte* demo](https://claude-proof.onrender.com/#spec=medicaid-ex-parte)** (or browse all bundled checks at **[claude-proof.onrender.com](https://claude-proof.onrender.com)**).

1. Select **Medicaid** or **Ibrance** under **Real-world** in the sidebar.
2. Click an A/B reading on a *"These rules don't say"* card to flip the assumption and watch the 4-step counterexample resolve, or step through it in **Diagram** and cross-check with live **Z3**.
3. Open **Hand off** to inspect the synchronized `SPEC.md`, `model_z3.py`, and locked Python (`test_model.py` / `sut_adapter.py`) or Node 24 TypeScript (`test_model.test.ts` / `sut_adapter.ts`) contracts.

### 2. Check your own specs or codebase via `/mcp`

<img src="docs/brand/in-claude.png" alt="The Claude Proof workbench open beside a Claude conversation" width="100%">

*Illustration: the workbench pane is a real capture of the Payments check in its MCP App layout; the conversation beside it is written to match what that check finds.*

Connect `https://claude-proof.onrender.com/mcp` to **Claude Code**, **Claude.ai**, or **Claude Desktop** so your Claude session drives modeling while Claude Proof runs deterministic gating, faithfulness probes, BFS + Z3 verification, and renders the workbench inline (`ui://claude-proof/workbench`):

```bash
claude mcp add --transport http claude-proof https://claude-proof.onrender.com/mcp
```

Then ask Claude in plain English:

> *"Use Claude Proof to model the core state machine in `server/lib/ratelimit.ts`, find any broken guarantees or open policy questions, verify findings against the real code, and open the workbench."*

<details>
<summary>Claude.ai / Claude Desktop setup &amp; local stdio config</summary>

- **Claude.ai / Claude Desktop CLI shortcut:** `claude mcp add --web claude-proof https://claude-proof.onrender.com/mcp`
- **Manual UI setup:** **Settings → Connectors → Add custom connector** → URL `https://claude-proof.onrender.com/mcp` (**No sign-in**). Click **`Expand ↗`** on the embedded widget for the full workbench (click **Refresh tools list** in Settings after server updates).
- **Local Claude Code over stdio:** root `.mcp.json` wires `node scripts/mcp-server.ts` automatically, and `.claude/skills/proof/SKILL.md` provides the `/proof` skill.

</details>

---

## Evidence

- **Semi-verification & contract portability ([`evals/semi-verification-results.md`](evals/semi-verification-results.md), zero LLM-as-judge):** Across 40 runs on 10 opaque specs (5 ambiguous, 5 clean), default coding (`claude-fable-5-2`) silently guessed wrong on **2 of 5 ambiguous specs** (`6/15` runs, `0` cross-seed variance; `60%` owner match) while writing passing unit tests; pausing for ≤3 concrete owner questions lifted conformance to **`5/5` (`100%`)** with plain ask-first prompting and **`4/5` (`80%`)** with pre-fix `/mcp` (`0/5` clean false alarms; the `S04` promo-cashability miss led to our `diff_specs` guide update). Across 6 settled patches, locked IR contracts ported **zero-edit onto independent implementations on `5/6` modules** (vs. `1/6` for hand-written unit tests) and killed **`95.5%–97.2%`** of mutants on pure state-machine logic (`RBAC`, `Clinical Dosing`, vs. `100%` for native suites on their own code), dropping to `33.3%–78.0%` where parsing/boundary math sat outside the IR (`Quota Guard` IPv6 parsing).
- **Real bugs caught in this repo:** Running Claude Proof over `/mcp` on its own server caught active-key eviction in `server/lib/ratelimit.ts` ([`test/ratelimit.test.ts`](test/ratelimit.test.ts)), shared session-pool exhaustion in `scripts/mcp-sessions.ts` ([`test/mcp-sessions.test.ts`](test/mcp-sessions.test.ts)), and a state-machine adoption guard bug in `server/lib/formalize-machine.ts`.
- **Matched-run head-to-head (66 runs / 33 pairs; full scrubbed pairs, keys, and both-order grader logs in [`evals/benchmarks/`](evals/benchmarks/README.md)):** Across two header-scrubbed, position-swapped suites (`gpt-6.2-astra`, **0 order flips** across 33 pairs; partial method blinding) — [`evals/matched-budget-results.md`](evals/matched-budget-results.md) (`4–3–11`) and [`evals/multistep-nohint-results.md`](evals/multistep-nohint-results.md) (`4–3–8`) — single-file detection on `60–138 LOC` TypeScript modules is at **parity**: raw bug recall tied (**`27/27` vs. `27/27` defective runs per arm**, `0/6` false core bugs per arm on clean controls), and strict both-orders preference finished **`8–6–19`** (`Sonnet 5.5` `1–1–9`, `Opus 5.5` `3–5–3`, `Fable 5.2` `4–0–7`; swept `3–0` on the payments/refunds ledger case). *(An earlier single-order pass scored `22–9–2` before we caught Suite 1 title leakage and Y-position bias; fixing both collapsed the gap to parity — confirming empirically that standalone single-file bug-hunting is already at frontier ceiling, and that Claude Proof's real value is audited, repeatable verification machinery, human-verifiable A/B policy resolution, and hash-locked CI contracts.)*
- **13 blind host-driven MCP runs ([`evals/mcp-host-driven-results.md`](evals/mcp-host-driven-results.md)):** `13/13` valid `gate_spec` passes (`12/13` zero-retry; `1` SNAP phrasing retry) across all three Claude tiers on verbatim `RFC 9110 If-Match`, `7 CFR § 273.9(a)` SNAP, Medicaid, and `contract-ambiguous`, plus live TypeScript contract execution against `server/lib/formalize-machine.ts`.
- **Earlier build-stage ablations:** See [`evals/README.md`](evals/README.md) for the full chronological index (`results.md`, `implement-results.md`, `real-world-results.md`, `bendep-results.md`).

---

## Bundled checks

Bundled records in `data/specs/` were compiled live by Claude (`claude-opus-5-5`) and gated via `runGate()`. The three public-benefit **Real-world** checks (`medicaid-ex-parte`, `fda-ibrance`, `epa-water-retest`) were compiled from concise regulatory paraphrases stating the target safety rule (`evals/bendep-results.md`); `aws-iam` was compiled from a verbatim AWS IAM documentation excerpt (`evals/real-world-results.md`).

| Sidebar | Spec (`id`) | What it checks |
|---|---|---|
| **Real-world** | **Medicaid** (`medicaid-ex-parte`) | `42 CFR § 435.916` — household-vs.-individual renewal ambiguity and 4-step trace terminating a data-confirmed child |
| **Real-world** | **Ibrance** (`fda-ibrance`) | Ibrance USPI § 2.2 — CYP3A-washout × Grade 4 toxicity re-escalation collision in 4 steps |
| **Real-world** | **AWS IAM** (`aws-iam`) | Verbatim AWS IAM docs — same-account RBP vs. permissions-boundary ambiguity (`rb_bypasses_boundary`), SCP/RCP evaluation |
| **Real-world** | **EPA Water** (`epa-water-retest`) | `40 CFR § 141.858` — Revised Total Coliform Rule repeat-sampling and assessment triggers |
| **Examples** | **Payments** (`payments`), **IAM** (`iam`), **Benefits** (`benefits`) | Refunds/disputes, role delegation, and eligibility cliffs (`accounting` and `contract` are also deep-linkable by ID) |

---

## How it works

```text
plain English / code ──Claude──▶ transition-system IR ──gate──▶ BFS + Z3 ──▶ verdicts & shortest traces
                                       ▲                  │                           │
                                       └───── repair ─────┘                           ▼
                                                                 SPEC.md · model_z3.py
                                                                 Python or TypeScript contract + adapter
```

- **One typed IR (`shared/ir.ts`):** Every check uses bounded `int`, `bool`, and `enum` state variables (`<= 16` vars, `<= 24` actions, depth `<= 40`, `80,000` states/world), explicit `assumptions`, `actions`, `invariants` (`state`, `step`, `terminal`), and `unsupportedClauses` surfaced as *Not checked* rather than silently dropped.
- **Exact rational arithmetic (`shared/expr.ts`):** Expressions parse to a typed AST evaluated with exact BigInt rationals (no `eval`), matching Python `fractions.Fraction` and Z3 `RealVal`/`ToInt` bit-for-bit across a 24-model parity fuzzer.
- **Explicit BFS + Z3 `k`-induction (`shared/solver-core.ts`, `shared/algebra.ts`):** Exhaustive BFS finds shortest counterexamples across open assumption worlds (`k <= 6`); Z3 cross-checks and upgrades bounded proofs via sound `k`-induction (`k = 1..3`). Verdicts are strictly typed:
  - `proven` — holds across every reachable state with zero evaluation errors and zero range clipping (or via sound Z3 `k`-induction)
  - `broken` — fails in at least one reading and holds soundly in none
  - `ambiguous` — passes soundly in at least one reading and fails in another, naming the hinging assumption and shortest trace
  - `bounded` / `incomplete` / `error` — depth, range, state, or assumption limit reached (never upgraded to `proven`)

> **What `proven` does (and does not) mean:** `proven` certifies that a guarantee holds across every reachable state of the *formal model* — not that the model captures every nuance of the prose or production code. Pair `proven` with **Audit** (clause coverage, abstentions, back-translation) and real-code contract tests before treating a result as sign-off.

- **Contract locks & scaling path:** `generate_handoff` locks `SPEC.md` and the generated test file (`test_model.py` or `test_model.test.ts`) under a shared SHA-256 `CONTRACT_SHA256` digest while leaving `sut_adapter` editable. Continuous time, probabilities, cryptography, and open-textured human standards are explicitly abstained; Go/Rust handoffs, async TS adapters, and unbounded backends (`Quint`/`TLA+`/`Lean`) sit at the Prototype → v1 boundary.

---

## Local development & 6-stage CI

Requires **Node 24**, **Python 3.12** (with pinned Z3/Hypothesis/pytest from `Dockerfile`), and a local **Chrome/Chromium** binary (or Playwright Chromium) for Stage 6 strict UI checks:

```bash
npm install
python3 -m venv .venv && .venv/bin/pip install z3-solver==5.5.0.0 hypothesis==6.170.29 pytest==9.2.0
npm start            # http://127.0.0.1:3000
npm run check        # runs all 6 deterministic offline stages with 0 skips
```

<details>
<summary>6-stage CI gate breakdown (<code>npm run check</code>)</summary>

| Stage | Command | What it verifies |
|---|---|---|
| 1 | `npm run typecheck` | Strict `tsc --noEmit` |
| 2 | `npm run lint` | Custom TypeScript AST linter (`0` violations across `118` files, `11` architecture/FSM/safety rules including `<= 750 LOC`/file) |
| 3 | `npm run build` | Browser ES modules + self-contained `public/dist/mcp-app.html` |
| 4 | `npm test` | Unit, parity-fuzz, API, FSM, MCP, Z3, and Hypothesis test suites (`node --test "test/*.test.ts"`) |
| 5 | `npm run eval:local -- --strict` | `146/146` deterministic checks (`90` engine/gate/case + `28` Z3 + `28` Hypothesis/pytest), `0` skips |
| 6 | `npm run verify:ui -- --strict` | `17` headless Chromium smoke checks + seeded property-based UI fuzzer (`388` invariant checks across 40 actions) |

</details>

---

## Technical Reference

<details>
<summary>MCP server catalog (11 tools over Streamable HTTP &amp; stdio)</summary>

| Tool | Purpose |
|---|---|
| `get_ir_guide` | Complete IR authoring guide (syntax, simultaneous effects, `params` vs. `assumptions`, limits) |
| `gate_spec` | Structural, coverage, parameter-faithfulness, unused-param, and vacuity gates; returns reusable `specId` |
| `run_faithfulness_probes` | Guard sensitivity, atomic folds, and invariant mutation resistance |
| `verify_ir` | Model-check an IR (or `specId`), compare up to 12 `scenarios`, and set `useZ3: true` for Z3 `k`-induction |
| `must_reach` | Existential reachability via `!(expr)` safety duality |
| `diff_specs` | Semantic product-IR diff across two revisions over guards, observable state, and invariants |
| `propose_fix` | Deterministic search for the smallest verified rule edit that proves all invariants |
| `open_workbench` | Render a check interactively in the embedded MCP App workbench |
| `generate_handoff` | Export `SPEC.md`, `model_z3.py`, locked Python (`test_model.py`) or Node 24 TypeScript (`test_model.test.ts`) test, editable adapter, and `contractDigest` |
| `verify_contract_digest` | Verify `SPEC.md` and locked test against `CONTRACT_SHA256` and an externally pinned `expectedDigest` |
| `formalize_spec` | Compile English via server-side API (when configured) or check caller-authored IR locally |

</details>

<details>
<summary>HTTP endpoints, environment variables &amp; security/hosting</summary>

**Endpoints (`server/server.ts` + `api/`):** `GET /api/status`, `POST /mcp`, `POST /api/verify-z3`, `GET /api/specs` (`POST` requires `CLAUDE_PROOF_WRITABLE_SPECS=1`), plus optional server-backed routes `POST /api/formalize`, `POST /api/backtranslate`, `POST /api/naive-check`, `POST /api/propose-fix`.

**Environment variables (all optional; see `.env.example`):** `PORT` (`3000`), `HOST` (`127.0.0.1`), `TRUST_PROXY` (`1` behind a reverse proxy you control), `DEMO_ACCESS_TOKEN` (optional magic-link gate), `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS`, `CLAUDE_PROOF_WRITABLE_SPECS`, and optional server-side Claude config (`ANTHROPIC_API_KEY`, `CLAUDE_MODEL`, `CLAUDE_EFFORT`, `CLAUDE_TIMEOUT_MS`, `CLAUDE_FALLBACKS`).

**Hosting & isolation (`Dockerfile`, `render.yaml`, `.github/workflows/check.yml`):**
- Non-root Node 24 + pinned Python `.venv` container with strict CSP (`default-src 'self'`, `connectDomains: []` in the embedded MCP App), `textContent`-only DOM construction, and `robots.txt` `Disallow: /`.
- Off-thread `/mcp` compute in a bounded `worker_threads` pool (`2` active, `8` queued, `12s` deadline with immediate `worker.terminate()` on timeout/disconnect); Z3 runs in dedicated isolated subprocesses via `server/lib/z3-service.ts`.
- IPv6 `/64` rate-limit bucketing without active-key eviction, per-client negotiated session caps (`16`/client, `256` global), and separate LRU isolation for sessionless requests.

</details>

<details>
<summary>Repository layout</summary>

```text
shared/        Pure isomorphic engine: expression AST, IR, BFS solver, probes, algebra, gate, codegen, FSM core
server/        HTTP server (server.ts) and backend libs (Z3 service, worker pool, rate limiter, formalize machine)
api/           Thin HTTP route handlers mounted by server/server.ts
public/        Native ES module browser workbench, MCP App bridge, styles, fonts, icons, robots.txt
docs/brand/    README light/dark hero banners, MCP illustration, and mark/wordmark SVGs
data/specs/    Compiled Real-world & Example IR records
evals/         Evaluation index (evals/README.md), matched-budget & ablation reports, deterministic local suite
scripts/       Build, AST linter, headless UI verifier, MCP server/session/operations, Z3 runner
test/          node --test unit, parity-fuzz, API, FSM, MCP, Z3, and Hypothesis suites
.claude/       /proof Claude Code skill (.claude/skills/proof/SKILL.md)
FEATURE_MAP.md Canonical UI vocabulary, DOM/ARIA anchors, and state-machine diagrams
AGENTS.md      Agent architecture and verification conventions
```

</details>

---

*Independent product-concept prototype created for an Anthropic interview — not an official Anthropic product. Verification outputs are authoring-time logic checks and not clinical, legal, or regulatory certification.*

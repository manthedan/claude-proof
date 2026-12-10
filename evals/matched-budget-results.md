# Matched-Run MCP Evaluation — Suite 1 (`claude-proof` @ `9efd212`)

> **Audit Correction (Header-Scrubbed, Position-Swapped Re-Grade — Canonical Result):** Our self-audit caught two methodological flaws in the initial single-order pass below (`14–3–1`): raw report titles leaked `(Arm A)` / `(Arm B, Claude Proof MCP)` and single-order grading favored position `Y`. After scrubbing all arm/brand/path labels (`0` leaks in [`benchmarks/suite1-matched-budget/pairs-scrubbed/`](benchmarks/suite1-matched-budget/pairs-scrubbed/)) and re-grading all 18 pairs in **both** `X/Y` and `Y/X` orders (`gpt-6.2-astra`, **0 order flips**, [`benchmarks/README.md`](benchmarks/README.md)), strict both-orders preference moved to **`4–3–11`** (`Sonnet 5.5` `1–0–5`, `Opus 5.5` `1–3–2`, `Fable 5.2` `2–0–4`; `3–0` on `case-01-refund-ledger`; mean ambiguity `4.17` vs `4.50`, mean assurance `4.25` vs `4.22`), with bug recall unchanged at **`15/15` per arm**. The original single-order table is preserved below for transparency.

**Date:** 2026-12-10  
**Design:** 6-case matched-run head-to-head across 3 Claude tiers (`claude-sonnet-5-5`, `claude-opus-5-5`, `claude-fable-5-2`, all `effort: high`; **36 runs / 18 pairs**; `60–77 LOC` modules; `case-02` and `case-03` are anonymized versions of real bugs found in this repo).  
- **Arm A (Baseline):** Plain Claude Code inspecting `SPEC.md` + `.ts` module, writing & running native Node 24 stateful/property-based tests (`>=200` seeded walks + targeted edge cases).
- **Arm B (Claude Proof `/mcp`):** Same model & prompt + live local `claude-proof` `/mcp` server (`9efd212` + Z3) + runnable Node 24 real-code verification.
- **Independent Grader:** `gpt-6.2-astra` (`reasoningEffort: high`) grading all 18 pairs (`X` vs `Y`) against `GROUND_TRUTH.json`.

---

## Headline Results

| Metric | Arm A (Native Property Tests) | Arm B (Claude Proof `/mcp`) | Delta |
|---|---:|---:|---:|
| **Head-to-Head Preference (18 pairs)** | 3 wins | **14 wins** *(1 tie)* | **14–3–1 (`78%` win rate)** |
| **Planted Code Bug Recall (30 defective runs: 15/arm)** | 15 / 15 (100%) | 15 / 15 (100%) | Tie |
| **False Code Bugs on Clean Control (6 runs: 3/arm)** | 0 / 3 (0%) | 0 / 3 (0%) | Tie |
| **Owner-Actionable Ambiguity Quality (1–5)** | 2.94 | **3.94** | **+1.00** |
| **Assurance Strength (1–5)** | 4.06 | **4.72** | **+0.66** |
| **MCP Gate Try-1 Valid (15 logged runs)** | — | **15 / 15 (100%)** | — |
| **Avg Total Solver Time per Case (15 logged runs)** | — | **5.75s** *(~5.3 calls; `0` Z3 timeouts in logged runs)* | — |

### By Model Tier (Frozen Harness Scaling)

| Model | Head-to-Head (`MCP` – `Native` – `Tie`) | Ambiguity Quality (`MCP` vs `Native`, /30) | Assurance Strength (`MCP` vs `Native`, /30) |
|---|---:|---:|---:|
| `claude-sonnet-5-5` | **5 – 0 – 1** | **27** vs 19 | **29** vs 25 |
| `claude-opus-5-5` | **4 – 2 – 0** | **22** vs 17 | **26** vs 22 |
| `claude-fable-5-2` | **5 – 1 – 0** | **22** vs 17 | **30** vs 26 |

### By Case

| Case | Type | Head-to-Head (`MCP` – `Native` – `Tie`) |
|---|---|---:|
| `case-01-refund-ledger` | Payments Refund + Chargeback | **3 – 0 – 0** |
| `case-02-quota-guard` | Anonymized Pre-Fix `ratelimit.ts` (`51d431b~1`) | 1 – 1 – 1 |
| `case-03-conn-pool` | Anonymized Pre-Fix `mcp-sessions.ts` (`5af70fb~1`) | **2 – 1 – 0** |
| `case-04-etag-store` | RFC 9110 `If-Match` + Async TOCTOU Store | **3 – 0 – 0** |
| `case-05-lease-control` | Clean Control: Safe Distributed Lease Manager | **3 – 0 – 0** |
| `case-06-renewal-engine` | Medicaid Renewal Engine (`42 CFR § 435.916`) | **2 – 1 – 0** |

---

## What This Honestly Shows (And Its Caveats)

**Why bug recall tied — and why `/mcp` still won 14–3–1:**
- On small, self-contained ~80-LOC single-file modules with explicit safety invariants in `SPEC.md`, matched-budget Plain Claude Code + native property tests already caught 100% of planted bugs.
- **Where `/mcp` consistently won (`+1.00` Ambiguity Quality, `+0.66` Assurance Strength):**
  1. **Exhaustive multi-world policy analysis:** On `case-01-refund-ledger`, `/mcp` proved which exact combinations of policy choices preserve the `$100` cap vs. break it across all 8–32 worlds — separating safety-critical Finance decisions from non-hinging wording questions.
  2. **Proving partial-fix independence:** On `case-04-etag-store`, `/mcp` verified atomicity and strong comparison separately and together, proving neither partial fix alone restores the invariant.
  3. **Exhaustive bounded assurance on clean code:** On `case-05-lease-control`, `/mcp` backed the clean verdict with exhaustive BFS + Z3 + mutation-sensitivity checks rather than random walk sampling alone.

**Honest Caveats & Real Engineering Finding:**
1. **Scope:** 6 small single-file TypeScript modules (~80 LOC each), 1 run per `(model, case, arm)` cell — directional evidence, not a substitute for multi-service historical incident replay.
2. **Partial blinding leak:** The independent grader (`gpt-6.2-astra`) noted that asymmetric report headings disclosed the arm identity (e.g., solver sections vs. random-walk sections), though it never accessed the pairing key or raw run directories. Our follow-up no-hint multi-step eval (`evals/multistep-nohint-results.md`) fixes this with identical neutral headings and scrubbed arm/tool names.
3. **Loopback session cap:** Runs #16–18 (`fable-5-2` C1, C2, C6) hit our own `MAX_SESSIONS_PER_CLIENT = 16` cap on `127.0.0.1` (because the harness did not close finished sessions via `DELETE /mcp`) and executed the identical Claude Proof tool calls via the direct MCP connection (so bridge JSONL timing covers 15/18 runs; Fable C5 also hit one depth-24 Z3 timeout and corroborated cleanly at depth 8).
4. **Actionable v1 finding uncovered live:** On `case-04-etag-store`, `fable-5-2` tried `generate_handoff(language: "typescript")` and hit a real limitation — the generated TypeScript adapter is synchronous and cannot directly wrap `async conditionalPut` (highlighting async SUT adapter support as a concrete v1 item).

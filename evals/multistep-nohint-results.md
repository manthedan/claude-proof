# No-Hint Multi-Step Loophole Matched-Run Eval — Suite 2 (`claude-proof` @ `9efd212`)

> **Audit Correction (Header-Scrubbed, Position-Swapped Re-Grade — Canonical Result):** Re-grading all 15 scrubbed pairs in **both** `X/Y` and `Y/X` orders (`gpt-6.2-astra`, **0 order flips**, [`benchmarks/suite2-multistep-nohint/`](benchmarks/suite2-multistep-nohint/)) yields strict both-orders preference of **`4–3–8`** (`Sonnet 5.5` `0–1–4`, `Opus 5.5` `2–2–1`, `Fable 5.2` `2–0–3`; mean ambiguity `4.00` vs `3.83`, mean assurance `4.30` vs `4.40`), and **`8–6–19` combined** across all 33 pairs (`Fable 5.2` `4–0–7`), with bug recall unchanged at **`12/12` per arm** (`27/27` per arm combined). The original single-order pass (`8–6–1`) is preserved below for transparency.

**Date:** 2026-12-10  
**Design:** Follow-up to `evals/matched-budget-results.md` designed to test harder multi-step interaction loopholes (`93–138 LOC` single-file TypeScript modules with **zero bug hints** in `SPEC.md`), fix heading-based blinding leaks, and keep all Arm B runs cleanly under the `16`-session loopback cap (`15/15` logged cleanly, `0` cap hits).  
- **Matrix:** 5 cases (4 multi-step loopholes + 1 clean WAL/checkpoint durability control) × 3 Claude tiers (`claude-sonnet-5-5`, `claude-opus-5-5`, `claude-fable-5-2`, all `effort: high`) × 2 arms = **30 runs / 15 pairs**.
- **Arm A (Baseline):** Plain Claude Code inspecting `SPEC.md` + `.ts` module, writing & running native Node 24 tests (random walks, shrinking, differential reference models, bounded search).
- **Arm B (Claude Proof `/mcp`):** Same model & prompt + live local `claude-proof` `/mcp` server (`9efd212` + Z3) + runnable Node 24 real-code verification.
- **Identical Neutral Report Format:** Both arms used the exact same 4 headings (`## Verdict`, `## Reproducible Code Bugs`, `## Spec Ambiguities`, `## Verification Summary & Exclusions`) with paths, arm labels, model names, and tool brand names scrubbed before grading.
- **Independent Grader:** `gpt-6.2-astra` (`reasoningEffort: high`) grading all 15 pairs (`H01`–`H15`) against `GROUND_TRUTH.json`.

---

## Headline Results

| Metric | Arm A (Native Property Tests) | Arm B (Claude Proof `/mcp`) | Delta |
|---|---:|---:|---:|
| **Head-to-Head Preference (15 pairs)** | 6 wins | **8 wins** *(1 tie)* | **8–6–1 (`53%` / `57%` decisive)** |
| **Planted Code Bug Recall (24 defective runs: 12/arm)** | 12 / 12 (100%) | 12 / 12 (100%) | Tie |
| **False Core Durability Bugs on Clean Control (6 runs: 3/arm)** | 0 / 3 (0%) | 0 / 3 (0%) | Tie |
| **Owner-Actionable Ambiguity Quality (1–5)** | 4.27 | **4.40** | **+0.13** |
| **Assurance Strength (1–5)** | 4.67 | **4.93** | **+0.27** |
| **MCP Bridge Reliability (15 logged runs)** | — | **15 / 15 sessions clean** *(137 calls, 1 tool error, `0` session-cap hits, median `1.5s` / avg `8.4s` total solver time)* | — |

### By Model Tier (Frozen-Harness Scaling Signal)

| Model | Head-to-Head (`MCP` – `Native` – `Tie`) | Ambiguity Quality (`MCP` vs `Native`, /25) | Assurance Strength (`MCP` vs `Native`, /25) |
|---|---:|---:|---:|
| `claude-sonnet-5-5` | 2 – 3 – 0 | 21 vs 21 | **25** vs 23 |
| `claude-opus-5-5` | 2 – 3 – 0 | 21 vs 21 | **24** vs 22 |
| `claude-fable-5-2` | **4 – 0 – 1** | **24** vs 22 | **25** vs 25 |

### By Case

| Case | Domain & Loophole Class | Head-to-Head (`MCP` – `Native` – `Tie`) |
|---|---|---:|
| `hard-01-billing-credits` | SaaS billing proration + promo credit cash-out + card refund loophole (`$190` on `$100`) | 1 – 1 – 1 |
| `hard-02-rbac-delegation` | Payout RBAC delegation revocation + failed-job stale-approval retry/execute bypass | **2 – 1 – 0** |
| `hard-03-clinical-dosing` | Oncology rolling 2-cycle Grade 3 discontinuation reset on dose-reduced resume | 1 – 2 – 0 |
| `hard-04-escrow-auction` | Multi-party escrow backup-bid restore without re-locking (`-$100` buyer insolvency) | **2 – 1 – 0** |
| `hard-05-wal-control` | Clean control: Write-Ahead Log & Snapshot Checkpointer | **2 – 1 – 0** |

---

## Combined Matched-Budget Totals (Suite 1 + Suite 2 = 66 Runs / 33 Pairs)

Across both matched-budget suites (`evals/matched-budget-results.md` + this suite), independently graded by `gpt-6.2-astra`:
- **Canonical scrubbed, both-orders result (`X/Y` + `Y/X`, `0` direct order flips, [`benchmarks/`](benchmarks/)):**
  - **Head-to-head:** **`Claude Proof /mcp` 8 – 6 – 19 `Plain Claude Code + Native Property Tests`** (`Sonnet 5.5` `1–1–9`, `Opus 5.5` `3–5–3`, `Fable 5.2` `4–0–7`).
- **Pre-scrub single-order pass (archived above for transparency; biased by Suite 1 title leaks and Y-position bias):** `22–9–2` (`Sonnet 7–3–1`, `Opus 6–5–0`, `Fable 9–1–1`).
- **Bug recall (unchanged across both passes):** Tied `100%` (**`27/27` vs `27/27` defective runs per arm**, `54/54` total) across single-file TypeScript modules (`60–138 LOC`), with `0/6` false core bugs per arm (`0/12` total) on clean controls.

---

## Key Takeaways & Honest Caveats

1. **Stronger models extract markedly more leverage from the formal tool (`2–3` on Sonnet/Opus → `4–0–1` undefeated on Fable 5.2):** On these harder cases, `Fable 5.2` used `/mcp` to cross candidate repair variants against every policy world (`16` worlds on RBAC; `2` repair variants × `2` window definitions on Clinical Dosing; re-locking + funding check + guard-drop mutation probes on Escrow Auction) while still reproducing everything on real TypeScript.
2. **Why Native won 6 pairs on Sonnet/Opus:** On `hard-01` and `hard-03`, Native Sonnet/Opus validated candidate patches on an in-memory copy of the real TypeScript module, whereas Arm B validated its repair only inside the abstract IR. That highlights a concrete product takeaway: `/mcp` shines sharpest when paired with real-code patch verification (or generated contract execution), not as a substitute for running code tests.
3. **Honest ceiling on single-file bug recall:** Even with zero bug hints and 4–7 step interaction loopholes, frontier Claude Code with native Node 24 search/property tests still found `12/12` planted bugs in ~100–140 LOC standalone files. Measuring whether formal verification lifts *bug recall* (not just policy-world clarity and repair assurance) requires multi-file / cross-service production state machines where naive single-file fuzzing cannot easily enumerate interactions.
4. **Unexpected real finding on the clean control (`hard-05-wal-control`):** All 6/6 runs correctly verified that the WAL/snapshot/truncation/recovery durability logic is bug-free, and 4/6 runs (`Sonnet` A/B and `Fable` A/B) additionally spotted a real JavaScript edge case in our control's serialization helper (`mapToObj` assigning `out[k] = v` onto `{}` drops literal key `"__proto__"` from returned snapshots).
5. **Partial method blinding:** Even with identical neutral headings and scrubbed brand/arm/model strings, `gpt-6.2-astra` noted that method blinding remained partial because reports naturally described their verification evidence (e.g., multi-world solver checks vs. explicitly noting no proof tools were used).

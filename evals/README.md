# Claude Proof — Evaluation Index & Build-Stage Chronology

This directory contains both our **current `/mcp` matched-budget evaluations** and **earlier build-stage ablations** from earlier revisions of the prototype. Because Claude Proof evolved across three distinct architectural stages during development, the table below records which revision and architecture each committed report measured.

## Current Product Surface: Host-Driven `/mcp` + `/proof` (`9efd212`)

All target cases, header-scrubbed pair reports, X/Y keys, `GRADER_PROMPT.md`, and both forward/swapped `gpt-6.2-astra` grade logs are committed under **[`evals/benchmarks/`](benchmarks/README.md)** so every count below can be re-tallied locally (`0` order flips across all 33 pairs).

| Report | Stage & Architecture | What It Tests | Key Result (Header-Scrubbed, Both-Orders Strict) |
|---|---|---|---|
| **[`matched-budget-results.md`](matched-budget-results.md)** | Current `/mcp` (`9efd212`, Dec 10) | **36-run (18-pair) matched-run head-to-head:** Plain Claude Code + Native Property Tests vs. Claude Proof `/mcp` across `Sonnet 5.5`, `Opus 5.5`, `Fable 5.2` on 6 TypeScript modules (`60–77 LOC`: payments, anonymized pre-fix `ratelimit.ts`/`mcp-sessions.ts`, RFC 9110 `If-Match`, clean lease control, Medicaid renewal), graded in both X/Y and Y/X orders by `gpt-6.2-astra` (partial method blinding). | **`4–3–11`** strict (`0` order flips; `Sonnet` `1–0–5`, `Opus` `1–3–2`, `Fable` `2–0–4`; `3–0` on `case-01-refund-ledger`); tied `15/15` per-arm bug recall (`0/3` per-arm false bugs). *(Replaced earlier unblinded single-order `14–3–1` after we caught report-title leakage and Y-position bias.)* |
| **[`multistep-nohint-results.md`](multistep-nohint-results.md)** | Current `/mcp` (`9efd212`, Dec 10) | **30-run (15-pair) harder no-hint multi-step loophole head-to-head:** 4 `93–138 LOC` multi-step modules with zero bug hints (SaaS billing credits, RBAC delegation revocation, clinical dosing window, escrow auction fallback) + 1 clean WAL durability control across all 3 Claude tiers, graded in both X/Y and Y/X orders by `gpt-6.2-astra`. | **`4–3–8`** strict (**`8–6–19`** combined across 33 pairs, `0` order flips: `Sonnet` `1–1–9`, `Opus` `3–5–3`, `Fable 5.2` `4–0–7`); tied `12/12` per-arm single-file bug recall (`27/27` per arm combined). |
| **[`semi-verification-results.md`](semi-verification-results.md)** | Current `/mcp` (`a04d764` + `diff_specs` guide update, Dec 11) | **Two objective, zero-LLM-judge evals:** (A) **40-run "Ask vs. Quietly Guess" semi-verification eval** (`claude-fable-5-2`) on 10 opaque specs (`S01`–`S10`, pre-registered SHA-256 coin-flip owner ground truth) comparing default coding prompt (`P0`), ask-first Plain Fable (`P1`), and Fable + `/mcp` (`M1`); (B) **$0 mutation-kill & portability test** across 6 patched modules (`armA` native tests vs. `armB` locked IR contract). | **Eval A:** `P0` silently guessed `15/15` (`60%` owner match; `40%` self-green-but-wrong with `0` seed variance); `P1` hit **`5/5` (`100%`)** and `M1` hit **`4/5` (`80%`)** with `0/5` clean false alarms (`M1` missed `S04` promo cashability because invariant-hinging alone ignored payout divergence — fixed via `diff_specs` guide update with `0/2` clean regressions). **Eval B:** Locked IR contract ported zero-edit onto independent code on **`5/6`** modules (vs. `1/6` native) and killed **`95.5%–97.2%`** of state-machine mutants (`33%–78%` where parsing/math sat outside IR). |
| **[`mcp-host-driven-results.md`](mcp-host-driven-results.md)** | `/mcp` + `/proof` (`055e54d` / `5edcb33`, Dec 9) | **13 blind runs** of host-driven Claude (`Sonnet 5.5`, `Opus 5.5`, `Fable 5.2`) calling `/mcp` directly on the exact verbatim specs where the earlier fixed pipeline struggled (`RFC 9110 If-Match`, `7 CFR § 273.9(a)` SNAP, Medicaid, `contract-ambiguous`), plus a live TS conformance test on `server/lib/formalize-machine.ts`. | **`13/13` valid `gate_spec` passes (`12/13` zero-retry; `1` SNAP phrasing retry)**, corrected prior fixed-pipeline `If-Match` and SNAP errors even on `Sonnet 5.5`, and caught a real bug in `formalize-machine.ts` (`5edcb33`). |

---

## Historical Build-Stage Ablations (Earlier Fixed Server Pipeline)

These reports are preserved verbatim as historical diagnostic milestones from earlier stages of the build — they do **not** reflect the current host-driven `/mcp` workflow:

| Report | Revision / Stage | What It Measured | Why It Mattered |
|---|---|---|---|
| **[`results.md`](results.md)** | Day-1 fixed `/api/formalize` (`a6607e4`, Dec 7) | 28-case single-turn plain Claude vs. fixed server formalization pipeline (`claude-opus-5-5`). | First diagnostic baseline (`25/28` vs `22/28` verdicts; `3/6` vs `1/6` ambiguity recall; `1/18` false green on `contract-ambiguous`). Exposed the atomic-fold blind spot later analyzed in `mcp-host-driven-results.md`. |
| **[`implement-results.md`](implement-results.md)** | Day-1 fixed handoff (`a6607e4`, Dec 7) | 6-case downstream Python implementation loop against full-file-hashed `test_model.py` + Hypothesis. | Showed Turn-2 conformance lifting from `3/6 (50%)` → `5/6 (83%)` with `0/6` contract tampering or AST cheats (small sample; reference IRs; no non-verifier retry control). |
| **[`real-world-results.md`](real-world-results.md)** | Pre-fix verbatim specs (`047bc74`, Dec 7) | Zero-retry fixed pipeline on 5 verbatim public specs (OAuth 2.0, HTTP `If-Match`, AWS IAM, USDA SNAP, Stripe Refunds). | Honest human faithfulness audit rated 3/5 `Low`/`Mixed` and surfaced 5 deterministic compiler/audit bugs fixed in `2d63e1c` — directly motivating the pivot to host-driven `/mcp`. |
| **[`bendep-results.md`](bendep-results.md)** | Post-compiler-fix `/api/formalize` (Dec 8) | 7 curated 6-sentence public-interest excerpts (Medicaid, FDA Ibrance, EPA drinking water, utility shutoff, IDEA, WHO SAM). | Achieved `7/7` clean gate pass and `6/7` Z3 agreement (`who-sam-discharge` Z3 failure documented honestly); 3 compiled records committed in `data/specs/`. |

---

## Deterministic Offline Suite (`npm run eval:local`)

`cases.ts`, `stress-cases.ts`, `local.ts`, and `run.ts` implement the deterministic offline verification suite (`146/146` BFS, Z3, and Hypothesis parity checks with `--strict`) run on every `npm run check`.

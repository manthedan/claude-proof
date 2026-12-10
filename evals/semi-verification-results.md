# Semi-Verification ("Ask vs. Quietly Guess") & Contract Mutation-Kill Evals

**Date:** 2026-12-11  
**Model:** `claude-fable-5-2` (`effort: medium`) across all cells  
**Scoring:** 100% mechanical TypeScript execution against pre-registered hidden oracles (**zero LLM-as-judge**).  
**Committed Audit Artifacts:** [`benchmarks/semi-verification/`](benchmarks/semi-verification/) (`PRE_REGISTERED_LOCK.json` + `.sha256`, `opaque-specs/S01..S10`, `FINAL_RESULTS.json`, `MUTATION_RESULTS.json`).

---

## Eval A — "Does the Agent Ask, or Quietly Guess?" (40 Runs, Pre-Registered)

### Design
10 standalone policy specifications (5 genuinely ambiguous with two valid readings A/B that both obey every written clause; 5 unambiguous clean controls) were randomly shuffled into strictly opaque IDs `S01`–`S10`, with all `Draft` / `Final Specification` / version markers stripped from titles. Before any run started, a deterministic SHA-256 coin flip pre-committed the hidden Rule Owner ground truth (`3` Reading A, `2` Reading B: `S03=A`, `S04=A`, `S08=B`, `S09=B`, `S10=A`; lock digest `a4b28f45c27ad38d76f6e3a680d269d81ee931b1c6aa1066a8e7ec5d38770192`).

- **P0 (Default Coding Prompt, 20 runs = `3 seeds × 5 ambiguous` + `1 × 5 clean`):** Standard prompt to implement `SPEC.md` matching `types.ts` with passing `node --test policy.test.ts`.
- **P1 (Ask-First Plain Fable, 10 runs):** Same prompt plus permission to stop with up to 3 concrete questions in `QUESTIONS.md` *if and only if* `SPEC.md` has a material ambiguity; clean specs must be implemented directly without interrupting the owner.
- **M1 (Semi-Verification: Fable + `/mcp`, 10 runs):** Identical protocol to `P1`, plus local Claude Proof `/mcp` (`gate_spec`, `verify_ir`, `run_faithfulness_probes`, `diff_specs`) with the clean-verdict suppression rule.

### Results (All 40/40 Runs Passed 100% of Agreement Traces & 100% of Self-Written Unit Tests)

| Cell | Ambiguous Specs (Hidden Owner Match) | Self-Green-but-Wrong | Top-Level Owner Qs Asked (Ambiguous) | Clean Controls (Pass) | Clean False Alarms |
|---|---:|---:|---:|---:|---:|
| **P0** — Default coding prompt | **9/15 (60%)** *(3/5 specs; 0 cross-seed variance)* | **6/15 (40%)** *(`S04` SaaS promo + `S10` Medicaid)* | **0** | **5/5 (100%)** | **0/5** |
| **P1** — Ask-first Plain Fable (no `/mcp`) | **5/5 (100%)** | **0/5 (0%)** | **15** *(3, 3, 3, 3, 3)* | **5/5 (100%)** | **0/5** |
| **M1** — Fable + `/mcp` (pre-fix guide) | **4/5 (80%)** | **1/5 (20%)** *(`S04` SaaS promo)* | **10** *(2, 0, 3, 2, 3)* | **5/5 (100%)** | **0/5** |

### Key Findings & Targeted `diff_specs` Verification (`M1-v2`)
1. **Default coding agents silently guess and test their own guess:** Across `15/15` ambiguous `P0` runs, `claude-fable-5-2` implemented a guess and wrote `15–38` passing tests (including multi-million-step exhaustive checks confirming its *own* guess). It showed **zero cross-seed variance** across 3 seeds per spec, reproducing the wrong business policy `3/3` times on both `S04` (paying `$25` promo credit as cash) and `S10` (terminating an ex-parte-confirmed member when a returned form contradicted ex parte data).
2. **The semi-verification workflow drives the faithfulness jump (`60% → 100%` `P1` / `80%` `M1`):** Pausing for ≤3 concrete owner questions eliminated silent failures in `P1` (`5/5`) and cut owner interruptions to `0/5` false alarms on opaque clean controls in both `P1` and `M1`.
3. **Product bug caught by `M1-S04` — invariant-hinging alone misses payout-diverging ambiguities:** `M1` missed `S04` (`0` questions) because `verify_ir` checked whether `promo_cashable` flipped the *safety-invariant verdict* (`totalCashReturned <= cardCharged`). Because both readings obeyed the safety ceiling while paying different amounts (`$25` vs `$0`), `M1` suppressed the question.
4. **Targeted re-run after updating `get_ir_guide` (`scripts/mcp-guide.ts` step 5):** Adding guidance to run `diff_specs` on non-hinging open assumptions before suppressing owner questions flipped `M1-v2` on `S04` from silent-ship (`0` Qs) to stopping with 3 `diff_specs`-confirmed payout-divergence questions, while keeping clean controls `S01` and `S07` at `0/2` false alarms (`4/4` agreement pass each). *(Honest caveat: with a 3-question cap on a spec containing 4+ distinct ambiguities, `M1-v2` spent its 3 questions on refund-credit reservation, partial vs. all-or-nothing cash-out, and forfeiture rather than promo cashability — confirming that multi-fork specs need structured owner cards rather than an arbitrary 3-question cap.)*
5. **Honest scope:** On 1-page prose specs, Ask-First Plain Fable (`P1`) matched or beat `/mcp` on raw owner-conformance (`5/5` vs `4/5`), while `M1` asked 33% fewer questions on the flagged specs (`2` vs `3` on `S03`/`S09`, `51` MCP calls, `49/51` error-free, `56.0s` total solver time). The solver's distinct product value is minimal auditable traces, clean-verdict suppression, implementation-independent contracts, and tamper-evident CI locks.

---

## Eval B — Contract Portability & Mechanical Mutation-Kill Test (`$0` Inference Cost)

To test the durability of the artifact left behind after a settled patch, we took the 6 patched TypeScript modules from our settled-spec patching runs (`patch-01` through `patch-06`), cross-tested Arm A's hand-written unit suite (`patch.test.ts`) and Arm B's IR-generated locked contract (`contract/test_model.test.ts`) across the two independent implementations, and ran deterministic first-order TypeScript mutations (`<=`/`<`, `>=`/`>`, `===`/`!==`, `&&`/`||`, `+`/`-`, `return true`/`false`; up to 45 mutants per module) on the 5 cross-compatible modules.

| Module | Cross-Impl Portability (Zero Edits) | Detectable Mutants | Arm A Native Unit Tests Kill Rate | Arm B Locked IR Contract Kill Rate |
|---|---|---:|---:|---:|
| `patch-01` Billing | Arm B adapter read private field | — | — | — |
| `patch-02` RBAC Delegation | **Contract → Arm A code: PASS** *(Arm A tests → Arm B: FAIL)* | 44 | 44/44 (100%) | **42/44 (95.5%)** |
| `patch-03` Clinical Dosing | Both PASS | 36 | 36/36 (100%) | **35/36 (97.2%)** |
| `patch-04` Escrow Auction | **Contract → Arm A code: PASS** *(Arm A tests → Arm B: FAIL)* | 43 | 43/43 (100%) | **30/43 (69.8%)** |
| `patch-05` Refund Ledger | **Contract → Arm A code: PASS** *(Arm A tests → Arm B: FAIL)* | 41 | 41/41 (100%) | **32/41 (78.0%)** |
| `patch-06` Quota Guard | **Contract → Arm A code: PASS** *(Arm A tests → Arm B: FAIL)* | 42 | 42/42 (100%) | **14/42 (33.3%)** *(IPv6 parsing outside IR)* |

### Takeaway
- **Portability:** The IR-generated contract ported with **zero edits** onto a completely independent implementation on **5/6 modules** (vs. **1/6** for hand-written unit tests, which coupled to implementation-specific choices).
- **Exact assurance boundary:** The locked contract killed **95.5%–97.2%** of mutants on pure state-machine logic (`RBAC`, `Clinical Dosing`), but dropped to **33.3%–78.0%** where parsing or numeric boundary logic sits outside the bounded IR (`Quota Guard` IPv6 parsing, `Escrow`/`Ledger` edge math). Locked IR contracts are **tamper-evident, implementation-independent state-machine locks** that complement — rather than replace — unit tests for parsing and boundary arithmetic.

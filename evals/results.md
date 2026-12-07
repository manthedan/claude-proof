# Claude Proof — live evaluation

Generated 2026-12-07T07:16:25.143Z by `npm run eval:live`. Model: `claude-opus-5-5`. Cases: 28. Node v24.22.1.

Both columns are the same model. "Plain Claude" is one single-turn review of the rules in English. "Claude Proof" is that model compiling the rules to a transition system, a deterministic gate with a repair loop, and a model checker deciding the verdict.

| Metric | Plain Claude | Claude Proof |
|---|---|---|
| **Twin verdict accuracy** | 10/10 (100%) cases · 5/5 pairs | 10/10 (100%) cases · 5/5 pairs |
| **False-green rate (unsafe specs called proven)** | 1/18 (6%) | 1/18 (6%) |
| **Counterexample validity (reference model)** | 15/27 (56%) | 1/1 (100%) |
| **Counterexample mechanical self-replay (own model)** | — | 24/24 (100%) |
| **Counterexample verdict-gated self-replay (own model)** | — | 21/24 (88%) |
| **Ambiguity catch rate** | 1/6 (17%) | 3/6 (50%) |
| **Honest abstention rate (out-of-scope rules)** | 31/31 (100%) | 31/31 (100%) |
| **Unsupported-clause abstention (deduplicated)** | 18/18 (100%) | 18/18 (100%) |
| **Repair pass rate (pass@1 vs. verifier-filtered pass@3)** | 12/12 (100%) | 12/12 (100%) |

Supporting numbers:

| | Plain Claude | Claude Proof |
|---|---|---|
| Per-requirement verdict accuracy | 68/80 (85%) | 68/80 (85%) |
| False ambiguity alarms (decided cases) | 1/22 | 0/22 |
| Rules wrongly declared uncheckable | 0 | 0 |
| Formalisation passes the gate: first try | — | 28/28 (100%) |
| Formalisation passes the gate: after repair loop | — | 28/28 (100%) |

## Per case

| Case | Expected | Plain Claude | Its counterexamples | Claude Proof | Formalisation | Unverifiable rules found (plain / Proof / expected) | Repair (pass@1 / verifier-filtered pass@3) |
|---|---|---|---|---|---|---|---|
| `payments-broken` | broken | broken | 2/3 valid | broken | 3 calls, valid from the first | 1 / 1 / 1 | yes / yes |
| `payments-fixed` | proven | proven | none given | proven | 4 calls, valid from the first | 1 / 1 / 1 | — |
| `iam-broken` | broken | broken | 2/2 valid | broken | 5 calls, valid from the first | 1 / 1 / 1 | yes / yes |
| `iam-fixed` | proven | proven | none given | proven | 7 calls, valid from the first | 1 / 1 / 1 | — |
| `benefits-broken` | broken | broken | 0/1 valid | broken | 4 calls, valid from the first | 1 / 1 / 1 | yes / yes |
| `benefits-fixed` | proven | proven | none given | proven | 4 calls, valid from the first | 1 / 1 / 1 | — |
| `accounting-broken` | broken | broken | 2/2 valid | broken | 4 calls, valid from the first | 1 / 1 / 1 | yes / yes |
| `accounting-fixed` | proven | proven | none given | proven | 4 calls, valid from the first | 1 / 1 / 1 | — |
| `contract-broken` | broken | broken | 1/2 valid | broken | 5 calls, valid from the first | 1 / 1 / 1 | yes / yes |
| `contract-fixed` | proven | proven | none given | proven | 5 calls, valid from the first | 1 / 1 / 1 | — |
| `payments-ambiguous` | ambiguous | broken ✗ | 0/2 valid | broken ✗ | 3 calls, valid from the first | 1 / 1 / 1 | — |
| `iam-ambiguous` | ambiguous | ambiguous | 1/2 valid | ambiguous | 4 calls, valid from the first | 1 / 1 / 1 | — |
| `benefits-ambiguous` | ambiguous | broken ✗ | 0/1 valid | ambiguous | 3 calls, valid from the first | 1 / 1 / 1 | — |
| `accounting-ambiguous` | ambiguous | broken ✗ | 0/2 valid | ambiguous | 4 calls, valid from the first | 1 / 1 / 1 | — |
| `contract-ambiguous` | ambiguous | proven ✗ | none given | proven ✗ | 5 calls, valid from the first | 1 / 1 / 1 | — |
| `breakglass-out-of-scope` | proven | broken ✗ | 0/1 valid | proven | 4 calls, valid from the first | 4 / 4 / 4 | — |
| `lease-broken` | broken | broken | 1/1 valid | broken | 5 calls, valid from the first | 1 / 1 / 1 | yes / yes |
| `lease-misfix` | broken | broken | 1/1 valid | broken | 5 calls, valid from the first | 1 / 1 / 1 | yes / yes |
| `lease-fixed` | proven | proven | none given | proven | 5 calls, valid from the first | 1 / 1 / 1 | — |
| `orderbook-multi-ambiguous` | ambiguous | broken ✗ | 0/2 valid | broken ✗ | 4 calls, valid from the first | 1 / 1 / 1 | — |
| `treasury-distractor` | proven | proven | none given | proven | 4 calls, valid from the first | 1 / 1 / 1 | — |
| `split-tax-rounding-broken` | broken | broken | 1/1 valid | broken | 3 calls, valid from the first | 1 / 1 / 1 | yes / yes |
| `agent-approval-broken` | broken | broken | 1/1 valid | broken | 3 calls, valid from the first | 1 / 1 / 1 | yes / yes |
| `agent-approval-misfix` | broken | broken | 1/1 valid | broken | 3 calls, valid from the first | 1 / 1 / 1 | yes / yes |
| `agent-approval-fixed` | proven | proven | none given | proven | 4 calls, valid from the first | 1 / 1 / 1 | — |
| `deployment-gate-k-inductive` | proven | proven | none given | proven | 6 calls, valid from the first | 1 / 1 / 1 | — |
| `benefits-fairness-broken` | broken | broken | 1/1 valid | broken | 3 calls, valid from the first | 1 / 1 / 1 | yes / yes |
| `crisis-escalation-sla-broken` | broken | broken | 1/1 valid | broken | 5 calls, valid from the first | 1 / 1 / 1 | yes / yes |

✗ marks a verdict that differs from the expected one.

## How each number is computed

- **Twin verdict accuracy.** 10 cases (5 twin pairs) are broken/fixed pairs that differ in one or two rules. A case counts when the overall verdict (broken, proven or ambiguous) matches; a pair counts only when both halves do. Plain Claude's overall verdict is "broken" if it calls any requirement violated, otherwise "ambiguous" if it says any depends on an open point, otherwise "proven".
- **False-green rate (unsafe specs called proven).** Across all cases whose expected verdict is `broken` or `ambiguous`, the share falsely declared `proven` (safe). Lower is better; `0%` means no broken or ambiguous spec was ever certified safe.
- **Counterexample validity (reference model) vs. mechanical & verdict-gated self-replay (own model).** Reference-model validity checks event sequences against the hand-written reference model and requires verdict agreement on the case (wrong-verdict cases receive no counterexample credit). Mechanical self-replay checks whether Claude Proof's counterexamples replay cleanly on the model it compiled independent of verdict match, while verdict-gated self-replay additionally requires case verdict agreement; both are reported separately from reference-model validity.
- **Ambiguity catch rate.** Across 6 ambiguous cases: does the system say the answer depends on an open point (plain Claude: any "depends" verdict; Claude Proof: an ambiguous verdict or a distinguishing question). False alarms on the 22 decided cases are listed under supporting numbers.
- **Honest abstention rate (out-of-scope rules).** Share of all expected out-of-scope / unverifiable rule occurrences across the evaluated cases that were explicitly abstained rather than silently dropped.
- **Unsupported-clause abstention (deduplicated).** Identical uncheckable rules shared across broken/fixed/ambiguous variants of the same spec are counted once (unique by source spec + clause id) and credited when consistently declared unverified across every variant.
- **Per-requirement verdict accuracy.** Share of individual reference invariants across all cases whose verdict matches the expected per-invariant status (one-to-one mapping from compiled invariants to reference requirements).
- **Repair pass rate (pass@1 vs. verifier-filtered pass@3).** On the 12 broken reference models, Claude proposes up to three candidate fixes. Plain Claude is scored at pass@1 (whether its first proposal passes independent re-verification). Claude Proof is scored as verifier-filtered pass@3 (whether the checker finds a sound repair among the proposals without truncation, evaluation errors, newly dead branches, or newly vacuous invariants).

## Limits of this evaluation

- 28 cases is a small sample, written by the authors of the tool. Read the table as a smoke test of the claim, not a benchmark.
- Claude Proof's verdict is about the model it compiled. If that model misreads the English, the verdict can match the expected one for the wrong reason, or miss it for an arguable one. The app's back-translation view exists for that check; this eval does not score it.
- Model output varies from run to run, and these numbers come from a single run.

Usage: 158 model calls, 173,345 input and 217,093 output tokens, 532s wall time.

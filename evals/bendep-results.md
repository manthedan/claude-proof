# 7-Spec Beneficial Deployments Formalization Run (`claude-opus-5-5`)

Single-run exploratory evaluation of the formalization, gate, explicit BFS, and Z3 pipeline across 7 public-interest rulebooks (public benefits, oncology dosing, drinking-water safety, utility shutoffs, special education, and pediatric malnutrition).

## Methodology & Honest Scope

- **Input format:** Each input was a curated single-paragraph, 6-sentence excerpt (859–1,192 characters) distilled from the governing regulation or clinical guideline. Sentences 1–4 described the rules and scenario, sentence 5 explicitly stated the safety guarantee to check, and sentence 6 included an open-textured judgment, exception, or operational requirement.
- **No planted switches or failure hints:** None of the prompts named a hidden assumption, enumerated an ambiguous reading, or hinted at a bug or counterexample sequence.
- **What this tests (and does not test):** This tests whether the pipeline compiles concise statutory/clinical rule excerpts into sound finite-state models and synthesizes non-obvious ambiguities and shortest counterexamples under the stated guarantee. It does **not** measure end-to-end extraction directly from raw multi-page PDFs or full CFR/USPI documents.
- **Promoted records:** Three of the seven compiled records (`medicaid-ex-parte`, `fda-ibrance`, `epa-water-retest`) are committed verbatim in `data/specs/` with zero hand-edited IR. The remaining four remain in the offline benchmark archive.

## Results Summary

- **Deterministic gate (`runGate`):** `7/7` clean pass.
- **JS explicit BFS:** `35` invariants across 7 models — `1` broken, `6` ambiguous, `28` proven.
- **Z3 cross-check:** `6/7` overall verdict agreement (`who-sam-discharge` errored / exceeded Z3 budget; `ok: false`).

| Spec ID | Governing Citation | Prompt Chars | Stated Safety Guarantee (abbreviated) | Overall JS Verdict | Invariants (B / A / P) | Z3 Cross-Check | Committed in `data/specs/` |
|---|---|---:|---|---|---:|---|---|
| `medicaid-ex-parte` | `42 CFR § 435.916` & CMS Aug 30 2023 SMDL | 905 | No procedural termination for an unreturned form when agency data confirms the child's eligibility | Ambiguous | 0 / 2 / 3 | Agreed (`ambiguous`; 3 inductive `k=1,3,1`) | Yes |
| `fda-ibrance` | FDA Ibrance USPI § 2.2, Tables 1–2 & NCI CTCAE | 1,078 | No re-escalation above the toxicity-reduced ceiling or dosing after permanent discontinuation | Ambiguous | 0 / 2 / 4 | Agreed (`ambiguous`) | Yes |
| `epa-water-retest` | `40 CFR § 141.858(a)(1)–(3)` (RTCR) | 932 | No closure with a positive active-set sample or fewer than three samples evaluated | Proven | 0 / 0 / 3 | Agreed (`proven`) | Yes |
| `cpuc-heat-shutoff` | California PUC Decision `D.20-06-003` (`R.18-07-005`) | 859 | No shutoff while weather prohibition or Medical Baseline shield applies | Ambiguous | 0 / 1 / 6 | Agreed (`ambiguous`; 6 inductive `k=1`) | Archive only |
| `idea-10day` | `34 CFR §§ 300.530(b),(d)` & `300.536` | 1,192 | No >10 cumulative removal days without teacher-consulted services or an IEP Team determination | Broken | 1 / 0 / 2 | Agreed (`broken`; 1 inductive `k=1`) | Archive only |
| `phase1-3plus3` | Oncology Phase I 3+3 Design & NCI CTCAE v5.0 | 925 | No dosing above a level with ≥2 DLTs and no escalation with unresolved DLT windows | Proven | 0 / 0 / 5 | Agreed (`proven`) | Archive only |
| `who-sam-discharge` | WHO 2013 Management of SAM in Infants & Children | 932 | No recovered discharge with severe wasting on admission indicator or bilateral oedema within 2 weeks | Ambiguous | 0 / 1 / 5 | Error (`ok: false`) | Archive only |

## Recorded Caveats & Methodological Limits

1. **Curated excerpts:** Prompts were authored from primary sources rather than parsed verbatim from full regulatory PDFs, and each explicitly supplied the target safety guarantee.
2. **Finitization guards:** In `fda-ibrance`, the compiler added cycle-bounding counters (`tox_events < 3`, `inh_cycles < 2`) inside action guards so BFS terminated cleanly. Because those sit in guards rather than triggering integer range clipping, JS BFS and Z3 certify the holding invariants as `proven` for the finitized model without flagging the cycle cap.
3. **Mutation-probe truncation:** `checkSpecTeeth` uses a default `maxMutations = 64` budget and recorded `truncated: true` (leaving some proven invariants `inconclusive`) on `medicaid-ex-parte` (2 of 3), `fda-ibrance` (1 of 4), and `aws-iam` (2 of 5).
4. **No Hypothesis pass count recorded in `summary.json`:** The benchmark runner's automated pytest hook failed due to a missing Python path in `summary.json`, so no historical Hypothesis test pass count is claimed for this archive.
5. **Authoring-time check only:** These models verify logical consistency of the formalized rules, not clinical, legal, or regulatory compliance.

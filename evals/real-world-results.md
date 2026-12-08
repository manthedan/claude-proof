# Claude Proof — uncurated real-world specification evaluation

Compiled live on 2026-12-07 against `047bc74` using `claude-opus-5-5` via `formalizePipeline()` — **zero retries, zero prompt curation, zero IR-rendered prose**. Every input was copied verbatim from an official primary source (IETF RFCs, AWS IAM docs, Stripe docs, eCFR).

## 1. Raw First-Run Outcomes (All 5 Uncurated Specs)

| Spec (Verbatim Source) | Domain | Gate | Verdict | States | Z3 Parity | Hypothesis `pytest` | Human-Audited Faithfulness | Usage (in / out tokens · wall) |
|---|---|---|---|---:|---|---|---|---|
| **AWS IAM Policy Evaluation** ([AWS Docs](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic.html)) | Access Control | pass (Pass 1) | `ambiguous` | 3,840 | **agrees (`k=1` ind.)** | **7/7 pass** | **High** (with 1 non-hinging assumption) | 12,075 / 15,422 · 123.8s |
| **Stripe Refunds & Bank-Debit Risk** ([Stripe Docs](https://docs.stripe.com/refunds)) | Payments | pass (Pass 1) | `broken` | 125 | **agrees (explicit)** | **4/4 pass** | **Mixed / High** (strong double-credit trace; un-abstained timing bounds) | 11,366 / 14,913 · 122.7s |
| **OAuth 2.0 Authorization Code** ([RFC 6749 § 4.1.2](https://www.rfc-editor.org/rfc/rfc6749.txt)) | Auth | pass (Pass 0 blocked dropped `c3` → Pass 1 fixed) | `ambiguous` | 58 | **agrees (symbolic)**\* | **5/5 pass**\* | **Mixed** (honest clock abstentions + `SHOULD` trace; gate-forced guard-echo) | 11,455 / 12,367 · 106.1s |
| **HTTP `If-Match` Precondition** ([RFC 9110 § 13.1.1](https://www.rfc-editor.org/rfc/rfc9110.txt)) | HTTP / Distributed | pass (Pass 0) | `proven` | 28 | **agrees (`k=1, k=3` ind.)** | **3/3 pass** | **Mixed / Low** (core `MUST NOT` right; dropped `"state-changing"`, `MAY→MUST`) | 5,779 / 6,835 · 60.2s |
| **USDA SNAP Eligibility** ([7 CFR § 273.9(a)](https://www.ecfr.gov/current/title-7/chapter-II/subchapter-C/part-273/section-273.9)) | Public Policy | pass (Pass 0) | `ambiguous` | 647 | **agrees (`k=1` ind.)** | **12/12 pass** | **Low as shipped** (core `/ 12` rounding right; faithfulness pass corrupted setup guards) | 6,547 / 7,944 · 70.8s |

*\*Note: OAuth 2.0 was run first in a separate driver invocation; its initial JSON wrapper threw a harness argument-order `TypeError` before Z3 ran, after which running `runZ3InductiveCheck()` and `pytest test_model.py` directly on the unchanged compiled IR produced `agrees: true` (symbolic, 5/5 verdicts) and `5 passed in 0.58s` (upgrading to `hardened: true`, digest `741d779ad1ee54bd`, once `revoke_on_replay = Yes`).*

### Genuine Real-World Wins
- **AWS IAM (`docs.aws.amazon.com`):** Without any planted switches, Claude Proof automatically surfaced **two genuine AWS IAM policy-interaction ambiguities** omitted by the excerpt — most notably `rb_bypasses_boundary` (*"In the same account, when a resource-based policy allows the action, is the request allowed even if the permissions boundary does not allow it?"*, hinging `boundary_intersection` in 3 steps, Z3 `k=1` inductive).
- **Stripe Refunds (`docs.stripe.com/refunds`):** Honestly abstained on processing fees (`c2`) and invoice credit grants (`c8`) and mechanically proved `no_double_credit` is `broken` via a 4-step bank-debit proactive-refund + bank-dispute trace.
- **OAuth 2.0 (`RFC 6749 § 4.1.2`):** Pass-0 deterministic gate caught a silent LLM omission (`c3`: *"The client MUST NOT use the authorization code more than once."*), forced Pass-1 repair, abstained on both wall-clock rules (`"shortly"`, `"10 minutes"`), and surfaced RFC 2119's real `SHOULD revoke (when possible)` ambiguity with a 3-step replay counterexample.

---

## 2. Five Real Compiler Bugs Exposed (And Fixed in `2d63e1c`)

Publishing the failures alongside the wins exposed five concrete pipeline bugs that our 28 synthetic cases never triggered — all five were fixed deterministically in `2d63e1c`:

1. **Enum setup-phase guards poisoned by faithfulness probes (`shared/probes.ts`, `server/lib/faithfulness.ts`):** `isSelfLifecycleGuard()` only matched boolean flags, not enum phase locks (`status == 'pending'`, `decision == 'pending'`), causing SNAP's 3 bogus post-determination mutation assumptions (plus a 40-char ID truncation bug) and wasting 9/9 probes on AWS IAM. Fixed by excluding monotonic enum setup-phase locks and raising `sanitizeIdentifier` to `MAX_ID_LEN = 48`.
2. **`checkSpecTeeth` `budgetExhausted` off-by-one + domain-trap / guard-echo blindness (`shared/probes.ts`, `shared/solver-diagnostics.ts`):** Cap-exit breaks left `truncated: false`, falsely labeling two valid If-Match invariants as `survivedMutations` while starving Stripe's domain-trapped `refund_cap` (`refunded_total <= 2` when `max: 2`) and OAuth's `binding_enforced`. Fixed cap-exit tracking, added invariant-targeted mutation prioritization, and added static `domain_trapped_invariant`, `guard_echo_invariant`, and `non_hinging_assumption` diagnostics.
3. **Round-trip audit ordering & `SHOULD` / `invented_rule` handling (`server/lib/formalize-machine.ts`, `server/lib/prompts.ts`):** Moved blind `round_trip` *after* `faithfulness_audit` so post-faithfulness rewrites are audited; documented Claude Proof's open-assumption `SHOULD` convention in `ROUNDTRIP_DIFF_SYSTEM`; added the `invented_rule` discrepancy kind.
4. **Honest `isHardened()` & `SPEC.md` audit caveats (`shared/codegen-spec.ts`):** `isHardened()` now returns `false` whenever provenance contains unresolved round-trip/faithfulness items or `survivedMutations`, and surfaces them under `## 2. Open problems`.
5. **Formalizer prompt hygiene (`server/lib/prompts.ts`):** Added explicit rules for parameter-coupled thresholds (preventing hardcoded boundary literals decoupled from sliders), partial-abstraction abstention (e.g., wall-clock durations like `45 days` / `30 minutes`), and respecting `MAY` vs `MUST`.

### Deterministic Before / After on the Archived Real-World IRs (`$0` Re-Verification)

| Spec | Diagnostic Check | Before (`047bc74`) | After (`2d63e1c`) |
|---|---|---|---|
| `aws-iam-eval` | `findSensitiveGuards` | `9/9` `decision == 'pending'` noise | **`0`** (enum setup locks excluded) |
| | `checkSpecTeeth` / `checkVacuity` | `3/5` teeth · `[]` warnings | **`4/5` teeth** · caught **`non_hinging_assumption:org_limits_apply_with_rbp`** |
| `rfc9110-if-match` | `checkSpecTeeth` | `3/5` teeth + **2 false `survivedMutations`** | **`5/5` teeth, `0` `survivedMutations`** (47 muts) |
| | `isHardened` (with saved caveats) | `true` | **`false`** |
| `snap-7cfr-273-9` | `findSensitiveGuards` | 5 findings (3 `status == 'pending'`) | **`2`** (all `status == 'pending'` locks excluded) |
| `stripe-refunds` | `checkSpecTeeth` / `checkVacuity` | `3/5` teeth · `[]` warnings | **`4/5` teeth** · caught **`domain_trapped_invariant:refund_cap`** + **`guard_echo_invariant`** (×2) |
| `rfc6749-oauth` | `checkVacuity` | `[]` warnings | Caught **`guard_echo_invariant:client_single_use`** |

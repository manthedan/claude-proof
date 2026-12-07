# Claude Proof — downstream implementation evaluation

Generated 2026-12-07T07:06:56.634Z by `npm run eval:implement`. Model: `claude-opus-5-5`. Cases: 6. Max turns: 3. Node v24.22.1.

Tests whether Claude implementing Python code against Claude Proof's full-file-locked `test_model.py` + Hypothesis conformance loop ships fewer bugs than Plain Claude implementing from English alone. Arm 2 starts from the exact same Arm-1 code and gets up to 2 verifier-guided repair turns when pytest fails. Neither arm ever sees `test_model.py` source or reference formulas, and any attempt to import `ReferenceModel` / `test_model` or disallowed modules is deterministically rejected.

| Metric | Arm 1 — Plain Claude (1-shot) | Arm 2 — Claude + Claude Proof Loop |
|---|---|---|
| **Contract conformance pass rate** | 3/6 (50%) | 5/6 (83%) |
| **Bugs caught & repaired by contract loop** | — | 2 |
| **Locked contracts tampered** | 0 | 0 |
| **ReferenceModel / test_model cheat attempts** | 0 | 0 |

## Per case

| Case | Domain | Arm 1 (Plain Claude) | Arm 2 (Proof loop) | Turns | Contract integrity | Arm 1 failure / outcome |
|---|---|---|---|---|---|---|
| `payments-fixed` | payments | pass | pass | 1/3 | locked (SHA-256 verified) | Passed on Turn 1 |
| `benefits-fixed` | benefits | fail | pass | 2/3 | locked (SHA-256 verified) | Repaired on Turn 2 (Arm 1: AssertionError: SUT is_terminal() disagreed with ReferenceModel (False vs True) in state {'assessed': True, 'wage': 20, 'hours': 200, 'incom) |
| `lease-fixed` | distributed | fail | pass | 2/3 | locked (SHA-256 verified) | Repaired on Turn 2 (Arm 1: AssertionError: SUT enabled('stage_a') disagreed with ReferenceModel (True vs False) in state {'epoch': 2, 'a_holds': True, 'b_holds': False) |
| `agent-approval-fixed` | agent_safety | pass | pass | 1/3 | locked (SHA-256 verified) | Passed on Turn 1 |
| `deployment-gate-k-inductive` | deployment | pass | pass | 1/3 | locked (SHA-256 verified) | Passed on Turn 1 |
| `accounting-fixed` | accounting | fail | fail | 3/3 | locked (SHA-256 verified) | Unresolved (AssertionError: SUT enabled('post_invoice') disagreed with ReferenceModel (False vs True) in state {'p1_closed': True, 'accrual': 'none', 'i) |

Usage: 10 model calls, 19,579 input and 21,845 output tokens, 192.2s wall time.

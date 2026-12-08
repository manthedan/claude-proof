---
name: proof
description: Verify stateful code, protocols, or specifications with Claude Proof (bounded BFS + Z3 k-induction), confirm findings against real code, and export locked Python or TypeScript property tests.
---

# Claude Proof Verification Skill

Use the `claude-proof` MCP server to check stateful rules, protocols, lifecycles, and policy invariants — and verify findings against the real implementation before reporting them.

## When to reach for this

Good fit: state machines, billing/refunds, permissions/auth, queues, leases/retries, rate limiters, multi-client fairness, or policy specs where multi-step interleavings create edge cases.
Poor fit: pure parsing, string formatting, or single-line bugs where ordinary unit tests or fuzzers are faster.

## Completion criteria & judgment

- **Scope to one cohesive state machine:** Stay within the IR bounds (`<= 16` vars, `<= 24` actions, depth `<= 40`, `80,000` states/world). Model waiting windows or timers as threshold events (`deadline_passes`) rather than N single-day ticks so state spaces and traces stay compact. State clearly what you modeled and what you left out.
- **Distinguish documented vs. inferred guarantees:** Cite the governing doc or `file:line` for documented requirements. Flag any guarantee you inferred yourself so the user can decide whether a violation is a real bug or a requirement question.
- **Model unknowns as open `assumptions`:** Rather than guessing how an ambiguous policy or environment behaves (e.g. heartbeats failing, keys rotating, multi-tenant sharing), branch on an open assumption so the solver reports exact distinguishing traces across worlds.
- **Keep tool calls lean and within budgets:**
  - Call `get_ir_guide` once before authoring a fresh IR.
  - Pass the IR through `gate_spec` once and reuse its `specId` across `run_faithfulness_probes`, `verify_ir`, `must_reach`, `open_workbench`, and `generate_handoff` (note that passing `params`/`assumptions` overrides returns a new `specId`).
  - Pass `compact: true` to `gate_spec`, `run_faithfulness_probes`, `verify_ir`, and `must_reach` so traces emit changed variables only and deduplicate matching scenario traces.
  - `useZ3: true` checks the baseline configuration only (scenarios run BFS only, and 4–5 simultaneous open assumptions can exceed the Z3 timeout). Set baseline parameters so key actions are active, and settle assumptions on a dedicated `verify_ir(..., useZ3: true)` call if an open-world Z3 run times out. Plan around remote HTTP budgets (`12s` per compute job, `8s` for remote faithfulness probes, up to `12` scenarios/call).
- **Verify code findings against real code (when auditing an implementation):** A counterexample proves a bug in the *model*, not yet in the implementation. For code audits, generate a locked handoff test (`generate_handoff` with `language: "typescript"` for JS/TS repos or `"python"` for Python repos) — or run a minimal replay against the real module — and report whether the implementation reproduces it. Skip this step for pure prose specifications with no codebase under test.
- **Open the workbench only on signal:** Call `open_workbench` in interactive user sessions when there is a real broken guarantee, a hinging ambiguity for the user to settle, or when the user asked to explore the model interactively.

## Report structure

1. **Scope & exclusions:** What subsystem or clauses were modeled, with `file:line` or doc citations, and what was left out.
2. **Verdicts & traces:** Proven vs. broken vs. ambiguous properties (noting BFS + Z3 agreement and whether probes showed guards/invariants have teeth).
3. **Code verification (code audits only):** Whether each broken trace reproduced against the real implementation (and path to any locked handoff test).
4. **Open decisions:** Any hinging assumptions or inferred guarantees waiting on a human choice.

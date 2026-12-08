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

- **Scope to one cohesive state machine:** Stay within the IR bounds (`<= 16` vars, `<= 24` actions, depth `<= 40`, `80,000` states/world). State clearly what you modeled and what you left out.
- **Distinguish documented vs. inferred guarantees:** Cite the governing doc or `file:line` for documented requirements. Flag any guarantee you inferred yourself so the user can decide whether a violation is a real bug or a requirement question.
- **Model unknowns as open `assumptions`:** Rather than guessing how an ambiguous policy or environment behaves (e.g. heartbeats failing, keys rotating, multi-tenant sharing), branch on an open assumption so the solver reports exact distinguishing traces across worlds.
- **Keep tool calls lean and within budgets:**
  - Call `get_ir_guide` once before authoring a fresh IR.
  - Pass the IR through `gate_spec` once and reuse its `specId` across `run_faithfulness_probes`, `verify_ir`, `must_reach`, `open_workbench`, and `generate_handoff`.
  - Pass `compact: true` to `verify_ir` when comparing `scenarios` so traces emit changed variables only and deduplicate matching scenario traces.
  - Set `useZ3: true` when checking safety closure. Plan around remote HTTP budgets (`12s` per compute job, `8s` for remote faithfulness probes, up to `12` scenarios/call).
- **Verify code findings against real code:** A counterexample proves a bug in the *model*, not yet in the implementation. Before reporting a code bug as confirmed, generate a locked handoff test (`generate_handoff` with `language: "typescript"` for JS/TS repos or `"python"` for Python repos) — or run a minimal replay against the real module — and report whether the implementation reproduces it.
- **Open the workbench only on signal:** Call `open_workbench` when there is a real broken guarantee, a hinging ambiguity for the user to settle, or when the user asked to explore the model interactively.

## Report structure

1. **Scope & exclusions:** What subsystem or clauses were modeled, with `file:line` or doc citations, and what was left out.
2. **Verdicts & traces:** Proven vs. broken vs. ambiguous properties (noting BFS + Z3 agreement and whether probes showed guards/invariants have teeth).
3. **Code verification:** Whether each broken trace reproduced against the real implementation (and path to any locked handoff test).
4. **Open decisions:** Any hinging assumptions or inferred guarantees waiting on a human choice.

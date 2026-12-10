# AGENTS.md — Claude Proof

Claude Proof compiles plain-English rule specs into a bounded transition-system IR, model-checks them in the browser and Node, and exports cross-checked contracts (`SPEC.md`, `model_z3.py`, plus Python `test_model.py`/`sut_adapter.py` or TypeScript `test_model.test.ts`/`sut_adapter.ts`) with a `CONTRACT_SHA256` lock on `SPEC.md` and the generated test.

## Verification Loop

Run the single-command check (all six deterministic stages, zero skipped) before finishing any change:

```bash
npm run check       # typecheck + lint + build + test + eval:local + verify:ui
```

Individual stages: `npm run typecheck` (strict TypeScript), `npm run lint` (architecture/FSM/safety rules), `npm test` (unit/HTTP/FSM/Z3/Hypothesis), `npm run eval:local` (reference cases + Z3/pytest), `npm run build` (compiles browser ES modules and copies static assets), and `npm run verify:ui` (headless smoke + seeded property-based UI fuzzer; writes `evals/.out/ui-verify/report.json`).

`scripts/lint.ts` enforces mechanical boundaries automatically; read its fix output rather than duplicating rules here. See `FEATURE_MAP.md` for the canonical UI vocabulary, DOM/ARIA anchors, and state-machine diagrams.

## Architecture

- `shared/` — Pure isomorphic engine (`expr.ts`, `ir.ts`, `solver.ts`, `solver-*.ts`, `algebra.ts`, `probes.ts`, `gate.ts`, `codegen.ts`, `codegen-*.ts`, `fsm.ts`, `presets/`). Runs identically in browser ES modules and Node; single source of truth for validation, BFS model checking, and Z3/Hypothesis codegen.
- `server/` — Local HTTP server (`server.ts`) and backend libraries (`server/lib/`: Claude client, validator-guided repair loop, prompts, rate limiter, spec store).
- `api/` — Thin `(req, res)` HTTP handlers wrapping `server/lib/`.
- `public/src/` — Native ES module browser workspace (`state.ts` owns state and side effects and exposes view actions; `view-*.ts` and `overlays.ts` render via `dom.ts`).
- `scripts/` — Build, MCP server (`mcp-server.ts`, `mcp-sessions.ts`, `mcp-operations.ts`), and verification tools (`z3-runner.ts`, `lint.ts`, `verify-ui.ts`).
- `evals/` — Reference and stress cases, deterministic local checks, live scoring and implementation evaluations.

## Explicit State Machines

Model new multi-step or async lifecycles as pure machines with `defineMachine` instead of ad-hoc booleans:

- `shared/fsm.ts` — declarative machine core (`step`, `transition`, `can`, `describe`)
- `public/src/machines.ts` — `serverStatus`, `fix`, `backtranslate`, `compare`, `composer`, `overlay`, `shell`, `canvas`
- `server/lib/formalize-machine.ts` — validator-guided repair loop (`formalize` -> `repair`* -> `abstain` -> `faithfulness_probe` -> `faithfulness_audit`? -> `round_trip` -> `spec_teeth` -> `succeeded` | `failed`)

## Judgment Rules

1. **Solver soundness is non-negotiable.** A `proven` verdict requires exhaustive exploration to closure with zero runtime evaluation errors and zero range clipping (`b.sound`). Each world must evaluate the invariant at least once. Never certify a vacuous `step` or `terminal` guarantee. Never silently upgrade `bounded`, `incomplete`, or `error` worlds into `proven`, and never count a tainted reading as safe in distinguishing questions or hinge checks.
2. **Never weaken invariants to make a model or test pass.** Fixes must repair rules (guards, effects, parameters, or assumptions), never relax guarantees or disable actions to achieve vacuous proofs.
3. **Keep the engine generic across all specs.** Never special-case preset IDs in `shared/solver.ts`, `shared/codegen.ts`, or `public/src/view-*.ts`; presets and live-compiled specs share one IR.
4. **Offline & secret hygiene.** Never expose server env vars or key inputs to the browser, and never fabricate or substitute canned LLM replies when server-side formalization is off (`ANTHROPIC_API_KEY` is read strictly server-side in `server/lib/claude.ts`).
5. **Provenance & abstention honesty.** Records in `data/specs/*.json` must truthfully report their `provenance` (`live_generated` vs `reference_fixture`, model, audit/unresolved findings, `specTeeth`). Rules the formalizer cannot model must appear in `unsupportedClauses`, never be silently dropped.
6. **Codegen parity.** Any semantics change in `shared/expr.ts` or `shared/solver.ts` must stay bit-for-bit aligned with `shared/codegen.ts` (Z3 and Hypothesis reference models) and pass `npm run eval:local` with Z3 + pytest installed.
7. **Reuse shared primitives.** Use existing engine and preset helpers and respect the file-size ratchet in `scripts/lint.ts`.
8. **Keep verification offline.** Never make live Anthropic API calls or overwrite `data/specs/*.json`, `evals/results.md`, or `evals/implement-results.md` unless explicitly requested.

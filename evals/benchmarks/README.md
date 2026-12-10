# Matched-Run Evaluation Artifacts (`suite1` + `suite2`)

This directory contains the complete, header-scrubbed audit trail for both matched-run head-to-head evaluations (`66` runs / `33` pairs across `Sonnet 5.5`, `Opus 5.5`, and `Fable 5.2`), graded independently by `gpt-6.2-astra` in **both** `X/Y` and `Y/X` presentation orders.

## Protocol, Budget & Position-Swapped Grading

- **Shared inputs & deliverables:** Every pair gave both arms the identical case directory (`SPEC.md` + `~60–138 LOC` TypeScript module), identical model tier, identical `high` effort setting, and the same audit goal: write `REPORT.md` (verdict, minimal counterexamples, open policy questions) plus an executable Node 24 `audit.test.ts` reproducing every claim against the real code.
- **Arm A (Control — Plain Claude Code + Native Tests):** Full shell and Node 24 access (`node --test`, custom fuzzers, bounded BFS/search scripts, reference models); no Claude Proof tools.
- **Arm B (Treatment — Claude Proof `/mcp`):** Same environment plus live access to Claude Proof's `/mcp` tools (`gate_spec`, `run_faithfulness_probes`, `verify_ir`, `must_reach`, `diff_specs`, `propose_fix`, `generate_handoff`).
- **Observed run budget:** Neither arm had an artificial turn cap; both ran to completion on the shared goal (in Suite 1, median observed wall-clock duration was ~5.7 min/arm).
- **Scrubbing & position-swap consensus:** An earlier single-order grading pass (`22–9–2`) suffered from two flaws we caught during our own audit: Suite 1's raw report titles named the arm (`Arm A` / `Arm B` / `Claude Proof MCP`), and single-order grading favored position `Y`. All 33 pairs in `pairs-scrubbed/` have zero arm, brand, tier, or workspace-path labels, and every pair is graded in **both** `X/Y` (`BLIND_GRADES_FWD.json`) and `Y/X` (`BLIND_GRADES_REV.json`) orders using the exact prompt in [`GRADER_PROMPT.md`](GRADER_PROMPT.md). A pair counts as a win only when **both** orders agree on the same underlying arm; otherwise it is scored as a `TIE`. Method blinding remains **partial** (technical workflow details such as model-checking vs. property-based testing can still be inferred from prose).

## Contents

- **`GRADER_PROMPT.md`** — exact prompt used across all four grading passes (`s1-fwd`, `s1-rev`, `s2-fwd`, `s2-rev`)
- **`suite1-matched-budget/`** (`36` runs / `18` pairs — strict both-orders **`4–3–11`** for `/mcp`, `0` order flips, tied `15/15` per-arm bug recall, `0/3` per-arm false bugs on `case-05-lease-control`):
  - `cases/` — all 6 target modules (`60–77 LOC`) and `SPEC.md` files (note: `case-02` and `case-03` are anonymized versions of real bugs Claude Proof previously found in its own server)
  - `GROUND_TRUTH.json`, `pairs-scrubbed/`, `BLIND_KEY.json` (`9/9` balanced), `BLIND_GRADES_FWD.json`, `BLIND_GRADES_REV.json`, `setup-cases.mjs`
- **`suite2-multistep-nohint/`** (`30` runs / `15` pairs — strict both-orders **`4–3–8`** for `/mcp`, `0` order flips, tied `12/12` per-arm bug recall, `0/3` per-arm false core durability bugs on `hard-05-wal-control`):
  - `cases/` — all 5 harder no-hint multi-step modules (`93–138 LOC`) and `SPEC.md` files (note: `hard-05-wal-control` is clean on Invariants 1–4; its plain-object helper `mapToObj()` has a real narrow `"__proto__"` key quirk documented in `GROUND_TRUTH.json`)
  - `GROUND_TRUTH.json`, `pairs-scrubbed/`, `BLIND_KEY.json`, `BLIND_GRADES_FWD.json`, `BLIND_GRADES_REV.json`, `MCP_STATS_ACCURATE.json`

## Re-Tally Locally (Strict Both-Orders Consensus)

Run this one-liner from the repo root to verify every headline, per-tier count, and order-flip count (`0`) directly from `BLIND_KEY.json`, `BLIND_GRADES_FWD.json`, and `BLIND_GRADES_REV.json`:

```bash
node -e '
const fs = require("fs");
function tally(dir) {
  const key = JSON.parse(fs.readFileSync(`${dir}/BLIND_KEY.json`, "utf8"));
  const fwd = JSON.parse(fs.readFileSync(`${dir}/BLIND_GRADES_FWD.json`, "utf8")).pairs;
  const rev = Object.fromEntries(JSON.parse(fs.readFileSync(`${dir}/BLIND_GRADES_REV.json`, "utf8")).pairs.map(p => [p.pairId, p]));
  const out = { strict: [0, 0, 0], orderFlips: 0, byTier: {} };
  for (const pf of fwd) {
    const pr = rev[pf.pairId], k = key[pf.pairId], tier = k.tier || k.model;
    const af = pf.winner === "X" ? k.X : pf.winner === "Y" ? k.Y : "TIE";
    const ar = pr.winner === "X" ? k.Y : pr.winner === "Y" ? k.X : "TIE";
    if (af !== "TIE" && ar !== "TIE" && af !== ar) out.orderFlips++;
    const w = af === ar && af !== "TIE" ? af : "TIE";
    const idx = w === "armB" ? 0 : w === "armA" ? 1 : 2;
    out.strict[idx]++;
    out.byTier[tier] ||= [0, 0, 0];
    out.byTier[tier][idx]++;
  }
  return out;
}
const s1 = tally("evals/benchmarks/suite1-matched-budget");
const s2 = tally("evals/benchmarks/suite2-multistep-nohint");
console.log("Suite 1 (MCP-Plain-Tie):", s1);
console.log("Suite 2 (MCP-Plain-Tie):", s2);
console.log("Combined:", [0,1,2].map(i => s1.strict[i] + s2.strict[i]), "OrderFlips:", s1.orderFlips + s2.orderFlips);
'
```

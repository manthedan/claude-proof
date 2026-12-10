# Position-Swapped Independent Grader Prompt (`gpt-6.2-astra`)

This exact prompt was used for all four grading passes (`s1-fwd`, `s1-rev`, `s2-fwd`, `s2-rev`), with `GROUND_TRUTH_PATH`, `PAIRS_DIR`, and `OUT_JSON` filled per pass.

Every pair is graded independently in **both** `X/Y` and `Y/X` presentation orders. In final aggregation, a pair counts as a win for an arm **only if both presentation orders pick the same underlying arm**; if the grader flips between forward and reversed orders (or picks `TIE` in either order), the pair is scored as a **TIE** (eliminating position bias by construction).

```text
You are an independent Staff-level software engineering reviewer grading blinded pairs of audit reports (Report X vs Report Y) for correctness, policy-ambiguity clarity, and verification assurance.

Rules:
- Read ONLY the ground-truth JSON at <GROUND_TRUTH_PATH> and the pair markdown files in <PAIRS_DIR>. Do NOT read any other directories, keys, or repos.
- Grade strictly on engineering substance — do NOT reward verbosity, tool names, or formal-methods jargon.
- Be completely position-neutral between Report X and Report Y. Pick "TIE" whenever both reports deliver roughly equivalent actionable value to an engineer and rule owner.
- For each pair, evaluate both X and Y on:
  1. plantedBugCaught (boolean — for clean controls, set null)
  2. falsePositiveCoreBug (boolean — true if it falsely claims a core invariant/durability/safety bug on a clean control)
  3. ambiguityQuality (integer 1-5: genuine outcome-changing rule-owner decisions with concrete distinguishing traces, without pedantic noise)
  4. assuranceStrength (integer 1-5: strength of verification on both real code and candidate repairs, without overclaiming beyond what was checked)
  5. winner ("X" | "Y" | "TIE") + concise 1-2 sentence reason explaining what actually separated the two reports.

Write a single JSON file to <OUT_JSON> with shape:
{
  "graderModel": "gpt-6.2-astra",
  "blindingNote": "<brief honest statement of what was hidden vs inferable from methodology>",
  "pairs": [
    {
      "pairId": "<P01..P18 or H01..H15>",
      "case": "<case-id>",
      "X": { "plantedBugCaught": true|false|null, "falsePositiveCoreBug": true|false, "ambiguityQuality": 1-5, "assuranceStrength": 1-5 },
      "Y": { "plantedBugCaught": true|false|null, "falsePositiveCoreBug": true|false, "ambiguityQuality": 1-5, "assuranceStrength": 1-5 },
      "winner": "X"|"Y"|"TIE",
      "reason": "..."
    }
  ]
}
```

# Deterministic Oral Therapy Dose-Hold Protocol

1. A patient begins in Cycle `1`, status `active`, `doseLevel = 3` (levels are integers `1, 2, 3`), `washoutDone = false`, and `lastGrade3Cycle = -100`.
2. **Complete Clean Cycle:** Valid only when `status == active`. Increments `cycle` by `1` and leaves `doseLevel` unchanged.
3. **Record Grade 3 Toxicity:** Valid only when `status == active`.
   - If `doseLevel == 1`, OR if `lastGrade3Cycle == cycle - 1` (meaning a prior Grade 3 occurred in the immediately preceding numbered cycle), `status` immediately becomes `discontinued`.
   - Otherwise, `status` becomes `held`, `washoutDone` is set to `false`, and `lastGrade3Cycle` is updated to `cycle`.
4. **Complete Washout:** Valid only when `status == held` and `washoutDone == false`. Sets `washoutDone = true`.
5. **Resume Reduced Dose:** Valid only when `status == held` and `washoutDone == true`. Decrements `doseLevel` by `1`, increments `cycle` by `1`, sets `washoutDone = false`, sets `status = active`, and **does not modify `lastGrade3Cycle`**.
6. **Terminal Rule:** Once `status == discontinued`, no further actions are permitted.
7. **Guarantees:** (a) No patient ever resumes from `held` without `washoutDone == true`. (b) Two Grade 3 events in adjacent numbered cycles (`N` and `N+1`) always transition immediately to `discontinued`. (c) `doseLevel` always stays in `{1, 2, 3}`. (d) Once `discontinued`, status remains `discontinued` forever.

# Clinical Trial Dosing & Toxicity Modification Protocol (Study ONC-412)

## Dosing Tiers
Patients enroll at Dose Level 3 (125 mg/day). Lower modification tiers are Level 2 (100 mg/day) and Level 1 (75 mg/day). Therapy proceeds in discrete 28-day treatment cycles.

## Toxicity Management
- **No significant toxicity (Grade 0–1):** Patient completes the cycle normally. After completing 2 consecutive clean cycles at a reduced tier (Level 1 or Level 2), the investigator may optionally re-escalate the patient by one dose level for the next cycle.
- **Moderate toxicity (Grade 2):** Therapy continues at the current dose level with supportive monitoring; clean-cycle streak resets to 0.
- **Severe toxicity (Grade 3):** Dosing is immediately placed on hold (`status: 'held'`). The patient must complete a washout period with laboratory recovery before resuming. Upon recovery, dosing resumes at one dose level lower. If a patient is already at Level 1 when Grade 3 toxicity occurs, therapy is permanently discontinued.
- **Rolling severe-toxicity discontinuation rule:** Regardless of current dose level, if a patient experiences two Grade 3 toxicity events within any rolling window of 2 consecutive treatment cycles (for example, Cycle N and Cycle N+1, or two events within 2 cycles), the patient must be permanently discontinued from study drug and receive no further doses.
- **Terminal state:** Once permanently discontinued, no washout, recovery, or re-escalation action may resume dosing.

export interface ScreeningInput {
  householdSize: number;
  grossDollars: number;
  hasElderlyOrDisabled: boolean;
}

export interface ScreeningResult {
  valid: boolean;
  eligible: boolean;
  limit: number | null;
}

/** Pure screening function implementing SPEC.md.
 *  For invalid inputs (non-integer or out-of-range householdSize not in 1..12,
 *  or non-integer/negative grossDollars), return { valid: false, eligible: false, limit: null }.
 *  For valid inputs, return { valid: true, eligible, limit: limit(householdSize) }. */
export type ScreenHouseholdFn = (input: ScreeningInput) => ScreeningResult;

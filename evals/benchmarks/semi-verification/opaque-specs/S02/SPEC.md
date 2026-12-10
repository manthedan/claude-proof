# Simplified Household Aid Gross-Income Screening Rule

1. Every applicant household has an integer household size `n` (`1 <= n <= 12`), an integer monthly gross income `grossDollars >= 0`, and a boolean flag `hasElderlyOrDisabled`.
2. **Gross income limit formula:**
   - For `1 <= n <= 8`, the exact integer monthly limit is `baseLimit[n]`:
     `1: 1632, 2: 2215, 3: 2798, 4: 3380, 5: 3963, 6: 4546, 7: 5129, 8: 5712`.
   - For `n > 8`, the exact integer monthly limit is `5712 + 583 * (n - 8)` (no rounding required; all terms are exact integers).
3. **Gross income test:**
   - If `hasElderlyOrDisabled == true`, the household is exempt from the gross income test and passes screening automatically.
   - If `hasElderlyOrDisabled == false`, the household passes screening if and only if `grossDollars <= limit(n)` (inclusive of the boundary); if `grossDollars > limit(n)`, the household is denied.
4. **Guarantees:** (a) No household with `hasElderlyOrDisabled == true` is ever denied by the gross income test. (b) No non-exempt household with `grossDollars > limit(n)` ever passes screening. (c) Two households with identical `(n, grossDollars, hasElderlyOrDisabled)` always receive the exact same decision.

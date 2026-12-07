import type { IR, CheckedModel, Verdict, VerifyOptions, Provenance, Value } from './types.ts';
import { checkVacuity, narrate } from './solver.ts';
import { contractStatementLock } from './contract-lock.ts';
import { mdLine, mdCell } from './codegen-expressions.ts';
import { formatValue, renderClause, resolveInitValues, isInitExpr } from './ir.ts';

// ---------------------------------------------------------------------------
// Shared view of the verified model
// ---------------------------------------------------------------------------
export type HandoffProvenance = Pick<Provenance, 'faithfulnessAudit' | 'roundTripCheck' | 'specTeeth'>;

export interface BaseSnapshot {
  ir: IR;
  result: CheckedModel;
  vacuity: ReturnType<typeof checkVacuity>;
  provenance?: HandoffProvenance | null;
  open: string[];
  fixed: Record<string, boolean>;
  worldKey: (assign: Record<string, boolean>) => boolean[];
  violations: Record<string, boolean[][]>;
  status: Record<string, Verdict>;
  lock: ReturnType<typeof contractStatementLock>;
}

const STATUS_WORD = { proven: 'PROVEN', bounded: 'BOUNDED', broken: 'BROKEN', ambiguous: 'AMBIGUOUS', error: 'ERROR', incomplete: 'INCOMPLETE' };
const HARDENING_BLOCKING_VACUITY = new Set(['vacuous_invariant', 'dead_model']);

export function resolveHandoffProvenance(sourceIr: IR, opts?: HandoffOptions): HandoffProvenance | null {
  if (opts && opts.provenance !== undefined) return opts.provenance ?? null;
  const attached = (sourceIr as IR & { provenance?: HandoffProvenance | null }).provenance;
  return attached && typeof attached === 'object' ? attached : null;
}

export function hasBlockingAuditCaveats(provenance?: HandoffProvenance | null): boolean {
  if (!provenance) return false;
  if ((provenance.roundTripCheck?.unresolved?.length ?? 0) > 0) return true;
  const audit = provenance.faithfulnessAudit;
  if (audit) {
    const unresolvedCount = Array.isArray(audit.unresolved) && audit.unresolved.length
      ? audit.unresolved.length
      : (audit.unverifiedQuotes?.length ?? 0) + (audit.rejected?.length ?? 0);
    if (unresolvedCount > 0) return true;
  }
  if ((provenance.specTeeth?.survivedMutations?.length ?? 0) > 0) return true;
  return false;
}

export function isHardened(
  result: CheckedModel,
  vacuity?: ReturnType<typeof checkVacuity> | null,
  provenance?: HandoffProvenance | null,
) {
  if (!(result.verdict === 'proven' && result.exhaustive && result.complete && !result.truncated && !result.hasEvalErrors)) {
    return false;
  }
  if (result.invariants.some((inv) => inv.vacuous)) return false;
  if (vacuity?.issues.some((i) => HARDENING_BLOCKING_VACUITY.has(i.code))) return false;
  if (hasBlockingAuditCaveats(provenance)) return false;
  return true;
}

export interface HandoffOptions extends VerifyOptions {
  omittedSentences?: string[];
  auditWarnings?: string[];
  provenance?: HandoffProvenance | null;
}

/** Collect unresolved faithfulness, round-trip, and mutation-teeth audit caveats for export into SPEC.md. */
export function collectAuditWarnings(provenance?: HandoffProvenance | null): string[] {
  if (!provenance) return [];
  const out: string[] = [];
  const audit = provenance.faithfulnessAudit;
  if (audit) {
    if (audit.skipped) out.push(`Faithfulness audit did not finish (${audit.skipped}).`);
    if (audit.truncated) out.push('Faithfulness audit ran out of budget before every rule was probed.');
    const unresolved = Array.isArray(audit.unresolved) && audit.unresolved.length
      ? audit.unresolved
      : [
          ...(audit.unverifiedQuotes ?? []).map((u) => ({ actionId: u.actionId, guard: u.guard, reason: 'unverified_quote', detail: u.reason })),
          ...(audit.rejected ?? []).map((r) => ({ actionId: null as string | null, guard: null as string | null, reason: 'conversion_rejected', detail: r.reason })),
        ];
    for (const u of unresolved) {
      const target = 'invariantId' in u && u.invariantId ? `invariant ${u.invariantId}` : u.actionId ? `action ${u.actionId}` : 'rule';
      const guard = u.guard ? `, guard \`${u.guard}\`` : '';
      const detail = 'detail' in u && u.detail ? ` (${u.detail})` : '';
      out.push(`Faithfulness audit unresolved (${target}${guard}): ${u.reason}${detail}.`);
    }
  }
  const rt = provenance.roundTripCheck;
  if (rt) {
    if (rt.error) out.push(`Round-trip audit did not finish (${rt.error}).`);
    for (const d of rt.unresolved ?? []) {
      const loc = `${d.ref || 'model'}${d.clauseId ? `, ${d.clauseId}` : ''}`;
      out.push(`Round-trip audit discrepancy (${loc}, ${d.kind}): ${d.detail}`);
    }
  }
  const teeth = provenance.specTeeth;
  if (teeth) {
    for (const invId of teeth.survivedMutations ?? []) {
      out.push(`Mutation check warning (invariant ${invId}): survived all guard-relaxation and effect-perturbation mutants; verify it is not tautological or domain-trapped.`);
    }
  }
  return out;
}

function boundPhrase(result: CheckedModel) {
  if (result.truncated && result.assumptionsTruncated) {
    return `the first ${result.maxBranchStates.toLocaleString('en-US')} states and ${result.branches.length} of the open-assumption combinations (state limit reached and some open assumptions omitted; results are not a proof)`;
  }
  if (result.truncated) return `the first ${result.maxBranchStates.toLocaleString('en-US')} states (state limit reached; results are a lower bound on problems, not a proof)`;
  if (result.assumptionsTruncated) return `${result.branches.length} explored combinations of open assumptions (more than 6 open assumptions; omitted worlds are not covered, so this is not a proof)`;
  if (result.exhaustive) return `the entire reachable state space (${result.statesExplored.toLocaleString('en-US')} states; exhaustive, no depth cut-off was needed)`;
  if (result.rangeClipped && !result.depthTruncated) return `the explored state space (${result.statesExplored.toLocaleString('en-US')} states; at least one integer effect was clipped by a declared range bound, so this is not a proof)`;
  return `every behavior of up to ${result.depth} steps (${result.statesExplored.toLocaleString('en-US')} states; longer runs are not covered)`;
}

// ---------------------------------------------------------------------------
// SPEC.md
// ---------------------------------------------------------------------------
function stateLine(ir: IR, state: Record<string, Value>, only: string[] | null = null) {
  return ir.vars
    .filter((v) => !only || only.includes(v.name))
    .map((v) => `${mdLine(v.label || v.name)} = ${mdLine(formatValue(state[v.name], v.unit))}`)
    .join(', ');
}

export function renderSpecMarkdown(baseSnap: BaseSnapshot, opts: HandoffOptions, contractShort: string) {
  const { ir, result, vacuity, open, status } = baseSnap;
  const provenance = baseSnap.provenance ?? resolveHandoffProvenance(ir, opts);
  const lines = [];
  const hardened = isHardened(result, vacuity, provenance);
  const vacuityWarnings = vacuity.issues.filter((i) => i.severity !== 'info' && i.code !== 'range_clipped' && i.code !== 'eval_error');
  const blockingVacuity = vacuityWarnings.filter((i) => HARDENING_BLOCKING_VACUITY.has(i.code));
  const auditWarnings = [...new Set([
    ...(opts.auditWarnings ?? []),
    ...collectAuditWarnings(provenance),
  ].map((s) => mdLine(s)).filter(Boolean))];
  const blockingAudit = hasBlockingAuditCaveats(provenance);
  const omittedSentences = (opts.omittedSentences ?? []).filter((s) => typeof s === 'string' && s.trim().length > 0);
  const excludedCount = ir.unsupportedClauses.length + omittedSentences.length;
  const unsupportedIds = new Set(ir.unsupportedClauses.map((u) => u.clauseId));
  const resolved = ir.assumptions.filter((a) => a.defaultState === 'yes' || a.defaultState === 'no');
  const unresolved = ir.assumptions.filter((a) => a.defaultState === 'unknown');

  lines.push(`# ${mdLine(ir.title)} — specification`);
  lines.push('');
  if (ir.summary) { lines.push(mdLine(ir.summary)); lines.push(''); }
  const countBits = [
    `${result.counts.broken} invariant(s) broken`,
    result.counts.error ? `${result.counts.error} error` : null,
    `${result.counts.ambiguous} ambiguous`,
    result.counts.incomplete ? `${result.counts.incomplete} incomplete` : null,
    result.counts.bounded ? `${result.counts.bounded} bounded` : null,
    `${result.counts.proven} proven`,
    blockingVacuity.length ? `${blockingVacuity.length} vacuity issue(s)` : null,
    blockingAudit ? `${auditWarnings.length || 1} unresolved audit caveat(s)` : null,
  ].filter(Boolean).join(', ');
  lines.push(hardened
    ? (excludedCount > 0
      ? `**Status: HARDENED (modeled rules only — ${excludedCount} excluded ${excludedCount === 1 ? 'rule requires' : 'rules require'} separate verification).** All ${result.invariants.length} modeled invariants hold over ${boundPhrase(result)}.`
      : `**Status: HARDENED.** All ${result.invariants.length} invariants hold over ${boundPhrase(result)}.`)
    : `**Status: NOT HARDENED.** ${countBits} over ${boundPhrase(result)}. Resolve the items under "Open problems" before implementing.`);
  lines.push(`
Contract digest: \`${contractShort}\` (locks both \`SPEC.md\` and \`test_model.py\` — rules, resolved assumptions, variables, parameters, actions, invariants, and test harness).

Checked by Claude Proof: the rules below were compiled to a transition system and model-checked by explicit-state breadth-first search. \`model_z3.py\` re-checks the same model with Z3, \`test_model.py\` is the locked executable contract test suite, and \`sut_adapter.py\` is the editable adapter where you plug in your implementation.
`);

  lines.push('## 1. Rules');
  lines.push('');
  ir.sourceClauses.forEach((c, i) => {
    const tag = unsupportedIds.has(c.id) ? ' _(not formalized, see section 3)_' : '';
    lines.push(`${i + 1}. **[${mdLine(c.id)}]** ${mdLine(renderClause(ir, c.text))}${tag}`);
    for (const a of resolved.filter((x) => x.clauseId === c.id)) {
      lines.push(`   - **Clarification:** ${mdLine(a.defaultState === 'yes' ? a.yesLabel : a.noLabel)}`);
    }
    for (const a of unresolved.filter((x) => x.clauseId === c.id)) {
      lines.push(`   - **Open question:** ${mdLine(a.question)}`);
    }
  });
  const orphan = resolved.filter((a) => !ir.sourceClauses.some((c) => c.id === a.clauseId));
  if (orphan.length) {
    lines.push('');
    lines.push('Further clarifications:');
    for (const a of orphan) lines.push(`- ${mdLine(a.defaultState === 'yes' ? a.yesLabel : a.noLabel)}`);
  }
  lines.push('');

  lines.push('## 2. Open problems');
  lines.push('');
  const problems = result.invariants.filter((v) => v.status !== 'proven');
  if (!problems.length && !unresolved.length && !result.hasEvalErrors && !vacuityWarnings.length && !auditWarnings.length) {
    lines.push(excludedCount > 0
      ? `None in the modeled rules: every modeled invariant is proven and every assumption is resolved. However, ${excludedCount} excluded ${excludedCount === 1 ? 'rule' : 'rules'} in section 3 ${excludedCount === 1 ? 'was' : 'were'} not formalized and ${excludedCount === 1 ? 'requires' : 'require'} separate verification.`
      : 'None. Every invariant is proven and every assumption is resolved.');
  } else {
    if (unresolved.length) {
      lines.push('### Unanswered questions');
      lines.push('');
      for (const a of unresolved) {
        const hinged = result.invariants.filter((v) => v.hinges.some((h) => h.id === a.id));
        const partialDeps = !hinged.length && open.includes(a.id)
          ? result.invariants
            .map((v) => {
              let yes = 0;
              let no = 0;
              result.branches.forEach((b) => {
                if (b.assign[a.id] !== true) return;
                const twin = result.branches.find((o) => o.assign[a.id] === false && open.every((x) => x === a.id || o.assign[x] === b.assign[x]));
                if (!twin) return;
                const vi = Boolean(b.traces[v.id]);
                const vj = Boolean(twin.traces[v.id]);
                if (vi === vj) return;
                if (vi) yes++; else no++;
              });
              if (!yes && !no) return null;
              return { v, breaksIf: yes && no ? 'either' : yes ? 'yes' : 'no' };
            })
            .filter((x): x is { v: typeof result.invariants[number]; breaksIf: string } => x !== null)
          : [];
        lines.push(`- **${mdLine(a.question)}**
  - If yes: ${mdLine(a.yesLabel)}
  - If no: ${mdLine(a.noLabel)}`);
        lines.push(hinged.length
          ? `  - Decides: ${hinged.map((v) => `"${mdLine(v.name)}" (breaks if the answer is ${v.hinges.find((h) => h.id === a.id)!.breaksIf})`).join('; ')}`
          : partialDeps.length
            ? `  - Affects (alternate reading unproven): ${partialDeps.map(({ v, breaksIf }) => `"${mdLine(v.name)}" (breaks if the answer is ${breaksIf}; alternate reading was bounded/unproven)`).join('; ')}`
            : (open.includes(a.id)
              ? (result.exhaustive && !result.hasEvalErrors
                ? '  - No invariant currently depends on the answer.'
                : '  - No explored violation depends on the answer (alternate readings were not checked exhaustively).')
              : (result.droppedAssumptions?.includes(a.id) ? '  - Omitted from branching because more than 6 assumptions are open.' : '  - Not referenced by the formal model.')));
      }
      lines.push('');
    }
    if (problems.length) {
      lines.push('### Counterexamples');
      lines.push('');
      for (const inv of problems) {
        const cx = inv.counterexample;
        lines.push(`#### ${STATUS_WORD[inv.status]}: ${mdLine(inv.name)}

> ${mdLine(inv.english)}
`);
        const errMessage = mdLine(inv.error?.message || 'runtime evaluation error');
        if (!cx && inv.status === 'error') {
          lines.push(`Not proven: a runtime evaluation error (${errMessage}) occurred in a reading where this invariant was not violated. An expression that cannot be evaluated silently disables its transition, so the states behind it were never checked and \`${inv.expr}\` cannot be certified.`);
          lines.push('');
          continue;
        }
        if (!cx && inv.status === 'bounded') {
          lines.push(result.rangeClipped && !result.depthTruncated
            ? `Not proven: no explored state violates \`${inv.expr}\`, but at least one integer effect was blocked by a declared \`[min, max]\` range bound. Widen the variable range to prove this invariant.`
            : `Not proven: no run of up to ${result.depth} steps violates \`${inv.expr}\`, but the search stopped at that depth bound before exhausting the reachable states. Longer runs are not covered.`);
          lines.push('');
          continue;
        }
        if (!cx && inv.vacuous) {
          lines.push(inv.evaluatedIn === 0
            ? (inv.kind === 'terminal'
              ? `Not proven (vacuous): terminal invariant \`${inv.expr}\` was never evaluated because no terminal state (a state with no enabled actions) was reached.`
              : `Not proven (vacuous): step invariant \`${inv.expr}\` was never evaluated because no transition ever fired.`)
            : `Not proven (vacuous): \`${inv.expr}\` was never evaluated in ${inv.branches - inv.evaluatedIn} of ${inv.branches} explored readings, so it cannot be certified as holding.`);
          lines.push('');
          continue;
        }
        if (!cx) {
          lines.push(`Not proven: exploration was incomplete (${boundPhrase(result)}). No violation was found in the explored portion, but omitted states or assumption worlds could still violate \`${inv.expr}\`.`);
          lines.push('');
          continue;
        }
        // `cx` is an error trace only when no concrete violation exists for this invariant.
        const isErrorRun = inv.status === 'error' && !inv.violation;
        const withAssign = open.length
          ? ` (with ${open.map((id) => `${mdLine(ir.assumptions.find((a) => a.id === id)?.label ?? id)} = ${cx.assign[id] ? 'yes' : 'no'}`).join(', ')})`
          : '';
        if (isErrorRun) {
          lines.push(`Evaluation error (${errMessage}) after ${cx.steps.length - 1} step${cx.steps.length === 2 ? '' : 's'}:`);
        } else if (inv.status === 'error') {
          lines.push(`Violated in ${inv.brokenIn} of ${inv.branches} explored readings; another reading hit a runtime evaluation error (${errMessage}), so no reading is certified as holding. Shortest violating run${withAssign}:`);
        } else if (inv.status === 'incomplete') {
          lines.push(`Violated in ${inv.brokenIn} of ${inv.branches} explored readings; exploration was incomplete (${boundPhrase(result)}), so omitted states or assumption worlds were not checked. Shortest violating run${withAssign}:`);
        } else if (inv.status === 'bounded') {
          lines.push(result.rangeClipped && !result.depthTruncated
            ? `Violated in ${inv.brokenIn} of ${inv.branches} explored readings; the other readings hit a declared range bound, so none is certified as holding. Shortest violating run${withAssign}:`
            : `Violated in ${inv.brokenIn} of ${inv.branches} explored readings; the other readings were only checked up to ${result.depth} steps, so none is certified as holding. Shortest violating run${withAssign}:`);
        } else if (inv.status === 'ambiguous') {
          const assignBits = open.map((id) => `${mdLine(ir.assumptions.find((a) => a.id === id)?.label ?? id)} = ${cx.assign[id] ? 'yes' : 'no'}`);
          lines.push(`Violated in ${inv.brokenIn} of ${inv.branches} explored readings. Shortest violating run (with ${assignBits.join(', ')}):`);
        } else if (inv.status === 'broken' && inv.brokenIn < inv.branches) {
          const altReason = inv.error?.tainted
            ? `another reading hit a runtime evaluation error (${errMessage})`
            : result.truncated
              ? `exploration hit the state cap (${boundPhrase(result)})`
              : result.rangeClipped && !result.depthTruncated
                ? 'the alternate reading(s) hit a declared range bound'
                : `the alternate reading(s) were only checked up to ${result.depth} steps (bounded/unproven)`;
          lines.push(`Violated in ${inv.brokenIn} of ${inv.branches} explored readings; ${altReason}, so no alternate reading is certified as safe. Shortest violating run${withAssign}:`);
        } else {
          lines.push(`Shortest violating run (${cx.steps.length - 1} step${cx.steps.length === 2 ? '' : 's'}):`);
        }
        lines.push('');
        const story = narrate(ir, cx.steps);
        cx.steps.forEach((s, i) => {
          if (i === 0) lines.push(`0. Start: ${stateLine(ir, s.state)}`);
          else lines.push(`${i}. **${mdLine(story[i].title)}**: ${stateLine(ir, s.state, s.changed) || 'no change'}`);
        });
        lines.push('');
        lines.push(isErrorRun
          ? `Could not evaluate \`${inv.expr}\` (${mdLine(inv.error?.message || 'runtime error')})${inv.kind === 'step' ? ' on the last step' : inv.kind === 'terminal' ? ' in the final state' : ' in the last state'}.`
          : `Violates \`${inv.expr}\`${inv.kind === 'step' ? ' on the last step' : inv.kind === 'terminal' ? ' in the final state (no further action is possible)' : ' in the last state'}.`);
        lines.push('');
      }
    }
    if (vacuityWarnings.length) {
      lines.push('### Vacuity and model warnings');
      lines.push('');
      for (const w of vacuityWarnings) {
        lines.push(`- **${mdLine(w.code)}**${w.target ? ` (\`${mdLine(w.target)}\`)` : ''}: ${mdLine(w.message)}`);
      }
      lines.push('');
    }
    if (auditWarnings.length) {
      lines.push('### Audit caveats and mutation warnings');
      lines.push('');
      for (const w of auditWarnings) {
        lines.push(`- ${w}`);
      }
      lines.push('');
    }
  }
  lines.push('');

  lines.push('## 3. Rules not formalized');
  lines.push('');
  if (excludedCount === 0) lines.push('None. Every rule above is represented in the model.');
  else {
    lines.push('These rules are part of the spec but outside what the model checker verified. They are **not verified** and need review by other means.');
    lines.push('');
    for (const u of ir.unsupportedClauses) lines.push(`- **[${mdLine(u.clauseId)}]** ${mdLine(u.text)}\n  - Why: ${mdLine(u.reason)}`);
    for (const sentence of omittedSentences) {
      lines.push(`- **[omitted]** ${mdLine(sentence)}\n  - Why: Omitted from the formal clause list because the model reached the clause limit; not verified.`);
    }
  }
  lines.push('');

  lines.push(`## 4. Formal model

### State

| Variable | Meaning | Type | Initial |
|---|---|---|---|`);
  const initRes = resolveInitValues(ir);
  const resolvedInit = initRes.ok ? initRes.values : ir.vars.map((v) => v.init);
  for (let i = 0; i < ir.vars.length; i++) {
    const v = ir.vars[i];
    const type = v.type === 'int' ? `int ${v.min}..${v.max}` : v.type === 'enum' ? v.values.map(mdCell).join(' \\| ') : 'bool';
    const initCell = isInitExpr(v) ? `\`${mdCell(v.init)}\` (= \`${mdCell(resolvedInit[i])}\`)` : `\`${mdCell(v.init)}\``;
    lines.push(`| \`${v.name}\` | ${mdCell(v.label)} | ${type} | ${initCell} |`);
  }
  lines.push('');
  if (ir.params.length) {
    lines.push(`### Parameters

| Parameter | Meaning | Value | Rule |
|---|---|---|---|`);
    for (const p of ir.params) lines.push(`| \`${p.name}\` | ${mdCell(p.label)} | ${mdCell(formatValue(p.value, p.unit))} | ${mdCell(p.clauseId)} |`);
    lines.push('');
  }
  if (ir.assumptions.length) {
    lines.push(`### Assumptions

| Assumption | Question | Answer |
|---|---|---|`);
    for (const a of ir.assumptions) lines.push(`| \`${a.id}\` | ${mdCell(a.question)} | ${a.defaultState === 'unknown' ? '**unanswered**' : a.defaultState} |`);
    lines.push('');
  }
  lines.push('### Actions');
  lines.push('');
  for (const a of ir.actions) {
    lines.push(`- **${mdLine(a.label || a.id)}** (\`${a.id}\`${a.clauseId ? `, rule ${mdLine(a.clauseId)}` : ''})${a.description ? `: ${mdLine(a.description)}` : ''}`);
    lines.push(`  - when: \`${mdLine(a.guardExpr)}\``);
    for (const eff of a.effects) lines.push(`  - then: \`${eff.var} := ${mdLine(eff.expr)}\``);
  }
  lines.push(`
An action cannot fire when its result would leave a variable's declared range. Effects of one action are applied simultaneously.

### Invariants

| Verdict | Invariant | Checked | Formal statement | Rule |
|---|---|---|---|---|`);
  const when = { state: 'in every reachable state', step: 'on every transition', terminal: 'where no action is possible' };
  for (const inv of result.invariants) {
    lines.push(`| ${STATUS_WORD[status[inv.id]]} | ${mdCell(inv.name)}: ${mdCell(inv.english)} | ${when[inv.kind]} | \`${mdCell(inv.expr)}\` | ${mdCell(inv.clauseId)} |`);
  }
  lines.push('');

  lines.push(`## 5. Verification record

- Search: breadth-first over ${boundPhrase(result)}.
- Depth bound: ${result.depth}. Transitions examined: ${result.transitions.toLocaleString('en-US')}.`);
  lines.push(open.length
    ? `- Unanswered assumptions explored both ways: ${open.map((id) => `\`${id}\``).join(', ')} (${result.branches.length} combinations).`
    : '- No unanswered assumptions: a single model was checked.');
  for (const w of result.warnings) lines.push(`- Warning: ${w.message}`);
  if (auditWarnings.length) {
    lines.push('- Translation audit caveats (unresolved — review before implementing):');
    for (const w of auditWarnings) lines.push(`  - ${w}`);
  }
  lines.push('');

  lines.push('## 6. Instructions for Claude Code');
  lines.push('');
  if (!hardened) {
    lines.push(`This spec is **not ready to implement as written**. Do not pick an interpretation silently:

1. Ask the spec owner the unanswered questions in section 2, or fix the rules that the counterexamples break.
2. Re-run Claude Proof until every invariant is proven, then regenerate this handoff.

If you must start now, treat each counterexample in section 2 as a required regression test.`);
  } else {
    lines.push(`1. Implement the actions in section 4 exactly: same guards, same effects, effects applied together.
2. Keep \`test_model.py\` in the repository untouched (100% locked by \`# CONTRACT_SHA256\`). Point \`SystemUnderTest\` in \`sut_adapter.py\` at an adapter around your real implementation and run \`pytest test_model.py\`. The state machine drives random action sequences and asserts every invariant.
3. Run \`python model_z3.py\` to re-prove the invariants independently with Z3 (bounded BMC + sound \`k\`-induction) whenever a rule or parameter changes.
4. Never weaken an invariant or edit \`test_model.py\` to make a test pass. If the implementation needs different behavior, change the rule in section 1, re-verify, and regenerate these files.`);
  }
  if (excludedCount > 0) {
    lines.push('');
    lines.push('The rules in section 3 are not covered by any of the generated checks. Implement and test them separately.');
  }
  lines.push('');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

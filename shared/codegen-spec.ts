import type { IR, CheckedModel, Verdict, VerifyOptions, Provenance, Value } from './types.ts';
import { checkVacuity, isProvenSound, narrate, twinBranch } from './solver.ts';
import { contractStatementLock, mdLine, mdCell } from './codegen-expressions.ts';
import { formatValue, renderClause, resolvedInits, isInitExpr, uncheckedParts } from './ir.ts';

export type HandoffProvenance = Pick<Provenance, 'faithfulnessAudit' | 'roundTripCheck' | 'specTeeth'>;
export interface BaseSnapshot {
  ir: IR; base?: IR; result: CheckedModel; vacuity: ReturnType<typeof checkVacuity>; provenance?: HandoffProvenance | null;
  open: string[]; fixed: Record<string, boolean>; worldKey: (assign: Record<string, boolean>) => boolean[];
  violations: Record<string, boolean[][]>; status: Record<string, Verdict>; lock: ReturnType<typeof contractStatementLock>;
}
/** `baseline` is the spec as first loaded; when the live values differ from it, SPEC.md drops the authored summary that described the old ones. */
export interface HandoffOptions extends VerifyOptions { language?: 'python' | 'typescript'; omittedSentences?: string[]; auditWarnings?: string[]; provenance?: HandoffProvenance | null; baseline?: IR | null }

const STATUS_WORD: Record<Verdict, string> = { proven: 'PROVEN', bounded: 'BOUNDED', broken: 'BROKEN', ambiguous: 'AMBIGUOUS', error: 'ERROR', incomplete: 'INCOMPLETE' };
const BLOCKING_VACUITY = new Set(['vacuous_invariant', 'dead_model']);

export function resolveHandoffProvenance(sourceIr: IR, opts?: HandoffOptions): HandoffProvenance | null {
  if (opts && opts.provenance !== undefined) return opts.provenance ?? null;
  const attached = (sourceIr as IR & { provenance?: HandoffProvenance | null }).provenance;
  return attached && typeof attached === 'object' ? attached : null;
}

const unresolvedAuditItems = (audit: NonNullable<HandoffProvenance['faithfulnessAudit']>) =>
  Array.isArray(audit.unresolved) && audit.unresolved.length ? audit.unresolved : [
    ...(audit.unverifiedQuotes ?? []).map((u) => ({ actionId: u.actionId, guard: u.guard, reason: 'unverified_quote', detail: u.reason })),
    ...(audit.rejected ?? []).map((r) => ({ actionId: null as string | null, guard: null as string | null, reason: 'conversion_rejected', detail: r.reason })),
  ];

/** Unresolved translation findings: the listed items, or the recorded count when a saved record kept the count but dropped the details. */
const unresolvedAuditCount = (audit: NonNullable<HandoffProvenance['faithfulnessAudit']>) =>
  Math.max(unresolvedAuditItems(audit).length, Number.isInteger(audit.unresolvedCount) ? audit.unresolvedCount : 0);

export const hasBlockingAuditCaveats = (p?: HandoffProvenance | null) =>
  Boolean(p && (p.roundTripCheck?.unresolved?.length || (p.faithfulnessAudit && unresolvedAuditCount(p.faithfulnessAudit)) || p.specTeeth?.survivedMutations?.length));

export const isHardened = (result: CheckedModel, vacuity?: ReturnType<typeof checkVacuity> | null, provenance?: HandoffProvenance | null) =>
  isProvenSound(result) && !result.truncated && !result.invariants.some((inv) => inv.vacuous)
  && !vacuity?.issues.some((i) => BLOCKING_VACUITY.has(i.code)) && !hasBlockingAuditCaveats(provenance);

export function collectAuditWarnings(provenance?: HandoffProvenance | null): string[] {
  if (!provenance) return [];
  const { faithfulnessAudit: audit, roundTripCheck: rt, specTeeth: teeth } = provenance;
  const unlisted = audit ? unresolvedAuditCount(audit) - unresolvedAuditItems(audit).length : 0;
  return [
    ...(audit?.skipped ? [`Faithfulness audit did not finish (${audit.skipped}).`] : []),
    ...(audit?.truncated ? ['Faithfulness audit ran out of budget before every rule was probed.'] : []),
    ...(audit ? unresolvedAuditItems(audit).map((u) => {
      const target = 'invariantId' in u && u.invariantId ? `invariant ${u.invariantId}` : u.actionId ? `action ${u.actionId}` : 'rule';
      return `Faithfulness audit unresolved (${target}${u.guard ? `, guard \`${u.guard}\`` : ''}): ${u.reason}${'detail' in u && u.detail ? ` (${u.detail})` : ''}.`;
    }) : []),
    ...(unlisted > 0 ? [`Faithfulness audit left ${unlisted} ${unlisted === 1 ? 'translation finding' : 'translation findings'} unresolved whose details were not kept in this record; `
      + 're-run the audit or review the translation by hand before relying on it.'] : []),
    ...(rt?.error ? [`Round-trip audit did not finish (${rt.error}).`] : []),
    ...(rt?.unresolved ?? []).map((d) => `Round-trip audit discrepancy (${d.ref || 'model'}${d.clauseId ? `, ${d.clauseId}` : ''}, ${d.kind}): ${d.detail}`),
    ...(teeth?.survivedMutations ?? []).map(
      (invId) => `Mutation check warning (invariant ${invId}): survived all guard-relaxation and effect-perturbation mutants; verify it is not tautological or domain-trapped.`,
    ),
    ...(teeth?.inconclusive ?? []).map((invId) => `Mutation check inconclusive (invariant ${invId}): it could not be stress-tested, so nothing confirms that it can fail at all.`),
  ];
}

/**
 * The opening paragraph: the authored summary while the model still matches it; once a parameter, an assumption, or a rule
 * differs from the baseline, one live line naming the change (a stale "138%" must never sit above a live "142%").
 */
function openingSummary(ir: IR, base: IR) {
  if (!ir.summary) return [];
  const params = ir.params.flatMap((p) => {
    const was = base.params.find((b) => b.name === p.name);
    return was && was.value !== p.value ? [`${mdLine(p.label || p.name)} = ${mdLine(formatValue(p.value, p.unit))} (was ${mdLine(formatValue(was.value, was.unit))})`] : [];
  });
  const answers = ir.assumptions.flatMap((a) => {
    const was = base.assumptions.find((b) => b.id === a.id);
    if (!was || was.defaultState === a.defaultState) return [];
    return [a.defaultState === 'unknown' ? `reopened "${mdLine(a.question || a.label)}"` : mdLine(a.defaultState === 'yes' ? a.yesLabel : a.noLabel).replace(/[.\s]+$/, '')];
  });
  const formal = (x: IR) => JSON.stringify([x.actions.map((a) => [a.id, a.guardExpr, a.effects]), x.invariants.map((v) => [v.id, v.expr])]);
  const bits = [
    params.length ? `parameter overrides: ${params.join('; ')}` : null, answers.length ? `settled clarifications: ${answers.join('; ')}` : null,
    formal(ir) !== formal(base) ? 'rules amended since the original text' : null,
  ].filter(Boolean);
  return bits.length ? [`_Live summary (the original overview described earlier values and is omitted):_ ${bits.join('. ')}.`, ''] : [mdLine(ir.summary), ''];
}

/** How the mutation check came out for each current invariant. The four lists partition `ir.invariants`, so their sizes sum to its length. */
export function stressTestOutcome(ir: Pick<IR, 'invariants'>, teeth: NonNullable<HandoffProvenance['specTeeth']>) {
  const ids = ir.invariants.map((v) => v.id), pick = (list: string[] | undefined, seen: string[]) => ids.filter((id) => list?.includes(id) && !seen.includes(id));
  const survived = pick(teeth.survivedMutations, []), inconclusive = pick(teeth.inconclusive, survived);
  const caught = pick(teeth.withTeeth, [...survived, ...inconclusive]), listed = [...survived, ...inconclusive, ...caught];
  return { caught, survived, inconclusive, notReached: ids.filter((id) => !listed.includes(id)) };
}

/**
 * What blocks a hand-off, counted once. SPEC.md, the Claude Code prompt, and every screen that states a count read this one tally:
 * unproven invariants by kind, proven invariants that hold only vacuously, and unresolved audit findings.
 * `untested` (invariants the mutation check could not test or never reached) is reported beside the total and never blocks.
 */
export interface OpenProblems { broken: number; ambiguous: number; unproven: number; vacuous: number; caveats: number; total: number; untested: number }
export function tallyOpenProblems(
  ir: Pick<IR, 'invariants'>, result: CheckedModel, vacuity?: { issues: { code: string; target: string }[] } | null, provenance?: HandoffProvenance | null,
): OpenProblems {
  const c = result.counts, held = result.invariants.filter((v) => v.status === 'proven'), proven = held.map((v) => `invariant:${v.id}`), issues = vacuity?.issues ?? [];
  const vacuous = issues.some((i) => i.code === 'dead_model') ? proven.length : new Set([
    ...held.filter((v) => v.vacuous).map((v) => `invariant:${v.id}`), ...issues.filter((i) => BLOCKING_VACUITY.has(i.code) && proven.includes(i.target)).map((i) => i.target),
  ]).size;
  const audit = provenance?.faithfulnessAudit, teeth = provenance?.specTeeth, stress = teeth ? stressTestOutcome(ir, teeth) : null;
  const caveats = (provenance?.roundTripCheck?.unresolved?.length ?? 0) + (audit ? unresolvedAuditCount(audit) : 0) + (teeth?.survivedMutations?.length ?? 0);
  const broken = c.broken + c.error, unproven = c.incomplete + c.bounded;
  return {
    broken, ambiguous: c.ambiguous, unproven, vacuous, caveats, total: broken + c.ambiguous + unproven + vacuous + caveats,
    untested: stress ? stress.inconclusive.length + stress.notReached.length : 0,
  };
}

/** The tally in words. The noun is "invariant" in the exported files and "guarantee" on screen; the counts and their order are the same everywhere. */
export function describeOpenProblems(p: OpenProblems, noun = 'invariant', where = '') {
  const say = (k: number, one: string, many: string) => (k ? [`${k} ${noun}${k === 1 ? ` ${one}` : `s ${many}`}`] : []);
  const parts = [
    ...say(p.broken, 'can be broken', 'can be broken'), ...say(p.ambiguous, 'depends on an open question', 'depend on an open question'),
    ...say(p.unproven, 'is not fully checked', 'are not fully checked'), ...say(p.vacuous, 'holds only because nothing tests it', 'hold only because nothing tests them'),
    ...(p.caveats ? [`${p.caveats} audit ${p.caveats === 1 ? 'finding is' : 'findings are'} unresolved`] : []),
  ], total = Math.max(1, p.total);
  return `${total} open problem${total === 1 ? '' : 's'}${where}${parts.length ? `: ${parts.join(', ')}` : ''}`;
}
export const describeUntested = (p: OpenProblems, noun = 'invariant') =>
  (p.untested ? `${p.untested} ${noun}${p.untested === 1 ? ' was' : 's were'} not stress-tested` : '');

/** The prompt a user pastes into Claude Code. An unhardened spec leads with a stop: implementing it as-is would reproduce its known bugs. */
export function claudeCodePrompt(hardened: boolean, openProblems: number | OpenProblems = 0) {
  const tail = 'If a rule in SPEC.md is listed as not formalized, it is not covered by these checks; ask before assuming how it should behave.';
  if (!hardened) {
    const n = Math.max(1, typeof openProblems === 'number' ? openProblems : openProblems.total);
    const count = typeof openProblems === 'number' ? `${n} open problem${n === 1 ? '' : 's'} in SPEC.md §2` : describeOpenProblems(openProblems, 'invariant', ' in SPEC.md §2');
    return [
      `STOP — DO NOT IMPLEMENT AS-IS: this spec is NOT HARDENED (${count}). `
        + 'Resolve the spec bugs / open questions in SPEC.md first, regenerate the locked contract, and only then implement and run pytest test_model.py.',
      'SPEC.md §2 lists every open problem with its counterexample, unanswered question, or audit caveat. Do not pick an interpretation silently: ask the spec owner.',
      'test_model.py records the known violations instead of asserting them, so passing it today would reproduce the spec bugs, not fix them. Never edit test_model.py (it is 100% locked by # CONTRACT_SHA256).',
      tail,
    ].join('\n');
  }
  return [
    'Implement the system described in SPEC.md.',
    'SPEC.md is the source of truth: it was model-checked, and every guarantee in it is listed with its formal condition.',
    'Keep test_model.py untouched (it is 100% locked by # CONTRACT_SHA256). Point SystemUnderTest in sut_adapter.py at your implementation and make `pytest test_model.py` pass.',
    'Keep `python model_z3.py` passing: it re-derives the verdicts independently with Z3 (bounded BMC + sound k-induction).',
    tail,
  ].join('\n');
}

function boundPhrase(r: CheckedModel) {
  const states = r.statesExplored.toLocaleString('en-US');
  if (r.truncated && r.assumptionsTruncated) {
    return `the first ${r.maxBranchStates.toLocaleString('en-US')} states and ${r.branches.length} of the open-assumption combinations `
      + '(state limit reached and some open assumptions omitted; results are not a proof)';
  }
  if (r.truncated) return `the first ${r.maxBranchStates.toLocaleString('en-US')} states (state limit reached; results are a lower bound on problems, not a proof)`;
  if (r.assumptionsTruncated) return `${r.branches.length} explored combinations of open assumptions (more than 6 open assumptions; omitted worlds are not covered, so this is not a proof)`;
  if (r.exhaustive) return `the entire reachable state space (${states} states; exhaustive, no depth cut-off was needed)`;
  if (r.rangeClipped && !r.depthTruncated) return `the explored state space (${states} states; at least one integer effect was clipped by a declared range bound, so this is not a proof)`;
  return `every behavior of up to ${r.depth} steps (${states} states; longer runs are not covered)`;
}

const stateLine = (ir: IR, state: Record<string, Value>, only: string[] | null = null) =>
  ir.vars.filter((v) => !only || only.includes(v.name)).map((v) => `${mdLine(v.label || v.name)} = ${mdLine(formatValue(state[v.name], v.unit))}`).join(', ');
const mdTable = (cols: string[], rows: string[][]) => [`| ${cols.join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`), ''];

function partialDepsFor(result: CheckedModel, open: string[], assumptionId: string) {
  return result.invariants.flatMap((v) => {
    let yes = 0, no = 0;
    for (const b of result.branches) {
      if (b.assign[assumptionId] !== true) continue;
      const twin = twinBranch(result.branches, b, assumptionId, open);
      if (!twin || Boolean(b.traces[v.id]) === Boolean(twin.traces[v.id])) continue;
      if (b.traces[v.id]) yes++; else no++;
    }
    return yes || no ? [{ v, breaksIf: yes && no ? 'either' : yes ? 'yes' : 'no' }] : [];
  });
}

function describeNoCounterexample(inv: CheckedModel['invariants'][number], r: CheckedModel, errMessage: string) {
  if (inv.status === 'error') {
    return `Not proven: a runtime evaluation error (${errMessage}) occurred in a reading where this invariant was not violated. `
      + `An expression that cannot be evaluated silently disables its transition, so the states behind it were never checked and \`${inv.expr}\` cannot be certified.`;
  }
  if (inv.status === 'bounded') {
    return r.rangeClipped && !r.depthTruncated
      ? `Not proven: no explored state violates \`${inv.expr}\`, but at least one integer effect was blocked by a declared \`[min, max]\` range bound. Widen the variable range to prove this invariant.`
      : `Not proven: no run of up to ${r.depth} steps violates \`${inv.expr}\`, but the search stopped at that depth bound before exhausting the reachable states. Longer runs are not covered.`;
  }
  if (inv.vacuous) {
    if (inv.evaluatedIn === 0) {
      return inv.kind === 'terminal'
        ? `Not proven (vacuous): terminal invariant \`${inv.expr}\` was never evaluated because no terminal state (a state with no enabled actions) was reached.`
        : `Not proven (vacuous): step invariant \`${inv.expr}\` was never evaluated because no transition ever fired.`;
    }
    return `Not proven (vacuous): \`${inv.expr}\` was never evaluated in ${inv.branches - inv.evaluatedIn} of ${inv.branches} explored readings, so it cannot be certified as holding.`;
  }
  return `Not proven: exploration was incomplete (${boundPhrase(r)}). No violation was found in the explored portion, but omitted states or assumption worlds could still violate \`${inv.expr}\`.`;
}

function describeCounterexampleLead(
  ir: IR, inv: CheckedModel['invariants'][number], r: CheckedModel, open: string[], errMessage: string, isErrorRun: boolean,
) {
  const cx = inv.counterexample!;
  const assignStr = open.map((id) => `${mdLine(ir.assumptions.find((a) => a.id === id)?.label ?? id)} = ${cx.assign[id] ? 'yes' : 'no'}`).join(', ');
  const withAssign = open.length ? ` (with ${assignStr})` : '', steps = `${cx.steps.length - 1} step${cx.steps.length === 2 ? '' : 's'}`;
  const prefix = `Violated in ${inv.brokenIn} of ${inv.branches} explored readings`;
  if (isErrorRun) return `Evaluation error (${errMessage}) after ${steps}:`;
  if (inv.status === 'error') return `${prefix}; another reading hit a runtime evaluation error (${errMessage}), so no reading is certified as holding. Shortest violating run${withAssign}:`;
  if (inv.status === 'incomplete') return `${prefix}; exploration was incomplete (${boundPhrase(r)}), so omitted states or assumption worlds were not checked. Shortest violating run${withAssign}:`;
  if (inv.status === 'bounded') {
    const why = r.rangeClipped && !r.depthTruncated ? 'hit a declared range bound' : `were only checked up to ${r.depth} steps`;
    return `${prefix}; the other readings ${why}, so none is certified as holding. Shortest violating run${withAssign}:`;
  }
  if (inv.status === 'ambiguous') return `${prefix}. Shortest violating run (with ${assignStr}):`;
  if (inv.status === 'broken' && inv.brokenIn < inv.branches) {
    const altReason = inv.error?.tainted ? `another reading hit a runtime evaluation error (${errMessage})`
      : r.truncated ? `exploration hit the state cap (${boundPhrase(r)})`
        : r.rangeClipped && !r.depthTruncated ? 'the alternate reading(s) hit a declared range bound'
          : `the alternate reading(s) were only checked up to ${r.depth} steps (bounded/unproven)`;
    return `${prefix}; ${altReason}, so no alternate reading is certified as safe. Shortest violating run${withAssign}:`;
  }
  return `Shortest violating run (${steps}):`;
}

export function handoffText(text: string, language?: HandoffOptions['language']) {
  return language === 'typescript' ? text.replaceAll('pytest test_model.py', 'node --test test_model.test.ts')
    .replaceAll('test_model.py', 'test_model.test.ts').replaceAll('sut_adapter.py', 'sut_adapter.ts').replaceAll('# CONTRACT_SHA256', '// CONTRACT_SHA256') : text;
}

export function renderSpecMarkdown(baseSnap: BaseSnapshot, opts: HandoffOptions, contractShort: string) {
  const { ir, result, vacuity, open, status } = baseSnap;
  const provenance = baseSnap.provenance ?? resolveHandoffProvenance(ir, opts);
  const hardened = isHardened(result, vacuity, provenance);
  const vacuityWarnings = vacuity.issues.filter((i) => i.severity !== 'info' && i.code !== 'range_clipped' && i.code !== 'eval_error');
  const blockingVacuity = vacuityWarnings.filter((i) => BLOCKING_VACUITY.has(i.code));
  const tally = tallyOpenProblems(ir, result, vacuity, provenance), teeth = provenance?.specTeeth;
  const unreached = teeth ? stressTestOutcome(ir, teeth).notReached : [];
  const auditWarnings = [...new Set([
    ...(opts.auditWarnings ?? []), ...collectAuditWarnings(provenance),
    ...(unreached.length ? [`Mutation check did not reach ${unreached.map((id) => `invariant ${id}`).join(', ')}${teeth?.truncated ? ' before its budget ran out' : ''}, so nothing confirms that ${unreached.length === 1 ? 'it' : 'they'} can fail at all.`] : []),
  ].map(mdLine).filter(Boolean))];
  const omittedSentences = (opts.omittedSentences ?? []).filter((s) => typeof s === 'string' && s.trim().length > 0);
  const excludedCount = ir.unsupportedClauses.length + omittedSentences.length;
  const leftOut = new Map(ir.sourceClauses.map((c) => [c.id, uncheckedParts(ir, c)]));
  const clauseMark = (id: string) => (leftOut.get(id) === 'all' ? ' _(not formalized, see section 3)_' : leftOut.get(id)?.length ? ' _(partially checked — see Not formalized, section 3)_' : '');
  const resolved = ir.assumptions.filter((a) => a.defaultState === 'yes' || a.defaultState === 'no');
  const unresolved = ir.assumptions.filter((a) => a.defaultState === 'unknown');
  const lines: string[] = [`# ${mdLine(ir.title)} — specification`, '', ...openingSummary(ir, opts.baseline ?? baseSnap.base ?? ir)];

  const notes = [
    describeUntested(tally), vacuityWarnings.length > blockingVacuity.length ? `${vacuityWarnings.length - blockingVacuity.length} model warning${vacuityWarnings.length - blockingVacuity.length === 1 ? '' : 's'}` : '',
  ].filter(Boolean).join(', ');

  lines.push(
    hardened
      ? excludedCount > 0
        ? `**Status: HARDENED (modeled rules only — ${excludedCount} excluded ${excludedCount === 1 ? 'rule requires' : 'rules require'} separate verification).** `
          + `All ${result.invariants.length} modeled invariants hold over ${boundPhrase(result)}.`
        : `**Status: HARDENED.** All ${result.invariants.length} invariants hold over ${boundPhrase(result)}.`
      : `**Status: NOT HARDENED.** ${describeOpenProblems(tally)}. ${result.counts.proven} of ${result.invariants.length} invariant${result.invariants.length === 1 ? '' : 's'} proven over ${boundPhrase(result)}. `
        + 'Resolve the items under "Open problems" before implementing.',
    handoffText(`\nContract digest: \`${contractShort}\` (locks both \`SPEC.md\` and \`test_model.py\` — rules, resolved assumptions, variables, parameters, actions, invariants, and test harness).\n\n`
      + 'Checked by Claude Proof: the rules below were compiled to a transition system and model-checked by explicit-state breadth-first search. '
      + '`model_z3.py` re-checks the same model with Z3, `test_model.py` is the locked executable contract test suite, '
      + 'and `sut_adapter.py` is the editable adapter where you plug in your implementation.\n', opts.language),
    '## 1. Rules', '',
    ...ir.sourceClauses.flatMap((c, i) => [
      `${i + 1}. **[${mdLine(c.id)}]** ${mdLine(renderClause(ir, c.text))}${clauseMark(c.id)}`,
      ...resolved.filter((x) => x.clauseId === c.id).map((a) => `   - **Clarification:** ${mdLine(a.defaultState === 'yes' ? a.yesLabel : a.noLabel)}`),
      ...unresolved.filter((x) => x.clauseId === c.id).map((a) => `   - **Open question:** ${mdLine(a.question)}`),
    ]),
  );
  const orphan = resolved.filter((a) => !ir.sourceClauses.some((c) => c.id === a.clauseId));
  if (orphan.length) lines.push('', 'Further clarifications:', ...orphan.map((a) => `- ${mdLine(a.defaultState === 'yes' ? a.yesLabel : a.noLabel)}`));

  lines.push('', '## 2. Open problems', '');
  const problems = result.invariants.filter((v) => v.status !== 'proven');
  if (!problems.length && !unresolved.length && !result.hasEvalErrors && !vacuityWarnings.length && !auditWarnings.length) {
    lines.push(excludedCount > 0
      ? `None in the modeled rules: every modeled invariant is proven and every assumption is resolved. However, ${excludedCount} excluded ${excludedCount === 1 ? 'rule' : 'rules'} in section 3 `
        + `${excludedCount === 1 ? 'was' : 'were'} not formalized and ${excludedCount === 1 ? 'requires' : 'require'} separate verification.`
      : 'None. Every invariant is proven and every assumption is resolved.');
  } else {
    lines.push((hardened ? 'No open problem blocks this spec.' : `**${describeOpenProblems(tally)}.** Each is detailed below, with the unanswered question or counterexample behind it.`)
      + (notes ? ` Also listed for review, not counted as open problems: ${notes}.` : hardened ? ' The entries below are non-blocking notes for review.' : ''), '');
    if (unresolved.length) {
      lines.push('### Unanswered questions', '', ...unresolved.flatMap((a) => {
        const hinged = result.invariants.filter((v) => v.hinges.some((h) => h.id === a.id));
        const partialDeps = !hinged.length && open.includes(a.id) ? partialDepsFor(result, open, a.id) : [];
        const impact = hinged.length
          ? `  - Decides: ${hinged.map((v) => `"${mdLine(v.name)}" (breaks if the answer is ${v.hinges.find((h) => h.id === a.id)!.breaksIf})`).join('; ')}`
          : partialDeps.length
            ? `  - Affects (alternate reading unproven): ${partialDeps.map(({ v, breaksIf }) => `"${mdLine(v.name)}" (breaks if the answer is ${breaksIf}; alternate reading was bounded/unproven)`).join('; ')}`
            : open.includes(a.id)
              ? (result.exhaustive && !result.hasEvalErrors
                ? '  - No invariant currently depends on the answer.'
                : '  - No explored violation depends on the answer (alternate readings were not checked exhaustively).')
              : result.droppedAssumptions?.includes(a.id)
                ? '  - Omitted from branching because more than 6 assumptions are open.'
                : '  - Not referenced by the formal model.';
        return [`- **${mdLine(a.question)}**\n  - If yes: ${mdLine(a.yesLabel)}\n  - If no: ${mdLine(a.noLabel)}`, impact];
      }), '');
    }
    if (problems.length) {
      lines.push('### Counterexamples', '');
      for (const inv of problems) {
        const cx = inv.counterexample, errMessage = mdLine(inv.error?.message || 'runtime evaluation error');
        lines.push(`#### ${STATUS_WORD[inv.status]}: ${mdLine(inv.name)}\n\n> ${mdLine(inv.english)}\n`);
        if (!cx) {
          lines.push(describeNoCounterexample(inv, result, errMessage), '');
          continue;
        }
        const isErrorRun = inv.status === 'error' && !inv.violation, story = narrate(ir, cx.steps);
        const place = inv.kind === 'step' ? ' on the last step' : inv.kind === 'terminal' ? ' in the final state' : ' in the last state';
        lines.push(
          describeCounterexampleLead(ir, inv, result, open, errMessage, isErrorRun), '',
          ...cx.steps.map((s, i) => (i === 0 ? `0. Start: ${stateLine(ir, s.state)}` : `${i}. **${mdLine(story[i].title)}**: ${stateLine(ir, s.state, s.changed) || 'no change'}`)), '',
          isErrorRun
            ? `Could not evaluate \`${inv.expr}\` (${mdLine(inv.error?.message || 'runtime error')})${place}.`
            : `Violates \`${inv.expr}\`${place}${inv.kind === 'terminal' ? ' (no further action is possible)' : ''}.`, '',
        );
      }
    }
    if (vacuityWarnings.length) {
      lines.push('### Vacuity and model warnings', '', ...vacuityWarnings.map((w) => `- **${mdLine(w.code)}**${w.target ? ` (\`${mdLine(w.target)}\`)` : ''}: ${mdLine(w.message)}`), '');
    }
    if (auditWarnings.length) lines.push('### Audit caveats and mutation warnings', '', ...auditWarnings.map((w) => `- ${w}`), '');
  }

  lines.push('', '## 3. Rules not formalized', '', ...(excludedCount === 0
    ? ['None. Every rule above is represented in the model.']
    : [
      'These rules are part of the spec but outside what the model checker verified. They are **not verified** and need review by other means.', '',
      ...ir.unsupportedClauses.map((u) => `- **[${mdLine(u.clauseId)}]** ${leftOut.get(u.clauseId) === 'all' ? '' : '_(this part only)_ '}${mdLine(u.text)}\n  - Why: ${mdLine(u.reason)}`),
      ...omittedSentences.map((s) => `- **[omitted]** ${mdLine(s)}\n  - Why: Omitted from the formal clause list because the model reached the clause limit; not verified.`),
    ]));

  const resolvedInit = resolvedInits(ir);
  const when = { state: 'in every reachable state', step: 'on every transition', terminal: 'where no action is possible' };
  lines.push(
    '', '## 4. Formal model', '', '### State', '',
    ...mdTable(['Variable', 'Meaning', 'Type', 'Initial'], ir.vars.map((v, i) => [
      `\`${v.name}\``, mdCell(v.label),
      v.type === 'int' ? `int ${v.min}..${v.max}` : v.type === 'enum' ? v.values.map(mdCell).join(' \\| ') : 'bool',
      isInitExpr(v) ? `\`${mdCell(v.init)}\` (= \`${mdCell(resolvedInit[i])}\`)` : `\`${mdCell(v.init)}\``,
    ])),
    ...(ir.params.length
      ? ['### Parameters', '', ...mdTable(['Parameter', 'Meaning', 'Value', 'Rule'], ir.params.map((p) => [`\`${p.name}\``, mdCell(p.label), mdCell(formatValue(p.value, p.unit)), mdCell(p.clauseId)]))]
      : []),
    ...(ir.assumptions.length
      ? ['### Assumptions', '', ...mdTable(['Assumption', 'Question', 'Answer'], ir.assumptions.map((a) => [`\`${a.id}\``, mdCell(a.question), a.defaultState === 'unknown' ? '**unanswered**' : a.defaultState]))]
      : []),
    '### Actions', '',
    ...ir.actions.flatMap((a) => [
      `- **${mdLine(a.label || a.id)}** (\`${a.id}\`${a.clauseId ? `, rule ${mdLine(a.clauseId)}` : ''})${a.description ? `: ${mdLine(a.description)}` : ''}`,
      `  - when: \`${mdLine(a.guardExpr)}\``,
      ...a.effects.map((eff) => `  - then: \`${eff.var} := ${mdLine(eff.expr)}\``),
    ]),
    '\nAn action cannot fire when its result would leave a variable\'s declared range. Effects of one action are applied simultaneously.\n',
    '### Invariants', '',
    ...mdTable(['Verdict', 'Invariant', 'Checked', 'Formal statement', 'Rule'], result.invariants.map((inv) => [
      STATUS_WORD[status[inv.id]], `${mdCell(inv.name)}: ${mdCell(inv.english)}`, when[inv.kind], `\`${mdCell(inv.expr)}\``, mdCell(inv.clauseId),
    ])),
    `## 5. Verification record\n\n- Search: breadth-first over ${boundPhrase(result)}.\n- Depth bound: ${result.depth}. Transitions examined: ${result.transitions.toLocaleString('en-US')}.`,
    open.length ? `- Unanswered assumptions explored both ways: ${open.map((id) => `\`${id}\``).join(', ')} (${result.branches.length} combinations).` : '- No unanswered assumptions: a single model was checked.',
    ...result.warnings.map((w) => `- Warning: ${w.message}`),
    ...(auditWarnings.length ? ['- Translation audit caveats (unresolved — review before implementing):', ...auditWarnings.map((w) => `  - ${w}`)] : []),
    '', '## 6. Instructions for Claude Code', '',
    !hardened
      ? 'This spec is **not ready to implement as written**. Do not pick an interpretation silently:\n\n'
        + '1. Ask the spec owner the unanswered questions in section 2, or fix the rules that the counterexamples break.\n'
        + '2. Re-run Claude Proof until every invariant is proven, then regenerate this handoff.\n\n'
        + 'If you must start now, treat each counterexample in section 2 as a required regression test.'
      : handoffText('1. Implement the actions in section 4 exactly: same guards, same effects, effects applied together.\n'
        + '2. Keep `test_model.py` in the repository untouched (100% locked by `# CONTRACT_SHA256`). '
        + 'Point `SystemUnderTest` in `sut_adapter.py` at an adapter around your real implementation and run `pytest test_model.py`. '
        + 'The state machine drives random action sequences and asserts every invariant.\n'
        + '3. Run `python model_z3.py` to re-prove the invariants independently with Z3 (bounded BMC + sound `k`-induction) whenever a rule or parameter changes.\n'
        + '4. Never weaken an invariant or edit `test_model.py` to make a test pass. If the implementation needs different behavior, change the rule in section 1, re-verify, and regenerate these files.', opts.language),
    ...(excludedCount > 0 ? ['', 'The rules in section 3 are not covered by any of the generated checks. Implement and test them separately.'] : []),
    '',
  );
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

// Audit page: read-back table, translation review, round-trip check, stress test, provenance, out of scope.
import { requiredElement, h, btn, lk, fill, plural, omittedFrom, uncheckedList, envKey, joinList } from './dom.ts';
import { renderClause, formatValue } from '../shared/ir.ts';
import { readable, auditSummary, UNRESOLVED_WORD, verdictWord } from './words.ts';
import { stressTestOutcome } from '../shared/codegen.ts';
import { activeIR, S, toggleBack, fetchBack, backSig, isBackStale, activeZ3, runZ3Check } from './state.ts';
import { liveWarnings } from './problems.ts';

const PASS_LABELS: Record<string, string> = {
  formalize: 'First draft', repair: 'Repair pass', roundtrip_repair: 'Round-trip revision', faithfulness: 'Faithfulness check',
};
export const passLabel = (kind: string) => PASS_LABELS[kind] ?? 'Skipped';
const factGroup = <T,>(title: string, items: T[] | undefined, render: (c: T) => HTMLElement, cls = '') =>
  (items?.length ? [h('h3', null, title), h('ul', { class: ['facts', cls] }, items.map(render))] : null);

function readBack() {
  const ir = activeIR(), b = S.back, stale = isBackStale(b, backSig(ir)), ready = b.status === 'ready' && !stale;
  const read = new Map((ready ? b.items ?? [] : []).map((i) => [`${i.kind}:${i.id}`, i.english]));
  const note = (state: string, cls: string, ...kids: unknown[]) => h('p', { class: cls, id: 'backState', data: { state } }, kids);
  const control = document.documentElement.dataset?.mcpApp === '1' ? note('unavailable', 'aside-note', 'Ask Claude in chat to review the model against your original text.')
    : !S.live.live ? note('unavailable', 'aside-note', 'Live read-back requires ', envKey(), ' on the server. Each sentence is shown beside the rule that was checked.')
    : b.status === 'loading' ? note('loading', 'aside-note', 'Reading the checked rules back…')
    : b.status === 'error' ? note('error', 'aside-note bad', b.error, ' ', lk('Try again', fetchBack))
    : ready ? note('ready', 'aside-note', `Read back by ${b.model ?? 'the model'}, which saw only the checked rules.`, b.missing.length ? ` ${plural(b.missing.length, 'rule')} came back without a reading.` : '', ' ', lk('Run again', fetchBack))
    : note('idle', 'aside-note', stale && b.items ? 'The rules changed since the last read-back. ' : 'A reader who sees only the checked rules, never your sentences, writes what they state. ',
      btn('Run read-back', () => (b.on ? fetchBack() : toggleBack()), { class: 'btn', id: 'runBack' }));
  return h('section', { 'aria-labelledby': 'h-back' },
    h('h2', { id: 'h-back', text: 'Read-back' }), control,
    h('div', { class: 'table-wrap' }, h('table', { class: 'audit-t', id: 'auditTable' },
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'As written'), h('th', { scope: 'col' }, 'As checked'))),
      h('tbody', null, ir.sourceClauses.map((c) => {
        const params = ir.params.filter((p) => p.clauseId === c.id), vars = ir.vars.filter((v) => v.clauseId === c.id);
        const facts = [
          ...(params.length ? [{ kind: 'sets', text: `Sets: ${params.map((p) => `${p.name} = ${p.type === 'bool' ? (p.value ? 'on' : 'off') : formatValue(p.value, p.unit)}`).join(', ')}` }] : []),
          ...(vars.length ? [{ kind: 'tracks', text: `Tracks: ${vars.map((v) => `${v.name} (starts ${typeof v.init === 'boolean' ? (v.init ? 'yes' : 'no') : v.init})`).join(', ')}` }] : []),
          ...ir.assumptions.filter((a) => a.clauseId === c.id).map((a) => ({ kind: 'asks', text: `Open question (${a.defaultState === 'unknown' ? 'unset' : `answered ${a.defaultState}`}): ${a.question || a.label}` })),
        ];
        const items = [
          ...ir.actions.filter((a) => a.clauseId === c.id).map((a) => ({ ref: `action:${a.id}`, formal: `when ${readable(a.guardExpr)}\n${a.effects.map((e) => `${e.var} := ${readable(e.expr)}`).join('\n') || '(no effect)'}` })),
          ...ir.invariants.filter((v) => v.clauseId === c.id).map((v) => ({ ref: `invariant:${v.id}`, formal: `${v.kind === 'state' ? 'always' : v.kind === 'step' ? 'every step' : 'at rest'}: ${readable(v.expr)}` })),
        ];
        const out = ir.unsupportedClauses.find((u) => u.clauseId === c.id);
        return h('tr', { data: { clause: c.id } },
          h('td', { text: renderClause(ir, c.text) }),
          h('td', null,
            out ? h('p', { class: 'quiet', text: `Not checked: ${out.reason}` }) : null,
            facts.map((f) => h('p', { class: 'back-m', data: { modeled: f.kind }, text: f.text })),
            items.map((it) => h('div', { class: 'back-item' }, read.has(it.ref) ? h('p', { class: 'back-e', text: read.get(it.ref) }) : null, h('pre', { class: 'formal' }, h('code', { text: it.formal })))),
            !items.length && !facts.length && !out ? h('p', { class: 'quiet', data: { modeled: 'none' } }, 'Context only: nothing in the checked model comes from this sentence.') : null));
      })))));
}

function review() {
  const audit = S.provenance?.faithfulnessAudit;
  if (!audit) return null;
  const sum = auditSummary(audit), ir = activeIR(), n = audit.candidates ?? 0;
  const listed = (Array.isArray(audit.unresolved) ? audit.unresolved.length : 0) + (audit.unverifiedQuotes?.length ?? 0) + (audit.rejected?.length ?? 0);
  const where = (c: { actionId: string | null; invariantId?: string }) =>
    (c.invariantId ? ir.invariants.find((v) => v.id === c.invariantId)?.name ?? c.invariantId : ir.actions.find((a) => a.id === c.actionId)?.label ?? c.actionId ?? 'A rule');
  return h('section', { 'aria-labelledby': 'h-review' },
    h('h2', { id: 'h-review', text: 'Translation review' }),
    h('p', { class: 'aside-note', id: 'reviewNote' }, audit.skipped ? `The review did not finish (${audit.skipped}).`
      : audit.ran ? `Checked ${plural(n, 'candidate assumption')}: conditions the model relies on that the text may not state.`
        : n ? `${plural(n, 'candidate assumption')} found, but the review was not run.` : 'No candidate assumptions to review.',
    sum.unresolved ? ` ${plural(sum.unresolved, 'finding')} unresolved.` : ''),
    sum.unresolved && !listed ? h('p', { class: 'aside-note', id: 'reviewLost' },
      `${plural(sum.unresolved, 'finding')} ${sum.unresolved === 1 ? 'was' : 'were'} left unresolved when these rules were compiled. This saved snapshot kept the count but not the details, so they cannot be listed here.`) : null,
    factGroup('Turned into open questions', audit.converted, (c) => h('li', null, h('p', { text: c.question }),
      c.droppedConjunct ? h('p', { class: 'quiet' }, `${where(c)} no longer assumes `, h('code', { text: readable(c.droppedConjunct) })) : null)),
    factGroup('Kept, because the text says so', audit.statedDefaults, (c) => h('li', null, h('p', { text: c.explanation }),
      c.guard ? h('p', { class: 'quiet' }, `${where(c)}: `, h('code', { text: readable(c.guard) })) : null)),
    factGroup('Unresolved', audit.unresolved, (c) => h('li', null, h('p', null, `${where(c)}: ${UNRESOLVED_WORD[c.reason] ?? c.reason}.`),
      c.guard ? h('p', { class: 'quiet' }, h('code', { text: readable(c.guard) })) : null), 'warn'),
    audit.truncated ? h('p', { class: 'aside-note' }, 'The review ran out of budget before every rule was tried.') : null);
}

function roundTripReview() {
  const rt = S.provenance?.roundTripCheck;
  if (!rt || (!rt.ran && !rt.error && !rt.unresolved?.length)) return null;
  const cw = (n: number) => plural(n, 'discrepancy', 'discrepancies');
  const note = rt.error ? `Round-trip check did not finish (${rt.error}).`
    : rt.discrepanciesFound === 0 ? 'Compared the blind read-back against the written rules: no discrepancies found.'
    : rt.repaired && !rt.unresolved?.length ? `Found ${cw(rt.discrepanciesFound)} in the blind read-back and revised the rules to match.`
    : `Found ${cw(rt.discrepanciesFound)} in the blind read-back; ${cw(rt.unresolved?.length ?? 0)} unresolved.`;
  return h('section', { 'aria-labelledby': 'h-roundtrip', id: 'roundTripReview' },
    h('h2', { id: 'h-roundtrip', text: 'Round-trip check' }), h('p', { class: 'aside-note', text: note }),
    factGroup('Unresolved discrepancies', rt.unresolved, (d) => h('li', null,
      h('p', null, `${d.ref || 'Rule'}${d.clauseId ? ` (${d.clauseId})` : ''}: ${d.detail}`), h('p', { class: 'quiet', text: d.kind.replace(/_/g, ' ') })), 'warn'));
}

function teeth() {
  const t = S.provenance?.specTeeth, ir = activeIR();
  // A step guarantee that only repeats a rule's own condition holds by construction: catching a broken rule proves little, so it is never listed as an unqualified catch.
  const echo = new Map(liveWarnings().filter((w) => w.code === 'guard_echo_invariant').map((w) => [w.target.replace(/^invariant:/, ''), /action "([^"]+)"/.exec(w.message)?.[1] ?? null]));
  if (!t && !echo.size) return null;
  const name = (id: string) => ir.invariants.find((v) => v.id === id)?.name ?? id, li = (id: string) => h('li', { data: { inv: id }, text: name(id) });
  const out = t ? stressTestOutcome(ir, t) : null, caught = out?.caught.filter((id) => !echo.has(id)) ?? [], total = ir.invariants.length;
  const echoLi = (id: string) => h('li', { data: { inv: id, note: 'echo' } }, h('p', { text: name(id) }),
    h('p', { class: 'quiet' }, `It repeats the condition of “${ir.actions.find((a) => a.id === echo.get(id))?.label ?? echo.get(id) ?? 'a rule'}”, so it holds whenever that rule fires`,
      out?.caught.includes(id) ? ' and fails only when that same rule is the one broken.' : '.'));
  const tally = out ? ([
    [caught.length, 'caught a broken rule'], [out.caught.length - caught.length, 'only repeat a rule’s own condition', 'only repeats a rule’s own condition'],
    [out.survived.length, 'did not react'], [out.inconclusive.length, 'could not be tested'],
    [out.notReached.length, ...(t?.truncated ? ['were not reached before the budget ran out', 'was not reached before the budget ran out'] : ['were not part of this test', 'was not part of this test'])],
  ] as [number, string, string?][]).filter(([n]) => n).map(([n, many, one]) => `${n} ${n === 1 ? one ?? many : many}`) : [];
  return h('section', { 'aria-labelledby': 'h-teeth' },
    h('h2', { id: 'h-teeth', text: 'Stress test' }),
    h('p', { class: 'aside-note', id: 'teethNote', data: { total: String(total) } }, t
      ? `Each guarantee was re-checked against deliberately broken rules, to see that it can fail at all. Of ${plural(total, 'guarantee')}: ${joinList(tally)}.`
      : 'No stress test was recorded for these rules.'),
    factGroup('Caught a broken rule', caught, li),
    factGroup('Holds by construction', [...echo.keys()].filter((id) => ir.invariants.some((v) => v.id === id)), echoLi, 'muted'),
    factGroup('Did not react to any broken rule', out?.survived, li, 'warn'),
    factGroup('Could not be tested', out?.inconclusive, li, 'warn'),
    factGroup(t?.truncated ? 'Not reached before the budget ran out' : 'Not part of this test', out?.notReached, li, 'muted'));
}

function provenance() {
  const p = S.provenance, m = S.compiled, log = m?.repairLog ?? [];
  const src = p?.kind === 'reference_fixture' ? 'Reference fixture' : p?.kind === 'live_generated' ? 'Generated from plain English'
    : m?.via === 'json' ? 'Loaded as a model file' : m ? 'Generated from plain English' : 'Not recorded';
  const rows: [string, string][] = [
    ['Source', src],
    ...(p?.model ?? m?.model ? [['Model', (p?.model ?? m?.model)!] as [string, string]] : []),
    ...(p?.passes ?? m?.passes ? [['Drafting passes', String(p?.passes ?? m?.passes)] as [string, string]] : []),
    ...(p?.generatedAt ? [['Generated', p.generatedAt.slice(0, 10)] as [string, string]] : []),
  ];
  const passDetail = (pass: typeof log[number]) => (passLabel(pass.kind) === 'Skipped' ? (pass.reason ? `: ${pass.reason}` : ': out of time')
    : pass.kind === 'faithfulness' && typeof pass.candidates === 'number'
      ? `: ${[plural(pass.candidates, 'candidate'), pass.converted && `${pass.converted} converted`, pass.unresolved && `${pass.unresolved} unresolved`].filter(Boolean).join(', ')}`
      : pass.clean ? ': no problems' : `: ${plural((pass.diagnostics ?? []).length, 'problem')}, ${pass.blocking ?? 0} blocking`);
  return h('section', { 'aria-labelledby': 'h-prov' },
    h('h2', { id: 'h-prov', text: 'Provenance' }),
    h('dl', { class: 'meta', id: 'provenance', data: { kind: p?.kind ?? m?.via ?? 'unknown' } }, rows.map(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])),
    log.length ? h('details', { class: 'alts' }, h('summary', null, 'Drafting log'),
      h('ol', { class: 'facts' }, log.map((pass) => h('li', null, h('p', null, passLabel(pass.kind), passDetail(pass)),
        pass.diagnostics?.length ? h('ul', null, pass.diagnostics.slice(0, 6).map((d) => h('li', { class: 'quiet' }, h('code', { text: d.code }), ` ${d.message}`))) : null)))) : null);
}

const Z3_BASIS: Record<string, [string, string]> = {
  counterexample: ['counterexample', 'a concrete run breaks it, so the verdict is definite whatever the step limit.'],
  exhaustive: ['exhaustive', 'Every reachable case within this model’s scope was checked.'],
  bounded: ['bounded', 'checked only up to the step limit; longer runs are not covered.'],
  unbounded: ['unbounded · k=N', 'Z3 proved it for runs of any length: once it holds for N steps in a row, it holds on the next.'],
  inductive: ['inductive', 'Z3 proved it for runs of any length by induction.'],
};

/** Manual cross-check clicks this session, per spec and values: a first answer never reads "(cached)", even when the server had it ready. */
const z3Clicks = new Map<string, number>();
function crossCheck() {
  const key = backSig(activeIR());
  z3Clicks.set(key, (z3Clicks.get(key) ?? 0) + 1);
  runZ3Check('manual');
}

function z3CrossCheck() {
  if (!S.live.z3Available) return null;
  const ir = activeIR(), curHash = backSig(ir), z = S.z3, receipt = activeZ3();
  const cached = Boolean(receipt?.cached && (z3Clicks.get(curHash) ?? 0) > 1);
  const isChecking = z.status === 'checking' && z.irHash === curHash;
  const isError = z.status === 'error' && z.irHash === curHash;
  const control = isChecking
    ? h('p', { class: 'aside-note', id: 'z3State', data: { state: 'checking' } }, 'Running independent Z3 check…')
    : isError
      ? h('p', { class: 'aside-note bad', id: 'z3State', data: { state: 'error' } }, z.error, ' ', lk('Try again', crossCheck))
      : receipt
        ? [h('p', { class: ['aside-note', !receipt.agrees && 'bad'], id: 'z3State', data: { state: 'ready', cached: String(cached) } },
          h('b', { text: receipt.agrees ? 'Independent Z3 solver agrees' : 'Independent Z3 solver disagrees' }),
          cached ? ' (cached). ' : receipt.ms > 0 ? ` (${receipt.ms} ms). ` : '. ', lk('Run again', crossCheck)),
        h('p', { class: 'aside-note quiet', id: 'z3Sub' }, receipt.agrees ? 'Both solvers reached the same verdict on every guarantee below.'
          : 'The two solvers reached different verdicts on the guarantees marked below.')]
        : h('p', { class: 'aside-note', id: 'z3State', data: { state: 'idle' } },
          'Cross-check every guarantee with an independent Z3 SMT check. ',
          btn('Cross-check with Z3', crossCheck, { class: 'btn', id: 'runZ3' }));
  const bases = new Set<string>();
  const list = receipt ? h('ul', { class: 'facts', id: 'z3Receipts' }, receipt.invariants.map((inv) => {
      const upgraded = inv.jsStatus !== inv.reconciled;
      // A concrete counterexample is definite: it never reads as "bounded", however deep the search went.
      const basis = inv.reconciled === 'broken' ? 'counterexample' : inv.inductiveK !== null ? 'unbounded' : inv.basis;
      const basisNote = basis === 'unbounded' ? `unbounded · k=${inv.inductiveK}` : basis;
      bases.add(basis);
      return h('li', { class: inv.agrees ? null : 'warn', data: { inv: inv.id, reconciled: inv.reconciled } },
        h('p', null, h('b', { text: inv.name }), `: ${verdictWord(inv.reconciled)}`, upgraded ? ` (upgraded from ${verdictWord(inv.jsStatus)})` : ''),
        h('p', { class: 'quiet', text: basisNote }));
  })) : null;
  const legend = Object.entries(Z3_BASIS).filter(([k]) => bases.has(k));
  return h('section', { 'aria-labelledby': 'h-z3', id: 'z3Section' },
    h('h2', { id: 'h-z3', text: 'Independent check' }), control,
    legend.length ? h('p', { class: 'aside-note quiet', id: 'z3Legend' }, legend.map(([, [label, say]], i) => [i ? ' ' : '', h('b', { text: label }), `: ${say}`])) : null,
    receipt ? h('p', { class: 'aside-note quiet', id: 'z3Hint' }, `Z3 searched runs up to ${plural(ir.depth, 'step')} deep. To repeat it yourself, download the Hand off files and run `,
      h('code', { text: 'python model_z3.py' }), '.') : null, list);
}

export function renderAudit() {
  const ir = activeIR(), omitted = omittedFrom(S.compiled);
  fill(requiredElement('page-audit'), h('div', { class: 'audit-doc' },
    h('h1', { text: 'Audit' }), h('p', { class: 'lead' }, 'Does the checked model say what the text says?'),
    z3CrossCheck(), readBack(), review(), roundTripReview(), teeth(), provenance(),
    h('section', { 'aria-labelledby': 'h-scope' }, h('h2', { id: 'h-scope', text: 'Out of scope' }),
      !ir.unsupportedClauses.length && !omitted.length
        ? h('p', { class: 'aside-note', id: 'scopeNone' }, 'Every sentence is part of the checked model.')
        : uncheckedList(ir, omitted, 'scopeList'))));
}

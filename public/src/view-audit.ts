// The Audit page: each sentence beside what a blind reader says the checked model states, and
// the record of how the model was made: review findings, stress tests, provenance, abstentions.
import { requiredElement, h, fill, plural } from './dom.ts';
import { renderClause, formatValue } from '../shared/ir.ts';
import { readable, auditSummary } from './words.ts';
import { activeIR, S, toggleBack, fetchBack, backSig, isBackStale } from './state.ts';

/** The values, state and open questions a sentence put into the model: read off the model, one line per kind. */
function modeled(clauseId: string) {
  const ir = activeIR();
  const params = ir.params.filter((p) => p.clauseId === clauseId);
  const vars = ir.vars.filter((v) => v.clauseId === clauseId);
  const asked = ir.assumptions.filter((a) => a.clauseId === clauseId);
  const lines: { kind: string; text: string }[] = [];
  if (params.length) lines.push({ kind: 'sets', text: `Sets: ${params.map((p) => `${p.name} = ${p.type === 'bool' ? (p.value ? 'on' : 'off') : formatValue(p.value, p.unit)}`).join(', ')}` });
  if (vars.length) lines.push({ kind: 'tracks', text: `Tracks: ${vars.map((v) => `${v.name} (starts ${typeof v.init === 'boolean' ? (v.init ? 'yes' : 'no') : v.init})`).join(', ')}` });
  for (const a of asked) lines.push({ kind: 'asks', text: `Open question (${a.defaultState === 'unknown' ? 'unset' : `answered ${a.defaultState}`}): ${a.question || a.label}` });
  return lines;
}

/** The formal rules a sentence became. */
function formalItems(clauseId: string) {
  const ir = activeIR();
  const items: { ref: string; formal: string }[] = [];
  for (const a of ir.actions) {
    if (a.clauseId !== clauseId) continue;
    items.push({ ref: `action:${a.id}`, formal: `when ${readable(a.guardExpr)}\n${a.effects.map((e) => `${e.var} := ${readable(e.expr)}`).join('\n') || '(no effect)'}` });
  }
  for (const v of ir.invariants) {
    if (v.clauseId !== clauseId) continue;
    items.push({ ref: `invariant:${v.id}`, formal: `${v.kind === 'state' ? 'always' : v.kind === 'step' ? 'every step' : 'at rest'}: ${readable(v.expr)}` });
  }
  return items;
}

function readBack() {
  const ir = activeIR();
  const b = S.back;
  const live = Boolean(S.live.live);
  const stale = isBackStale(b, backSig(ir));
  const ready = b.status === 'ready' && !stale;
  const read = new Map((ready ? b.items ?? [] : []).map((i) => [`${i.kind}:${i.id}`, i.english]));
  const run = () => (b.on ? fetchBack() : toggleBack());
  const control = !live ? h('p', { class: 'aside-note', id: 'backState', data: { state: 'unavailable' } }, 'Live read-back is unavailable in this mode. Each sentence is shown beside the rule that was checked.')
    : b.status === 'loading' ? h('p', { class: 'aside-note', id: 'backState', data: { state: 'loading' } }, 'Reading the checked rules back…')
      : b.status === 'error' ? h('p', { class: 'aside-note bad', id: 'backState', data: { state: 'error' } }, b.error, ' ', h('button', { class: 'lk', type: 'button', onclick: fetchBack }, 'Try again'))
        : ready ? h('p', { class: 'aside-note', id: 'backState', data: { state: 'ready' } }, `Read back by ${b.model ?? 'the model'}, which saw only the checked rules.`,
          b.missing.length ? ` ${plural(b.missing.length, 'rule')} came back without a reading.` : '', ' ', h('button', { class: 'lk', type: 'button', onclick: fetchBack }, 'Run again'))
          : h('p', { class: 'aside-note', id: 'backState', data: { state: 'idle' } },
            stale && b.items ? 'The rules changed since the last read-back. ' : 'A reader who sees only the checked rules, never your sentences, writes what they state. ',
            h('button', { class: 'btn', id: 'runBack', type: 'button', onclick: run }, 'Run read-back'));
  return h('section', { 'aria-labelledby': 'h-back' },
    h('h2', { id: 'h-back', text: 'Read-back' }),
    control,
    h('div', { class: 'table-wrap' }, h('table', { class: 'audit-t', id: 'auditTable' },
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'As written'), h('th', { scope: 'col' }, 'As checked'))),
      h('tbody', null, ir.sourceClauses.map((c) => {
        const items = formalItems(c.id);
        const out = ir.unsupportedClauses.find((u) => u.clauseId === c.id);
        const facts = modeled(c.id);
        return h('tr', { data: { clause: c.id } },
          h('td', { text: renderClause(ir, c.text) }),
          h('td', null,
            out ? h('p', { class: 'quiet', text: `Not checked: ${out.reason}` }) : null,
            facts.map((f) => h('p', { class: 'back-m', data: { modeled: f.kind }, text: f.text })),
            items.map((it) => h('div', { class: 'back-item' },
              read.has(it.ref) ? h('p', { class: 'back-e', text: read.get(it.ref) }) : null,
              h('pre', { class: 'formal' }, h('code', { text: it.formal })))),
            !items.length && !facts.length && !out ? h('p', { class: 'quiet', data: { modeled: 'none' } }, 'Context only: nothing in the checked model comes from this sentence.') : null));
      })))));
}

const UNRESOLVED_WORD: Record<string, string> = {
  missing_judgement: 'the reviewer gave no judgement',
  unverified_quote: 'the supporting quote is not in the text',
  conversion_rejected: 'the open question could not be added to the model',
  no_assumption_slot: 'the open question was left out for lack of room',
  audit_failed: 'the review call failed',
  not_reviewed: 'beyond the review limit',
  probe_inconclusive: 'the probe could not finish',
};

function review() {
  const audit = S.provenance?.faithfulnessAudit;
  if (!audit) return null;
  const sum = auditSummary(audit);
  const where = (c: { actionId: string | null; guard?: string | null; invariantId?: string }) => {
    const ir = activeIR();
    if (c.invariantId) return ir.invariants.find((v) => v.id === c.invariantId)?.name ?? c.invariantId;
    return ir.actions.find((a) => a.id === c.actionId)?.label ?? c.actionId ?? 'A rule';
  };
  return h('section', { 'aria-labelledby': 'h-review' },
    h('h2', { id: 'h-review', text: 'Translation review' }),
    h('p', { class: 'aside-note' }, `Review ${sum.status}.`, sum.unresolved ? ` ${plural(sum.unresolved, 'finding')} unresolved.` : ''),
    audit.converted?.length ? [
      h('h3', null, 'Turned into open questions'),
      h('ul', { class: 'facts' }, audit.converted.map((c) => h('li', null, h('p', { text: c.question }),
        c.droppedConjunct ? h('p', { class: 'quiet' }, `${where(c)} no longer assumes `, h('code', { text: readable(c.droppedConjunct) })) : null)))] : null,
    audit.statedDefaults?.length ? [
      h('h3', null, 'Kept, because the text says so'),
      h('ul', { class: 'facts' }, audit.statedDefaults.map((c) => h('li', null, h('p', { text: c.explanation }),
        c.guard ? h('p', { class: 'quiet' }, `${where(c)}: `, h('code', { text: readable(c.guard) })) : null)))] : null,
    audit.unresolved?.length ? [
      h('h3', null, 'Unresolved'),
      h('ul', { class: 'facts warn' }, audit.unresolved.map((c) => h('li', null,
        h('p', null, `${where(c)}: ${UNRESOLVED_WORD[c.reason] ?? c.reason}.`),
        c.guard ? h('p', { class: 'quiet' }, h('code', { text: readable(c.guard) })) : null)))] : null,
    audit.truncated ? h('p', { class: 'aside-note' }, 'The review ran out of budget before every rule was tried.') : null);
}

function teeth() {
  const t = S.provenance?.specTeeth;
  if (!t) return null;
  const name = (id: string) => activeIR().invariants.find((v) => v.id === id)?.name ?? id;
  const list = (label: string, ids: string[], cls = '') => (ids?.length ? [h('h3', null, label), h('ul', { class: ['facts', cls] }, ids.map((id) => h('li', { text: name(id) })))] : null);
  return h('section', { 'aria-labelledby': 'h-teeth' },
    h('h2', { id: 'h-teeth', text: 'Stress test' }),
    h('p', { class: 'aside-note' }, `Each guarantee was re-checked against deliberately broken rules, to see that it can fail at all. ${plural(t.checked, 'guarantee')} tested${t.truncated ? ', before the budget ran out' : ''}.`),
    list('Caught a broken rule', t.withTeeth),
    list('Did not react to any broken rule', t.survivedMutations, 'warn'),
    list('Could not be tested', t.inconclusive, 'warn'));
}

export function passLabel(kind: string): string {
  switch (kind) {
    case 'formalize': return 'First draft';
    case 'repair': return 'Repair pass';
    case 'roundtrip_repair': return 'Round-trip revision';
    case 'faithfulness': return 'Faithfulness check';
    default: return 'Skipped';
  }
}

function roundTripReview() {
  const rt = S.provenance?.roundTripCheck;
  if (!rt || (!rt.ran && !rt.error && !rt.unresolved?.length)) return null;
  const countWord = (n: number) => `${n} ${n === 1 ? 'discrepancy' : 'discrepancies'}`;
  const note = rt.error
    ? `Round-trip check did not finish (${rt.error}).`
    : rt.discrepanciesFound === 0
      ? 'Compared the blind read-back against the written rules: no discrepancies found.'
      : rt.repaired && !rt.unresolved?.length
        ? `Found ${countWord(rt.discrepanciesFound)} in the blind read-back and revised the rules to match.`
        : `Found ${countWord(rt.discrepanciesFound)} in the blind read-back; ${countWord(rt.unresolved?.length ?? 0)} unresolved.`;
  return h('section', { 'aria-labelledby': 'h-roundtrip', id: 'roundTripReview' },
    h('h2', { id: 'h-roundtrip', text: 'Round-trip check' }),
    h('p', { class: 'aside-note', text: note }),
    rt.unresolved?.length ? [
      h('h3', null, 'Unresolved discrepancies'),
      h('ul', { class: 'facts warn' }, rt.unresolved.map((d) => h('li', null,
        h('p', null, `${d.ref || 'Rule'}${d.clauseId ? ` (${d.clauseId})` : ''}: ${d.detail}`),
        h('p', { class: 'quiet', text: d.kind.replace(/_/g, ' ') }))))] : null);
}

function provenance() {
  const p = S.provenance;
  const m = S.compiled;
  const rows: [string, string][] = [];
  if (p?.kind === 'reference_fixture') rows.push(['Source', 'Reference fixture']);
  else if (p?.kind === 'live_generated') rows.push(['Source', 'Generated from plain English']);
  else if (m?.via === 'json') rows.push(['Source', 'Loaded as a model file']);
  else if (m) rows.push(['Source', 'Generated from plain English']);
  else rows.push(['Source', 'Not recorded']);
  const model = p?.model ?? m?.model;
  if (model) rows.push(['Model', model]);
  const passes = p?.passes ?? m?.passes;
  if (passes) rows.push(['Drafting passes', String(passes)]);
  if (p?.generatedAt) rows.push(['Generated', p.generatedAt.slice(0, 10)]);
  const log = m?.repairLog ?? [];
  const passDetail = (pass: typeof log[number]) => {
    const label = passLabel(pass.kind);
    if (label === 'Skipped') return pass.reason ? `: ${pass.reason}` : ': out of time';
    const diags = pass.diagnostics ?? [];
    if (pass.kind === 'faithfulness' && typeof pass.candidates === 'number') {
      const parts = [plural(pass.candidates, 'candidate')];
      if (pass.converted) parts.push(`${pass.converted} converted`);
      if (pass.unresolved) parts.push(`${pass.unresolved} unresolved`);
      return `: ${parts.join(', ')}`;
    }
    return pass.clean ? ': no problems' : `: ${plural(diags.length, 'problem')}, ${pass.blocking ?? 0} blocking`;
  };
  return h('section', { 'aria-labelledby': 'h-prov' },
    h('h2', { id: 'h-prov', text: 'Provenance' }),
    h('dl', { class: 'meta', id: 'provenance', data: { kind: p?.kind ?? m?.via ?? 'unknown' } }, rows.map(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])),
    log.length ? h('details', { class: 'alts' },
      h('summary', null, 'Drafting log'),
      h('ol', { class: 'facts' }, log.map((pass) => h('li', null,
        h('p', null, passLabel(pass.kind), passDetail(pass)),
        pass.diagnostics?.length ? h('ul', null, pass.diagnostics.slice(0, 6).map((d) => h('li', { class: 'quiet' }, h('code', { text: d.code }), ` ${d.message}`))) : null)))) : null);
}

function outOfScope() {
  const ir = activeIR();
  const omitted = Array.isArray(S.compiled?.omitted) ? S.compiled.omitted.filter((t): t is string => typeof t === 'string') : [];
  return h('section', { 'aria-labelledby': 'h-scope' },
    h('h2', { id: 'h-scope', text: 'Out of scope' }),
    !ir.unsupportedClauses.length && !omitted.length
      ? h('p', { class: 'aside-note', id: 'scopeNone' }, 'Every sentence is part of the checked model.')
      : h('ul', { class: 'unchecked', id: 'scopeList' },
        ir.unsupportedClauses.map((u) => h('li', null, h('span', { class: 'gut', 'aria-hidden': 'true' }, '—'), h('div', null, h('p', { class: 'txt', text: u.text }), h('p', { class: 'why', text: u.reason })))),
        omitted.map((text) => h('li', null, h('span', { class: 'gut', 'aria-hidden': 'true' }, '—'), h('div', null, h('p', { class: 'txt', text }), h('p', { class: 'why' }, 'Left out of the checked model, so nothing is known about it.'))))));
}

export function renderAudit() {
  fill(requiredElement('page-audit'), h('div', { class: 'audit-doc' },
    h('h1', { text: 'Audit' }),
    h('p', { class: 'lead' }, 'Does the checked model say what the text says?'),
    readBack(), review(), roundTripReview(), teeth(), provenance(), outOfScope()));
}

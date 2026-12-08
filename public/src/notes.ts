// Revision notes shown beside the clauses a reader has clarified or amended (pure; no DOM, no state).
import type { IR } from '../shared/types.ts';
import { describeEdit, type applyEdits } from '../shared/solver.ts';
import { formatValue } from '../shared/ir.ts';

export interface RevisionNote { kind: 'amended' | 'clarified'; clauseId: string; text: string; param?: string; assumptionId?: string; from?: string; to?: string; formal?: boolean }
type Edit = Parameters<typeof applyEdits>[1][number];

/** The notes after applying a repair: each edit replaces the earlier note about the same assumption or value. */
export function notesAfterFix(ir: IR, notes: RevisionNote[], edits: Edit[]): RevisionNote[] {
  let out = notes;
  for (const e of edits) {
    const c = describeEdit(ir, e);
    if (!c) continue;
    if (e.kind === 'assumption') {
      out = [...out.filter((n) => n.assumptionId !== e.id), { kind: 'clarified', clauseId: c.clauseId, assumptionId: e.id, text: c.english.replace(/^Clarify:\s*/, '') }];
    } else if (e.kind === 'param') {
      const p = ir.params.find((x) => x.name === e.name);
      if (!p) continue;
      out = [...out.filter((n) => n.param !== e.name), { kind: 'amended', clauseId: c.clauseId, param: e.name, text: p.label, from: formatValue(p.value, p.unit), to: formatValue(e.value, p.unit) }];
    } else out = [...out, { kind: 'amended', clauseId: c.clauseId, text: c.english, from: c.from, to: c.to, formal: true }];
  }
  return out;
}

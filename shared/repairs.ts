import type { IR, Edit, CheckedModel, ParamDef, VerifyOptions } from './types.ts';
import { applyConfig, cloneIR, formatValue, validateIR } from './ir.ts';
import { type Assignment, isProvenSound, now, verify } from './solver-core.ts';
import { findVacuousProbes } from './solver-diagnostics.ts';
import { parse } from './expr.ts';

export function applyEdits(ir: IR, edits: Edit[]) {
  const out = cloneIR(ir);
  for (const e of edits) {
    if (e.kind === 'param') {
      const p = out.params.find((x) => x.name === e.name);
      if (p) p.value = e.value;
    } else if (e.kind === 'assumption') {
      const a = out.assumptions.find((x) => x.id === e.id);
      if (a) a.defaultState = e.value;
    } else {
      const a = out.actions.find((x) => x.id === e.actionId);
      if (!a) continue;
      if (e.kind === 'guard') a.guardExpr = e.guardExpr;
      else {
        const eff = a.effects.find((x) => x.var === e.var);
        if (eff) eff.expr = e.expr;
        else a.effects.push({ var: e.var, expr: e.expr });
      }
    }
  }
  return out;
}

export function describeEdit(ir: IR, e: Edit) {
  if (e.kind === 'param') {
    const p = ir.params.find((x) => x.name === e.name);
    if (!p) return null;
    const english = p.type === 'bool' ? `${e.value ? 'Turn on' : 'Turn off'}: ${p.label}.`
      : `Change “${p.label}” from ${formatValue(p.value, p.unit)} to ${formatValue(e.value, p.unit)}.`;
    return { english, path: `params.${p.name}.value`, from: String(p.value), to: String(e.value), clauseId: p.clauseId };
  }
  if (e.kind === 'assumption') {
    const a = ir.assumptions.find((x) => x.id === e.id);
    if (!a) return null;
    return { english: `Clarify: ${e.value === 'yes' ? a.yesLabel : a.noLabel}`, path: `assumptions.${a.id}`, from: a.defaultState, to: e.value, clauseId: a.clauseId };
  }
  const a = ir.actions.find((x) => x.id === e.actionId);
  if (!a) return null;
  if (e.kind === 'guard') {
    return { english: e.english || `Tighten when “${a.label}” is allowed.`, path: `actions.${a.id}.guardExpr`, from: a.guardExpr, to: e.guardExpr, clauseId: a.clauseId };
  }
  const eff = a.effects.find((x) => x.var === e.var);
  return { english: e.english || `Change what “${a.label}” does to ${e.var}.`, path: `actions.${a.id}.effects.${e.var}`, from: eff ? eff.expr : '(unchanged)', to: e.expr, clauseId: a.clauseId };
}

function vacuousInvariants(ir: IR, res: CheckedModel) {
  const terminalsSeen = res.branches.some((b) => b.terminals > 0);
  return new Set(ir.invariants.filter((inv, i) =>
    (inv.kind === 'terminal' && !terminalsSeen) || (inv.kind === 'step' && res.transitions === 0)
    || (res.invariants[i]?.status === 'proven' && findVacuousProbes(inv, parse(inv.expr), res).length > 0),
  ).map((inv) => inv.id));
}

const editTarget = (e: Edit) => (e.kind === 'param' ? `p:${e.name}` : e.kind === 'assumption' ? `a:${e.id}` : e.kind === 'guard' ? `g:${e.actionId}` : `e:${e.actionId}.${e.var}`);
const editKey = (e: Edit) => `${editTarget(e)}=${e.kind === 'param' || e.kind === 'assumption' ? e.value : e.kind === 'guard' ? e.guardExpr : e.expr}`;
export const bundleKey = (edits: Edit[]) => edits.map(editKey).sort().join(' & ');

function paramCandidates(p: ParamDef) {
  if (p.type === 'bool') return [!p.value];
  const step = p.step || 1, values: number[] = [];
  for (let k = 1; k <= 12; k++) {
    for (const v of [p.value - k * step, p.value + k * step]) if (v >= p.min && v <= p.max) values.push(v);
  }
  for (const v of [p.min, p.max]) if (v !== p.value && !values.includes(v)) values.push(v);
  return values.slice(0, 14);
}

const sameAssign = (a: Assignment, b: Assignment) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

export function findNewDeadActions(ir: IR, baseline: CheckedModel, candidate: CheckedModel): string[] {
  const baseDead = new Set(baseline.actionStats.filter((a) => a.enabled === 0).map((a) => a.id));
  const unmatched = candidate.branches.some((cb) => !baseline.branches.some((bb) => sameAssign(bb.assign, cb.assign)));
  return ir.actions.flatMap((act, ai) => {
    const died = candidate.branches.some((cb) => (cb.enabled[ai] ?? 0) === 0 && baseline.branches.some((bb) => sameAssign(bb.assign, cb.assign) && (bb.enabled[ai] ?? 0) > 0));
    return died || (unmatched && (candidate.actionStats[ai]?.enabled ?? 0) === 0 && !baseDead.has(act.id)) ? [act.id] : [];
  });
}

export function createRepairSoundnessCheck(base: IR, baseline: CheckedModel) {
  const baseVacuous = vacuousInvariants(base, baseline);
  const baseDeadAssigns = baseline.branches.filter((b) => b.states <= 1 && b.transitions === 0).map((b) => b.assign);
  const wasDead = (assign: Assignment) => baseDeadAssigns.some((a) => Object.keys(assign).every((k) => a[k] === assign[k]));
  return (candidate: IR, res: CheckedModel) => {
    if (!isProvenSound(res)) return { ok: false as const, newDeadActions: [] as string[] };
    const liveOk = res.branches.some((b) => b.states > 1 || b.transitions > 0)
      && !res.branches.some((b) => b.states <= 1 && b.transitions === 0 && !wasDead(b.assign));
    if (!liveOk || [...vacuousInvariants(candidate, res)].some((id) => !baseVacuous.has(id))) {
      return { ok: false as const, newDeadActions: [] as string[] };
    }
    return { ok: true as const, newDeadActions: findNewDeadActions(base, baseline, res) };
  };
}

interface RepairBundle { edits: Edit[]; source?: string; label?: string; english?: string; allowDeadActions?: boolean }
interface RepairSearch { maxTried?: number; maxMs?: number; maxSize?: number; search?: boolean; atoms?: Edit[]; bundles?: RepairBundle[]; allowDeadActions?: boolean }
interface VerifiedRepair { edits: Edit[]; source: string; label: string | null; english: string | null; newDeadActions: string[]; result: CheckedModel }
const badnessScore = (c: CheckedModel['counts']) => c.broken * 2 + c.error * 2 + c.ambiguous + c.incomplete + (c.bounded ?? 0);

export function proposeFix(ir: IR, opts: VerifyOptions = {}, extra: RepairSearch = {}) {
  const t0 = now(), base = applyConfig(ir, opts);
  const maxTried = extra.maxTried ?? 700, maxMs = extra.maxMs ?? 6000, maxSize = extra.maxSize ?? 3;
  const budget: VerifyOptions = {
    ...(opts.maxStates !== undefined ? { maxStates: opts.maxStates } : {}),
    ...(opts.maxTotalStates !== undefined ? { maxTotalStates: opts.maxTotalStates } : {}),
  };
  const baseline = verify(base, { ...budget, track: true });
  if (!baseline.ok) return { found: false as const, reason: 'invalid_ir', tried: 0, ms: 0, alternatives: [] };
  if (isProvenSound(baseline)) return { found: false as const, reason: 'already_proven', tried: 0, ms: 0, alternatives: [] };
  const checkSound = createRepairSoundnessCheck(base, baseline);
  const baseScore = badnessScore(baseline.counts);

  const hints = new Map<string, RepairBundle>();
  for (const b of [...(extra.bundles ?? []), ...(ir.suggestedFixes ?? [])]) {
    if (!Array.isArray(b?.edits) || !b.edits.length) continue;
    const k = bundleKey(b.edits);
    if (!hints.has(k)) hints.set(k, b);
  }

  let tried = 0, exhausted = false;
  const successes: VerifiedRepair[] = [], seenBundles = new Set<string>();
  const outOfBudget = () => tried >= maxTried || now() - t0 > maxMs;

  const attempt = (edits: Edit[], source: string) => {
    const key = bundleKey(edits);
    if (seenBundles.has(key)) return null;
    seenBundles.add(key);
    const candidate = applyEdits(base, edits);
    if (!validateIR(candidate).ok) return null;
    tried++;
    const res = verify(candidate, { ...budget, skipValidation: true, track: true });
    const sound = checkSound(candidate, res);
    if (sound.ok) {
      const hint = hints.get(key);
      const allowDead = extra.allowDeadActions === true
        || (extra.allowDeadActions !== false && hint?.allowDeadActions === true && !edits.some((e) => e.kind === 'guard' || e.kind === 'effect'));
      if (!sound.newDeadActions.length || allowDead) {
        successes.push({ edits, source: hint?.source ?? (hint ? 'suggested' : source), label: hint?.label ?? null, english: hint?.english ?? null, newDeadActions: sound.newDeadActions, result: res });
      }
    }
    return badnessScore(res.counts);
  };

  for (const b of hints.values()) {
    if (outOfBudget()) break;
    attempt(b.edits, b.source ?? 'suggested');
  }

  const atoms: Edit[] = [
    ...base.assumptions.flatMap((a) => (a.lean !== false ? (['yes', 'no'] as const) : (['no', 'yes'] as const))
      .filter((v) => v !== a.defaultState).map((value) => ({ kind: 'assumption' as const, id: a.id, value }))),
    ...base.params.flatMap((p) => paramCandidates(p).map((value) => ({ kind: 'param' as const, name: p.name, value }))),
    ...(extra.atoms ?? []),
  ];
  const atomScore = new Map<string, number>();
  const combos = (size: number, pool: Edit[]) => {
    const pick: Edit[] = [];
    const go = (start: number) => {
      if (exhausted) return;
      if (pick.length === size) {
        if (outOfBudget()) exhausted = true;
        else attempt(pick.slice(), 'search');
        return;
      }
      for (let i = start; i < pool.length && !exhausted; i++) {
        if (pick.some((p) => editTarget(p) === editTarget(pool[i]))) continue;
        pick.push(pool[i]);
        go(i + 1);
        pick.pop();
      }
    };
    go(0);
  };
  const minClean = () => Math.min(Infinity, ...successes.filter((s) => !s.newDeadActions.length).map((s) => s.edits.length));

  if (extra.search !== false) {
    for (const a of atoms) {
      if (outOfBudget()) {
        exhausted = true;
        break;
      }
      const score = attempt([a], 'search');
      if (score !== null) atomScore.set(editKey(a), score);
    }
    for (let size = 2; size <= maxSize && minClean() > size && !exhausted; size++) {
      const pool = atoms.filter((a) => (atomScore.get(editKey(a)) ?? Infinity) <= baseScore).sort((x, y) => atomScore.get(editKey(x))! - atomScore.get(editKey(y))!);
      combos(size, size === 2 ? pool : pool.slice(0, 18));
    }
  }

  const clean = successes.filter((s) => !s.newDeadActions.length);
  const accepted = !extra.allowDeadActions && clean.length ? clean : successes;
  const rank = (f: VerifiedRepair) => [
    f.newDeadActions.length, f.edits.length, f.label ? 0 : 1,
    -f.edits.reduce((s, e) => {
      if (e.kind !== 'assumption') return s;
      const a = base.assumptions.find((x) => x.id === e.id);
      return s + (a && (e.value === 'yes') === (a.lean !== false) ? 1 : 0);
    }, 0),
    f.edits.reduce((s, e) => {
      if (e.kind !== 'param') return s;
      const p = base.params.find((x) => x.name === e.name);
      return s + (p?.type === 'int' ? Math.abs(Number(e.value) - p.value) / (p.step || 1) : 0);
    }, 0),
  ];
  accepted.sort((a, b) => rank(a).reduce((d, x, i) => d || x - rank(b)[i], 0));

  const decorate = (f: VerifiedRepair) => ({
    edits: f.edits, source: f.source, label: f.label, english: f.english,
    changes: f.edits.map((e) => describeEdit(base, e)).filter((c) => c !== null),
    newDeadActions: f.newDeadActions, result: f.result,
  });
  const ms = Math.round(now() - t0);
  if (!accepted.length) return { found: false as const, reason: exhausted ? 'budget' : 'no_fix_in_search_space', tried, ms, exhausted, alternatives: [], baseline };
  return { found: true as const, fix: decorate(accepted[0]), alternatives: accepted.slice(1, 6).map(decorate), tried, ms, exhausted, baseline };
}

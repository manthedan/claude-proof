import type { IR, Edit, CheckedModel, ParamDef, VerifyOptions } from './types.ts';
import { cloneIR, formatValue, resolveConfig, validateIR } from './ir.ts';
import { vacuityProbes, type Assignment, now, verify } from './solver-core.ts';
import { parse } from './expr.ts';

// ---------------------------------------------------------------------------
// Edits and fix search
// ---------------------------------------------------------------------------

/** Apply a list of edits to a copy of the IR. Unknown targets are ignored. */
export function applyEdits(ir: IR, edits: Edit[]) {
  const out = cloneIR(ir);
  for (const e of edits) {
    if (e.kind === 'param') {
      const p = out.params.find((x) => x.name === e.name);
      if (p) p.value = e.value;
    } else if (e.kind === 'assumption') {
      const a = out.assumptions.find((x) => x.id === e.id);
      if (a) a.defaultState = e.value;
    } else if (e.kind === 'guard') {
      const a = out.actions.find((x) => x.id === e.actionId);
      if (a) a.guardExpr = e.guardExpr;
    } else if (e.kind === 'effect') {
      const a = out.actions.find((x) => x.id === e.actionId);
      if (!a) continue;
      const eff = a.effects.find((x) => x.var === e.var);
      if (eff) eff.expr = e.expr; else a.effects.push({ var: e.var, expr: e.expr });
    }
  }
  return out;
}

/** English + IR-level description of a single edit against the given IR. */
export function describeEdit(ir: IR, e: Edit) {
  if (e.kind === 'param') {
    const p = ir.params.find((x) => x.name === e.name);
    if (!p) return null;
    const english = p.type === 'bool'
      ? `${e.value ? 'Turn on' : 'Turn off'}: ${p.label}.`
      : `Change “${p.label}” from ${formatValue(p.value, p.unit)} to ${formatValue(e.value, p.unit)}.`;
    return { english, path: `params.${p.name}.value`, from: String(p.value), to: String(e.value), clauseId: p.clauseId };
  }
  if (e.kind === 'assumption') {
    const a = ir.assumptions.find((x) => x.id === e.id);
    if (!a) return null;
    return {
      english: `Clarify: ${e.value === 'yes' ? a.yesLabel : a.noLabel}`,
      path: `assumptions.${a.id}`, from: a.defaultState, to: e.value, clauseId: a.clauseId,
    };
  }
  if (e.kind === 'guard') {
    const a = ir.actions.find((x) => x.id === e.actionId);
    if (!a) return null;
    return {
      english: e.english || `Tighten when “${a.label}” is allowed.`,
      path: `actions.${a.id}.guardExpr`, from: a.guardExpr, to: e.guardExpr, clauseId: a.clauseId,
    };
  }
  if (e.kind === 'effect') {
    const a = ir.actions.find((x) => x.id === e.actionId);
    if (!a) return null;
    const eff = a.effects.find((x) => x.var === e.var);
    return {
      english: e.english || `Change what “${a.label}” does to ${e.var}.`,
      path: `actions.${a.id}.effects.${e.var}`, from: eff ? eff.expr : '(unchanged)', to: e.expr, clauseId: a.clauseId,
    };
  }
  return null;
}

/** Return the set of invariant ids that hold vacuously in a tracked verify() result. */
function vacuousInvariants(ir: IR, res: CheckedModel) {
  const vac = new Set<string>();
  const terminalsSeen = res.branches.some((b) => b.terminals > 0);
  ir.invariants.forEach((inv, i) => {
    if (inv.kind === 'terminal' && !terminalsSeen) { vac.add(inv.id); return; }
    if (inv.kind === 'step' && res.transitions === 0) { vac.add(inv.id); return; }
    if (res.invariants[i]?.status !== 'proven') return;
    const probes = vacuityProbes(parse(inv.expr));
    probes.forEach((p, pi) => {
      let t = 0;
      let f = 0;
      for (const b of res.branches) {
        const h = b.probeStats?.get(inv.id)?.hits[pi];
        if (h) { t += h.t; f += h.f; }
      }
      if ((p.mode === 'disjunct' && t > 0 && f === 0) || (p.mode === 'antecedent' && t === 0 && f > 0)) vac.add(inv.id);
    });
  });
  return vac;
}

function editKey(e: Edit) {
  if (e.kind === 'param') return `p:${e.name}=${e.value}`;
  if (e.kind === 'assumption') return `a:${e.id}=${e.value}`;
  if (e.kind === 'guard') return `g:${e.actionId}=${e.guardExpr}`;
  return `e:${e.actionId}.${e.var}=${e.expr}`;
}
const editTarget = (e: Edit) => (e.kind === 'param' ? `p:${e.name}` : e.kind === 'assumption' ? `a:${e.id}` : e.kind === 'guard' ? `g:${e.actionId}` : `e:${e.actionId}.${e.var}`);
export const bundleKey = (edits: Edit[]) => edits.map(editKey).sort().join(' & ');

function paramCandidates(p: ParamDef) {
  if (p.type === 'bool') return [!p.value];
  const step = p.step || 1;
  const values = [];
  for (let k = 1; k <= 12; k++) {
    for (const v of [p.value - k * step, p.value + k * step]) {
      if (v >= p.min && v <= p.max) values.push(v);
    }
  }
  for (const v of [p.min, p.max]) if (v !== p.value && !values.includes(v)) values.push(v);
  return values.slice(0, 14);
}

/**
 * Action IDs that were enabled in baseline (overall, or in a matching assumption reading)
 * and became completely disabled in `candidate` (overall, or in that same reading).
 */
export function findNewDeadActions(ir: IR, baseline: CheckedModel, candidate: CheckedModel): string[] {
  const baseDead = new Set(baseline.actionStats.filter((a) => a.enabled === 0).map((a) => a.id));
  const sameAssign = (a: Assignment, b: Assignment) => {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => a[k] === b[k]);
  };
  const unmatchedCandidateBranch = candidate.branches.some(
    (cb) => !baseline.branches.some((bb) => sameAssign(bb.assign, cb.assign)),
  );
  const dead: string[] = [];
  for (let ai = 0; ai < ir.actions.length; ai++) {
    const id = ir.actions[ai].id;
    const diedInReading = candidate.branches.some((cb) => {
      if ((cb.enabled[ai] ?? 0) > 0) return false;
      const match = baseline.branches.find((bb) => sameAssign(bb.assign, cb.assign));
      return Boolean(match && (match.enabled[ai] ?? 0) > 0);
    });
    if (diedInReading) {
      dead.push(id);
      continue;
    }
    const aggEnabled = candidate.actionStats[ai]?.enabled ?? 0;
    if (unmatchedCandidateBranch && aggEnabled === 0 && !baseDead.has(id)) {
      dead.push(id);
    }
  }
  return dead;
}

/**
 * Search for the smallest set of edits that makes every invariant proven.
 * Every candidate is checked with the real solver; nothing is returned on
 * trust. `extra.bundles` may carry named multi-edit proposals (preset hints or
 * model-proposed guard edits), which are verified exactly the same way.
 *
 * Returns { found, fix, alternatives, tried, ms, exhausted }.
 */
interface RepairBundle { edits: Edit[]; source?: string; label?: string; english?: string; allowDeadActions?: boolean }
interface RepairSearch { maxTried?: number; maxMs?: number; maxSize?: number; search?: boolean; atoms?: Edit[]; bundles?: RepairBundle[]; allowDeadActions?: boolean }
interface VerifiedRepair { edits: Edit[]; source: string; label: string | null; english: string | null; newDeadActions: string[]; result: CheckedModel }

export function proposeFix(ir: IR, opts: VerifyOptions = {}, extra: RepairSearch = {}) {
  const t0 = now();
  const base = applyEdits(ir, []);
  const cfg = resolveConfig(ir, opts);
  for (const p of base.params) p.value = cfg.params[p.name];
  for (const a of base.assumptions) a.defaultState = cfg.assume[a.id];
  base.depth = cfg.depth;

  const maxTried = extra.maxTried ?? 700;
  const maxMs = extra.maxMs ?? 6000;
  const maxSize = extra.maxSize ?? 3;
  const budget: VerifyOptions = {
    ...(opts.maxStates !== undefined ? { maxStates: opts.maxStates } : {}),
    ...(opts.maxTotalStates !== undefined ? { maxTotalStates: opts.maxTotalStates } : {}),
  };
  const baseline = verify(base, { ...budget, track: true });
  if (!baseline.ok) return { found: false as const, reason: 'invalid_ir', tried: 0, ms: 0, alternatives: [] };
  if (baseline.verdict === 'proven' && baseline.exhaustive && baseline.complete && !baseline.hasEvalErrors) {
    return { found: false as const, reason: 'already_proven', tried: 0, ms: 0, alternatives: [] };
  }
  const baseVacuous = vacuousInvariants(base, baseline);
  const baseDeadAssigns = baseline.branches.filter((b) => b.states <= 1 && b.transitions === 0).map((b) => b.assign);
  const wasDeadBranch = (assign: Assignment) => baseDeadAssigns.some((a) => Object.keys(assign).every((k) => a[k] === assign[k]));
  const baseScore = baseline.counts.broken * 2 + baseline.counts.error * 2 + baseline.counts.ambiguous + baseline.counts.incomplete + (baseline.counts.bounded ?? 0);

  const hints = new Map<string, RepairBundle>();
  for (const b of [...(extra.bundles ?? []), ...(ir.suggestedFixes ?? [])]) {
    if (Array.isArray(b?.edits) && b.edits.length) {
      const k = bundleKey(b.edits);
      if (!hints.has(k)) hints.set(k, b);
    }
  }

  let tried = 0;
  let exhausted = false;
  const successes: VerifiedRepair[] = [];
  const seenBundles = new Set<string>();
  const outOfBudget = () => tried >= maxTried || now() - t0 > maxMs;

  const attempt = (edits: Edit[], source: string) => {
    const key = bundleKey(edits);
    if (seenBundles.has(key)) return null;
    seenBundles.add(key);
    const candidate = applyEdits(base, edits);
    if (!validateIR(candidate).ok) return null;
    tried++;
    const res = verify(candidate, { ...budget, skipValidation: true, track: true });
    const score = res.counts.broken * 2 + res.counts.error * 2 + res.counts.ambiguous + res.counts.incomplete + (res.counts.bounded ?? 0);
    const hasLiveBranch = res.branches.some((b) => b.states > 1 || b.transitions > 0);
    const killedBranch = res.branches.some((b) => b.states <= 1 && b.transitions === 0 && !wasDeadBranch(b.assign));
    if (res.verdict === 'proven' && res.exhaustive && res.complete && !res.hasEvalErrors && hasLiveBranch && !killedBranch) {
      const candVacuous = vacuousInvariants(candidate, res);
      const addedVacuous = [...candVacuous].some((id) => !baseVacuous.has(id));
      if (!addedVacuous) {
        const dead = findNewDeadActions(base, baseline, res);
        const rewritesRules = edits.some((e) => e.kind === 'guard' || e.kind === 'effect');
        const hint = hints.get(key);
        // Reject newly dead actions (aggregate or per-reading) by default across all edit
        // kinds, unless explicitly permitted via extra.allowDeadActions === true or an
        // explicitly opted-in non-rule-rewriting bundle when allowDeadActions is not false.
        const allowDead = extra.allowDeadActions === true
          || (extra.allowDeadActions !== false && hint?.allowDeadActions === true && !rewritesRules);
        if (dead.length > 0 && !allowDead) {
          return score;
        }
        successes.push({
          edits, source: hint ? hint.source ?? 'suggested' : source, label: hint?.label ?? null, english: hint?.english ?? null,
          newDeadActions: dead, result: res,
        });
      }
    }
    return score;
  };

  // 1. Named bundles first (cheap, usually the intended repair).
  for (const b of hints.values()) {
    if (outOfBudget()) break;
    attempt(b.edits, b.source ?? 'suggested');
  }

  // 2. Minimal search over parameter / assumption edits.
  const atoms: Edit[] = [];
  for (const a of base.assumptions) {
    const prefer: ('yes' | 'no')[] = a.lean !== false ? ['yes', 'no'] : ['no', 'yes'];
    for (const value of prefer) if (value !== a.defaultState) atoms.push({ kind: 'assumption', id: a.id, value });
  }
  for (const p of base.params) for (const value of paramCandidates(p)) atoms.push({ kind: 'param', name: p.name, value });
  for (const e of extra.atoms ?? []) atoms.push(e);

  const atomScore = new Map<string, number>();
  let foundSize = successes.length ? Math.min(...successes.map((s) => s.edits.length)) : Infinity;

  const singles = () => {
    for (const a of atoms) {
      if (outOfBudget()) { exhausted = true; return; }
      const score = attempt([a], 'search');
      if (score !== null) atomScore.set(editKey(a), score);
    }
  };
  const combos = (size: number, pool: Edit[]) => {
    const pick: Edit[] = [];
    const go = (start: number) => {
      if (exhausted) return;
      if (pick.length === size) {
        if (outOfBudget()) { exhausted = true; return; }
        attempt(pick.slice(), 'search');
        return;
      }
      for (let i = start; i < pool.length; i++) {
        if (pick.some((p) => editTarget(p) === editTarget(pool[i]))) continue;
        pick.push(pool[i]);
        go(i + 1);
        pick.pop();
        if (exhausted) return;
      }
    };
    go(0);
  };

  const minFound = () => {
    const clean = successes.filter((s) => s.newDeadActions.length === 0);
    return clean.length ? Math.min(...clean.map((s) => s.edits.length)) : Infinity;
  };
  // extra.search === false verifies the named bundles only (used to vet edits
  // proposed by a language model without mixing in locally found repairs).
  const searching = extra.search !== false;
  if (searching) singles();
  foundSize = minFound();
  for (let size = 2; searching && size <= maxSize && foundSize > size && !exhausted; size++) {
    // Larger combinations only combine atoms that did not make things worse on their own.
    const pool = atoms
      .filter((a) => (atomScore.get(editKey(a)) ?? Infinity) <= baseScore)
      .sort((x, y) => atomScore.get(editKey(x))! - atomScore.get(editKey(y))!);
    combos(size, size === 2 ? pool : pool.slice(0, 18));
    foundSize = minFound();
  }

  const cleanSuccesses = successes.filter((s) => s.newDeadActions.length === 0);
  const accepted = !extra.allowDeadActions && cleanSuccesses.length ? cleanSuccesses : successes;

  const paramDistance = (edits: Edit[]) => edits.reduce((s: number, e) => {
    if (e.kind !== 'param') return s;
    const p = base.params.find((x) => x.name === e.name);
    return s + (p && p.type === 'int' ? Math.abs(Number(e.value) - p.value) / (p.step || 1) : 0);
  }, 0);
  const leanMatches = (edits: Edit[]) => edits.reduce((s, e) => {
    if (e.kind !== 'assumption') return s;
    const a = base.assumptions.find((x) => x.id === e.id);
    return s + (a && (e.value === 'yes') === (a.lean !== false) ? 1 : 0);
  }, 0);
  // A repair that switches off fewer behaviours beats one that needs fewer edits.
  const rank = (f: VerifiedRepair) => [
    f.newDeadActions.length,
    f.edits.length,
    f.label ? 0 : 1,
    -leanMatches(f.edits),
    paramDistance(f.edits),
  ];
  accepted.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return 0;
  });

  const decorate = (f: VerifiedRepair) => ({
    edits: f.edits,
    source: f.source,
    label: f.label,
    english: f.english,
    changes: f.edits.map((e) => describeEdit(base, e)).filter(change => change !== null),
    newDeadActions: f.newDeadActions,
    result: f.result,
  });
  const ms = Math.round(now() - t0);
  if (!accepted.length) return { found: false as const, reason: exhausted ? 'budget' : 'no_fix_in_search_space', tried, ms, exhausted, alternatives: [], baseline };
  return { found: true as const, fix: decorate(accepted[0]), alternatives: accepted.slice(1, 6).map(decorate), tried, ms, exhausted, baseline };
}

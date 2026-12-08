import { reduceRational } from './expr.ts';
import type { GateOptions, GateResult, IR } from './types.ts';
import { validateIR, renderClause, normalizeIR, clauseParts, referencedIdentifiers, LIMITS } from './ir.ts';
import { checkVacuity } from './solver.ts';

type NormalizedIR = ReturnType<typeof normalizeIR>;
interface SourceWord { w: string; piece: number; optional: boolean; start: number; end: number }
interface ParamSlot { name: string; value: unknown; bool: boolean; units: Set<string> }
type TemplateItem = string | ParamSlot;
interface ParamBinding { name: string; expectedValue: number; raw: string; parsedText: string; matches: boolean }
export interface ParamValueMismatch { clauseId: string; paramName: string; expectedValue: number; sourceLiteral: string; parsedSource: string; piece: number }

const words = (s: string) => String(s ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9$%]+/g, ' ').trim().split(' ').filter(Boolean);
const ARTICLES = new Set(['a', 'an', 'the']);
const content = (s: string) => words(s).filter((w) => !ARTICLES.has(w));
const isNumToken = (w: string) => /\d/.test(w);
const NUMBER_WORD_VALUES: Readonly<Record<string, bigint>> = Object.freeze({
  zero: 0n, one: 1n, two: 2n, three: 3n, four: 4n, five: 5n, six: 6n, seven: 7n, eight: 8n, nine: 9n,
  ten: 10n, eleven: 11n, twelve: 12n, thirteen: 13n, fourteen: 14n, fifteen: 15n, sixteen: 16n, seventeen: 17n, eighteen: 18n, nineteen: 19n,
  twenty: 20n, thirty: 30n, forty: 40n, fifty: 50n, sixty: 60n, seventy: 70n, eighty: 80n, ninety: 90n,
  hundred: 100n, thousand: 1000n, million: 1000000n,
});
const NUMBER_WORDS = new Set(Object.keys(NUMBER_WORD_VALUES));
const SWITCH_WORDS = new Set(['yes', 'no', 'true', 'false', 'on', 'off', 'enabled', 'disabled']);
const SENTENCE_SPLIT_RE = /(?<=[.!?;])\s+(?=[A-Z0-9"'(])/;
const LABEL_RE = /^[A-Za-z][\w .#-]{0,23}:\s+(?=\S)/;
const ACTION_PRECONDITION_FRAME_RE = /^\s*(?:to\s+\w+|before\s+\w+|when\s+\w+|if\s+\w+|only\s+(?:when|if|after))\b/i;
const STRONG_NORMATIVE_RE = new RegExp(
  String.raw`\b(?:(?:must|shall)\s+(?:never|always)|(?:(?:can|may)\s*not|cannot)\s+(?:exceed|go\s+below|fall\s+below|drop\s+below|go\s+negative)`
  + String.raw`|never\s+(?:exceeds?|go(?:es)?\s+(?:below|negative))|is\s+ever\s+negative|capped\s+at`
  + String.raw`|(?:is|are|be)\s+(?:allowed|permitted)\s+at\s+most|at\s+most\s+(?:[a-z0-9$%,.'’-]+\s+){1,5}(?:is|are|may\s+be|can\s+be)\s+(?:allowed|permitted))\b`
  + String.raw`|(?:^|[.;:!?\n]\s+)at\s+most\b|(?:^|[.;:!?,]\s+)no\s+(?:[a-z0-9'’-]+\s+){1,6}(?:may|can|must|shall)\b`,
  'i',
);
const NORMATIVE_CLAUSE_RE = new RegExp(
  String.raw`\b(?:(?:must|shall)\s+(?:not|(?:stay|remain)\s+(?:below|under|above|within|non-?negative|at\s+(?:most|least|or\s+(?:below|above)))`
  + String.raw`|be\s+(?:at\s+(?:most|least)|below|under|above|within|non-?negative|no\s+(?:more|less|greater)\s+than)))\b`,
  'i',
);
const ADVISORY_VACUITY_CODES = new Set(['domain_trapped_invariant', 'guard_echo_invariant', 'non_hinging_assumption']);
const MAX_VALUE_TOKENS = 10;

function sourcePieces(text: string) {
  const lines = String(text ?? '').split(/\r?\n/), first = lines.findIndex((l) => l.trim());
  const isHeading = (i: number) => {
    const t = lines[i].trim();
    if (/^#{1,6}\s/.test(t) || t.endsWith(':')) return true;
    if (/^(?:[-*•]|\(?\d+[.)])\s/.test(t) || /[.!?;]["')\]]?$/.test(t)) return false;
    return i === first && words(t).length <= 12 && lines[i + 1] !== undefined && !lines[i + 1].trim();
  };
  return lines
    .filter((line, i) => line.trim() && !isHeading(i))
    .flatMap((line) => line.split(SENTENCE_SPLIT_RE))
    .map((s) => s.replace(/^\s*(?:[-*•]|\(?\d+[.)])\s*/, '').trim())
    .filter(Boolean);
}

export const splitSentences = (text: string) => sourcePieces(text).filter((s) => words(s).length >= 3);

export function isNormativeRequirementClause(text: string): boolean {
  const cleaned = String(text ?? '').trim().replace(LABEL_RE, '');
  return STRONG_NORMATIVE_RE.test(cleaned) || (!ACTION_PRECONDITION_FRAME_RE.test(cleaned) && NORMATIVE_CLAUSE_RE.test(cleaned));
}

function unitWords(param: { unit?: string }) {
  const unit = String(param.unit ?? '');
  const out = new Set(['$', '%', ...(unit === '$' ? ['dollar', 'dollars', 'usd'] : unit === '%' ? ['percent', 'pct'] : [])]);
  for (const w of words(unit)) {
    out.add(w);
    out.add(w.endsWith('s') ? w.slice(0, -1) : `${w}s`);
  }
  return out;
}

const isCompoundAnd = (tokens: string[], idx: number) =>
  tokens[idx] === 'and' && idx > 0 && idx + 1 < tokens.length && (NUMBER_WORD_VALUES[tokens[idx - 1]] ?? 0n) >= 100n && NUMBER_WORDS.has(tokens[idx + 1]);

function parseWordNumber(tokens: string[]): bigint | null {
  let total = 0n, current = 0n, saw = false;
  for (let i = 0; i < tokens.length; i++) {
    if (isCompoundAnd(tokens, i)) continue;
    const val = NUMBER_WORD_VALUES[tokens[i]];
    if (val === undefined) return null;
    saw = true;
    if (val === 100n) current = (current || 1n) * 100n;
    else if (val >= 1000n) {
      total += (current || 1n) * val;
      current = 0n;
    } else current += val;
  }
  return saw ? total + current : null;
}

export function parseNumericPhrase(raw: string, units: Set<string>): { num: bigint; den: bigint } | null {
  let s = String(raw ?? '').trim().replace(/^[([{"']+|[)\]}"'.,;:]+$/g, '').trim(), neg = false;
  const lead = /^(?:([-−])\s*\$?|\$\s*([-−])?)\s*/.exec(s);
  if (lead?.[0]) {
    neg = Boolean(lead[1] || lead[2]);
    s = s.slice(lead[0].length);
  }
  if (!s) return null;
  const restOk = (rest: string) => !rest || !words(rest).some((w) => isNumToken(w) || NUMBER_WORDS.has(w) || !units.has(w));
  const frac = /^(\d{1,3}(?:,\d{3})+|\d+)\s*\/\s*(\d{1,3}(?:,\d{3})+|\d+)(.*)$/.exec(s);
  if (frac) {
    const den = BigInt(frac[2].replace(/,/g, ''));
    if (den === 0n || !restOk(frac[3].trim())) return null;
    const num = BigInt(frac[1].replace(/,/g, ''));
    return reduceRational(neg ? -num : num, den);
  }
  const dec = /^(?:(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?|\.(\d+))(.*)$/.exec(s);
  if (dec) {
    if (!restOk(dec[4].trim())) return null;
    const fracPart = dec[2] ?? dec[3] ?? '', digits = BigInt((dec[1] ?? '0').replace(/,/g, '') + fracPart);
    const signed = neg ? -digits : digits;
    return fracPart.length ? reduceRational(signed, 10n ** BigInt(fracPart.length)) : { num: signed, den: 1n };
  }
  const tokens = words(s);
  let numEnd = 0;
  while (numEnd < tokens.length && (NUMBER_WORDS.has(tokens[numEnd]) || isCompoundAnd(tokens, numEnd))) numEnd++;
  if (!numEnd || tokens.slice(numEnd).some((w) => !units.has(w))) return null;
  const value = parseWordNumber(tokens.slice(0, numEnd));
  return value === null ? null : { num: neg ? -value : value, den: 1n };
}

const template = (ir: NormalizedIR, text: string): TemplateItem[] =>
  clauseParts(ir, text).flatMap((p): TemplateItem[] =>
    p.t === 'text' ? content(p.v) : [{ name: p.param.name, value: p.param.value, bool: p.param.type === 'bool', units: unitWords(p.param) }]);

function extractRawSpan(pieces: string[], stream: SourceWord[], startIdx: number, endIdx: number): string {
  const first = stream[startIdx], last = stream[endIdx - 1];
  if (first.piece !== last.piece) return stream.slice(startIdx, endIdx).map((t) => t.w).join(' ');
  const piece = pieces[first.piece];
  const minLo = startIdx > 0 && stream[startIdx - 1].piece === first.piece ? stream[startIdx - 1].end : 0;
  let lo = first.start;
  if (lo > minLo && piece[lo] >= '0' && piece[lo] <= '9' && piece[lo - 1] === '.' && (lo - 1 === 0 || !/[A-Za-z0-9]/.test(piece[lo - 2]))) lo--;
  let signIdx = lo - 1;
  while (signIdx >= minLo && (piece[signIdx] === ' ' || piece[signIdx] === '\t')) signIdx--;
  if (signIdx >= minLo && (piece[signIdx] === '-' || piece[signIdx] === '−') && (signIdx === 0 || /[\s([$]/.test(piece[signIdx - 1]))) lo = signIdx;
  return piece.slice(lo, last.end);
}

function fitTemplate(
  stream: SourceWord[], pieces: string[], start: number, tmpl: TemplateItem[],
  memo: Map<number, { end: number; bindings: ParamBinding[] } | null>,
) {
  const fit = (ti: number, pos: number): { end: number; bindings: ParamBinding[] } | null => {
    if (ti === tmpl.length) return { end: pos, bindings: [] };
    const key = ti * (stream.length + 1) + pos;
    if (memo.has(key)) return memo.get(key)!;
    let best: { end: number; bindings: ParamBinding[] } | null = null;
    const item = tmpl[ti];
    if (typeof item === 'string') {
      if (pos < stream.length && stream[pos].w === item) best = fit(ti + 1, pos + 1);
    } else if (item.bool) {
      best = (pos < stream.length && SWITCH_WORDS.has(stream[pos].w) ? fit(ti + 1, pos + 1) : null) ?? fit(ti + 1, pos);
    } else {
      const lengths: number[] = [], startPiece = pos < stream.length ? stream[pos].piece : -1;
      let numeric = false;
      for (let n = 1; n <= MAX_VALUE_TOKENS && pos + n <= stream.length; n++) {
        const tok = stream[pos + n - 1];
        if (tok.piece !== startPiece) break;
        const w = tok.w, isNum = isNumToken(w) || NUMBER_WORDS.has(w), nextTok = pos + n < stream.length ? stream[pos + n] : null;
        const andJoin = w === 'and' && n > 1 && (NUMBER_WORD_VALUES[stream[pos + n - 2].w] ?? 0n) >= 100n
          && nextTok?.piece === startPiece && NUMBER_WORDS.has(nextTok.w);
        if (!isNum && !item.units.has(w) && !andJoin) break;
        numeric ||= isNum;
        if (andJoin) continue;
        const nextIsLit = ti + 1 < tmpl.length && typeof tmpl[ti + 1] === 'string' && nextTok !== null && tmpl[ti + 1] === nextTok.w;
        const gap = nextTok?.piece === startPiece ? pieces[startPiece].slice(tok.end, nextTok.start) : '';
        const splitsCompound = nextTok?.piece === startPiece && !nextIsLit && /^\$?\d+$/.test(w) && /^\d+$/.test(nextTok.w) && (/^[.,]$/.test(gap) || /^\s*\/\s*$/.test(gap));
        if (numeric && !splitsCompound) lengths.push(n);
      }
      for (let k = lengths.length - 1; k >= 0; k--) {
        const rest = fit(ti + 1, pos + lengths[k]);
        if (!rest) continue;
        const raw = extractRawSpan(pieces, stream, pos, pos + lengths[k]), bindings = rest.bindings.slice();
        if (typeof item.value === 'number' && Number.isSafeInteger(item.value)) {
          const parsed = parseNumericPhrase(raw, item.units);
          bindings.unshift({
            name: item.name, expectedValue: item.value, raw,
            parsedText: parsed ? (parsed.den === 1n ? parsed.num.toString() : `${parsed.num}/${parsed.den}`) : 'unparseable',
            matches: Boolean(parsed && parsed.den === 1n && parsed.num === BigInt(item.value)),
          });
        }
        const cand = { end: rest.end, bindings };
        if (!best || cand.bindings.filter((b) => !b.matches).length < best.bindings.filter((b) => !b.matches).length) best = cand;
        if (best.bindings.every((b) => b.matches)) break;
      }
    }
    memo.set(key, best);
    return best;
  };
  return fit(0, start);
}

function analyzeSourceCoverage(ir: NormalizedIR, sourceText: string) {
  const pieces = sourcePieces(sourceText), stream: SourceWord[] = [];
  pieces.forEach((piece, p) => {
    const label = piece.match(LABEL_RE), labelWords = label && words(label[0]).length <= 2 ? content(label[0]).length : 0;
    let idx = 0;
    for (const m of piece.matchAll(/[A-Za-z0-9$%'’]+/g)) {
      const w = m[0].toLowerCase().replace(/['’]/g, '');
      if (!w || ARTICLES.has(w)) continue;
      stream.push({ w, piece: p, optional: idx++ < labelWords, start: m.index, end: m.index + m[0].length });
    }
  });
  const anyCovered = new Uint8Array(stream.length), exactCovered = new Uint8Array(stream.length), byWord = new Map<string, number[]>();
  stream.forEach((t, i) => (byWord.get(t.w) ?? byWord.set(t.w, []).get(t.w)!).push(i));
  const all = stream.map((_, i) => i), mismatches: ParamValueMismatch[] = [], seenMismatch = new Set<string>();
  const mismatchRuns: { clauseId: string; start: number; end: number; bindings: ParamBinding[] }[] = [];
  const addMismatch = (clauseId: string, b: ParamBinding, piece: number) => {
    const key = `${clauseId}|${b.name}|${b.raw}|${piece}`;
    if (seenMismatch.has(key)) return;
    seenMismatch.add(key);
    mismatches.push({ clauseId, paramName: b.name, expectedValue: b.expectedValue, sourceLiteral: b.raw, parsedSource: b.parsedText, piece });
  };
  const matchTemplate = (clauseId: string, tmpl: TemplateItem[]) => {
    const starts = typeof tmpl[0] === 'string' ? (byWord.get(tmpl[0]) ?? []) : all;
    const memo = new Map<number, { end: number; bindings: ParamBinding[] } | null>();
    let exactCount = 0;
    const failedRuns: { start: number; end: number; bindings: ParamBinding[] }[] = [];
    for (const start of starts) {
      const m = fitTemplate(stream, pieces, start, tmpl, memo);
      if (!m || m.end <= start) continue;
      anyCovered.fill(1, start, m.end);
      const bad = m.bindings.filter((b) => !b.matches);
      if (!bad.length) {
        exactCount++;
        exactCovered.fill(1, start, m.end);
      } else {
        failedRuns.push({ start, end: m.end, bindings: bad });
        mismatchRuns.push({ clauseId, start, end: m.end, bindings: bad });
      }
    }
    if (!exactCount && failedRuns.length) {
      failedRuns.sort((a, b) => a.bindings.length - b.bindings.length || a.start - b.start);
      for (const b of failedRuns[0].bindings) addMismatch(clauseId, b, stream[failedRuns[0].start].piece);
    }
    return exactCount > 0 || failedRuns.length > 0;
  };

  for (const clause of ir.sourceClauses) {
    const full = template(ir, clause.text);
    if (full.some((x) => typeof x === 'string') && matchTemplate(clause.id, full)) continue;
    const segs = String(clause.text ?? '').split(SENTENCE_SPLIT_RE).map((s) => s.trim()).filter(Boolean);
    if (segs.length > 1) for (const seg of segs) {
      const tmpl = template(ir, seg);
      if (tmpl.some((x) => typeof x === 'string')) matchTemplate(clause.id, tmpl);
    }
  }

  const mismatchOnlyPieces = new Set<number>(), openPieces = new Set<number>();
  stream.forEach((t, i) => {
    if (t.optional) return;
    if (!anyCovered[i]) openPieces.add(t.piece);
    else if (!exactCovered[i]) mismatchOnlyPieces.add(t.piece);
  });
  for (const piece of mismatchOnlyPieces) {
    const run = mismatchRuns.find((r) => stream[r.start].piece === piece);
    if (run) for (const b of run.bindings) addMismatch(run.clauseId, b, piece);
  }
  const seen = new Set<string>(), uncovered: string[] = [];
  pieces.forEach((piece, p) => {
    if (!openPieces.has(p) || words(piece).length < 3) return;
    const key = content(piece).join(' ');
    if (seen.has(key)) return;
    seen.add(key);
    uncovered.push(piece);
  });
  return { uncovered, mismatches };
}

export const uncoveredSentences = (ir: NormalizedIR, sourceText: string) => analyzeSourceCoverage(ir, sourceText).uncovered;

export function clauseAccounting(ir: NormalizedIR) {
  const formal = new Set([ir.vars, ir.params, ir.assumptions, ir.actions, ir.invariants].flatMap((g) => g.map((x) => x.clauseId).filter(Boolean)));
  const unsupported = new Set(ir.unsupportedClauses.map((u) => u.clauseId));
  return { formal, unsupported, unaccounted: ir.sourceClauses.filter((c) => !formal.has(c.id) && !unsupported.has(c.id)) };
}

export function runGate(ir: NormalizedIR, { sourceText = null, maxStates, maxTotalStates, probeBudget }: GateOptions = {}): GateResult {
  const diagnostics: GateResult['diagnostics'] = [];
  const add = (code: string, path: string, message: string, blocking = false) => diagnostics.push({ code, path, message, blocking });
  const validation = validateIR(ir);
  for (const e of validation.errors) add(e.code, e.path, e.message, true);
  for (const w of validation.warnings) add(w.code, w.path, w.message, false);
  if (!validation.ok) return { ok: false, clean: false, diagnostics, validation, vacuity: null, result: null };

  const vacuity = checkVacuity(ir as IR, { maxStates, maxTotalStates, probeBudget });
  for (const issue of vacuity.issues) {
    if (issue.severity !== 'info' && !ADVISORY_VACUITY_CODES.has(issue.code)) add(issue.code, issue.target, issue.message, issue.severity === 'error');
  }
  const result = vacuity.result;
  if (result?.truncated) {
    add('state_limit', 'vars', `The state space exceeds ${result.maxBranchStates} states, so the check cannot finish. Tighten integer ranges, replace wide quantities by a few representative values, or lower the depth.`);
  }
  if (result?.depthTruncated) {
    add('depth_truncated', 'depth',
      `Breadth-first search stopped at depth ${result.depth} before exhausting all reachable states, so properties are only checked up to ${result.depth} steps. Increase depth or tighten loop bounds for an exhaustive proof.`);
  }
  if (result?.assumptionsTruncated) {
    add('assumptions_truncated', 'assumptions', 'More than 6 open assumptions cannot all be branched exhaustively; reduce or clarify assumptions so every combination can be checked.');
  }

  const used = referencedIdentifiers(ir as IR);
  for (const p of ir.params) {
    if (!used.has(p.name)) {
      add('unused_param', `param:${p.name}`,
        `Parameter "${p.name}" is never referenced in any variable initial value, action guard, effect, or invariant. Wire it into the model (or remove it) so every parameter affects verification.`, true);
    }
  }
  for (const c of clauseAccounting(ir).unaccounted) {
    add('unaccounted_clause', `sourceClauses.${c.id}`,
      `Clause ${c.id} ("${c.text.slice(0, 120)}") is not referenced by any variable, action, invariant, parameter or assumption (via clauseId), and is not listed in unsupportedClauses. `
      + 'Formalize it, or add it to unsupportedClauses with the reason it cannot be modeled.');
  }
  const invClauses = new Set(ir.invariants.map((v) => v.clauseId).filter(Boolean));
  const unsupClauses = new Set(ir.unsupportedClauses.map((u) => u.clauseId).filter(Boolean));
  for (const c of ir.sourceClauses) {
    if (invClauses.has(c.id) || unsupClauses.has(c.id)) continue;
    const rendered = renderClause(ir, c.text);
    if (isNormativeRequirementClause(rendered) || isNormativeRequirementClause(c.text)) {
      add('missing_requirement_invariant', `sourceClauses.${c.id}`,
        `Clause ${c.id} ("${rendered.slice(0, 120)}") states a mandatory requirement or prohibition, but no invariant references it (via clauseId) and it is not listed in unsupportedClauses. `
        + 'Add an invariant checking this requirement, or declare it in unsupportedClauses with the reason it cannot be modeled.', true);
    }
  }
  if (sourceText) {
    const { uncovered: missing, mismatches } = analyzeSourceCoverage(ir, sourceText);
    for (const mm of mismatches) {
      add('param_value_mismatch', `params.${mm.paramName}`,
        `Clause ${mm.clauseId} binds {${mm.paramName}} to "${mm.sourceLiteral}" (${mm.parsedSource}) in the source spec, `
        + `but parameter "${mm.paramName}" declares value ${mm.expectedValue}. Set ${mm.paramName} to match the source spec verbatim.`, true);
    }
    for (const sentence of missing) {
      add('dropped_sentence', 'sourceClauses',
        `This sentence of the source spec is missing from sourceClauses, or its wording was changed: "${sentence.slice(0, 200)}". `
        + 'Every sentence must appear as a clause, verbatim (only a literal value may become a {param} placeholder, together with its currency sign or unit); if it cannot be modeled, also list it in unsupportedClauses.');
    }
    if (missing.length && ir.sourceClauses.length >= LIMITS.clauses) {
      const s = missing.length === 1;
      add('source_incomplete', 'sourceClauses',
        `${missing.length} ${s ? 'sentence' : 'sentences'} of the source spec ${s ? 'is' : 'are'} not in the model and cannot be added: `
        + `it already holds the maximum of ${LIMITS.clauses} clauses. The model is incomplete: nothing is verified about ${s ? 'that sentence' : 'those sentences'}. Check a shorter spec, or split this one.`);
    }
  }
  return { ok: !diagnostics.some((d) => d.blocking), clean: diagnostics.length === 0, diagnostics, validation, vacuity, result };
}

const NOT_FORMALISED = 'The formalizer produced no variable, action, invariant, parameter or assumption for this rule and gave no reason. It is not verified.';
const NOT_CARRIED = 'This sentence of your spec was not carried into the formal model by the formalizer. It is not verified.';

export function abstainOnUnaccounted(ir: NormalizedIR, { sourceText = null }: GateOptions = {}) {
  const out = normalizeIR(JSON.parse(JSON.stringify(ir)));
  if (ir.suggestedFixes) out.suggestedFixes = ir.suggestedFixes;
  const added: string[] = [], omitted: string[] = [];
  for (const c of clauseAccounting(out).unaccounted) {
    out.unsupportedClauses.push({ clauseId: c.id, text: renderClause(out, c.text), reason: NOT_FORMALISED });
    added.push(c.id);
  }
  if (sourceText) {
    let n = out.sourceClauses.length;
    const taken = new Set(out.sourceClauses.map((c) => c.id));
    for (const sentence of uncoveredSentences(out, sourceText)) {
      if (out.sourceClauses.length >= LIMITS.clauses) {
        omitted.push(sentence);
        continue;
      }
      let id = `c${++n}`;
      while (taken.has(id)) id = `c${++n}`;
      taken.add(id);
      out.sourceClauses.push({ id, text: sentence.replace(/[{}]/g, '') });
      out.unsupportedClauses.push({ clauseId: id, text: sentence, reason: NOT_CARRIED });
      added.push(id);
    }
  }
  return { ir: out, added, omitted };
}

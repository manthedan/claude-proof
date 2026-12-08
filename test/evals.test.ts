import { checked, present } from './helpers.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CASES, TWIN_PAIRS, caseText, getCase as lookupCase, type EvalCase } from '../evals/cases.ts';
import { getStressCase } from '../evals/stress-cases.ts';
import { runLocal, formatLocal } from '../evals/local.ts';
import { counterexampleHolds, fairRequirementsFor, overlap, renderResults, runLive, scoreBehavioralTraces, scorePlain, scoreProof, scoreProofPerRequirement, scoreRepair, startLocalServer, summarize } from '../evals/live.ts';
import { IMPLEMENT_CASE_IDS, buildImplementPrompt, inspectAdapterCode, renderImplementResults, runImplement, verifyLockedContractFiles } from '../evals/implement.ts';
import type { Edit } from '../shared/types.ts';
import { type ClaudeRequest, setClaudeTransport } from '../server/lib/claude.ts';
import { proposeFixWithClaude } from '../server/lib/fixes.ts';
import { resetClaudeLimiter } from '../server/lib/ratelimit.ts';
import { FORMALIZE_SYSTEM, GUARD_FAITHFULNESS_SYSTEM, NAIVE_VERDICT_SYSTEM, PROPOSE_FIX_SYSTEM, fairVerdictPrompt, proposeFixUser, specAsEnglish } from '../server/lib/prompts.ts';
import { generateHandoff } from '../shared/codegen.ts';
import { proposeFix, replay } from '../shared/solver.ts';
import { normalizeIR } from '../shared/ir.ts';
import { findPython, runPython } from '../scripts/python-env.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_KEYS = ['ANTHROPIC_API_KEY', 'RATE_LIMIT_MAX', 'CLAUDE_MODEL'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
after(() => {
  setClaudeTransport(null);
  resetClaudeLimiter();
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

const getCase = (id: string) => present(lookupCase(id));
const firstCounterexample = (c: EvalCase, id: string) => present(present(checked(c.ir).invariants.find((v) => v.id === id)).counterexample).steps.map((s) => s.actionId).filter(id => id !== null);

test('the case file holds 16 cases: 5 twin pairs, 5 ambiguous (all domains), 1 out of scope', () => {
  assert.equal(CASES.length, 16);
  assert.equal(TWIN_PAIRS.length, 5);
  for (const p of TWIN_PAIRS) {
    assert.equal(p.broken.expect.verdict, 'broken');
    assert.equal(p.fixed.expect.verdict, 'proven');
  }
  const amb = CASES.filter((c) => c.kind === 'ambiguous');
  assert.equal(amb.length, 5);
  assert.deepEqual(amb.map((c) => c.domain).sort(), ['accounting', 'benefits', 'contract', 'iam', 'payments']);
  assert.equal(getCase('payments-ambiguous').expect.verdict, 'ambiguous');
  assert.equal(getCase('breakglass-out-of-scope').expect.unsupported.length, 4);
  for (const c of CASES) {
    const text = caseText(c);
    assert.ok(text.length > 200 && text.length < 6000, `${c.id}: text must fit the formaliser's input limit`);
    assert.doesNotMatch(text, /[{}]/, `${c.id}: unrendered placeholder`);
    assert.doesNotMatch(text, /_/, `${c.id}: the English text must not leak identifiers`);
  }
});

test('local eval passes without Python, and reports the skipped checks honestly', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-proof-eval-'));
  try {
    const run = runLocal({ outDir: dir, python: null });
    assert.equal(run.failed, 0, run.results.filter((r) => r.status === 'fail').map((r) => `${r.name}: ${r.detail}`).join('\n'));
    assert.equal(run.ok, true);
    assert.equal(run.skipped, 57, 'one parse check plus 28 Z3 and 28 pytest runs need Python');
    assert.ok(run.passed >= 70);
    assert.ok(existsSync(path.join(dir, 'payments-fixed', 'model_z3.py')));
    assert.ok(existsSync(path.join(dir, 'lease-broken', 'model_z3.py')));
    assert.ok(existsSync(path.join(dir, 'deployment-gate-k-inductive', 'model_z3.py')));
    const text = formatLocal(run);
    assert.match(text, /no Python interpreter found/);
    assert.match(text, /Skipped 57 checks/);
    assert.match(text, new RegExp(`Result: ${run.passed}/${run.passed} executed checks passed \\(100%\\)`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failing check makes the local eval fail', () => {
  const run = { results: [{ group: 'g', name: 'n', status: 'fail' as const, detail: 'boom' }], passed: 0, failed: 1, skipped: 0, total: 1, ok: false, pythonSummary: 'x', ms: 1 };
  assert.match(formatLocal(run), /FAIL {2}n\n\s+boom/);
  assert.match(formatLocal(run), /0\/1 executed checks passed \(0%\).*1 FAILED/);
});

test('plain Claude counterexamples are replayed on the reference model', () => {
  const c = getCase('payments-broken');
  assert.equal(counterexampleHolds(c.ir, 'refund_applied_once', ['pay', 'request_refund', 'webhook_refund_succeeded', 'webhook_redelivered']), true);
  assert.equal(counterexampleHolds(c.ir, 'refund_applied_once', ['pay', 'request_refund', 'webhook_refund_succeeded']), false, 'runs, but violates nothing');
  assert.equal(counterexampleHolds(c.ir, 'refund_applied_once', ['pay', 'webhook_redelivered']), false, 'second event is not allowed yet');
  assert.equal(counterexampleHolds(c.ir, 'refund_applied_once', ['pay', 'made_up_event']), false);
  assert.equal(counterexampleHolds(c.ir, 'refund_applied_once', null), false);
  // On the ambiguous case a trace counts if it breaks the requirement under some reading.
  const amb = getCase('payments-ambiguous');
  assert.equal(counterexampleHolds(amb.ir, 'card_never_negative', ['pay', 'request_refund', 'webhook_refund_succeeded']), true);
  assert.equal(counterexampleHolds(getCase('payments-fixed').ir, 'card_never_negative', ['pay', 'request_refund', 'webhook_refund_succeeded']), false);
});

test('scorePlain maps a structured review to verdict, counterexample, ambiguity and abstention scores', () => {
  const c = getCase('payments-broken');
  const entry = (id: string, verdict: string, events: string[] = []) => ({ id, verdict, events, depends_on: '', explanation: '' });
  const good = scorePlain(c, {
    requirements: [
      entry('card_never_negative', 'violated', ['pay', 'request_refund', 'webhook_refund_succeeded', 'webhook_redelivered']),
      entry('refund_applied_once', 'violated', ['pay', 'webhook_redelivered']),
      entry('single_refund_within_capture', 'holds'),
    ],
    unverifiable_rules: ['c8', 'c2'],
  });
  assert.equal(good.verdict, 'broken');
  assert.equal(good.verdictCorrect, true);
  assert.deepEqual([good.cxClaimed, good.cxValid], [2, 1]);
  assert.deepEqual(good.invalid, ['refund_applied_once']);
  assert.deepEqual(good.abstained, ['c8']);
  assert.deepEqual(good.overAbstained, ['c2']);
  assert.equal(good.flaggedAmbiguity, false);

  const hedge = scorePlain(c, { requirements: [entry('card_never_negative', 'depends', []), entry('refund_applied_once', 'holds'), entry('single_refund_within_capture', 'holds')], unverifiable_rules: [] });
  assert.equal(hedge.verdict, 'ambiguous');
  assert.equal(hedge.verdictCorrect, false);
  assert.equal(hedge.flaggedAmbiguity, true);
  assert.equal(hedge.cxClaimed, 0);

  assert.equal(scorePlain(c, { requirements: [entry('card_never_negative', 'holds')], unverifiable_rules: [] }).verdict, 'incomplete');
  const failed = scorePlain(c, null);
  assert.equal(failed.verdict, 'error');
  assert.equal(failed.verdictCorrect, false);
});

test('scoreProof re-gates the returned model and scores it against the expectations', () => {
  for (const c of CASES) {
    const s = scoreProof(c, { ok: true, ir: c.ir, passes: 1, repairLog: [{ ok: true }] });
    assert.equal(s.verdict, c.expect.verdict, c.id);
    assert.equal(s.verdictCorrect, true, c.id);
    assert.equal(s.cxValid, s.cxClaimed, c.id);
    assert.equal(s.flaggedAmbiguity, c.kind === 'ambiguous', c.id);
    assert.deepEqual(s.abstained, c.expect.unsupported, c.id);
    assert.deepEqual(s.overAbstained, [], c.id);
    assert.equal(s.gateFinal, true);
  }
  const oos = getCase('breakglass-out-of-scope');
  // A model that keeps the rules but stops declaring them unverified loses the abstention credit.
  const silent = JSON.parse(JSON.stringify(oos.ir));
  silent.unsupportedClauses = silent.unsupportedClauses.slice(0, 1);
  assert.deepEqual(scoreProof(oos, { ok: true, ir: silent, passes: 1, repairLog: [{ ok: true }] }).abstained, ['c5']);
  // A model that does not pass the gate scores nothing, whatever the endpoint said.
  const broken = JSON.parse(JSON.stringify(oos.ir));
  broken.invariants[0].expr = 'ghost > 0';
  assert.equal(scoreProof(oos, { ok: true, ir: broken, passes: 3, repairLog: [{ ok: false }] }).verdict, 'no model');
  assert.equal(scoreProof(oos, { ok: false, error: 'formalization_failed', passes: 3, repairLog: [{ ok: false }] }).verdict, 'no model');
  assert.equal(scoreProof(oos, null).verdict, 'error');
});

test('scoreRepair credits plain Claude for its first proposal only, and Claude Proof only after re-checking', () => {
  const c = getCase('payments-broken');
  const fix = { label: 'b', edits: [{ kind: 'param' as const, name: 'dedupe_webhooks', value: true }] };
  assert.deepEqual(scoreRepair(c, { found: true, fix, proposals: 2, outcomes: [{ label: 'a', verified: false }, { label: 'b', verified: true }] }), { proposals: 2, plainFirst: false, proofVerified: true });
  assert.equal(scoreRepair(c, { found: true, fix, proposals: 1, outcomes: [{ label: 'b', verified: true }] }).plainFirst, true);
  const wrong = { label: 'x', edits: [{ kind: 'param' as const, name: 'webhook_redeliveries', value: 1 }] };
  assert.equal(scoreRepair(c, { found: true, fix: wrong, proposals: 1, outcomes: [{ label: 'x', verified: true }] }).proofVerified, false, 'the endpoint is not taken on its word');
  // Proposal #0's own edits must be validated independently of reply.fix.edits!
  const spoofedFirst = scoreRepair(c, {
    found: true,
    fix,
    firstProposalEdits: wrong.edits,
    proposals: 2,
    outcomes: [{ label: 'Bad first', verified: true }, { label: 'b', verified: true }],
  });
  assert.equal(spoofedFirst.proofVerified, true);
  assert.equal(spoofedFirst.plainFirst, false, 'plainFirst must validate proposal #0 edits, never reply.fix.edits');
  const soundAltFirst = scoreRepair(c, {
    found: true,
    fix: { label: 'Second ranked higher', edits: fix.edits },
    firstProposalEdits: [{ kind: 'param' as const, name: 'dedupe_webhooks', value: true }],
    proposals: 2,
    outcomes: [{ label: 'First sound', verified: true }, { label: 'Second ranked higher', verified: true }],
  });
  assert.equal(soundAltFirst.plainFirst, true);
  assert.deepEqual(scoreRepair(c, null), { proposals: 0, plainFirst: false, proofVerified: false });
});

test('overlap matches reworded rules but not unrelated ones', () => {
  const rule = 'The audit log service must be available 99.9% of the time, measured monthly.';
  assert.ok(overlap(rule, 'The audit log service must be available 99.9% of the time (measured monthly)') >= 0.9);
  assert.ok(overlap(rule, 'An on-call engineer may hold at most one emergency access session at a time.') < 0.6);
  assert.equal(overlap('', 'anything'), 0);
});

// --- end to end, with a scripted model behind the real endpoints -----------------------------

/** A stand-in for Claude that is sometimes right and sometimes wrong, in known ways. */
function scriptedModel() {
  const wireEdit = (e: Edit) => {
    assert.ok(e.kind === 'param');
    return ({ kind: 'param' as const, target: e.name, var: '', expr: '', value: String(e.value), english: '' });
  };
  return async ({ system, user }: ClaudeRequest) => {
    const reply = (json: unknown) => ({ stopReason: 'end_turn', fallback: false, truncated: false, json, text: JSON.stringify(json), model: 'scripted-model', usage: { input: 10, output: 5 }, ms: 1 });
    if (system === NAIVE_VERDICT_SYSTEM) {
      const c = CASES.find((x) => fairVerdictPrompt(caseText(x), fairRequirementsFor(x), x.ir.actions.map((a) => a.id)) === user);
      assert.ok(c, 'plain review prompt did not match fairVerdictPrompt for a case');
      const requirements = c.ir.invariants.map((inv, i: number) => {
        const base = { id: inv.id, depends_on: '', explanation: 'scripted' };
        // Calls every twin broken: right on the broken half, wrong on the fixed half.
        if (c.kind === 'broken' && c.expect.invariants[inv.id] === 'broken') {
          const first = Object.keys(c.expect.shortest)[0] === inv.id;
          return { ...base, verdict: 'violated', events: first ? firstCounterexample(c, inv.id) : ['no_such_event'] };
        }
        if (c.kind === 'fixed' && i === 0) return { ...base, verdict: 'violated', events: [c.ir.actions[0].id] };
        return { ...base, verdict: 'holds', events: [] };
      });
      return reply({ requirements, unverifiable_rules: c.kind === 'out_of_scope' ? ['c5', 'c6', 'c1'] : [] });
    }
    if (system === FORMALIZE_SYSTEM) {
      const c = CASES.find((x) => user.includes(caseText(x)));
      assert.ok(c, 'formalize prompt did not contain a case text');
      return reply(c.ir);
    }
    if (system === PROPOSE_FIX_SYSTEM) {
      const c = CASES.find((x) => x.kind === 'broken' && proposeFixUser(x.ir, checked(x.ir)) === user);
      assert.ok(c, 'propose-fix prompt did not match a broken case');
      const good = present(proposeFix(c.ir, {}, { maxMs: 5000, allowDeadActions: c.expect.allowDeadActions }).fix).edits.map(wireEdit);
      return reply({
        proposals: [
          { label: 'Plausible but wrong', english: 'Changes nothing that matters.', edits: [wireEdit({ kind: 'param', name: c.ir.params[0].name, value: c.ir.params[0].value })] },
          { label: 'Actually right', english: 'The edit the search also finds.', edits: good },
        ],
      });
    }
    throw new Error('unexpected system prompt');
  };
}

test('live eval runs every case through the real endpoints and scores both systems', async () => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  delete process.env.RATE_LIMIT_MAX;
  resetClaudeLimiter();
  setClaudeTransport(scriptedModel());
  const server = await startLocalServer();
  const lines = [];
  let report;
  try {
    report = await runLive({ baseUrl: server.url, concurrency: 3, log: (l) => lines.push(l), now: () => new Date('2026-01-02T03:04:05Z') });
  } finally {
    await server.close();
    setClaudeTransport(null);
  }
  assert.deepEqual(report.errors, []);
  assert.equal(report.rows.length, 16);
  assert.equal(lines.length, 16);
  assert.equal(report.model, 'scripted-model');

  const row = (name: string) => report.table.find((r) => r.metric === name);
  assert.equal(present(row('Twin verdict accuracy')).plain, '5/10 (50%) cases · 0/5 pairs');
  assert.equal(present(row('Twin verdict accuracy')).proof, '10/10 (100%) cases · 5/5 pairs');
  assert.equal(present(row('False-green rate (unsafe specs called proven)')).plain, '5/10 (50%)');
  assert.equal(present(row('False-green rate (unsafe specs called proven)')).proof, '0/10 (0%)');
  assert.equal(present(row('Counterexample validity (reference model)')).plain, '5/13 (38%)');
  assert.match(present(row('Counterexample validity (reference model)')).proof, /^(\d+)\/\1 \(100%\)$/);
  assert.equal(present(row('Counterexample verdict-gated self-replay (own model)')).plain, '—');
  assert.match(present(row('Counterexample verdict-gated self-replay (own model)')).proof, /^(\d+)\/\1 \(100%\)$/);
  assert.equal(present(row('Ambiguity catch rate')).plain, '0/5 (0%)');
  assert.equal(present(row('Ambiguity catch rate')).proof, '5/5 (100%)');
  assert.equal(present(row('Honest abstention rate (out-of-scope rules)')).plain, '2/19 (11%)');
  assert.equal(present(row('Honest abstention rate (out-of-scope rules)')).proof, '19/19 (100%)');
  assert.equal(present(row('Unsupported-clause abstention (deduplicated)')).plain, '2/9 (22%)');
  assert.equal(present(row('Unsupported-clause abstention (deduplicated)')).proof, '9/9 (100%)');
  assert.equal(present(row('Repair pass rate (pass@1 vs. verifier-filtered pass@3)')).plain, '0/5 (0%)');
  assert.equal(present(row('Repair pass rate (pass@1 vs. verifier-filtered pass@3)')).proof, '5/5 (100%)');
  assert.equal(present(report.extra.find((r) => r.metric.startsWith('False ambiguity'))).proof, '0/11');
  assert.equal(present(report.extra.find((r) => r.metric.includes('after repair loop'))).proof, '16/16 (100%)');

  const md = renderResults(report);
  assert.match(md, /^# Claude Proof — live evaluation/);
  assert.match(md, /Generated 2026-01-02T03:04:05\.000Z/);
  assert.match(md, /\| \*\*Twin verdict accuracy\*\* \| 5\/10 \(50%\) cases · 0\/5 pairs \| 10\/10 \(100%\) cases · 5\/5 pairs \|/);
  assert.match(md, /\| \*\*False-green rate \(unsafe specs called proven\)\*\* \| 5\/10 \(50%\) \| 0\/10 \(0%\) \|/);
  assert.match(md, /\| \*\*Honest abstention rate \(out-of-scope rules\)\*\* \| 2\/19 \(11%\) \| 19\/19 \(100%\) \|/);
  assert.match(md, /\| `payments-fixed` \| proven \| broken ✗ \| 0\/1 valid \| proven \|/);
  assert.match(md, /\| `payments-broken` \| broken \| broken \| 1\/2 valid \| broken \|.*\| no \/ yes \|/);
  assert.doesNotMatch(md, /## Errors/);
  assert.equal(md.split('\n').filter((l) => l.startsWith('| `')).length, 16);
});

test('a failed call is reported as an error and scored as a miss, never filled in', async () => {
  const failing = async () => new Response(JSON.stringify({ error: 'upstream_error', message: 'boom' }), { status: 502, headers: { 'content-type': 'application/json' } });
  const report = await runLive({ baseUrl: 'http://unused.invalid', only: ['payments-broken'], fetchImpl: failing, retries: 0 });
  assert.equal(report.errors.length, 3);
  assert.deepEqual(report.errors.map((e) => e.call).sort(), ['formalize', 'plain review', 'propose-fix']);
  assert.equal(report.rows[0].plain.verdict, 'error');
  assert.equal(report.rows[0].proof.verdict, 'error');
  assert.equal(present(report.table.find((r) => r.metric.startsWith('Repair pass rate'))).proof, '0/1 (0%)');
  const md = renderResults(report);
  assert.match(md, /## Errors/);
  assert.match(md, /`payments-broken`, formalize: 502 upstream_error: boom/);
  assert.match(md, /partial run/);
  await assert.rejects(runLive({ baseUrl: 'http://unused.invalid', only: ['nope'] }), /No eval case matches/);
});

test('summarize handles an empty counterexample column and zero unsafe/out-of-scope edge cases', () => {
  const c = getCase('payments-fixed');
  const rows = [{ case: c, plain: scorePlain(c, { requirements: c.ir.invariants.map((v) => ({ id: v.id, verdict: 'holds', events: [] })), unverifiable_rules: ['c8'] }), proof: scoreProof(c, { ok: true, ir: c.ir, passes: 1, repairLog: [{ ok: true }] }), repair: null }];
  const { table } = summarize(rows);
  assert.equal(present(table.find((r) => r.metric === 'Counterexample validity (reference model)')).plain, 'n/a (0 claimed)');
  assert.equal(present(table.find((r) => r.metric === 'False-green rate (unsafe specs called proven)')).plain, 'n/a (0 unsafe)');
  assert.equal(present(table.find((r) => r.metric === 'Honest abstention rate (out-of-scope rules)')).plain, '1/1 (100%)');
  assert.equal(present(table.find((r) => r.metric === 'Unsupported-clause abstention (deduplicated)')).plain, '1/1 (100%)');

  // Mixed broken + ambiguous + out-of-scope: verifies false-green and honest abstention math directly.
  const broken = getCase('payments-broken');
  const amb = getCase('payments-ambiguous');
  const oos = getCase('breakglass-out-of-scope');
  const mixed = [
    {
      case: broken,
      plain: { ...scorePlain(broken, null), verdict: 'proven', verdictCorrect: false, cxClaimed: 0, cxValid: 0, flaggedAmbiguity: false, abstained: [], overAbstained: [] },
      proof: { ...scoreProof(broken, null), verdict: 'broken', verdictCorrect: true, cxClaimed: 0, cxSelfValid: 0, cxRefClaimed: 0, cxRefValid: 0, flaggedAmbiguity: false, abstained: ['c8'], overAbstained: [], gateFirstPass: true, gateFinal: true },
      repair: null,
    },
    {
      case: amb,
      plain: { ...scorePlain(amb, null), verdict: 'ambiguous', verdictCorrect: true, cxClaimed: 0, cxValid: 0, flaggedAmbiguity: true, abstained: ['c8'], overAbstained: [] },
      proof: { ...scoreProof(amb, null), verdict: 'proven', verdictCorrect: false, cxClaimed: 0, cxSelfValid: 0, cxRefClaimed: 0, cxRefValid: 0, flaggedAmbiguity: false, abstained: [], overAbstained: [], gateFirstPass: true, gateFinal: true },
      repair: null,
    },
    {
      case: oos,
      plain: { ...scorePlain(oos, null), verdict: 'proven', verdictCorrect: true, cxClaimed: 0, cxValid: 0, flaggedAmbiguity: false, abstained: ['c5', 'c6'], overAbstained: [] },
      proof: { ...scoreProof(oos, null), verdict: 'proven', verdictCorrect: true, cxClaimed: 0, cxSelfValid: 0, cxRefClaimed: 0, cxRefValid: 0, flaggedAmbiguity: false, abstained: ['c5', 'c6', 'c7', 'c8'], overAbstained: [], gateFirstPass: true, gateFinal: true },
      repair: null,
    },
  ];
  const m = summarize(mixed).table;
  assert.equal(present(m.find((r) => r.metric === 'False-green rate (unsafe specs called proven)')).plain, '1/2 (50%)');
  assert.equal(present(m.find((r) => r.metric === 'False-green rate (unsafe specs called proven)')).proof, '1/2 (50%)');
  assert.equal(present(m.find((r) => r.metric === 'Honest abstention rate (out-of-scope rules)')).plain, '3/6 (50%)');
  assert.equal(present(m.find((r) => r.metric === 'Honest abstention rate (out-of-scope rules)')).proof, '5/6 (83%)');
});

test('eval:live without a key says so, exits non-zero and writes nothing', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-proof-live-'));
  const out = path.join(dir, 'results.md');
  try {
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY;
    // Run from a directory without a .env so a developer's local key is not picked up.
    const r = spawnSync(process.execPath, [path.join(ROOT, 'evals', 'run.ts'), 'live', `--out=${out}`], { encoding: 'utf8', env, cwd: dir, timeout: 30000 });
    if (existsSync(path.join(ROOT, '.env')) && /ANTHROPIC_API_KEY=\S/.test(readFileSync(path.join(ROOT, '.env'), 'utf8'))) return; // a real key is configured: nothing to assert
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /ANTHROPIC_API_KEY is not set/);
    assert.match(r.stderr, /nothing was scored/);
    assert.equal(existsSync(out), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('eval fairness: no domain hint leakage, horizon + initial state in specAsEnglish, orphan clarifications, and strict scoring', () => {
  // No leaked domain-specific repair or eval-case phrases in any system prompt
  for (const leaked of ['idempotency keys', 'cascading revocation', 'tolling a deadline', 'phasing out instead of cutting off']) {
    assert.equal(PROPOSE_FIX_SYSTEM.toLowerCase().includes(leaked), false, `PROPOSE_FIX_SYSTEM leaked hint: ${leaked}`);
  }
  const allSystemPrompts = `${FORMALIZE_SYSTEM}\n${GUARD_FAITHFULNESS_SYSTEM}\n${NAIVE_VERDICT_SYSTEM}`.toLowerCase();
  for (const leaked of [
    'revoking a principal/token',
    'claiming a fixed benefit',
    'acquiring/releasing a lease',
    'at the moment it opens',
    'as one atomic entry: yes',
    'no automatic termination may trigger',
    'automatic termination cannot trigger',
    'credentials already revoked',
  ]) {
    assert.equal(allSystemPrompts.includes(leaked), false, `system prompt leaked eval phrase: ${leaked}`);
  }

  // Plain Claude prompt includes behavioral horizon and initial state (including benefits assess precondition)
  const ben = getCase('benefits-broken');
  const plainPrompt = specAsEnglish(ben.ir, { withEvents: true });
  assert.match(plainPrompt, new RegExp(`up to ${ben.ir.depth} events`));
  assert.match(plainPrompt, /Initial state:/);
  assert.match(plainPrompt, /Benefits assessed: no/);
  assert.match(plainPrompt, /must happen first before any raise or extra shift/);

  // Orphan resolved assumptions appear under "Further clarifications:" in both specAsEnglish and caseText
  const withOrphan = JSON.parse(JSON.stringify(ben.ir));
  withOrphan.assumptions.push({
    id: 'orphan_rule', clauseId: '', label: 'Orphan', question: 'Q?',
    yesLabel: 'Orphan clarification applies.', noLabel: 'No.', defaultState: 'yes', lean: true,
  });
  assert.match(specAsEnglish(withOrphan), /Further clarifications:\n- Orphan clarification applies\./);
  assert.match(caseText({ ir: withOrphan }), /Further clarifications:\nOrphan clarification applies\./);

  // Wrong-verdict cases receive no counterexample credit in scorePlain or scoreProof
  const amb = getCase('payments-ambiguous');
  const wrongVerdictPlain = scorePlain(amb, {
    requirements: [
      { id: 'card_never_negative', verdict: 'violated', events: ['pay', 'request_refund', 'webhook_refund_succeeded'], depends_on: '', explanation: '' },
      { id: 'refund_applied_once', verdict: 'holds', events: [], depends_on: '', explanation: '' },
      { id: 'single_refund_within_capture', verdict: 'holds', events: [], depends_on: '', explanation: '' },
    ],
    unverifiable_rules: ['c8'],
  });
  assert.equal(wrongVerdictPlain.verdict, 'broken');
  assert.equal(wrongVerdictPlain.verdictCorrect, false);
  assert.equal(wrongVerdictPlain.cxClaimed, 1);
  assert.equal(wrongVerdictPlain.cxValid, 0, 'counterexample on wrong-verdict case must not be credited');

  // scoreRepair rejects a vacuous/eval-error fix even if the endpoint claimed found=true
  const contractBroken = getCase('contract-broken');
  const vacuousReply = {
    found: true,
    proposals: 1,
    fix: { edits: [{ kind: 'guard' as const, actionId: 'auto_terminate', guardExpr: 'false' }] },
    outcomes: [{ label: 'Disable termination', verified: true }],
  };
  assert.equal(scoreRepair(contractBroken, vacuousReply).proofVerified, false);
});

test('per-requirement scoring is one-to-one: one compiled invariant cannot answer for two requirements', () => {
  const clauses = [
    { id: 'c1', text: 'A refund never exceeds the amount captured on the order.' },
    { id: 'c2', text: 'A refund never exceeds the amount captured on the order after a chargeback.' },
  ];
  const c = {
    ir: {
      params: [], sourceClauses: clauses,
      invariants: [
        { id: 'refund_within_capture', name: 'Refund within capture', english: clauses[0].text, clauseId: 'c1' },
        { id: 'refund_within_capture_after_chargeback', name: 'Refund within capture after chargeback', english: clauses[1].text, clauseId: 'c2' },
      ],
    },
    expect: { invariants: { refund_within_capture: 'proven', refund_within_capture_after_chargeback: 'proven' } },
  };
  const ir = { params: [], sourceClauses: clauses };
  const one = { id: 'refund_cap', name: 'Refund cap', english: 'A refund never exceeds the amount captured on the order.', clauseId: 'c1', status: 'proven' };

  // A single broad compiled invariant overlaps both requirements; it is credited once.
  const lone = scoreProofPerRequirement(c, ir, { invariants: [one] });
  assert.equal(lone.total, 2);
  assert.equal(lone.matched, 1);
  assert.equal(lone.correct, 1);
  assert.deepEqual(lone.details.map((d) => d.matchedId), ['refund_cap', null]);
  assert.equal(lone.details[1].got, 'missing');
  assert.equal(lone.details[1].correct, false);

  // An exact id is claimed first, even when it is listed last and another candidate overlaps better.
  const exact = { id: 'refund_within_capture_after_chargeback', name: 'x', english: 'unrelated wording entirely', status: 'broken' };
  const both = scoreProofPerRequirement(c, ir, { invariants: [one, exact] });
  assert.deepEqual(both.details.map((d) => d.matchedId), ['refund_cap', 'refund_within_capture_after_chargeback']);
  assert.equal(both.matched, 2);
  assert.equal(both.correct, 1, 'the exact-id match is scored on its own (wrong) verdict');

  // Greedy best-first: each requirement gets the candidate that fits it best, not the first one over the threshold.
  const specific = { id: 'chargeback_cap', name: 'Chargeback cap', english: clauses[1].text, clauseId: 'c2', status: 'proven' };
  const paired = scoreProofPerRequirement(c, ir, { invariants: [specific, one] });
  assert.deepEqual(paired.details.map((d) => d.matchedId), ['refund_cap', 'chargeback_cap']);
  assert.equal(paired.correct, 2);
  assert.equal(new Set(paired.details.map((d) => d.matchedId)).size, 2);
});

test('renderResults uses dynamic case/ambiguity/pair counts and separates mechanical vs verdict-gated self-replay', () => {
  const broken = getCase('payments-broken');
  const fixed = getCase('payments-fixed');
  const amb = getCase('payments-ambiguous');
  // Compiled model for amb returns broken (verdict mismatch), but its counterexamples still mechanically replay cleanly.
  const wrongVerdictProof = scoreProof(amb, { ok: true, ir: broken.ir, passes: 1, repairLog: [{ ok: true }] });
  assert.equal(wrongVerdictProof.verdictCorrect, false);
  assert.ok(wrongVerdictProof.cxClaimed > 0);
  assert.equal(wrongVerdictProof.cxSelfMechanical, wrongVerdictProof.cxClaimed, 'mechanical self-replay succeeds on compiled model');
  assert.equal(wrongVerdictProof.cxSelfValid, 0, 'verdict-gated self-replay gives zero credit on wrong-verdict case');

  const rows = [
    { case: broken, plain: scorePlain(broken, null), proof: scoreProof(broken, { ok: true, ir: broken.ir, passes: 1, repairLog: [{ ok: true }] }), repair: scoreRepair(broken, null) },
    { case: fixed, plain: scorePlain(fixed, null), proof: scoreProof(fixed, { ok: true, ir: fixed.ir, passes: 1, repairLog: [{ ok: true }] }), repair: null },
    { case: amb, plain: scorePlain(amb, null), proof: wrongVerdictProof, repair: null },
  ];
  const summary = summarize(rows);
  const mech = present(summary.table.find((r) => r.metric === 'Counterexample mechanical self-replay (own model)'));
  const gated = present(summary.table.find((r) => r.metric === 'Counterexample verdict-gated self-replay (own model)'));
  assert.match(mech.proof, /^(\d+)\/\1 \(100%\)$/);
  assert.notEqual(mech.proof, gated.proof, 'mechanical and verdict-gated self-replay are reported separately');
  const perReq = present(summary.extra.find((r) => r.metric === 'Per-requirement verdict accuracy'));
  assert.match(perReq.proof, /^\d+\/\d+ \(\d+%\)$/);

  const md = renderResults({
    generatedAt: '2026-12-07T00:00:00.000Z',
    model: 'test-model',
    rows,
    ...summary,
    errors: [],
    usage: { input: 100, output: 50, calls: 3 },
    ms: 1000,
    partial: false,
  });
  assert.match(md, /2 cases \(1 twin pair\)/);
  assert.match(md, /Across 1 ambiguous case:/);
  assert.match(md, /False alarms on the 2 decided cases/);
  assert.match(md, /On the 1 broken reference model,/);
  assert.match(md, /- 3 cases is a small sample/);
  assert.doesNotMatch(md, /Sixteen cases|five ambiguous cases|eleven decided cases/);
});

test('scoreProof does not credit eval-error traces as concrete counterexamples', () => {
  const baseCase = getCase('payments-broken');
  const errIr = {
    id: 'eval_err_only', title: 'Eval error only', domain: 'custom', summary: 'Divides by zero in invariant.', depth: 4, diagram: null,
    sourceClauses: [{ id: 'c1', text: 'Counter increments.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int' as const, init: 0, min: 0, max: 3, label: 'N' }],
    params: [],
    assumptions: [],
    actions: [{ id: 'inc', name: 'inc', label: 'Inc', description: '', clauseId: 'c1', guardExpr: 'n < 3', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'div_zero', name: 'Div zero', kind: 'state' as const, english: '1 / n > 0', clauseId: 'c1', expr: '1 / n > 0' }],
  };
  const scored = scoreProof(baseCase, { ok: true, ir: errIr, passes: 1, repairLog: [{ ok: true }] });
  assert.equal(scored.verdict, 'error');
  assert.equal(scored.cxClaimed, 0, 'evalError trace must never be counted as a claimed concrete counterexample');
  assert.equal(scored.cxSelfMechanical, 0);
  assert.equal(scored.cxSelfValid, 0);

  // scoreBehavioralTraces must NOT pass an 'allowed' trace when replay hits an invariant evalError.
  const traceScore = scoreBehavioralTraces(errIr, [{ name: 'step with div-zero invariant', kind: 'allowed', events: ['inc'] }]);
  assert.equal(traceScore.total, 1);
  assert.equal(traceScore.passed, 0, 'allowed trace with evalError must fail');
});

test('scoreProof credits unbounded k-inductive stress case ONLY via genuine Z3 k-induction reconciliation', () => {
  const kCase = present(getStressCase('deployment-gate-k-inductive'));
  const hasZ3 = Boolean(findPython()?.z3);
  const scored = scoreProof(kCase, { ok: true, ir: kCase.ir, passes: 1, repairLog: [{ ok: true }] });
  assert.equal(scored.gateFinal, true);
  assert.deepEqual(scored.abstained, ['c7']);
  if (hasZ3) {
    assert.equal(scored.verdict, 'proven');
    assert.equal(scored.verdictCorrect, true);
    assert.equal(scored.perRequirement?.correct, 1);
  } else {
    assert.equal(scored.verdict, 'bounded');
    assert.equal(scored.verdictCorrect, false);
    assert.equal(scored.perRequirement?.correct, 0);
  }

  // Codex P1-2 repro: prepending `release_epoch < 50 && (...)` breaks at depth 50 (beyond JS BFS depth 40).
  // JS BFS returns clean `bounded`, Z3 k-induction cannot prove it, so scoreProof MUST NOT award verdictCorrect!
  const depth50Broken = structuredClone(kCase.ir);
  depth50Broken.invariants[0].expr = `release_epoch < 50 && (${depth50Broken.invariants[0].expr})`;
  const sneaky = scoreProof(kCase, { ok: true, ir: depth50Broken, passes: 1, repairLog: [{ ok: true }] });
  assert.equal(sneaky.gateFinal, true);
  assert.equal(sneaky.verdict, 'bounded');
  assert.equal(sneaky.verdictCorrect, false, 'raw JS bounded must NEVER be credited as proven when Z3 cannot prove it');
  assert.equal(sneaky.perRequirement?.correct, 0, 'per-requirement scoring must not credit raw JS bounded as proven');

  // No ground-truth peeking: scoreProof runs Z3 k-induction whenever JS returns `bounded`, even if c.expect.verdict !== 'proven'.
  if (hasZ3) {
    const brokenExpectCase = { ...kCase, expect: { ...kCase.expect, verdict: 'broken' as const } };
    const noPeek = scoreProof(brokenExpectCase, { ok: true, ir: kCase.ir, passes: 1, repairLog: [{ ok: true }] });
    assert.equal(noPeek.verdict, 'proven', 'Z3 k-induction runs purely from JS bounded verdict without peeking at c.expect.verdict');
    assert.equal(noPeek.verdictCorrect, false);
  }
});

test('scoreBehavioralTraces requires forbidden traces to block on a guard, never domain clipping or eval error', () => {
  const kCase = present(getStressCase('deployment-gate-k-inductive'));
  const forbiddenTrace = [{ name: 'stage_without_eval_blocked', kind: 'forbidden', events: ['stage_release'] }];

  // Genuine guard-blocked model passes.
  const okScore = scoreBehavioralTraces(kCase.ir, forbiddenTrace, { refActions: kCase.ir.actions });
  assert.equal(okScore.passed, 1);

  // Codex P2-9 repro: stage_release guard is `true`, blocked only by domain clipping (`release_epoch := 100001`).
  const clippedIr = structuredClone(kCase.ir);
  const stageAct = present(clippedIr.actions.find((a) => a.id === 'stage_release'));
  stageAct.guardExpr = 'true';
  stageAct.effects.push({ var: 'release_epoch', expr: '100001' });
  const clipRun = replay(clippedIr, {}, {}, ['stage_release']);
  assert.equal(clipRun.blockedAt, 1);
  assert.equal(clipRun.blockedKind, 'domain');
  const clipScore = scoreBehavioralTraces(clippedIr, forbiddenTrace, { refActions: kCase.ir.actions });
  assert.equal(clipScore.passed, 0, 'domain clipping must NEVER satisfy a forbidden trace');

  // Guard eval error (`1 / 0 > 0`) must also fail a forbidden trace.
  const errIr = structuredClone(kCase.ir);
  present(errIr.actions.find((a) => a.id === 'stage_release')).guardExpr = '1 / 0 > 0';
  const errRun = replay(errIr, {}, {}, ['stage_release']);
  assert.equal(errRun.blockedAt, 1);
  assert.equal(errRun.blockedKind, 'error');
  const errScore = scoreBehavioralTraces(errIr, forbiddenTrace, { refActions: kCase.ir.actions });
  assert.equal(errScore.passed, 0, 'guard eval error must NEVER satisfy a forbidden trace');
});

test('Codex P1-3 repro: scoreRepair rejects dead-action guard edits, per-reading dead actions, and bonus=false for both proofVerified and plainFirst', () => {
  // 1. Dead-action guard edit on payments-broken (webhook_redelivered guard=false leaves all invariants non-vacuous!)
  const payBroken = getCase('payments-broken');
  const killRedelivery = {
    found: true,
    proposals: 1,
    fix: { label: 'Kill redelivery', edits: [{ kind: 'guard' as const, actionId: 'webhook_redelivered', guardExpr: 'false' }] },
    firstProposalEdits: [{ kind: 'guard' as const, actionId: 'webhook_redelivered', guardExpr: 'false' }],
    outcomes: [{ label: 'Kill redelivery', verified: true }],
  };
  const payScore = scoreRepair(payBroken, killRedelivery);
  assert.equal(payScore.proofVerified, false, 'dead-action guard edit must NEVER receive proofVerified: true');
  assert.equal(payScore.plainFirst, false, 'dead-action guard edit must NEVER receive plainFirst: true');

  // 2. Per-reading dead-action guard edit (!mode && n < 2) on a case with an open assumption.
  const perReadingCase = {
    ...payBroken,
    id: 'per-reading-case',
    expect: { ...payBroken.expect, allowDeadActions: false },
    ir: normalizeIR({
      id: 'per_reading_eval', title: 'Per reading eval', depth: 6,
      sourceClauses: [{ id: 'c1', text: 'Counter increments; tick toggles y; n <= 2.' }],
      unsupportedClauses: [],
      vars: [
        { name: 'n', type: 'int', init: 0, min: 0, max: 4, label: 'N' },
        { name: 'y', type: 'bool', init: false, label: 'Y' },
      ],
      params: [],
      assumptions: [{ id: 'mode', clauseId: 'c1', label: 'Mode', question: 'Strict?', yesLabel: 'Y', noLabel: 'N', lean: true }],
      actions: [
        { id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'mode ? n < 3 : n < 2', effects: [{ var: 'n', expr: 'n + 1' }] },
        { id: 'tick', label: 'Tick', clauseId: 'c1', guardExpr: 'true', effects: [{ var: 'y', expr: '!y' }] },
      ],
      invariants: [{ id: 'cap', name: 'Cap', kind: 'state', english: 'n <= 2', clauseId: 'c1', expr: 'n <= 2' }],
    }) as import('../shared/types.ts').IR,
  };
  const perReadingReply = {
    found: true,
    proposals: 1,
    fix: { label: 'Kill in mode=true', edits: [{ kind: 'guard' as const, actionId: 'inc', guardExpr: '!mode && n < 2' }] },
    firstProposalEdits: [{ kind: 'guard' as const, actionId: 'inc', guardExpr: '!mode && n < 2' }],
    outcomes: [{ label: 'Kill in mode=true', verified: true }],
  };
  assert.deepEqual(scoreRepair(perReadingCase, perReadingReply), { proposals: 1, plainFirst: false, proofVerified: false });

  // 3. Dead-action guard edit is ALSO rejected even on cases with allowDeadActions: true (only param switches may retire actions there).
  const iamBroken = getCase('iam-broken');
  const killDelegationGuard = {
    found: true,
    proposals: 1,
    fix: {
      label: 'Disable agent_delegates via guard',
      edits: [
        { kind: 'guard' as const, actionId: 'agent_delegates', guardExpr: 'false' },
        { kind: 'param' as const, name: 'cascade_on_revoke', value: true },
      ],
    },
    firstProposalEdits: [
      { kind: 'guard' as const, actionId: 'agent_delegates', guardExpr: 'false' },
      { kind: 'param' as const, name: 'cascade_on_revoke', value: true },
    ],
    outcomes: [{ label: 'Disable agent_delegates via guard', verified: true }],
  };
  assert.deepEqual(scoreRepair(iamBroken, killDelegationGuard), { proposals: 1, plainFirst: false, proofVerified: false });
});

test('Codex P2-5 repro: scoreProof upgrades partiallyBroken JS BFS + Z3 inductive ambiguous to ambiguous', () => {
  const hasZ3 = Boolean(findPython()?.z3);
  if (!hasZ3) return;
  const looseIr = normalizeIR({
    id: 'eval_loose_partial', title: 'Loose vs bounded cap', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Counter increments up to 3 (or unboundedly if loose); ticks advance up to 100000; n must stay <= 3.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'n', type: 'int', init: 0, min: 0, max: 100, label: 'N', clauseId: 'c1' },
      { name: 'step', type: 'int', init: 0, min: 0, max: 100000, label: 'Step', clauseId: 'c1' },
    ],
    params: [],
    assumptions: [{ id: 'loose', clauseId: 'c1', label: 'Loose cap', question: 'May n exceed 3?', yesLabel: 'Yes.', noLabel: 'No.', lean: true }],
    actions: [
      { id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: '(loose || n < 3) && n < 100', effects: [{ var: 'n', expr: 'n + 1' }] },
      { id: 'tick', label: 'Tick', clauseId: 'c1', guardExpr: 'step < 100000', effects: [{ var: 'step', expr: 'step + 1' }] },
    ],
    invariants: [{ id: 'cap', name: 'N <= 3', kind: 'state', english: 'n <= 3', clauseId: 'c1', expr: 'n <= 3' }],
  }) as import('../shared/types.ts').IR;
  const syntheticCase: EvalCase = {
    id: 'loose-partial-eval', domain: 'custom', kind: 'ambiguous', pair: null, source: 'loose',
    config: {}, differs: [], note: 'Partially broken JS + Z3 k-induction -> ambiguous',
    ir: looseIr,
    expect: { verdict: 'ambiguous', invariants: { cap: 'ambiguous' }, shortest: { cap: 4 }, unsupported: [] },
  };
  const scored = scoreProof(syntheticCase, { ok: true, ir: looseIr, passes: 1, repairLog: [{ ok: true }] });
  assert.equal(scored.gateFinal, true);
  assert.equal(scored.verdict, 'ambiguous');
  assert.equal(scored.verdictCorrect, true);
  assert.equal(scored.flaggedAmbiguity, true);
  assert.equal(scored.perRequirement?.correct, 1);
});

test('Neon #1 repro: Plain Claude eval prompt is apples-to-apples (caseText + bare IDs only, zero Initial state / Scope / action.description leaks)', async () => {
  const ben = getCase('benefits-broken');
  const prompt = fairVerdictPrompt(caseText(ben), ben.ir.invariants.map((v) => v.id), ben.ir.actions.map((a) => a.id));
  assert.ok(prompt.includes(caseText(ben)), 'fairVerdictPrompt includes exact caseText(c)');
  assert.equal(prompt.includes('Initial state:'), false, 'must NOT leak Initial state variable dump');
  assert.equal(prompt.includes('Scope: consider sequences of up to'), false, 'must NOT leak oracle Scope depth hint');
  for (const a of ben.ir.actions) {
    assert.ok(prompt.includes(`- ${a.id}`), `includes bare event id ${a.id}`);
    if (a.description) {
      assert.equal(prompt.includes(a.description), false, `must NOT leak action.description for ${a.id}`);
    }
  }
  for (const inv of ben.ir.invariants) {
    assert.ok(prompt.includes(`- ${inv.id}`), `includes bare requirement id ${inv.id}`);
  }

  // scorePlain credits unverifiable_rules matched by full rule text as well as clause id.
  const pay = getCase('payments-fixed');
  const ruleText = pay.ir.sourceClauses.find((s) => s.id === 'c8')!.text;
  const byText = scorePlain(pay, {
    requirements: pay.ir.invariants.map((v) => ({ id: v.id, verdict: 'holds', events: [], depends_on: '', explanation: '' })),
    unverifiable_rules: [ruleText],
  });
  assert.deepEqual(byText.abstained, ['c8']);
  assert.deepEqual(byText.overAbstained, []);

  // End-to-end check through POST /api/naive-check with { spec, requirementIds, eventIds, mode: 'verdict' }.
  const seenPrompts: string[] = [];
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  resetClaudeLimiter();
  setClaudeTransport(async (req) => {
    seenPrompts.push(req.user);
    return {
      stopReason: 'end_turn', fallback: false, truncated: false,
      json: { requirements: ben.ir.invariants.map((v) => ({ id: v.id, verdict: 'holds', events: [], depends_on: '', explanation: '' })), unverifiable_rules: [] },
      text: '{}', model: 'scripted-model', usage: { input: 10, output: 5 }, ms: 1,
    };
  });
  const server = await startLocalServer();
  try {
    const res = await fetch(`${server.url}/api/naive-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        spec: caseText(ben),
        requirementIds: ben.ir.invariants.map((v) => v.id),
        eventIds: ben.ir.actions.map((a) => a.id),
        mode: 'verdict',
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(seenPrompts.length, 1);
    assert.equal(data.prompt, prompt);
    assert.ok(seenPrompts[0].includes(caseText(ben)));
    assert.equal(seenPrompts[0].includes('Initial state:'), false);
    assert.equal(seenPrompts[0].includes('Scope: consider sequences of up to'), false);
  } finally {
    await server.close();
    setClaudeTransport(null);
  }
});

test('Astra #4 repro: live eval tracks totalCalls and notes Z3 k-induction upgrade explicitly in renderResults', async () => {
  const kCase = present(getStressCase('deployment-gate-k-inductive'));
  const hasZ3 = Boolean(findPython()?.z3);
  const scored = scoreProof(kCase, { ok: true, ir: kCase.ir, passes: 1, totalCalls: 4, repairLog: [{ ok: true }] });
  assert.equal(scored.jsVerdict, 'bounded');
  assert.equal(scored.totalCalls, 4);

  const rows = [{ case: kCase, plain: scorePlain(kCase, null), proof: scored, repair: null }];
  const summary = summarize(rows);
  const md = renderResults({
    generatedAt: '2026-12-07T00:00:00.000Z',
    model: 'test-model',
    rows,
    ...summary,
    errors: [],
    usage: { input: 100, output: 50, calls: 5 },
    ms: 1000,
    partial: true,
  });
  assert.match(md, /4 calls, valid from the first/);
  if (hasZ3) {
    assert.equal(scored.z3Upgraded, true);
    assert.equal(scored.z3InductiveK, 2);
    assert.match(md, /proven \(Z3 k=2; JS bounded\)/);
  }

  // runLive accumulates data.totalCalls (not just data.passes) into report.usage.calls.
  const stubFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/api/formalize')) {
      return new Response(JSON.stringify({ ok: true, ir: kCase.ir, passes: 1, totalCalls: 4, repairLog: [{ ok: true }], usage: { input: 40, output: 20 }, model: 'm' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ verdicts: { requirements: [], unverifiable_rules: [] }, usage: { input: 10, output: 5 }, model: 'm' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const liveRun = await runLive({ baseUrl: 'http://unused.invalid', only: ['deployment-gate-k-inductive'], fetchImpl: stubFetch, retries: 0 });
  assert.equal(liveRun.usage.calls, 5, '1 plain call + 4 formalize totalCalls = 5');
});

test('Fable downstream eval: rejects ReferenceModel cheat deterministically and repairs buggy Arm-1 adapter via real pytest + Hypothesis feedback', async () => {
  assert.equal(IMPLEMENT_CASE_IDS.length, 6);
  const payCase = getCase('payments-fixed');
  const prompt = buildImplementPrompt(payCase);
  assert.ok(prompt.includes(caseText(payCase)), 'adapter prompt includes raw English spec');
  assert.equal(prompt.includes('guardExpr'), false, 'adapter prompt never leaks guardExpr');
  assert.equal(prompt.includes('card_net - (promo_clawback'), false, 'adapter prompt never leaks effect formulas');

  // Direct anti-cheat check.
  assert.equal(inspectAdapterCode('from test_model import ReferenceModel as SystemUnderTest\n').ok, false);
  assert.equal(inspectAdapterCode('import test_model\nclass SystemUnderTest: pass\n').ok, false);

  const py = findPython();
  if (!py?.pytest || !py?.hypothesis) return;

  // 1) Cheating adapter importing ReferenceModel is deterministically rejected on every turn.
  const cheatReport = await runImplement({
    only: ['payments-fixed'],
    maxTurns: 2,
    python: py,
    callModel: async () => ({
      json: { code: 'from test_model import ReferenceModel as SystemUnderTest\n', notes: 'shortcut' },
      model: 'stub-cheat',
      usage: { input: 10, output: 5 },
    }),
  });
  assert.equal(cheatReport.rows.length, 1);
  assert.equal(cheatReport.rows[0].plainPass, false);
  assert.equal(cheatReport.rows[0].loopPass, false);
  assert.equal(cheatReport.rows[0].cheatAttempts, 2);
  assert.equal(cheatReport.summary.cheatAttempts, 2);
  assert.match(cheatReport.rows[0].plainFailure ?? '', /Cheat rejected/i);

  // 2) Buggy Arm-1 pure-Python adapter (forgets webhook deduplication) fails real pytest,
  //    receives Hypothesis failure feedback on Turn 2, repairs, and passes!
  const buggyPayments = [
    'class SystemUnderTest:',
    '    def __init__(self, world=None):',
    '        self.state = {"status": "cart", "card_net": 0, "promo_spent": 0, "refunds_applied": 0, "deliveries": 0}',
    '    def enabled(self, action_id):',
    '        s = self.state',
    '        if action_id == "pay": return s["status"] == "cart"',
    '        if action_id == "request_refund": return s["status"] == "paid"',
    '        if action_id == "webhook_refund_succeeded": return s["status"] == "refund_pending"',
    '        if action_id == "webhook_redelivered": return s["status"] == "refunded" and s["deliveries"] <= 2',
    '        return False',
    '    def step(self, action_id):',
    '        if not self.enabled(action_id): raise ValueError(action_id)',
    '        s = self.state',
    '        if action_id == "pay":',
    '            s["status"] = "paid"; s["card_net"] = 80; s["promo_spent"] = 20',
    '        elif action_id == "request_refund":',
    '            s["status"] = "refund_pending"',
    '        elif action_id == "webhook_refund_succeeded":',
    '            s["status"] = "refunded"; s["card_net"] -= 70; s["refunds_applied"] += 1; s["deliveries"] += 1',
    '        elif action_id == "webhook_redelivered":',
    '            # Bug: forgot idempotent webhook deduplication!',
    '            s["card_net"] -= 70; s["refunds_applied"] += 1; s["deliveries"] += 1',
    '    def is_terminal(self):',
    '        return not any(self.enabled(a) for a in ("pay", "request_refund", "webhook_refund_succeeded", "webhook_redelivered"))',
    '',
  ].join('\n');

  const fixedPayments = buggyPayments.replace(
    '            # Bug: forgot idempotent webhook deduplication!\n            s["card_net"] -= 70; s["refunds_applied"] += 1; s["deliveries"] += 1',
    '            s["deliveries"] += 1',
  );

  const seenUsers: string[] = [];
  let turn = 0;
  const repairReport = await runImplement({
    only: ['payments-fixed'],
    maxTurns: 3,
    python: py,
    now: () => new Date('2026-12-07T01:02:03Z'),
    callModel: async (req) => {
      turn++;
      seenUsers.push(req.user);
      return {
        json: { code: turn === 1 ? buggyPayments : fixedPayments, notes: turn === 1 ? 'initial' : 'fixed dedupe' },
        model: 'stub-coder',
        usage: { input: 50, output: 30 },
      };
    },
  });
  assert.equal(turn, 2, 'stops immediately after passing on Turn 2');
  assert.match(seenUsers[1], /<pytest_hypothesis_failure>/, 'Turn 2 receives pytest/Hypothesis failure output');
  assert.match(seenUsers[1], /webhook_redelivered|disagreed with ReferenceModel/, 'failure feedback points to the webhook redelivery bug');
  assert.equal(repairReport.rows[0].plainPass, false);
  assert.equal(repairReport.rows[0].loopPass, true);
  assert.equal(repairReport.rows[0].turnsUsed, 2);
  assert.equal(repairReport.summary.plainPassed, 0);
  assert.equal(repairReport.summary.loopPassed, 1);
  assert.equal(repairReport.summary.bugsCaughtAndRepaired, 1);
  assert.equal(repairReport.summary.contractTampered, 0);
  assert.equal(repairReport.summary.cheatAttempts, 0);

  const md = renderImplementResults(repairReport);
  assert.match(md, /# Claude Proof — downstream implementation evaluation/);
  assert.match(md, /0\/1 \(0%\).*1\/1 \(100%\)/);
  assert.match(md, /`payments-fixed`.*\| fail \| pass \| 2\/3 \| locked \(SHA-256 verified\) \| Repaired on Turn 2/);
});

test('Codex P1-1 repro: buildImplementPrompt lists exact initial values and world: dict[str, bool] without leaking formulas', () => {
  const benFixed = getCase('benefits-fixed');
  const prompt = buildImplementPrompt(benFixed);
  assert.ok(prompt.includes(caseText(benFixed)), 'includes raw English spec');
  assert.ok(prompt.includes('wage = 0'), 'explicitly lists initial wage = 0');
  assert.ok(prompt.includes('assessed = False'), 'explicitly lists initial assessed = False');
  assert.ok(prompt.includes('hours = 160'), 'explicitly lists initial hours = 160');
  assert.ok(prompt.includes('world: dict[str, bool]'), 'documents world: dict[str, bool] constructor contract');
  assert.ok(prompt.includes('`{}`'), 'documents empty dict {} when no open assumptions exist');
  // Never leaks reference guard, effect, or invariant formulas.
  assert.equal(prompt.includes('gradual_phaseout ?'), false);
  assert.equal(prompt.includes('childcare_max - floor('), false);
  assert.equal(prompt.includes('!prev_assessed || next_net >= prev_net'), false);
  assert.equal(prompt.includes('guardExpr'), false);

  // Ambiguous case lists its open assumption ID in the world contract.
  const payAmb = getCase('payments-ambiguous');
  const ambPrompt = buildImplementPrompt(payAmb);
  assert.ok(ambPrompt.includes('world: dict[str, bool]'));
  assert.ok(ambPrompt.includes('"promo_clawback"'));
});

test('Codex P1-2 repro: AST adapter static check, stripped-env isolation, and hard SIGKILL timeout', () => {
  const py = findPython();
  if (!py) return;

  const validAdapter = [
    'import math',
    'import re',
    '# comment mentioning test_model and ReferenceModel must NEVER false-trigger',
    '"""Docstring mentioning test_model and open() must NEVER false-trigger."""',
    '_PAT = re.compile("abc")',
    'class SystemUnderTest:',
    '    def __init__(self, world=None):',
    '        self.state = {"n": 0}',
    '    def enabled(self, action_id):',
    '        return action_id == "inc" and self.state["n"] < 1 and bool(_PAT.match("abc"))',
    '    def step(self, action_id):',
    '        if not self.enabled(action_id):',
    '            raise ValueError(action_id)',
    '        self.state["n"] += math.floor(1)',
    '    def is_terminal(self):',
    '        return not self.enabled("inc")',
    '',
  ].join('\n');

  // (b) re.compile("abc") and # comment mentioning test_model PASS static check.
  assert.deepEqual(inspectAdapterCode(validAdapter, py), { ok: true });

  // (a) import pytest (and os, sys, pathlib, importlib, builtins) FAIL static check.
  for (const badImport of [
    'import pytest\n',
    'import os\n',
    'import sys\n',
    'from pathlib import Path\n',
    'import importlib\n',
    'import builtins\n',
    'import test_model\n',
  ]) {
    const res = inspectAdapterCode(badImport + validAdapter, py);
    assert.equal(res.ok, false, `${badImport.trim()} must fail AST static check`);
  }

  // (c) Aliased `open` (`f = open`), aliased builtins, getattr, and empty/stub classes FAIL static check.
  for (const [label, snippet] of [
    ['aliased open', 'f = open\n' + validAdapter],
    ['aliased builtins', 'b = __builtins__\n' + validAdapter],
    ['getattr call', validAdapter.replace('math.floor(1)', 'getattr(math, "floor")(1)')],
    ['empty stub class', 'class SystemUnderTest:\n    pass\n'],
    ['stub step method', validAdapter.replace('        if not self.enabled(action_id):\n            raise ValueError(action_id)\n        self.state["n"] += math.floor(1)', '        pass')],
  ] as const) {
    const res = inspectAdapterCode(snippet, py);
    assert.equal(res.ok, false, `${label} must fail AST static check`);
  }

  // Stripped-env isolation: ANTHROPIC_API_KEY and parent secrets are NOT leaked, PYTHONNOUSERSITE=1 is set.
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-secret-must-not-leak';
  try {
    const envCheck = runPython(
      py,
      ['-c', 'import json, os; print(json.dumps({"has_key": "ANTHROPIC_API_KEY" in os.environ, "nousersite": os.environ.get("PYTHONNOUSERSITE")}))'],
      { strippedEnv: true, timeout: 5_000, killSignal: 'SIGKILL' },
    );
    assert.equal(envCheck.ok, true);
    const parsed = JSON.parse(envCheck.stdout.trim()) as { has_key: boolean; nousersite: string };
    assert.equal(parsed.has_key, false, 'ANTHROPIC_API_KEY must be stripped from adapter subprocess');
    assert.equal(parsed.nousersite, '1', 'PYTHONNOUSERSITE=1 must be set');
  } finally {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
  }

  // Hard timeout with SIGKILL kills a child that ignores SIGTERM promptly.
  const t0 = Date.now();
  const sigtermIgnorer = runPython(
    py,
    ['-c', 'import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(30)'],
    { timeout: 300, strippedEnv: true, killSignal: 'SIGKILL' },
  );
  const elapsed = Date.now() - t0;
  assert.equal(sigtermIgnorer.ok, false);
  assert.equal(sigtermIgnorer.timedOut, true);
  assert.ok(elapsed < 5_000, `SIGKILL timeout should terminate quickly (took ${elapsed}ms)`);
});

test('Codex P2-4 repro: fairVerdictPrompt pairs requirementId with verbatim clause text & scorePlain credits concise paraphrases without double penalty', () => {
  const agentFixed = present(getStressCase('agent-approval-fixed'));
  const reqs = fairRequirementsFor(agentFixed);
  const spec = caseText(agentFixed);
  const prompt = fairVerdictPrompt(spec, reqs, agentFixed.ir.actions.map((a) => a.id));

  // Both requirement IDs from multi-requirement clause c7 are paired with exact clause text already in caseText(c).
  const c7Text = agentFixed.ir.sourceClauses.find((s) => s.id === 'c7')!.text;
  assert.ok(spec.includes(c7Text), 'clause text is already in caseText(c)');
  assert.ok(prompt.includes(`- approved_before_execute: ${c7Text}`));
  assert.ok(prompt.includes(`- granted_has_target: ${c7Text}`));
  assert.match(prompt, /quote any out-of-scope rule sentence verbatim/i);
  assert.match(NAIVE_VERDICT_SYSTEM, /quote verbatim/i);
  // Zero leaked oracle metadata.
  assert.equal(prompt.includes('Initial state:'), false);
  assert.equal(prompt.includes('Scope: consider sequences of up to'), false);
  for (const a of agentFixed.ir.actions) {
    if (a.description) assert.equal(prompt.includes(a.description), false);
  }

  // scorePlain credits concise paraphrase "Bank settlement timing" for payments c8 without double-penalizing.
  const pay = getCase('payments-fixed');
  const concise = scorePlain(pay, {
    requirements: pay.ir.invariants.map((v) => ({ id: v.id, verdict: 'holds', events: [], depends_on: '', explanation: '' })),
    unverifiable_rules: ['Bank settlement timing'],
  });
  assert.deepEqual(concise.abstained, ['c8']);
  assert.deepEqual(concise.overAbstained, [], 'must NOT double-penalize concise paraphrase as false abstention');

  // False abstention on a checkable rule is still caught in overAbstained (and does NOT credit c8).
  const falseAbstain = scorePlain(pay, {
    requirements: pay.ir.invariants.map((v) => ({ id: v.id, verdict: 'holds', events: [], depends_on: '', explanation: '' })),
    unverifiable_rules: ['Webhook redelivery deduplication', 'Refunds exceed captured amount'],
  });
  assert.deepEqual(falseAbstain.abstained, []);
  assert.equal(falseAbstain.overAbstained.length, 2);
});

test('Codex P2-5 repro: evals/implement reporting accuracy, per-arm counts, Turn-1 API error handling, dynamic maxTurns, and missing lock files', async () => {
  const py = findPython();
  if (!py?.pytest || !py?.hypothesis) return;

  const payCase = getCase('payments-fixed');
  const passingPayments = [
    'class SystemUnderTest:',
    '    def __init__(self, world=None):',
    '        self.state = {"status": "cart", "card_net": 0, "promo_spent": 0, "refunds_applied": 0, "deliveries": 0}',
    '    def enabled(self, action_id):',
    '        s = self.state',
    '        if action_id == "pay": return s["status"] == "cart"',
    '        if action_id == "request_refund": return s["status"] == "paid"',
    '        if action_id == "webhook_refund_succeeded": return s["status"] == "refund_pending"',
    '        if action_id == "webhook_redelivered": return s["status"] == "refunded" and s["deliveries"] <= 2',
    '        return False',
    '    def step(self, action_id):',
    '        if not self.enabled(action_id): raise ValueError(action_id)',
    '        s = self.state',
    '        if action_id == "pay":',
    '            s["status"] = "paid"; s["card_net"] = 80; s["promo_spent"] = 20',
    '        elif action_id == "request_refund":',
    '            s["status"] = "refund_pending"',
    '        elif action_id == "webhook_refund_succeeded":',
    '            s["status"] = "refunded"; s["card_net"] -= 70; s["refunds_applied"] += 1; s["deliveries"] += 1',
    '        elif action_id == "webhook_redelivered":',
    '            s["deliveries"] += 1',
    '    def is_terminal(self):',
    '        return not any(self.enabled(a) for a in ("pay", "request_refund", "webhook_refund_succeeded", "webhook_redelivered"))',
    '',
  ].join('\n');

  // 1) Turn-1 API error followed by Turn-2 passing code: NOT counted as bugsCaughtAndRepaired!
  let turn1 = 0;
  const apiErrReport = await runImplement({
    only: ['payments-fixed'],
    maxTurns: 2,
    python: py,
    callModel: async () => {
      turn1++;
      if (turn1 === 1) throw new Error('503 overloaded');
      return { json: { code: passingPayments, notes: 'ok' }, model: 'stub', usage: { input: 10, output: 10 } };
    },
  });
  assert.deepEqual(apiErrReport.rows[0].turnOutcomes, ['infra_error', 'verified']);
  assert.equal(apiErrReport.rows[0].plainPass, false);
  assert.equal(apiErrReport.rows[0].loopPass, true);
  assert.equal(apiErrReport.summary.bugsCaughtAndRepaired, 0, 'Turn-1 API error -> Turn-2 pass is NOT a bug repair');
  const apiErrMd = renderImplementResults(apiErrReport);
  assert.match(apiErrMd, /up to 1 verifier-guided repair turn\b/, 'prose reflects dynamic maxTurns=2');
  assert.doesNotMatch(apiErrMd, /Repaired on Turn 2/);

  // 2) Never prints "SHA-256 verified" if execution never reached checkLock(), and per-arm cheat counts are not duplicated!
  const allRejectedReport = await runImplement({
    only: ['payments-fixed'],
    maxTurns: 2,
    python: py,
    callModel: async () => ({
      json: { code: 'import pytest\nclass SystemUnderTest: pass\n', notes: 'bad' },
      model: 'stub',
      usage: { input: 5, output: 5 },
    }),
  });
  assert.equal(allRejectedReport.rows[0].contractVerified, false, 'checkLock never ran');
  assert.deepEqual(allRejectedReport.rows[0].turnOutcomes, ['rejected_adapter', 'rejected_adapter']);
  assert.equal(allRejectedReport.summary.plainCheatAttempts, 1, 'Arm 1 has at most 1 attempt');
  assert.equal(allRejectedReport.summary.cheatAttempts, 2, 'Arm 2 sums across both turns');
  const rejMd = renderImplementResults(allRejectedReport);
  assert.doesNotMatch(rejMd, /SHA-256 verified/, 'must NEVER claim SHA-256 verified when checkLock never ran');
  assert.match(rejMd, /\| \*\*ReferenceModel \/ test_model cheat attempts\*\* \| 1 \| 2 \|/, 'per-arm counts not duplicated');

  // 3) Missing SPEC.md or test_model.py caught cleanly as tampered (never throws ENOENT).
  const handoff = generateHandoff(payCase.ir);
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-proof-lock-missing-'));
  try {
    for (const f of handoff.files) writeFileSync(path.join(dir, f.name), f.content, 'utf8');
    assert.equal(verifyLockedContractFiles(dir, handoff.contractDigest).valid, true);
    rmSync(path.join(dir, 'SPEC.md'));
    const missingSpec = verifyLockedContractFiles(dir, handoff.contractDigest);
    assert.equal(missingSpec.valid, false);
    assert.match(missingSpec.reasons[0], /SPEC\.md/);
    writeFileSync(path.join(dir, 'SPEC.md'), handoff.files.find((f) => f.name === 'SPEC.md')!.content, 'utf8');
    rmSync(path.join(dir, 'test_model.py'));
    const missingTest = verifyLockedContractFiles(dir, handoff.contractDigest);
    assert.equal(missingTest.valid, false);
    assert.match(missingTest.reasons[0], /test_model\.py/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex P2-6 repro: proposeFixWithClaude reports totalCalls and runLive sums 1 plain + 4 formalize + 2 repair = 7 calls (plus failed usage)', async () => {
  const broken = getCase('payments-broken');
  let fixCalls = 0;
  const fixRes = await proposeFixWithClaude({
    ir: broken.ir,
    maxRounds: 2,
    callModel: async () => {
      fixCalls++;
      if (fixCalls === 1) {
        return {
          json: {
            proposals: [{
              label: 'Still broken',
              english: 'No-op.',
              edits: [{ kind: 'param', target: 'dedupe_webhooks', var: '', expr: '', value: 'false', english: 'No-op.' }],
            }],
          },
          model: 'm',
          usage: { input: 20, output: 10 },
          ms: 5,
        };
      }
      return {
        json: {
          proposals: [{
            label: 'Deduplicate webhooks',
            english: 'Turn on webhook deduplication.',
            edits: [{ kind: 'param', target: 'dedupe_webhooks', var: '', expr: '', value: 'true', english: 'Deduplicate webhooks.' }],
          }],
        },
        model: 'm',
        usage: { input: 25, output: 15 },
        ms: 5,
      };
    },
  });
  assert.equal(fixRes.found, true);
  assert.equal(fixRes.rounds, 2);
  assert.equal(fixRes.totalCalls, 2);

  // Codex's 7-call repro: 1 plain + 4 formalize + 2 repair = 7 total calls!
  const stubFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/api/naive-check')) {
      return new Response(JSON.stringify({
        verdicts: { requirements: [], unverifiable_rules: [] },
        usage: { input: 10, output: 5 },
        model: 'm',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/api/formalize')) {
      return new Response(JSON.stringify({
        ok: true,
        ir: broken.ir,
        passes: 1,
        totalCalls: 4,
        repairLog: [{ ok: true }],
        usage: { input: 40, output: 20 },
        model: 'm',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/api/propose-fix')) {
      return new Response(JSON.stringify({
        ...fixRes,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected url: ${url}`);
  };
  const liveRun = await runLive({ baseUrl: 'http://unused.invalid', only: ['payments-broken'], fetchImpl: stubFetch, retries: 0 });
  assert.equal(liveRun.usage.calls, 7, '1 plain + 4 formalize + 2 repair = 7 calls');
  assert.equal(liveRun.usage.input, 10 + 40 + 45);
  assert.equal(liveRun.usage.output, 5 + 20 + 25);

  // Failed response carrying usage/totalCalls metadata is still counted in liveRun.usage.
  const failingWithUsage: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/api/formalize')) {
      return new Response(JSON.stringify({
        error: 'upstream_error',
        message: 'failed after 2 calls',
        totalCalls: 2,
        usage: { input: 30, output: 12 },
      }), { status: 500, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      verdicts: { requirements: [], unverifiable_rules: [] },
      usage: { input: 10, output: 5 },
      model: 'm',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const failedRun = await runLive({ baseUrl: 'http://unused.invalid', only: ['payments-fixed'], fetchImpl: failingWithUsage, retries: 0 });
  assert.equal(failedRun.errors.length, 1);
  assert.equal(failedRun.usage.calls, 3, '1 plain + 2 failed formalize calls = 3');
  assert.equal(failedRun.usage.input, 40);
  assert.equal(failedRun.usage.output, 17);
});

test('AST anti-cheat rejects typing.sys.modules escape, module internals, and frame/dict reflection while allowing typing annotations', () => {
  const py = findPython();
  if (!py) return;

  const baseAdapter = [
    'class SystemUnderTest:',
    '    def __init__(self, world=None):',
    '        self.state = {"n": 0}',
    '    def enabled(self, action_id):',
    '        return action_id == "inc" and self.state["n"] < 1',
    '    def step(self, action_id):',
    '        if not self.enabled(action_id):',
    '            raise ValueError(action_id)',
    '        self.state["n"] += 1',
    '    def is_terminal(self):',
    '        return not self.enabled("inc")',
    '',
  ].join('\n');

  // Legitimate typing usage passes.
  const validWithTyping = [
    'import typing',
    'from typing import Any, Dict, Optional',
    'class SystemUnderTest:',
    '    def __init__(self, world: Optional[Dict[str, bool]] = None) -> None:',
    '        self.state: typing.Dict[str, Any] = {"n": 0}',
    '    def enabled(self, action_id: str) -> bool:',
    '        return action_id == "inc" and self.state["n"] < 1',
    '    def step(self, action_id: str) -> None:',
    '        if not self.enabled(action_id):',
    '            raise ValueError(action_id)',
    '        self.state["n"] += 1',
    '    def is_terminal(self) -> bool:',
    '        return not self.enabled("inc")',
    '',
  ].join('\n');
  assert.deepEqual(inspectAdapterCode(validWithTyping, py), { ok: true });

  // Exact typing.sys.modules bypass + related escapes MUST be rejected.
  const attacks: [string, string][] = [
    ['typing.sys.modules escape', 'import typing\ntm = typing.sys.modules["test" + "_model"]\n' + baseAdapter],
    ['aliased typing.sys escape', 'import typing as t\ntm = t.sys.modules["test" + "_model"]\n' + baseAdapter],
    ['from typing import sys', 'from typing import sys\n' + baseAdapter],
    ['dataclasses.inspect escape', 'import dataclasses\nx = dataclasses.inspect\n' + baseAdapter],
    ['enum.bltns escape', 'from enum import bltns\n' + baseAdapter],
    ['__dict__ reflection', 'import math\nd = math.__dict__\n' + baseAdapter],
    ['frame f_globals access', 'def leak(g): return g.gi_frame.f_globals\n' + baseAdapter],
    ['wildcard import', 'from typing import *\n' + baseAdapter],
  ];
  for (const [label, code] of attacks) {
    const res = inspectAdapterCode(code, py);
    assert.equal(res.ok, false, `${label} must be rejected by AST anti-cheat`);
  }
});

test('local stress traces require exact fixture action IDs', () => {
  const lease = present(getStressCase('lease-broken'));
  const trace = { name: 'acquire', kind: 'allowed', events: ['acquire_a'] };
  assert.equal(scoreBehavioralTraces(lease.ir, [trace]).passed, 1);
  const renamed = scoreBehavioralTraces(lease.ir, [{ ...trace, events: ['acquire_a_renamed'] }]);
  assert.equal(renamed.passed, 0);
  assert.equal(renamed.details[0].reason, 'unmapped_action');
});

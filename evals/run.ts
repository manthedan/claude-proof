#!/usr/bin/env node
// Evaluation entry point: `node evals/run.ts local | live | implement [flags]`.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [mode = 'local', ...rest] = process.argv.slice(2);
const flags = Object.fromEntries(rest.filter((a) => a.startsWith('--')).map((a) => {
  const [k, ...v] = a.slice(2).split('=');
  return [k, v.join('=') || 'true'];
}));
const only = flags.only ? flags.only.split(',').map((s) => s.trim()).filter(Boolean) : null;

async function requireLiveKey(cmd: string, desc: string, outFile: string) {
  try { process.loadEnvFile?.(path.join(ROOT, '.env')); } catch { /* no .env */ }
  const { isLive, modelName } = await import('../server/lib/claude.ts');
  if (isLive()) return modelName();
  console.error([
    `${cmd} was not run: ANTHROPIC_API_KEY is not set.`, '', desc,
    `There is no offline substitute, so nothing was scored and ${outFile} was left untouched.`, '',
    `Set the key in the environment or in .env (see .env.example) and run \`npm run ${cmd}\` again.`,
    ...(cmd === 'eval:live' ? ['The deterministic half of the suite needs no key: `npm run eval:local`.'] : []),
  ].join('\n'));
  process.exitCode = 2;
  return null;
}

if (mode === 'local') {
  const { runLocal, formatLocal } = await import('./local.ts');
  const strict = flags.strict === 'true' || flags['no-skip'] === 'true' || process.env.NO_SKIP === '1';
  const run = runLocal();
  console.log(formatLocal(run, { color: process.stdout.isTTY }));
  if (strict && run.skipped > 0) {
    console.error(`\nStrict mode failed: ${run.skipped} check${run.skipped === 1 ? '' : 's'} skipped (expected 0).`);
    process.exitCode = 1;
  } else process.exitCode = run.ok ? 0 : 1;
} else if (mode === 'live') {
  const model = await requireLiveKey(
    'eval:live',
    'This eval sends each case to Claude twice (once as a plain single-turn review, once through Claude Proof) and scores the replies with the model checker.',
    'evals/results.md',
  );
  if (model) {
    const { runLive, renderResults, startLocalServer } = await import('./live.ts');
    const out = path.resolve(ROOT, flags.out ?? 'evals/results.md'), stress = flags.stress === 'true';
    const concurrency = Math.max(1, Math.min(4, Number.parseInt(flags.concurrency ?? '2', 10) || 2));
    const server = await startLocalServer();
    console.log(`Claude Proof — live evaluation (model ${model}, ${concurrency} cases at a time${stress ? ', including stress cases' : ''})`);
    try {
      const report = await runLive({ baseUrl: server.url, only, stress, concurrency, log: (l) => console.log(l) });
      writeFileSync(out, renderResults(report));
      console.log(`\n${report.table.map((r) => `${r.metric.padEnd(34)} plain Claude ${r.plain.padEnd(14)} Claude Proof ${r.proof}`).join('\n')}\n\nWrote ${path.relative(ROOT, out)}`);
      process.exitCode = report.errors.length ? 1 : 0;
    } finally { await server.close(); }
  }
} else if (mode === 'implement') {
  const model = await requireLiveKey(
    'eval:implement',
    'This eval asks Claude to implement Python adapters against locked test_model.py contracts (Arm 1: 1-shot from English vs Arm 2: up to 3 turns with Hypothesis failure feedback).',
    'evals/implement-results.md',
  );
  if (model) {
    const { runImplement, renderImplementResults } = await import('./implement.ts');
    const out = path.resolve(ROOT, flags.out ?? 'evals/implement-results.md');
    const maxTurns = Math.max(1, Math.min(5, Number.parseInt(flags['max-turns'] ?? '3', 10) || 3));
    console.log(`Claude Proof — downstream implementation evaluation (model ${model}, up to ${maxTurns} turns)`);
    const report = await runImplement({ only, maxTurns, log: (l) => console.log(l) });
    writeFileSync(out, renderImplementResults(report));
    console.log(
      `\nArm 1 (Plain Claude): ${report.summary.plainPassed}/${report.summary.total}   Arm 2 (Claude Proof loop): ${report.summary.loopPassed}/${report.summary.total}`
      + `   Repaired: ${report.summary.bugsCaughtAndRepaired}\nWrote ${path.relative(ROOT, out)}`,
    );
    process.exitCode = report.summary.contractTampered > 0 ? 1 : 0;
  }
} else {
  console.error(`Unknown mode "${mode}". Use: node evals/run.ts local | live | implement`);
  process.exitCode = 64;
}

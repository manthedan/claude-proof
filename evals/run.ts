#!/usr/bin/env node
// Claude Proof — evaluation entry point.
//
//   node evals/run.ts local [--strict]    deterministic checks, no network
//   node evals/run.ts live [--stress]     plain Claude vs Claude Proof (needs ANTHROPIC_API_KEY)
//   node evals/run.ts implement           downstream Python SUT conformance eval (needs ANTHROPIC_API_KEY)
//
// Options for local:     --strict (or --no-skip / NO_SKIP=1) fails if any check is skipped
// Options for live:      --stress  --only=<case-id,...>  --concurrency=<n>  --out=<file.md>
// Options for implement: --only=<case-id,...>  --max-turns=<n>  --out=<file.md>

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [mode = 'local', ...rest] = process.argv.slice(2);
const flags = Object.fromEntries(rest.filter((a) => a.startsWith('--')).map((a) => { const [k, ...v] = a.slice(2).split('='); return [k, v.join('=') || 'true']; }));

async function local() {
  const { runLocal, formatLocal } = await import('./local.ts');
  const strict = flags.strict === 'true' || flags['no-skip'] === 'true' || process.env.NO_SKIP === '1';
  const run = runLocal();
  console.log(formatLocal(run, { color: process.stdout.isTTY }));
  if (strict && run.skipped > 0) {
    console.error(`\nStrict mode failed: ${run.skipped} check${run.skipped === 1 ? '' : 's'} skipped (expected 0).`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = run.ok ? 0 : 1;
}

async function live() {
  try { process.loadEnvFile?.(path.join(ROOT, '.env')); } catch { /* no .env file: fine */ }
  const { isLive, modelName } = await import('../server/lib/claude.ts');
  if (!isLive()) {
    console.error([
      'eval:live was not run: ANTHROPIC_API_KEY is not set.',
      '',
      'This eval sends each case to Claude twice (once as a plain single-turn review, once through',
      'Claude Proof) and scores the replies with the model checker. There is no offline substitute,',
      'so nothing was scored and evals/results.md was left untouched.',
      '',
      'Set the key in the environment or in .env (see .env.example) and run `npm run eval:live` again.',
      'The deterministic half of the suite needs no key: `npm run eval:local`.',
    ].join('\n'));
    process.exitCode = 2;
    return;
  }
  const { runLive, renderResults, startLocalServer } = await import('./live.ts');
  const { writeFileSync } = await import('node:fs');
  const out = path.resolve(ROOT, flags.out ?? 'evals/results.md');
  const only = flags.only ? flags.only.split(',').map((s) => s.trim()).filter(Boolean) : null;
  const stress = flags.stress === 'true';
  const concurrency = Math.max(1, Math.min(4, Number.parseInt(flags.concurrency ?? '2', 10) || 2));

  const server = await startLocalServer();
  console.log(`Claude Proof — live evaluation (model ${modelName()}, ${concurrency} cases at a time${stress ? ', including stress cases' : ''})`);
  try {
    const report = await runLive({ baseUrl: server.url, only, stress, concurrency, log: (line) => console.log(line) });
    writeFileSync(out, renderResults(report));
    console.log(`\n${report.table.map((row) => `${row.metric.padEnd(34)} plain Claude ${row.plain.padEnd(14)} Claude Proof ${row.proof}`).join('\n')}`);
    console.log(`\nWrote ${path.relative(ROOT, out)}`);
    process.exitCode = report.errors.length ? 1 : 0;
  } finally {
    await server.close();
  }
}

async function implement() {
  try { process.loadEnvFile?.(path.join(ROOT, '.env')); } catch { /* no .env file: fine */ }
  const { isLive, modelName } = await import('../server/lib/claude.ts');
  if (!isLive()) {
    console.error([
      'eval:implement was not run: ANTHROPIC_API_KEY is not set.',
      '',
      'This eval asks Claude to implement Python adapters against locked test_model.py contracts',
      '(Arm 1: 1-shot from English vs Arm 2: up to 3 turns with Hypothesis failure feedback).',
      'There is no offline substitute, so nothing was scored and evals/implement-results.md was left untouched.',
      '',
      'Set the key in the environment or in .env (see .env.example) and run `npm run eval:implement` again.',
    ].join('\n'));
    process.exitCode = 2;
    return;
  }
  const { runImplement, renderImplementResults } = await import('./implement.ts');
  const { writeFileSync } = await import('node:fs');
  const out = path.resolve(ROOT, flags.out ?? 'evals/implement-results.md');
  const only = flags.only ? flags.only.split(',').map((s) => s.trim()).filter(Boolean) : null;
  const maxTurns = Math.max(1, Math.min(5, Number.parseInt(flags['max-turns'] ?? '3', 10) || 3));

  console.log(`Claude Proof — downstream implementation evaluation (model ${modelName()}, up to ${maxTurns} turns)`);
  const report = await runImplement({ only, maxTurns, log: (line) => console.log(line) });
  writeFileSync(out, renderImplementResults(report));
  console.log(`\nArm 1 (Plain Claude): ${report.summary.plainPassed}/${report.summary.total}   Arm 2 (Claude Proof loop): ${report.summary.loopPassed}/${report.summary.total}   Repaired: ${report.summary.bugsCaughtAndRepaired}`);
  console.log(`Wrote ${path.relative(ROOT, out)}`);
  process.exitCode = report.summary.contractTampered > 0 ? 1 : 0;
}

if (mode === 'local') await local();
else if (mode === 'live') await live();
else if (mode === 'implement') await implement();
else {
  console.error(`Unknown mode "${mode}". Use: node evals/run.ts local | live | implement`);
  process.exitCode = 64;
}

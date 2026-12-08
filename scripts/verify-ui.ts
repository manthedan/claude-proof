#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, parseArgs } from './ui-browser.ts';
import { runVerification } from './ui-verification.ts';
export { findChromium } from './ui-browser.ts';

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const r = await runVerification(args);
    if (!r.skipped) {
      const bar = '─'.repeat(84);
      const sizes = r.viewports.map((v) => `${v.width}x${v.height}`).join(' + ');
      console.log(`\nClaude Proof UI Verification (${r.browser}, ${sizes}, seed=${r.seed}, steps=${r.steps})\n${bar}\nPass 1 — Structured Smoke`);
      for (const s of r.smoke) console.log(`  ${s.ok ? 'PASS' : 'FAIL'}  ${s.name}\n        ${s.detail}`);
      const dist = Object.entries(r.fuzzer.actionCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(', ');
      console.log(`Pass 2 — Seeded Property-Based UI Fuzzer\n  ${r.ok ? 'PASS' : 'FAIL'}  ${r.fuzzer.stepsExecuted} seeded actions (${r.invariantChecksRun} invariant checks)\n        ${dist}`);
      console.log(
        `Universal Invariants\n  console errors: ${r.errors.console.length} | page errors: ${r.errors.page.length} | `
        + `failed same-origin requests: ${r.errors.network.length} | DOM/SVG violations: ${r.fuzzer.violations.length}\n${bar}`,
      );
      if (!r.ok) for (const v of r.fuzzer.violations.slice(0, 12)) console.error(`  [${v.context}] ${v.issues.join('; ')}`);
      console.log(`Result: ${r.ok ? 'PASS' : 'FAIL'} in ${r.durationMs}ms · artifact: ${path.relative(ROOT, args.out)}`);
    }
    if (!r.ok) process.exit(1);
  } catch (err) {
    console.error(`[verify:ui] ${err instanceof Error ? err.stack ?? err : err}`);
    process.exit(1);
  }
}

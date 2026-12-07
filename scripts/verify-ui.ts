#!/usr/bin/env node
import { runVerification } from './ui-verification.ts';
import path from 'node:path';
import { ROOT, parseArgs } from './ui-options.ts';
import { pathToFileURL } from 'node:url';
export { findChromium } from './ui-browser.ts';

function printReport(report: Awaited<ReturnType<typeof runVerification>>, outPath: string) {
  if (report.skipped) return;
  const sizes = report.viewports.map((v) => `${v.width}x${v.height}`).join(' + ');
  console.log('');
  console.log(`Claude Proof UI Verification (${report.browser}, ${sizes}, seed=${report.seed}, steps=${report.steps})`);
  console.log('─'.repeat(84));
  console.log('Pass 1 — Structured Smoke');
  for (const s of report.smoke) {
    console.log(`  ${s.ok ? 'PASS' : 'FAIL'}  ${s.name}\n        ${s.detail}`);
  }
  console.log('Pass 2 — Seeded Property-Based UI Fuzzer');
  const dist = Object.entries(report.fuzzer.actionCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
  console.log(`  ${report.ok ? 'PASS' : 'FAIL'}  ${report.fuzzer.stepsExecuted} seeded actions (${report.invariantChecksRun} invariant checks)\n        ${dist}`);
  console.log('Universal Invariants');
  console.log(`  console errors: ${report.errors.console.length} | page errors: ${report.errors.page.length} | failed same-origin requests: ${report.errors.network.length} | DOM/SVG violations: ${report.fuzzer.violations.length}`);
  console.log('─'.repeat(84));
  if (!report.ok) {
    for (const v of report.fuzzer.violations.slice(0, 12)) {
      console.error(`  [${v.context}] ${v.issues.join('; ')}`);
    }
  }
  const relOut = path.relative(ROOT, outPath);
  console.log(`Result: ${report.ok ? 'PASS' : 'FAIL'} in ${report.durationMs}ms · artifact: ${relOut}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const report = await runVerification(args);
    printReport(report, args.out);
    if (!report.ok) process.exit(1);
  } catch (err) {
    console.error(`[verify:ui] ${err instanceof Error ? err.stack ?? err : err}`);
    process.exit(1);
  }
}

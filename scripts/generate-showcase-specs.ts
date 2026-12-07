import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { callClaude, isLive } from '../server/lib/claude.ts';
import { formalizePipeline } from '../server/lib/formalize.ts';
import { createSpecStore } from '../server/lib/spec-store.ts';
import { validateIR } from '../shared/ir.ts';
import { prompts } from './curated-prompts.ts';

export async function generateShowcaseSpec({ id, domain, order, prompt }: typeof prompts[number], { callModel = callClaude, store = createSpecStore() }: { callModel?: Parameters<typeof formalizePipeline>[0]['callModel']; store?: ReturnType<typeof createSpecStore> } = {}) {
  const result = await formalizePipeline({ spec: prompt, callModel });
  if (!result.ok || !validateIR(result.ir).ok) throw new Error(id + ': formalization failed validation.');
  const { ir, model, passes, usage, faithfulnessProbe, roundTripCheck, specTeeth } = result;
  const diagram = ir.diagram;
  if (!diagram || !ir.actions.every((a) => diagram.edges.some((e) => e.actionId === a.id))) {
    throw new Error(id + ': missing diagram or action edges.');
  }
  if (faithfulnessProbe.skipped) throw new Error(id + ': faithfulness audit failed.');
  const provenance = { kind: 'live_generated', prompt, model, generatedAt: new Date().toISOString(), passes, usage, faithfulnessAudit: faithfulnessProbe, roundTripCheck, specTeeth };
  // Trusted local tooling: regenerating a showcase replaces the previous record,
  // and the gate re-check runs with the solver's full budget.
  const saved = await store.save({ id, domain, order, title: ir.title, ir, provenance }, { overwrite: true, budget: {} });
  if (saved.persisted !== 'disk') throw new Error(id + ': showcase directory is read-only.');
  return saved.spec;
}

async function main() {
  try { process.loadEnvFile?.(); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  if (!isLive()) throw new Error('ANTHROPIC_API_KEY is required to generate showcase specs.');
  const { values } = parseArgs({ options: { only: { type: 'string' }, model: { type: 'string' } } });
  if (values.model) process.env.CLAUDE_MODEL = values.model;
  const selected = values.only === undefined ? prompts : prompts.filter((p) => p.id === values.only);
  if (!selected.length) throw new Error('Unknown showcase id: ' + values.only);
  for (const prompt of selected) {
    const spec = await generateShowcaseSpec(prompt);
    console.log('Saved ' + spec.id + ' using ' + spec.provenance.model);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(err.message); process.exitCode = 1; });
}

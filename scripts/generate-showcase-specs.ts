import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { callClaude, isLive } from '../server/lib/claude.ts';
import { formalizePipeline } from '../server/lib/formalize.ts';
import { createSpecStore } from '../server/lib/spec-store.ts';
import { validateIR } from '../shared/ir.ts';
import { prompts } from './curated-prompts.ts';

export async function generateShowcaseSpec(
  { id, domain, order, prompt }: typeof prompts[number],
  { callModel = callClaude, store = createSpecStore() }: {
    callModel?: Parameters<typeof formalizePipeline>[0]['callModel'];
    store?: ReturnType<typeof createSpecStore>;
  } = {},
) {
  const result = await formalizePipeline({ spec: prompt, callModel });
  if (!result.ok || !validateIR(result.ir).ok) throw new Error(`${id}: formalization failed validation.`);
  const { ir, model, passes, usage, faithfulnessProbe, roundTripCheck, specTeeth } = result;
  if (!ir.diagram || !ir.actions.every((a) => ir.diagram!.edges.some((e) => e.actionId === a.id))) {
    throw new Error(`${id}: missing diagram or action edges.`);
  }
  if (faithfulnessProbe.skipped) throw new Error(`${id}: faithfulness audit failed.`);
  const saved = await store.save({
    id, domain, order, title: ir.title, ir,
    provenance: { kind: 'live_generated', prompt, model, generatedAt: new Date().toISOString(), passes, usage, faithfulnessAudit: faithfulnessProbe, roundTripCheck, specTeeth },
  }, { overwrite: true, budget: {} });
  if (saved.persisted !== 'disk') throw new Error(`${id}: showcase directory is read-only.`);
  return saved.spec;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    try { process.loadEnvFile?.(); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    if (!isLive()) throw new Error('ANTHROPIC_API_KEY is required to generate showcase specs.');
    const { values } = parseArgs({ options: { only: { type: 'string' }, model: { type: 'string' } } });
    if (values.model) process.env.CLAUDE_MODEL = values.model;
    const selected = values.only === undefined ? prompts : prompts.filter((p) => p.id === values.only);
    if (!selected.length) throw new Error(`Unknown showcase id: ${values.only}`);
    for (const p of selected) {
      const spec = await generateShowcaseSpec(p);
      console.log(`Saved ${spec.id} using ${spec.provenance.model}`);
    }
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  }
}

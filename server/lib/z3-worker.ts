import { writeFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { generateZ3 } from '../../shared/codegen.ts';
import { verify } from '../../shared/solver.ts';
import type { CheckedModel, Diagnostic, IR } from '../../shared/types.ts';

export type Z3WorkerInput = { ir: IR; scriptPath: string };
export type Z3WorkerOutput =
  | { ok: true; jsResult: CheckedModel }
  | { ok: false; errors: Diagnostic[] };

async function run() {
  const { ir, scriptPath } = workerData as Z3WorkerInput;
  const jsResult = verify(ir);
  if (!jsResult.ok) {
    parentPort?.postMessage({ ok: false, errors: jsResult.errors.slice(0, 20) } satisfies Z3WorkerOutput);
    return;
  }
  const script = generateZ3(ir, { verified: jsResult });
  await writeFile(scriptPath, script, 'utf8');
  parentPort?.postMessage({ ok: true, jsResult } satisfies Z3WorkerOutput);
}

void run().catch((err) => {
  setImmediate(() => { throw err; });
});

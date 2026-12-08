import { writeFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { generateZ3 } from '../../shared/codegen.ts';
import { checkMcpModel } from './mcp-model-check.ts';
import { verify } from '../../shared/solver.ts';
import type { CheckedModel, Diagnostic, IR } from '../../shared/types.ts';

export type Z3WorkerInput = { ir: IR; scriptPath: string | null; includeModelCheck: boolean };
export type Z3WorkerOutput =
  | { ok: true; jsResult: CheckedModel; modelCheck?: ReturnType<typeof checkMcpModel> }
  | { ok: false; errors: Diagnostic[] };

async function run() {
  const { ir, scriptPath, includeModelCheck } = workerData as Z3WorkerInput;
  const modelCheck = includeModelCheck ? checkMcpModel(ir) : undefined;
  const jsResult = modelCheck?.result ?? verify(ir);
  if (!jsResult.ok) {
    parentPort?.postMessage({ ok: false, errors: jsResult.errors.slice(0, 20) } satisfies Z3WorkerOutput);
    return;
  }
  if (scriptPath) await writeFile(scriptPath, generateZ3(ir, { verified: jsResult }), 'utf8');
  parentPort?.postMessage({ ok: true, jsResult, modelCheck } satisfies Z3WorkerOutput);
}

void run().catch((err) => {
  setImmediate(() => { throw err; });
});

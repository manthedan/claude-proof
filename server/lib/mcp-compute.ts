import { Worker } from 'node:worker_threads';
import { defineMachine } from '../../shared/fsm.ts';
import type { ComputeJob } from '../../scripts/mcp-operations.ts';

const workerUrl = new URL('./mcp-compute-worker.ts', import.meta.url);
type Result = Record<string, unknown>;
const failure = (error: string): Result => ({ ok: false, error });

type JobState = { status: 'waiting' | 'running' | 'finished' };
const finished = (): JobState => ({ status: 'finished' });
const lifecycle = defineMachine<JobState, { type: 'start' | 'finish' }>({
  id: 'mcp-compute', states: ['waiting', 'running', 'finished'], events: ['start', 'finish'],
  initial: () => ({ status: 'waiting' }),
  transitions: {
    waiting: { start: () => ({ status: 'running' }), finish: finished },
    running: { finish: finished },
  },
});

export function createComputeRunner({ maxConcurrent = 2, maxQueue = 8, timeoutMs = 12_000, url = workerUrl } = {}) {
  let active = 0;
  const queue: (() => void)[] = [];
  return function run(job: ComputeJob, signal?: AbortSignal): Promise<Result> {
    if (signal?.aborted) return Promise.resolve(failure('Verification canceled.'));
    if (active >= maxConcurrent && queue.length >= maxQueue) return Promise.resolve(failure('Server busy: compute queue full.'));
    return new Promise(resolve => {
      let worker: Worker | undefined;
      let state = lifecycle.initial();
      const finish = (result: Result) => {
        const next = lifecycle.step(state, { type: 'finish' });
        if (!next.changed) return;
        state = next.state;
        signal?.removeEventListener('abort', cancel);
        clearTimeout(timer);
        const queued = queue.indexOf(start);
        if (queued >= 0) queue.splice(queued, 1);
        // Keep the slot until the worker has actually stopped.
        if (worker) void worker.terminate().then(release, release);
        resolve(result);
      };
      const release = () => {
        active--;
        queue.shift()?.();
      };
      const start = () => {
        state = lifecycle.transition(state, { type: 'start' });
        active++;
        try {
          worker = new Worker(url, { workerData: job });
          worker.once('message', finish);
          worker.once('error', err => finish(failure(String(err))));
          worker.once('exit', code => finish(failure('Compute worker exited with code ' + code)));
        } catch (err) {
          finish(failure(String(err)));
          release();
        }
      };
      const cancel = () => finish(failure('Verification canceled.'));
      signal?.addEventListener('abort', cancel, { once: true });
      const timer = setTimeout(() => finish(failure('Compute deadline exceeded.')), timeoutMs);
      if (active < maxConcurrent) start();
      else queue.push(start);
    });
  };
}

export const remoteCompute = createComputeRunner();

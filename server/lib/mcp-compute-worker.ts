import { parentPort, workerData } from 'node:worker_threads';
import { compute, type ComputeJob } from '../../scripts/mcp-operations.ts';

parentPort!.postMessage(await compute(workerData as ComputeJob));

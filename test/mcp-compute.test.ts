import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Worker } from 'node:worker_threads';
import { createComputeRunner } from '../server/lib/mcp-compute.ts';
import { createServer } from '../server/server.ts';
import { getPreset } from '../shared/presets/index.ts';
import { prepareIr, type ComputeJob } from '../scripts/mcp-operations.ts';

const nextWorker = async () => (await once(process, 'worker', { signal: AbortSignal.timeout(5000) }))[0] as Worker;

test('deadline and abort terminate workers, remove waiters and restore admission', async () => {
  // Block a real worker until terminated so exit is independent of model size or CPU speed.
  const url = new URL('data:text/javascript,import {workerData,parentPort} from "node:worker_threads"; if(workerData.args.wait) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0); parentPort.postMessage({ok:true})');
  const run = createComputeRunner({ maxConcurrent: 1, maxQueue: 1, timeoutMs: 900, url });
  const prep = prepareIr({ ir: getPreset('iam') });
  assert.ok(prep.ok);
  const job: ComputeJob = { name: 'verify_ir', prep, args: { wait: true }, context: {} };
  for (const reason of ['abort', 'timeout']) {
    const controller = new AbortController();
    const spawned = nextWorker();
    const result = run(job, controller.signal);
    const worker = await spawned;
    const exit = once(worker, 'exit');
    await once(worker, 'online');
    const queued = new AbortController();
    const waiting = run(job, queued.signal);
    assert.match(String((await run(job)).error), /queue full/);
    queued.abort();
    assert.match(String((await waiting).error), /canceled/);
    const replacement = reason === 'abort' ? run({ ...job, args: {} }) : undefined;
    if (reason === 'abort') controller.abort();
    assert.match(String((await result).error), reason === 'abort' ? /canceled/ : /deadline/);
    await exit;
    if (replacement) assert.deepEqual(await replacement, { ok: true });
  }
  assert.deepEqual(await run({ ...job, args: {} }), { ok: true });
});

test('remote scenario BFS leaves timers and GET /api/status responsive and stops on disconnect', async t => {
  const server = createServer().listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  await (await fetch(base + '/api/status')).json();
  const scenarios = Array.from({ length: 12 }, (_, i) => ({ label: String(i) }));
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'verify_ir', arguments: { specId: 'aws-iam', scenarios },
  } });
  const post = (signal?: AbortSignal) => fetch(base + '/mcp', { method: 'POST', body, signal }).then(r => r.json());
  const spawned = nextWorker();
  let finished = false;
  const verification = post().finally(() => { finished = true; });
  await once(await spawned, 'online');
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  t.after(() => clearInterval(timer));
  do {
    const start = performance.now();
    await delay(20);
    assert.equal((await fetch(base + '/api/status')).status, 200);
    assert.ok(performance.now() - start < 500);
  } while (!finished);
  assert.ok(ticks >= 3);
  const reply = await verification;
  assert.equal(JSON.parse(reply.result.content[0].text).scenarioResults.length, scenarios.length);

  const controller = new AbortController();
  const secondWorker = nextWorker();
  const req = post(controller.signal);
  const worker = await secondWorker;
  const exit = once(worker, 'exit');
  await once(worker, 'online');
  controller.abort();
  await assert.rejects(req, { name: 'AbortError' });
  assert.deepEqual(await exit, [1]);
});

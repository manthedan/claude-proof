import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createServer } from '../server/server.ts';
import { mcpLimiter } from '../server/lib/ratelimit.ts';
import { generateZ3, Z3_SYMBOLIC_BUDGET_S } from '../shared/codegen.ts';
import { getPreset } from '../shared/presets/index.ts';
import { getStressCase } from '../evals/stress-cases.ts';

test('symbolic budget covers the generated worlds together', () => {
  const ir = getPreset('payments');
  const script = generateZ3(ir);
  const worlds = 2 ** JSON.parse(/^OPEN = (.+)$/m.exec(script)![1]).length;
  assert.ok(worlds > 1);
  assert.equal(Number(/^SYMBOLIC_BUDGET_S = (.+)$/m.exec(script)![1]) * worlds, Z3_SYMBOLIC_BUDGET_S);
});

test('HTTP MCP remains responsive during uncached verification and limits POSTs per minute', async t => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const post = (method: string, params = {}) => fetch(base + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  t.after(() => { server.close(); mcpLimiter.reset(); });

  const robots = await fetch(base + '/robots.txt');
  assert.equal(await robots.text(), 'User-agent: *\nDisallow: /\n');
  assert.match(robots.headers.get('content-type')!, /text\/plain/);
  assert.equal(robots.headers.get('x-robots-tag'), 'noindex, nofollow');
  const init = await post('initialize');
  assert.match((await init.json()).result.instructions, /claude-proof:\/\/guide\/ir-authoring.*gate_spec.*run_faithfulness_probes.*verify_ir.*open_workbench/);

  // Signal from inside the live solver subprocess. Keep it in flight until the
  // concurrent request finishes, with a short upper bound on a blocking regression.
  const dir = await mkdtemp(path.join(tmpdir(), 'mcp-host-test-'));
  const originalPath = process.env.PYTHONPATH;
  t.after(async () => {
    if (originalPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = originalPath;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(path.join(dir, 'sitecustomize.py'), `import sys, time
from pathlib import Path
if "--inductive" in sys.argv:
    folder = Path(__file__).parent
    (folder / "running").touch()
    for _ in range(500):
        if (folder / "resume").exists():
            break
        time.sleep(0.01)
`);
  process.env.PYTHONPATH = [dir, originalPath].filter(Boolean).join(path.delimiter);
  let finished = false;
  const ir = getStressCase('deployment-gate-k-inductive')!.ir;
  const verification = post('tools/call', { name: 'verify_ir', arguments: { ir, useZ3: true } })
    .then(r => r.json()).finally(() => { finished = true; });
  while (!(await access(path.join(dir, 'running')).then(() => true, () => false))) {
    assert.equal(finished, false, 'expected an uncached solver subprocess');
    await delay(10);
  }
  const start = performance.now();
  const list = await post('tools/list');
  const tools = (await list.json()).result.tools;
  assert.deepEqual(tools.find((tool: { name: string }) => tool.name === 'verify_ir').annotations, { readOnlyHint: true, idempotentHint: true });
  assert.ok(performance.now() - start < 1500);
  assert.equal(finished, false);
  await writeFile(path.join(dir, 'resume'), '');
  assert.equal(JSON.parse((await verification).result.content[0].text).z3.ok, true);
  for (let i = 3; i < 60; i++) assert.equal((await post('ping')).status, 200);
  const limited = await post('ping');
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal(limited.headers.get('x-robots-tag'), 'noindex, nofollow');
});

test('handoffs retain the bundled audit and the baseline behind configured handles', async () => {
  const { handleRpc } = await import('../scripts/mcp-server.ts');
  const call = async (name: string, args: object) => {
    const reply = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return reply!.result as { content: { text: string }[]; structuredContent: { specId: string } };
  };
  const handoff = async (specId: string) => JSON.parse((await call('generate_handoff', { specId })).content[0].text).files['SPEC.md'];
  assert.match(await handoff('aws-iam'), /3 open problems/);
  const open = await call('open_workbench', { specId: 'medicaid-ex-parte', params: { adult_limit: 142 } });
  const spec = await handoff(open.structuredContent.specId);
  assert.match(spec, /Live summary.*142%.*was 138%/);
});

test('remote scenario checks yield between runs and stop on disconnect', async () => {
  const { handleRpc } = await import('../scripts/mcp-server.ts');
  const controller = new AbortController();
  const scenarios = [{ label: 'first', get params() { setImmediate(() => controller.abort()); return {}; } },
    { get label() { throw new Error('started another scenario after cancellation'); } }];
  const reply = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'verify_ir', arguments: { ir: getPreset('iam'), scenarios },
  } }, { remote: true, namespace: 'ip:test', signal: controller.signal });
  const result = reply!.result as { content: { text: string }[]; isError: boolean };
  assert.ok(result.isError);
  assert.match(result.content[0].text, /Verification canceled/);
});

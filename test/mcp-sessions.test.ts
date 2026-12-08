import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { issueSession, closeSession, remember, recall } from '../scripts/mcp-sessions.ts';
import { handleRpc } from '../scripts/mcp-server.ts';
import { createServer } from '../server/server.ts';
import { getPreset } from '../shared/presets/index.ts';

const ir = getPreset('iam');

test('one client at capacity leaves room for another', t => {
  const ids: string[] = [];
  t.after(() => ids.forEach(closeSession));
  for (let i = 0; i < 16; i++) ids.push(issueSession('192.0.2.1'));
  assert.throws(() => issueSession('192.0.2.1'), /capacity/);
  ids.push(issueSession('192.0.2.2'));
  closeSession(ids.pop()!);
  closeSession(ids.pop()!);
  ids.push(issueSession('192.0.2.1'));
});

test('full negotiated pool still serves sessionless tool calls', async t => {
  const ids: string[] = [];
  t.after(() => ids.forEach(closeSession));
  for (let i = 0; i < 256; i++) ids.push(issueSession('192.0.2.' + i));
  assert.throws(() => issueSession('new'), /capacity/);
  const reply = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'open_workbench', arguments: { ir } } }, { namespace: 'ip:new', remote: true, demoAccess: false });
  const result = reply?.result as { structuredContent: { specId: string }; isError: boolean };
  assert.equal(result.isError, false);
  assert.ok(recall(result.structuredContent.specId, 'ip:new'));
});

test('IPv6 addresses share the session quota and handles within a /64', t => {
  const ids: string[] = [];
  t.after(() => ids.forEach(closeSession));
  for (let i = 0; i < 16; i++) ids.push(issueSession('2001:db8::' + i));
  assert.throws(() => issueSession('2001:db8::ff'), /capacity/);
  const id = remember({ ir, base: ir }, 'ip:2001:db8::1')!;
  assert.equal(recall(id, 'ip:2001:db8::ff')?.ir, ir);
});

test('multi-initialize batch reserves zero slots', async t => {
  const server = createServer().listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const body = [1, 2].map(id => ({ jsonrpc: '2.0', id, method: 'initialize' }));
  const response = await fetch('http://127.0.0.1:' + addr.port + '/mcp', { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await response.json()).error.code, -32600);
  assert.equal(response.headers.get('mcp-session-id'), null);
  const ids: string[] = [];
  t.after(() => ids.forEach(closeSession));
  for (let i = 0; i < 16; i++) ids.push(issueSession('127.0.0.1'));
});

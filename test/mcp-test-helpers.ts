import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleRpc } from '../scripts/mcp-server.ts';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SERVER_PATH = path.join(ROOT, 'scripts', 'mcp-server.ts');

export function parseToolPayload(reply: Awaited<ReturnType<typeof handleRpc>>) {
  assert.ok(reply && 'result' in reply && reply.result && typeof reply.result === 'object');
  if ('_meta' in reply.result && 'structuredContent' in reply.result) {
    const model = reply.result.structuredContent as { result: { ok: boolean }; specId: string };
    return { ok: model.result.ok, specId: model.specId };
  }
  const content = (reply.result as { content: { type: string; text: string }[] }).content;
  return JSON.parse(content[0].text);
}

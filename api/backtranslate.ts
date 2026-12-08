import { defineHandler, readIR } from '../server/lib/http.ts';
import { callClaude, ClaudeError } from '../server/lib/claude.ts';
import { BACKTRANSLATE_SYSTEM, BACKTRANSLATE_SCHEMA, backtranslateUser } from '../server/lib/prompts.ts';

export default defineHandler({
  claude: true,
  maxBody: 128 * 1024,
  run: async ({ body, signal }) => {
    const ir = readIR(body);
    const reply = await callClaude({ system: BACKTRANSLATE_SYSTEM, user: backtranslateUser(ir), schema: BACKTRANSLATE_SCHEMA, maxTokens: 8000, signal });
    const known = new Map<string, { kind: string; id: string; clauseId: string; formal: string }>([
      ...ir.actions.map((a): [string, { kind: string; id: string; clauseId: string; formal: string }] => [
        `action:${a.id}`,
        { kind: 'action', id: a.id, clauseId: a.clauseId, formal: `when ${a.guardExpr}; ${a.effects.map((e) => `${e.var} := ${e.expr}`).join('; ')}` },
      ]),
      ...ir.invariants.map((v): [string, { kind: string; id: string; clauseId: string; formal: string }] => [
        `invariant:${v.id}`,
        { kind: 'invariant', id: v.id, clauseId: v.clauseId, formal: v.expr },
      ]),
    ]);
    const items = [];
    const seen = new Set<string>();
    const rawItems = reply.json && typeof reply.json === 'object' && 'items' in reply.json && Array.isArray(reply.json.items) ? reply.json.items : [];
    for (const item of rawItems) {
      const meta = known.get(item?.ref);
      if (!meta || seen.has(item.ref) || typeof item.english !== 'string') continue;
      seen.add(item.ref);
      items.push({ ...meta, english: item.english.trim() });
    }
    if (!items.length) throw new ClaudeError('bad_output', 'Claude returned no usable back-translation.', 502);
    return { body: { items, missing: [...known.keys()].filter((ref) => !seen.has(ref)), model: reply.model, ms: reply.ms, usage: reply.usage } };
  },
});

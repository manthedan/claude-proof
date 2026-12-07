// POST /api/backtranslate { ir, config? } — a fresh Claude context reads only
// the formal rules and says in English what they state. The browser shows the
// result beside the author's sentences so drift is visible.
import { defineHandler } from '../server/lib/http.ts';
import { callClaude, ClaudeError } from '../server/lib/claude.ts';
import { readIR } from '../server/lib/irinput.ts';
import { BACKTRANSLATE_SYSTEM, BACKTRANSLATE_SCHEMA, backtranslateUser } from '../server/lib/prompts.ts';

export default defineHandler({
  claude: true,
  maxBody: 128 * 1024,
  run: async ({ body, signal }) => {
    const ir = readIR(body);
    const reply = await callClaude({ system: BACKTRANSLATE_SYSTEM, user: backtranslateUser(ir), schema: BACKTRANSLATE_SCHEMA, maxTokens: 8000, signal });
    const known = new Map();
    for (const a of ir.actions) known.set(`action:${a.id}`, { kind: 'action', id: a.id, clauseId: a.clauseId, formal: `when ${a.guardExpr}; ${a.effects.map((e) => `${e.var} := ${e.expr}`).join('; ')}` });
    for (const v of ir.invariants) known.set(`invariant:${v.id}`, { kind: 'invariant', id: v.id, clauseId: v.clauseId, formal: v.expr });
    const items = [];
    const seen = new Set();
    for (const item of reply.json && typeof reply.json === 'object' && 'items' in reply.json && Array.isArray(reply.json.items) ? reply.json.items : []) {
      const meta = known.get(item?.ref);
      if (!meta || seen.has(item.ref) || typeof item.english !== 'string') continue;
      seen.add(item.ref);
      items.push({ ...meta, english: item.english.trim() });
    }
    if (!items.length) throw new ClaudeError('bad_output', 'Claude returned no usable back-translation.', 502);
    const missing = [...known.keys()].filter((ref) => !seen.has(ref));
    return { body: { items, missing, model: reply.model, ms: reply.ms, usage: reply.usage } };
  },
});

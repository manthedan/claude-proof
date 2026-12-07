// POST /api/naive-check { ir, config?, mode? } or { spec, requirementIds, eventIds, mode: "verdict" }
// One single-turn request to plain Claude with the spec in English: no model
// checker, no formal model, no scripted answer. mode "review" returns prose
// for the comparison drawer; mode "verdict" returns structured verdicts that
// the eval suite scores against the model checker.
import { defineHandler, HttpError } from '../server/lib/http.ts';
import { callClaude } from '../server/lib/claude.ts';
import { MAX_SPEC_CHARS } from '../server/lib/formalize.ts';
import { readIR } from '../server/lib/irinput.ts';
import { NAIVE_REVIEW_SYSTEM, NAIVE_VERDICT_SYSTEM, NAIVE_VERDICT_SCHEMA, fairVerdictPrompt, specAsEnglish, type FairRequirement } from '../server/lib/prompts.ts';

export default defineHandler({
  claude: true,
  maxBody: 128 * 1024,
  run: async ({ body, signal }) => {
    const mode = body.mode ?? 'review';
    if (mode !== 'review' && mode !== 'verdict') throw new HttpError(400, 'invalid_request', '"mode" must be "review" or "verdict".');
    if (mode === 'verdict' && typeof body.spec === 'string') {
      const spec = body.spec.trim();
      if (spec.length < 20 || spec.length > MAX_SPEC_CHARS) {
        throw new HttpError(400, 'invalid_request', `"spec" must be between 20 and ${MAX_SPEC_CHARS} characters.`);
      }
      const rawClauses = body.requirementClauses && typeof body.requirementClauses === 'object' && !Array.isArray(body.requirementClauses)
        ? body.requirementClauses as Record<string, unknown>
        : null;
      const requirements: FairRequirement[] = Array.isArray(body.requirementIds)
        ? body.requirementIds
            .map((x): FairRequirement | null => {
              if (typeof x === 'string' && x.trim()) {
                const id = x.trim();
                const clauseText = rawClauses && typeof rawClauses[id] === 'string' ? (rawClauses[id] as string).trim() : '';
                return clauseText ? { id, text: clauseText } : id;
              }
              if (x && typeof x === 'object' && typeof (x as Record<string, unknown>).id === 'string' && (x as { id: string }).id.trim()) {
                const id = (x as { id: string }).id.trim();
                const text = typeof (x as Record<string, unknown>).text === 'string' ? ((x as Record<string, unknown>).text as string).trim() : '';
                return text ? { id, text } : id;
              }
              return null;
            })
            .filter((x): x is FairRequirement => x !== null)
        : [];
      const eventIds = Array.isArray(body.eventIds)
        ? body.eventIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
        : [];
      if (!requirements.length || !eventIds.length) {
        throw new HttpError(400, 'invalid_request', '"requirementIds" and "eventIds" must be non-empty string arrays when "spec" is provided.');
      }
      const prompt = fairVerdictPrompt(spec, requirements, eventIds);
      const reply = await callClaude({ system: NAIVE_VERDICT_SYSTEM, user: prompt, schema: NAIVE_VERDICT_SCHEMA, maxTokens: 8000, signal });
      return { body: { mode, prompt, verdicts: reply.json, model: reply.model, ms: reply.ms, usage: reply.usage } };
    }
    const ir = readIR(body);
    if (mode === 'verdict') {
      const prompt = specAsEnglish(ir, { withEvents: true });
      const reply = await callClaude({ system: NAIVE_VERDICT_SYSTEM, user: prompt, schema: NAIVE_VERDICT_SCHEMA, maxTokens: 8000, signal });
      return { body: { mode, prompt, verdicts: reply.json, model: reply.model, ms: reply.ms, usage: reply.usage } };
    }
    const prompt = specAsEnglish(ir);
    const reply = await callClaude({ system: NAIVE_REVIEW_SYSTEM, user: prompt, maxTokens: 6000, signal });
    return { body: { mode, prompt, text: reply.text.trim(), truncated: reply.truncated, model: reply.model, ms: reply.ms, usage: reply.usage } };
  },
});

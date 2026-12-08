import { defineHandler, HttpError, readIR } from '../server/lib/http.ts';
import { callClaude } from '../server/lib/claude.ts';
import { MAX_SPEC_CHARS } from '../server/lib/formalize.ts';
import { NAIVE_REVIEW_SYSTEM, NAIVE_VERDICT_SYSTEM, NAIVE_VERDICT_SCHEMA, fairVerdictPrompt, specAsEnglish, type FairRequirement } from '../server/lib/prompts.ts';

export default defineHandler({
  claude: true,
  maxBody: 128 * 1024,
  run: async ({ body, signal }) => {
    const mode = body.mode ?? 'review';
    if (mode !== 'review' && mode !== 'verdict') throw new HttpError(400, 'invalid_request', '"mode" must be "review" or "verdict".');
    let prompt: string;
    if (mode === 'verdict' && typeof body.spec === 'string') {
      const spec = body.spec.trim();
      if (spec.length < 20 || spec.length > MAX_SPEC_CHARS) {
        throw new HttpError(400, 'invalid_request', `"spec" must be between 20 and ${MAX_SPEC_CHARS} characters.`);
      }
      const rawClauses = body.requirementClauses && typeof body.requirementClauses === 'object' && !Array.isArray(body.requirementClauses)
        ? (body.requirementClauses as Record<string, unknown>) : null;
      const requirements: FairRequirement[] = Array.isArray(body.requirementIds) ? body.requirementIds.flatMap((x): FairRequirement[] => {
        const obj = x && typeof x === 'object' ? (x as Record<string, unknown>) : null;
        const rawId = typeof x === 'string' ? x : typeof obj?.id === 'string' ? obj.id : '';
        const id = rawId.trim();
        if (!id) return [];
        const rawText = obj ? obj.text : rawClauses?.[id];
        const text = typeof rawText === 'string' ? rawText.trim() : '';
        return [text ? { id, text } : id];
      }) : [];
      const eventIds = Array.isArray(body.eventIds) ? body.eventIds.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim()) : [];
      if (!requirements.length || !eventIds.length) {
        throw new HttpError(400, 'invalid_request', '"requirementIds" and "eventIds" must be non-empty string arrays when "spec" is provided.');
      }
      prompt = fairVerdictPrompt(spec, requirements, eventIds);
    } else {
      const ir = readIR(body);
      prompt = specAsEnglish(ir, { withEvents: mode === 'verdict' });
    }
    if (mode === 'verdict') {
      const reply = await callClaude({ system: NAIVE_VERDICT_SYSTEM, user: prompt, schema: NAIVE_VERDICT_SCHEMA, maxTokens: 8000, signal });
      return { body: { mode, prompt, verdicts: reply.json, model: reply.model, ms: reply.ms, usage: reply.usage } };
    }
    const reply = await callClaude({ system: NAIVE_REVIEW_SYSTEM, user: prompt, maxTokens: 6000, signal });
    return { body: { mode, prompt, text: reply.text.trim(), truncated: reply.truncated, model: reply.model, ms: reply.ms, usage: reply.usage } };
  },
});

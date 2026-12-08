import { defineHandler, requireString } from '../server/lib/http.ts';
import { callClaude } from '../server/lib/claude.ts';
import { formalizePipeline, MAX_SPEC_CHARS } from '../server/lib/formalize.ts';

export default defineHandler({
  claude: true,
  maxBody: 32 * 1024,
  run: async ({ body, signal }) => {
    const spec = requireString(body.spec, 'spec', { min: 20, max: MAX_SPEC_CHARS });
    const out = await formalizePipeline({
      spec, callModel: callClaude, includeDiagram: body.includeDiagram !== false,
      roundTrip: typeof body.roundTrip === 'boolean' ? body.roundTrip : undefined, signal,
    });
    return { status: out.ok ? 200 : 422, body: out };
  },
});

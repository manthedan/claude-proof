// POST /api/propose-fix { ir, config? } — Claude proposes edits to guards,
// effects, parameters or assumptions; every proposal is applied to a copy of
// the model and re-checked by the real solver (with 1 bounded CEGIS refinement
// round when Round 1 produces zero verified fixes). Only proposals that prove
// every invariant are returned. Rejected ones are reported by label, never applied.
import { defineHandler } from '../server/lib/http.ts';
import { readIR } from '../server/lib/irinput.ts';
import { proposeFixWithClaude } from '../server/lib/fixes.ts';

export default defineHandler({
  claude: true,
  maxBody: 128 * 1024,
  run: async ({ body, signal }) => {
    const ir = readIR(body);
    return { body: await proposeFixWithClaude({ ir, signal, allowDeadActions: body.allowDeadActions === true }) };
  },
});

import { defineHandler, readIR } from '../server/lib/http.ts';
import { proposeFixWithClaude } from '../server/lib/fixes.ts';

export default defineHandler({
  claude: true,
  maxBody: 128 * 1024,
  run: async ({ body, signal }) => ({
    body: await proposeFixWithClaude({ ir: readIR(body), signal, allowDeadActions: body.allowDeadActions === true }),
  }),
});

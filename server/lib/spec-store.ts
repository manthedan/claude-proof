import type { IR, SpecRecord, Provenance, SearchBudget } from '../../shared/types.ts';
// The spec catalog: built-in reference fixtures merged with data/specs/*.json.
//
// Reading is public. Writing over HTTP is off unless the operator opts in with
// CLAUDE_PROOF_WRITABLE_SPECS=1 (a local, single-user setup): the endpoint is
// unauthenticated, so by default a spec someone writes stays in their browser.

import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeIR, validateIR } from '../../shared/ir.ts';
import { runGate } from '../../shared/gate.ts';
import { PRESETS } from '../../shared/presets/index.ts';
import { HttpError } from './http.ts';

export const specsDir = fileURLToPath(new URL('../../data/specs/', import.meta.url));
/** Whether this server accepts spec writes over HTTP. Read per request, never cached. */
export const remoteWritesEnabled = () => process.env.CLAUDE_PROOF_WRITABLE_SPECS === '1';
/** What re-checking one submitted spec may cost. The solver's own defaults allow
1.5M states per run, which is far too much synchronous work for one request. */
export const SAVE_BUDGET = Object.freeze({ maxStates: 20_000, maxTotalStates: 60_000, probeBudget: 8 } satisfies SearchBudget);

const readOnly = (err: unknown) => err instanceof Error && 'code' in err && ['EROFS', 'EACCES', 'EPERM'].includes(String(err.code));
const invalid = (message: string) => new HttpError(400, 'invalid_spec', message);

async function cleanupTemp(io: Pick<typeof fs, 'rm'>, file: string) {
  try {
    await io.rm(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

function checkId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw invalid('Invalid spec id.');
}

function record(input: unknown): SpecRecord {
  if (!input || typeof input !== 'object') throw invalid('Invalid spec id.');
  const { id, title, domain, order, provenance, ir } = input as Record<string, unknown>;
  checkId(id);
  if (typeof title !== 'string' || !title.trim() || typeof domain !== 'string' || !domain.trim() ||
      (order !== undefined && (typeof order !== 'number' || !Number.isFinite(order))) ||
      !provenance || typeof provenance !== 'object' || !('kind' in provenance) ||
      (provenance.kind !== 'live_generated' && provenance.kind !== 'reference_fixture')) throw invalid('Invalid spec metadata.');
  for (const key of ['model', 'prompt', 'generatedAt']) {
    const value: unknown = Reflect.get(provenance, key);
    if (value !== undefined && typeof value !== 'string') throw invalid('Invalid provenance.');
  }
  let canonical;
  try {
    if (!validateIR(ir).ok) throw invalid('Invalid IR.');
    canonical = normalizeIR(ir);
  } catch { throw invalid('Invalid IR.'); }
  return { id, title, domain, ...(order === undefined ? {} : { order }), provenance: provenance as Provenance, ir: canonical as IR };
}

const BUILT_IN: SpecRecord[] = PRESETS.map((ir) => ({ id: ir.id, title: ir.title, domain: ir.domain, provenance: { kind: 'reference_fixture' }, ir }));
const builtInSlot = new Map(BUILT_IN.map((s, i) => [s.id, i]));
// A record keeps its own `order`; one that replaces a built-in inherits that built-in's slot.
const slot = (s: SpecRecord) => s.order ?? builtInSlot.get(s.id) ?? Infinity;

export function createSpecStore({ dir = specsDir, io = fs, remoteWrites = remoteWritesEnabled } = {}) {
  return {
    /** True when POST /api/specs may persist: the operator opted in. */
    remoteWritable: () => remoteWrites() === true,
    async list(id: string | null = null) {
      if (id !== null) checkId(id);
      let files: string[] = [];
      let dirWritable = true;
      try {
        files = await io.readdir(dir);
        await io.access(dir, fs.constants.W_OK);
      } catch (err) {
        if (readOnly(err)) dirWritable = false;
        else if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      // Built-ins are always served; a saved record replaces only the built-in
      // with the same id, so saving one spec never hides the other examples.
      const byId = new Map(BUILT_IN.map((s) => [s.id, s]));
      for (const file of files.filter((f) => f.endsWith('.json'))) {
        try {
          const item = record(JSON.parse(await io.readFile(path.join(dir, file), 'utf8')));
          if (file === item.id + '.json') byId.set(item.id, item);
        } catch (err) {
          if (!(err instanceof SyntaxError || err instanceof HttpError || (err as NodeJS.ErrnoException).code === 'ENOENT')) throw err;
        }
      }
      const specs = [...byId.values()].sort((a, b) => slot(a) - slot(b) ||
        (b.provenance.generatedAt ?? '').localeCompare(a.provenance.generatedAt ?? '') || a.id.localeCompare(b.id));
      return { ok: true, specs: id === null ? specs : specs.filter((s) => s.id === id), writable: remoteWrites() === true && dirWritable };
    },
    /**
     * Validate, gate and persist one record.
     *
     *   overwrite  replace an existing record with the same id. Only the trusted
     *              showcase generator passes it; an HTTP save is create-if-absent
     *              and answers 409 instead of replacing someone else's spec.
     *   budget     state budget for the gate re-check (defaults to SAVE_BUDGET)
     */
    async save(input: unknown, { overwrite = false, budget = SAVE_BUDGET }: { overwrite?: boolean; budget?: SearchBudget } = {}) {
      const spec = record(input);
      if (!runGate(spec.ir, { sourceText: spec.provenance.prompt, ...budget }).ok) throw invalid('IR failed the deterministic gate.');
      const tmp = path.join(dir, randomUUID() + '.tmp');
      const target = path.join(dir, spec.id + '.json');
      try {
        await io.mkdir(dir, { recursive: true });
        await io.writeFile(tmp, JSON.stringify(spec, null, 2) + '\n', { flag: 'wx' });
        if (overwrite) await io.rename(tmp, target);
        else {
          // link() fails with EEXIST when the id is taken: atomic create-if-absent
          // that never exposes a half-written file.
          await io.link(tmp, target);
          await cleanupTemp(io, tmp);
        }
      } catch (err) {
        await cleanupTemp(io, tmp);
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new HttpError(409, 'spec_exists', `A spec with id "${spec.id}" already exists. Saved specs are never overwritten; choose another id.`);
        if (readOnly(err)) return { ok: true, spec, persisted: 'client_only' };
        throw err;
      }
      return { ok: true, spec, persisted: 'disk' };
    },
  };
}

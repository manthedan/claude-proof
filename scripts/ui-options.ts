import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = path.join(ROOT, 'evals', '.out', 'ui-verify', 'report.json');
export const VIEWPORT = { width: 1440, height: 900 };
const SHOTS_DIR = path.join(ROOT, 'evals', '.out', 'ui-verify', 'shots');

// ---------------------------------------------------------------------------
// CLI args & deterministic PRNG (Mulberry32)
// ---------------------------------------------------------------------------
export function parseArgs(argv: string[]) {
  let steps = 40;
  let seed = 1337;
  let out = DEFAULT_OUT;
  let strict = false;
  let shots: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--steps' && argv[i + 1]) steps = Math.max(1, Number.parseInt(argv[++i], 10) || 40);
    else if (arg.startsWith('--steps=')) steps = Math.max(1, Number.parseInt(arg.slice(8), 10) || 40);
    else if (arg === '--seed' && argv[i + 1]) seed = Number.parseInt(argv[++i], 10) || 1337;
    else if (arg.startsWith('--seed=')) seed = Number.parseInt(arg.slice(7), 10) || 1337;
    else if (arg === '--out' && argv[i + 1]) out = path.resolve(argv[++i]);
    else if (arg.startsWith('--out=')) out = path.resolve(arg.slice(6));
    else if (arg === '--strict') strict = true;
    else if (arg === '--shots') shots = SHOTS_DIR;
  }
  return { steps, seed, out, strict, shots };
}

export function createRng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const DESKTOP = { width: 1440, height: 900, mobile: false };
export const PHONE = { width: 390, height: 844, mobile: true };

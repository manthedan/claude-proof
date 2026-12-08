import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { buildMcpApp } from './build-mcp-app.ts';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');
const stage = path.join(root, `.dist-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');

async function walkFiles(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const child = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) out.push(...await walkFiles(path.join(dir, e.name), child));
    else if (e.isFile()) out.push(child);
  }
  return out;
}

async function pruneEmpty(dir: string, keepRoot: boolean): Promise<boolean> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch { return true; }
  let empty = true;
  for (const e of entries) if (!(e.isDirectory() && await pruneEmpty(path.join(dir, e.name), false))) empty = false;
  if (empty && !keepRoot) await rm(dir, { recursive: true, force: true });
  return empty;
}

try {
  await mkdir(stage, { recursive: true });
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.browser.json', '--outDir', stage], { cwd: root, stdio: 'inherit' });
  await rename(path.join(stage, 'public/src'), path.join(stage, 'js'));
  await rm(path.join(stage, 'public'), { recursive: true, force: true });
  await cp(path.join(root, 'public'), stage, { recursive: true, filter: (src) => !['src', 'dist'].includes(path.relative(path.join(root, 'public'), src)) });
  await buildMcpApp(stage);
  const appDir = path.join(root, 'public/dist');
  await mkdir(appDir, { recursive: true });
  const stagedApp = path.join(appDir, path.basename(stage));
  await cp(path.join(stage, 'mcp-app.html'), stagedApp);
  await rename(stagedApp, path.join(appDir, 'mcp-app.html'));
  try {
    await rename(stage, dist);
  } catch (err) {
    if (!['EEXIST', 'ENOTEMPTY', 'EISDIR', 'EPERM'].includes(String((err as NodeJS.ErrnoException).code))) throw err;
    await mkdir(dist, { recursive: true });
    const staged = await walkFiles(stage);
    const keep = new Set(staged);
    for (const rel of staged) {
      await mkdir(path.dirname(path.join(dist, rel)), { recursive: true });
      await rename(path.join(stage, rel), path.join(dist, rel));
    }
    for (const rel of await walkFiles(dist)) if (!keep.has(rel)) await rm(path.join(dist, rel), { force: true });
    await pruneEmpty(dist, true);
  }
} finally {
  await rm(stage, { recursive: true, force: true });
}

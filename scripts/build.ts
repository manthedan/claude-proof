import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');
const stage = path.join(root, `.dist-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');

async function collectFiles(dir: string, rel = ''): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      out.push(...await collectFiles(path.join(dir, entry.name), childRel));
    } else if (entry.isFile()) {
      out.push(childRel);
    }
  }
  return out;
}

async function pruneEmptyDirs(dir: string, keepRoot: boolean): Promise<boolean> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return true;
  }
  let empty = true;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const childEmpty = await pruneEmptyDirs(full, false);
      if (!childEmpty) empty = false;
    } else {
      empty = false;
    }
  }
  if (empty && !keepRoot) {
    await rm(dir, { recursive: true, force: true });
  }
  return empty;
}

try {
  await mkdir(stage, { recursive: true });
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.browser.json', '--outDir', stage], { cwd: root, stdio: 'inherit' });
  await rename(path.join(stage, 'public/src'), path.join(stage, 'js'));
  await rm(path.join(stage, 'public'), { recursive: true, force: true });
  await cp(path.join(root, 'public'), stage, {
    recursive: true,
    filter: source => source !== path.join(root, 'public/src'),
  });

  // Fast path: if dist/ does not exist yet, publish the staged tree in a single atomic rename.
  let publishedWhole = false;
  try {
    await rename(stage, dist);
    publishedWhole = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EISDIR' && code !== 'EPERM') throw err;
  }

  if (!publishedWhole) {
    // dist/ already exists: replace every file atomically via POSIX rename(file, target) so
    // live readers and concurrent builds never see dist/ or any asset disappear mid-build.
    await mkdir(dist, { recursive: true });
    const stagedFiles = await collectFiles(stage);
    const stagedSet = new Set(stagedFiles);
    for (const rel of stagedFiles) {
      const dst = path.join(dist, rel);
      await mkdir(path.dirname(dst), { recursive: true });
      await rename(path.join(stage, rel), dst);
    }
    const existingFiles = await collectFiles(dist);
    for (const rel of existingFiles) {
      if (!stagedSet.has(rel)) {
        await rm(path.join(dist, rel), { force: true });
      }
    }
    await pruneEmptyDirs(dist, true);
  }
} finally {
  await rm(stage, { recursive: true, force: true });
}

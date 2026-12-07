import { execFileSync } from 'node:child_process';
import { cp, mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
execFileSync(process.execPath, [tsc, '-p', 'tsconfig.browser.json'], { cwd: root, stdio: 'inherit' });
await rename(path.join(dist, 'public/src'), path.join(dist, 'js'));
await rm(path.join(dist, 'public'), { recursive: true });
await cp(path.join(root, 'public'), dist, {
  recursive: true,
  filter: source => source !== path.join(root, 'public/src'),
});

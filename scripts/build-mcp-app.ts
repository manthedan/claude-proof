import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';

// Package the emitted module graph as local factories. The entry point alone uses top-level await.
// The embedded page cannot fetch from this server, so its icon links and web font are dropped; titles fall back to the system serif.
export async function buildMcpApp(stage: string) {
  const modules = new Map<string, string>();
  async function visit(id: string) {
    if (modules.has(id)) return;
    modules.set(id, '');
    const source = await readFile(path.join(stage, id), 'utf8');
    const deps: Record<string, string> = {};
    for (const ref of ts.preProcessFile(source).importedFiles) {
      if (!ref.fileName.startsWith('.')) throw new Error('Expected a relative browser import: ' + ref.fileName);
      const child = path.posix.join(path.posix.dirname(id), ref.fileName);
      deps[ref.fileName] = child;
      await visit(child);
    }
    const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    modules.set(id, `[${JSON.stringify(deps)}, ${id === 'js/app.js' ? 'async ' : ''}function(require, exports) {\n${js}\n}]`);
  }
  await visit('js/app.js');
  const script = `const modules = {${[...modules].map(([id, factory]) => JSON.stringify(id) + ':' + factory).join(',\n')}};
const cache = new Map();
function load(id) {
  if (cache.has(id)) return cache.get(id);
  const [dependencies, factory] = modules[id], exports = {};
  cache.set(id, exports);
  const ready = factory(name => load(dependencies[name]), exports);
  return ready || exports;
}
await load("js/app.js");`;
  const css = await readFile(path.join(stage, 'styles.css'), 'utf8');
  const html = (await readFile(path.join(stage, 'index.html'), 'utf8'))
    .replace('<html ', '<html data-mcp-app="1" ')
    .replace(/<link rel="(?:icon|apple-touch-icon)"[^>]*>/g, '')
    .replace(/<link rel="stylesheet"[^>]*>/, () => '<style>' + css.replace(/@font-face\s*\{[^}]*\}\n?/g, '') + '</style>')
    .replace(/<script type="module" src="[^"]+"><\/script>/, () => '<script type="module">' + script.replace(/<\/script/gi, '<\\/script') + '</script>');
  await writeFile(path.join(stage, 'mcp-app.html'), html);
}

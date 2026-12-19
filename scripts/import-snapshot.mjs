#!/usr/bin/env node
/**
 * Import selected files from an external memory directory into the DSH memory
 * imports/ snapshot area. Excludes .git and .DS_Store automatically.
 *
 * Usage:
 *   node scripts/import-snapshot.mjs --name external \
 *     --source /path/to/external-memory \
 *     --include memory_summary.md,MEMORY.md,extensions/ad_hoc,skills
 */
import { createMemoryStore } from '../memory.mjs';

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      index += 1;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.name || !args.source) {
  console.error('Usage: node scripts/import-snapshot.mjs --name <name> --source <dir> [--include a,b,c] [--exclude x,y] [--root <memory-root>]');
  process.exit(args.help ? 0 : 2);
}

const store = createMemoryStore(args.root ? { rootPath: args.root } : {});
store.init();
const include = typeof args.include === 'string' ? args.include.split(',').map(item => item.trim()).filter(Boolean) : undefined;
const exclude = typeof args.exclude === 'string' ? args.exclude.split(',').map(item => item.trim()).filter(Boolean) : undefined;
const manifest = store.importDirectory({ name: String(args.name), source: String(args.source), include, exclude });
console.log(JSON.stringify(manifest, null, 2));

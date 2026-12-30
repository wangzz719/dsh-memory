import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync, readFileSync, realpathSync } from 'node:fs';

// Keep the accepted kernels explicit: a future release is not proof of API compatibility.
const SUPPORTED_VERSIONS = new Set(['0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.2', '0.4.0-rc.2']);

function runtimeAt(directory) {
  const anchor = realpathSync(join(directory, 'package.json'));
  const manifest = JSON.parse(readFileSync(anchor, 'utf8'));
  if (manifest.name !== '@deepseek-ai/dsh' || !SUPPORTED_VERSIONS.has(manifest.version)) {
    throw new Error(`dsh-memory requires a supported DSH runtime: ${[...SUPPORTED_VERSIONS].join(', ')}.`);
  }
  return { anchor, version: manifest.version };
}

function resolveOptional(require, name) {
  try { return require.resolve(name); }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return undefined;
  }
}

function runtimeFromEntry() {
  const entry = process.argv[1];
  if (!entry || !isAbsolute(entry)) return {};
  const require = createRequire(entry);
  const cli = resolveOptional(require, '@deepseek-ai/dsh/package.json');
  if (cli) return { runtime: runtimeAt(dirname(cli)) };

  const boot = resolveOptional(require, '@deepseek-ai/dsh-app-boot/package.json');
  if (!boot) return {};
  const manifest = JSON.parse(readFileSync(boot, 'utf8'));
  if (manifest.name !== '@deepseek-ai/dsh-app-boot' || !SUPPORTED_VERSIONS.has(manifest.version)) {
    throw new Error('dsh-memory cannot identify a supported DSH host from its entry point.');
  }
  let directory = dirname(realpathSync(boot));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(directory, 'package.json');
    if (existsSync(candidate)) {
      const parent = JSON.parse(readFileSync(candidate, 'utf8'));
      if (parent.name === '@deepseek-ai/dsh') {
        const runtime = runtimeAt(directory);
        if (runtime.version !== manifest.version) throw new Error('dsh-memory refuses mixed DSH host versions.');
        return { runtime };
      }
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return { advertisedVersion: manifest.version };
}

export function hostRequire() {
  const explicit = process.env.DSH_INSTALL_DIR;
  if (explicit !== undefined) return createRequire(runtimeAt(explicit).anchor);
  const selected = runtimeFromEntry();
  if (selected.runtime) return createRequire(selected.runtime.anchor);
  if (selected.advertisedVersion) {
    throw new Error('dsh-memory cannot identify a supported DSH host from its entry point; set DSH_INSTALL_DIR to the running CLI installation.');
  }
  throw new Error('dsh-memory cannot resolve the DSH runtime; set DSH_INSTALL_DIR to the running CLI installation.');
}

export async function hostModule(name) {
  return import(pathToFileURL(hostRequire().resolve(name)).href);
}

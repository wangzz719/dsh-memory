#!/usr/bin/env node
/**
 * Sync the shared parts of the DSH memory folder through a private Git repo.
 *
 * Shared:   notes/, rollout_summaries/, imports/, consolidated.json, .gitignore
 * Local:    state.json, errors.log, memory_summary.md, MEMORY.md, raw_memories.md
 *
 * Usage:
 *   node scripts/sync-memory.mjs [--root ~/.dsh/memory] [--init --remote <url>]
 *                                [--pull-only] [--no-rebuild] [--no-push]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createMemoryStore } from '../memory.mjs';

const GITIGNORE = `# Host-local state (never share)
/state.json
/errors.log
/metrics.jsonl
/metrics.jsonl.1

# Deterministic generated views (rebuilt by sync-memory)
/memory_summary.md
/MEMORY.md
/raw_memories.md

# Noise
.DS_Store
*.sync-conflict-*
__pycache__/
*.pyc
*.tmp-*
`;

function expandHome(value) {
  if (!value) return value;
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function parseArgs(argv) {
  const args = {
    root: path.join(os.homedir(), '.dsh', 'memory'),
    init: false,
    remote: '',
    pullOnly: false,
    noRebuild: false,
    noPush: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--init') args.init = true;
    else if (token === '--pull-only') args.pullOnly = true;
    else if (token === '--no-rebuild') args.noRebuild = true;
    else if (token === '--no-push') args.noPush = true;
    else if (token === '--help' || token === '-h') args.help = true;
    else if (token === '--root' || token === '--remote') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${token} requires a value`);
      args[token.slice(2)] = value;
      index += 1;
    } else if (token.startsWith('--root=')) args.root = token.slice('--root='.length);
    else if (token.startsWith('--remote=')) args.remote = token.slice('--remote='.length);
    else throw new Error(`unknown argument: ${token}`);
  }
  return args;
}

function runGit(root, gitArgs, { allowFail = false } = {}) {
  try {
    const stdout = execFileSync('git', gitArgs, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return allowFail ? { ok: true, stdout, stderr: '' } : stdout;
  } catch (error) {
    const stderr = error?.stderr ? String(error.stderr).trim() : '';
    const stdout = error?.stdout ? String(error.stdout).trim() : '';
    const message = `git ${gitArgs.join(' ')} failed${stderr ? `: ${stderr}` : stdout ? `: ${stdout}` : ''}`;
    if (allowFail) return { ok: false, stdout, stderr, error: message };
    const wrapped = new Error(message);
    wrapped.stderr = stderr;
    throw wrapped;
  }
}

function isGitRepo(root) {
  return runGit(root, ['rev-parse', '--is-inside-work-tree'], { allowFail: true }).ok === true;
}

function currentBranch(root) {
  const abbreviated = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true });
  if (abbreviated.ok && abbreviated.stdout.trim() && abbreviated.stdout.trim() !== 'HEAD') {
    return abbreviated.stdout.trim();
  }
  const symbolic = runGit(root, ['symbolic-ref', '--short', 'HEAD'], { allowFail: true });
  return symbolic.ok && symbolic.stdout.trim() ? symbolic.stdout.trim() : 'main';
}

function hasOrigin(root) {
  const remotes = runGit(root, ['remote'], { allowFail: true });
  if (!remotes.ok) return false;
  return remotes.stdout.split(/\s+/).filter(Boolean).includes('origin');
}

function remoteHasBranch(root, branch) {
  if (!hasOrigin(root)) return false;
  const result = runGit(root, ['ls-remote', '--heads', 'origin', branch], { allowFail: true });
  return result.ok && result.stdout.trim().length > 0;
}

function acquireLock(root) {
  const key = crypto.createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 12);
  const lock = path.join(os.tmpdir(), `dsh-memory-sync-${key}.lock`);
  const tryOpen = () => {
    const fd = fs.openSync(lock, 'wx', 0o600);
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
  };
  try {
    tryOpen();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let stale = false;
    try {
      stale = Date.now() - fs.statSync(lock).mtimeMs > 15 * 60 * 1000;
    } catch {
      stale = false;
    }
    if (!stale) throw new Error(`another sync is already running (lock: ${lock})`);
    try {
      fs.unlinkSync(lock);
    } catch {
      // Another process may have removed it first.
    }
    tryOpen();
  }
  return () => {
    try {
      fs.unlinkSync(lock);
    } catch {
      // Lock cleanup is best-effort.
    }
  };
}

function ensureGitignore(root) {
  const file = path.join(root, '.gitignore');
  if (!fs.existsSync(file)) fs.writeFileSync(file, GITIGNORE, { encoding: 'utf8', mode: 0o600 });
}

function initRepo(root, remote) {
  fs.mkdirSync(root, { recursive: true });
  ensureGitignore(root);
  if (!isGitRepo(root)) {
    runGit(root, ['init']);
    if (currentBranch(root) !== 'main') {
      runGit(root, ['symbolic-ref', 'HEAD', 'refs/heads/main'], { allowFail: true });
    }
  }
  if (remote) {
    if (hasOrigin(root)) runGit(root, ['remote', 'set-url', 'origin', remote]);
    else runGit(root, ['remote', 'add', 'origin', remote]);
  }
  runGit(root, ['add', '-A']);
  if (runGit(root, ['status', '--porcelain']).trim()) {
    runGit(root, ['commit', '-m', `memory: initial sync ${os.hostname()} ${new Date().toISOString()}`]);
  }
}

function rebaseInProgress(root) {
  const gitDir = path.join(root, '.git');
  return fs.existsSync(path.join(gitDir, 'rebase-merge')) || fs.existsSync(path.join(gitDir, 'rebase-apply'));
}

function unmergedFiles(root) {
  const result = runGit(root, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true });
  if (!result.ok) return [];
  return result.stdout.split('\n').map(line => line.trim()).filter(Boolean);
}

function resolveConsolidatedConflict(root) {
  const conflicts = unmergedFiles(root);
  if (conflicts.length === 0 || conflicts.some(file => file !== 'consolidated.json')) return false;
  // During rebase/stash-apply conflict, stage 3 ("theirs") is the local version.
  const checkout = runGit(root, ['checkout', '--theirs', '--', 'consolidated.json'], { allowFail: true });
  if (!checkout.ok) return false;
  runGit(root, ['add', '--', 'consolidated.json']);
  return true;
}

function pull(root, branch, { autostash = false } = {}) {
  if (!remoteHasBranch(root, branch)) return false;
  const pullArgs = ['pull', '--rebase'];
  if (autostash) pullArgs.push('--autostash');
  pullArgs.push('origin', branch);
  let result = runGit(root, pullArgs, { allowFail: true });
  let guard = 0;
  while (!result.ok && guard < 5) {
    guard += 1;
    if (!resolveConsolidatedConflict(root)) break;
    if (!rebaseInProgress(root)) {
      // Autostash conflict: the index is resolved and there is no rebase to continue.
      result = { ok: true, stdout: '', stderr: '' };
      break;
    }
    result = runGit(root, ['-c', 'core.editor=true', 'rebase', '--continue'], { allowFail: true });
  }
  if (result.ok) return true;
  if (rebaseInProgress(root)) runGit(root, ['rebase', '--abort'], { allowFail: true });
  throw new Error(
    `git pull failed in ${root}; resolve the conflict manually and rerun.\n`
    + `Only consolidated.json conflicts are auto-resolved; other conflicts must be fixed manually.\n${result.error}`,
  );
}

function rebuild(root) {
  const store = createMemoryStore({ rootPath: root });
  store.init();
  const stats = store.consolidate();
  return {
    notes: stats.notes,
    summaries: stats.summaries,
    consolidated: stats.consolidated,
  };
}

function securePermissions(root) {
  const chmodSafe = (target, mode) => {
    try {
      fs.chmodSync(target, mode);
    } catch {
      // Permission tightening is best-effort on filesystems that ignore chmod.
    }
  };
  chmodSafe(root, 0o700);
  for (const rel of ['notes', 'rollout_summaries', 'imports']) {
    const base = path.join(root, rel);
    if (!fs.existsSync(base)) continue;
    const walk = target => {
      let stat;
      try {
        stat = fs.statSync(target);
      } catch {
        return;
      }
      if (stat.isDirectory()) {
        chmodSafe(target, 0o700);
        for (const name of fs.readdirSync(target)) walk(path.join(target, name));
      } else if (stat.isFile()) {
        chmodSafe(target, (stat.mode & 0o111) !== 0 ? 0o700 : 0o600);
      }
    };
    walk(base);
  }
  for (const rel of ['consolidated.json', '.gitignore']) {
    const target = path.join(root, rel);
    if (fs.existsSync(target)) chmodSafe(target, 0o600);
  }
}

function commitAll(root, host) {
  runGit(root, ['add', '-A']);
  if (!runGit(root, ['status', '--porcelain']).trim()) return null;
  runGit(root, ['commit', '-m', `memory: sync ${host} ${new Date().toISOString()}`]);
  return runGit(root, ['rev-parse', '--short', 'HEAD']).trim();
}

function push(root, branch) {
  if (!hasOrigin(root)) return false;
  let result = runGit(root, ['push', '-u', 'origin', branch], { allowFail: true });
  if (!result.ok) {
    pull(root, branch);
    result = runGit(root, ['push', '-u', 'origin', branch], { allowFail: true });
  }
  if (!result.ok) throw new Error(`git push failed: ${result.error}`);
  return true;
}

function printHelp() {
  console.log(`Usage: node scripts/sync-memory.mjs [options]

Options:
  --root <path>      Memory root (default: ~/.dsh/memory)
  --init             Initialize the Git repo and optional origin remote
  --remote <url>     Origin remote URL (used with --init)
  --pull-only        Pull and rebuild generated views, without commit/push
  --no-rebuild       Skip deterministic summary/registry rebuild
  --no-push          Commit locally without pushing
  -h, --help         Show this help`);
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
if (args.help) {
  printHelp();
  process.exit(0);
}

const root = path.resolve(expandHome(args.root));
let releaseLock = null;
try {
  releaseLock = acquireLock(root);
  if (args.init) initRepo(root, args.remote);
  if (!isGitRepo(root)) {
    throw new Error(`not a git repository: ${root} (run with --init --remote <url> first)`);
  }
  ensureGitignore(root);
  const branch = currentBranch(root);
  const result = {
    ok: true,
    root,
    branch,
    host: os.hostname(),
    pulled: false,
    rebuilt: null,
    committed: null,
    pushed: false,
  };
  if (!args.pullOnly) {
    result.committed = commitAll(root, result.host);
  }
  result.pulled = pull(root, branch, { autostash: args.pullOnly });
  if (!args.noRebuild) {
    result.rebuilt = rebuild(root);
    securePermissions(root);
  }
  if (!args.pullOnly && !args.noPush) {
    result.pushed = push(root, branch);
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error?.message || String(error) }, null, 2));
  process.exitCode = 1;
} finally {
  if (releaseLock) releaseLock();
}

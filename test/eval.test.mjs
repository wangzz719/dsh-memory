import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('offline recall evaluation stays within quality and injection budgets', () => {
  const output = execFileSync(process.execPath, ['scripts/eval-recall.mjs', '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const result = JSON.parse(output);
  assert.ok(result.knowledge.recallAt1 >= 0.9, `knowledge recall@1 too low: ${result.knowledge.recallAt1}`);
  assert.ok(result.knowledge.recallAtTop >= 0.9, `knowledge recall@top too low: ${result.knowledge.recallAtTop}`);
  assert.ok(result.knowledge.maxInjectedChars <= 2200, `recall block over budget: ${result.knowledge.maxInjectedChars}`);
  assert.ok(result.search, 'expected search evaluation');
  assert.ok(result.search.recallAt1 >= 0.9, `search recall@1 too low: ${result.search.recallAt1}`);
  assert.ok(result.search.recallAtTop >= 0.9, `search recall@top too low: ${result.search.recallAtTop}`);
});

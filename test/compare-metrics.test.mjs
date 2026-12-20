import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('compare-metrics reports LLM and session-state deltas', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-metrics-test-'));
  try {
    const before = path.join(dir, 'before.jsonl');
    const after = path.join(dir, 'after.jsonl');
    fs.writeFileSync(before, [
      { event: 'llm_call', ok: true, inputChars: 100, outputChars: 20, durationMs: 10, usage: { promptTokens: 30, completionTokens: 5 } },
      { event: 'llm_call', ok: true, inputChars: 200, outputChars: 40, durationMs: 20, usage: { promptTokens: 60, completionTokens: 10, cacheReadTokens: 12 } },
    ].map(line => JSON.stringify(line)).join('\n'));
    fs.writeFileSync(after, [
      { event: 'llm_call', ok: true, inputChars: 150, outputChars: 30, durationMs: 15, usage: { promptTokens: 45, completionTokens: 8 } },
      { event: 'llm_call', ok: false, inputChars: 50, outputChars: 0, durationMs: 5 },
      { event: 'session_state', injected: true, reason: 'injected', blockChars: 400, blockBytes: 410, durationMs: 2 },
      { event: 'session_state', injected: false, reason: 'unchanged', blockChars: 400, blockBytes: 410, durationMs: 1 },
    ].map(line => JSON.stringify(line)).join('\n'));
    const output = execFileSync(process.execPath, [
      'scripts/compare-metrics.mjs',
      '--before', before,
      '--after', after,
      '--json',
    ], { cwd: repoRoot, encoding: 'utf8' });
    const result = JSON.parse(output);
    assert.equal(result.before.llm.calls, 2);
    assert.equal(result.after.llm.calls, 2);
    assert.equal(result.delta.llm.failed, 1);
    assert.equal(result.before.llm.totalPromptTokens, 90);
    assert.equal(result.after.llm.totalPromptTokens, 45);
    assert.equal(result.delta.llm.totalPromptTokens, -45);
    assert.equal(result.after.sessionState.calls, 2);
    assert.equal(result.after.sessionState.injected, 1);
    assert.equal(result.after.sessionState.avgBlockChars, 400);
    assert.equal(result.delta.sessionState.injected, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

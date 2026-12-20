import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemoryStore } from '../memory.mjs';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-retrieval-test-'));
}

test('knowledge recall uses heading-path chunks and identifier/trigram matching', () => {
  const root = tempRoot();
  const knowledge = path.join(root, 'knowledge');
  fs.mkdirSync(knowledge, { recursive: true });
  fs.writeFileSync(path.join(knowledge, 'case-ident.md'), `---
id: case-ident
title: Nginx config drift
status: verified
---
# Nginx config drift

## Summary

Summary text about rollback and upstream drift.

## Details

### Rollback checklist

- **error_code**：ERR_UPSTREAM_TIMEOUT_502
- **path**：config/nginx/upstream.conf
`);
  const store = createMemoryStore({ rootPath: path.join(root, 'memory'), knowledgeRoots: [knowledge] });
  store.init();

  const byChunk = store.recall({ query: 'rollback checklist' });
  assert.equal(byChunk.results[0].id, 'case-ident');
  assert.equal(byChunk.results[0].chunk.heading, 'Nginx config drift > Details > Rollback checklist');
  assert.equal(byChunk.results[0].chunk.line, 14);
  assert.equal('rrfScore' in byChunk.results[0], false);

  const rootChunk = store.recall({ query: 'Nginx config drift' });
  assert.equal(rootChunk.results[0].id, 'case-ident');
  assert.equal(rootChunk.results[0].chunk, undefined);

  const hyphenVariant = store.recall({ query: 'ERR-UPSTREAM-TIMEOUT' });
  assert.equal(hyphenVariant.results[0].id, 'case-ident');
  assert.ok(hyphenVariant.results[0].matched.some(item => item.startsWith('identifier=')));

  const typo = store.recall({ query: 'upstrem' });
  assert.equal(typo.results[0].id, 'case-ident');
  assert.ok(typo.results[0].matched.some(item => item.startsWith('identifier=')));
});

test('memory_search matches heading paths, normalized identifiers, and trigram typos', () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: path.join(root, 'memory') });
  store.init();
  fs.writeFileSync(path.join(root, 'memory', 'notes', 'structured.md'), `# Rollback Guide

## Upstream Config

ERR_UPSTREAM_TIMEOUT_502 appears here.

Additional detail.
`);

  const identifier = store.search({ query: 'ERR-UPSTREAM-TIMEOUT' });
  assert.ok(identifier.results.some(item => item.path === 'notes/structured.md' && item.line === 5));
  assert.equal(identifier.results.find(item => item.path === 'notes/structured.md').heading, 'Rollback Guide > Upstream Config');

  const headingContext = store.search({ query: 'rollback 502' });
  assert.ok(headingContext.results.some(item => item.path === 'notes/structured.md' && item.line === 5));

  const typo = store.search({ query: 'upstrem' });
  assert.ok(typo.results.some(item => item.path === 'notes/structured.md'));
});

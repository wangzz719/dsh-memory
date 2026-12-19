import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemoryStore, normalizeConsolidated } from '../memory.mjs';
import { apply } from '../index.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-recall-test-'));
}

function writeKnowledge(root) {
  fs.mkdirSync(path.join(root, 'sources'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sources/case-demo-drill.md'), `---
id: case-demo-drill
title: Demo deploy drill
domain: example
tags: ["capacity", "drill"]
status: verified
---
# Demo deploy drill

## Summary

A deploy drill saturated the receiving cluster.

## Key Points

- Capacity precheck failed before the drill.
`);
  fs.writeFileSync(path.join(root, 'knowledge-index.md'), `# Knowledge index

## ENT-001-capacity

- **status**：active
- **tags**：capacity, drill
- **signals**：topic=deployment; change=drill
- **summary**：Check capacity before a deploy drill.

## ENT-002-retired

- **status**：retired
- **tags**：capacity
- **signals**：topic=deployment
`);
}

test('generic structured recall ranks entries, matches arbitrary fields, and skips inactive entries', () => {
  const root = tempRoot();
  const knowledge = path.join(root, 'knowledge');
  writeKnowledge(knowledge);
  const store = createMemoryStore({ rootPath: path.join(root, 'memory'), knowledgeRoots: [knowledge] });
  store.init();

  const bySignal = store.recall({ signals: { topic: 'deployment' } });
  assert.equal(bySignal.ok, true);
  assert.deepEqual(bySignal.results.map(item => item.id), ['ENT-001-capacity']);
  assert.ok(bySignal.results[0].matched.includes('topic=deployment'));

  const all = store.recall({ signals: { topic: 'deployment' }, includeInactive: true });
  assert.ok(all.results.some(item => item.id === 'ENT-002-retired'));

  const byQuery = store.recall({ query: 'deploy drill capacity', signals: { domain: 'example' } });
  assert.ok(byQuery.results.some(item => item.id === 'case-demo-drill'));
  assert.ok(byQuery.results[0].score > 0);
  assert.ok(byQuery.results[0].card.includes('file:'));

  const block = store.buildRecallBlock({ query: 'capacity deploy drill' });
  assert.match(block.block, /ENT-001-capacity|case-demo-drill/);
  assert.ok(block.block.length <= store.config.recallMaxChars);
  const status = store.status();
  assert.equal(status.knowledge.entries, 3);
  assert.equal(status.knowledge.files, 2);
  assert.ok(status.lastRecall.results.length >= 1);
});

test('memory_recall tool and proactive session recall inject generic knowledge cards', async () => {
  const root = tempRoot();
  const knowledge = path.join(root, 'knowledge');
  writeKnowledge(knowledge);
  const tools = new Map();
  const sections = [];
  const contexts = [];
  const listeners = new Map();
  const ctx = {
    get: () => undefined,
    systemPrompt: {
      getSectionOrder: () => 2300,
      getContextOrder: () => 220,
      section(section) {
        sections.push(section);
        return () => {};
      },
      context(entry) {
        contexts.push(entry);
        return () => {};
      },
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool);
        return () => {};
      },
    },
    on(eventName, listener) {
      listeners.set(eventName, listener);
      return () => {};
    },
  };
  const cleanup = apply(ctx, {
    rootPath: path.join(root, 'memory'),
    knowledgeRoots: [knowledge],
    sessionMemory: true,
    maxRecallCards: 2,
    proactiveRecall: true,
  });
  try {
    const recalled = JSON.parse(await tools.get('memory_recall').execute({
      query: 'deploy drill capacity',
      signals: { domain: 'example' },
    }, {}));
    assert.ok(recalled.results.some(item => item.id === 'case-demo-drill'));

    const session = {
      header: { id: 'session-recall', cwd: '/tmp/ws' },
      snapshotEvents: () => [],
    };
    const userMessage = {
      id: 'user-1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'We just ran a deploy drill and capacity looks wrong.' }],
    };
    const preStep = listeners.get('agent/pre-step');
    assert.ok(preStep, 'expected an agent/pre-step listener');
    const decision = await preStep({
      agent: { session },
      messages: [userMessage],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [userMessage] }));
    assert.equal(decision.kind, 'enter');
    const recallMessage = decision.messages.find(message => message.source?.kind === 'memory-recall');
    assert.ok(recallMessage, 'expected a memory-recall message');
    assert.match(JSON.stringify(recallMessage), /Recalled Knowledge/);
    assert.match(JSON.stringify(recallMessage), /ENT-001-capacity|case-demo-drill/);

    const repeat = await preStep({
      agent: { session },
      messages: [userMessage],
      turn: 2,
      step: 1,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [userMessage] }));
    assert.equal(repeat.messages.length, 1, 'identical recall block should not be appended twice');

    const prompt = sections[0].text({ session: { id: 'session-recall', header: { cwd: '/tmp/ws' } } });
    assert.doesNotMatch(prompt, /session-recall/);
    assert.doesNotMatch(prompt, /019c6e27-e55b-73d1-87d8-4e01f1f75043/);
    const contextText = contexts[0].text({ agent: { session } });
    assert.match(contextText, /Current session id: session-recall/);
    assert.match(contextText, /Current workspace: \/tmp\/ws/);
    assert.match(contextText, /MEMORY_SUMMARY BEGINS/);
    assert.doesNotMatch(contextText, /Recalled Knowledge/);
  } finally {
    cleanup();
  }
});

test('runtime memory context is frozen per session and proactive recall is opt-in', async () => {
  const root = tempRoot();
  const knowledge = path.join(root, 'knowledge');
  writeKnowledge(knowledge);
  const contexts = [];
  const listeners = new Map();
  const ctx = {
    get: () => undefined,
    systemPrompt: {
      getSectionOrder: () => 2300,
      getContextOrder: () => 220,
      section: () => () => {},
      context(entry) {
        contexts.push(entry);
        return () => {};
      },
    },
    tools: { register: () => () => {} },
    on(eventName, listener) { listeners.set(eventName, listener); return () => {}; },
  };
  const cleanup = apply(ctx, {
    rootPath: path.join(root, 'memory'),
    knowledgeRoots: [knowledge],
    sessionMemory: true,
  });
  try {
    const session = { header: { id: 'stable-session', cwd: '/tmp/ws' }, snapshotEvents: () => [] };
    listeners.get('session/event')(session, {
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'deploy drill capacity' }] },
    });
    const first = contexts[0].text({ agent: { session } });
    assert.match(first, /MEMORY_SUMMARY BEGINS/);
    assert.doesNotMatch(first, /Recalled Knowledge/);

    const store = createMemoryStore({ rootPath: path.join(root, 'memory') });
    store.addNote({ text: 'A new memory added after session start.', kind: 'fact', title: 'late' });
    const second = contexts[0].text({ agent: { session } });
    assert.equal(second, first);
  } finally {
    cleanup();
  }
});

test('knowledgeExclude skips default index/log/schema/original/archive files', () => {
  const root = tempRoot();
  const knowledge = path.join(root, 'knowledge');
  fs.mkdirSync(path.join(knowledge, 'schema'), { recursive: true });
  fs.mkdirSync(path.join(knowledge, 'archives'), { recursive: true });
  const entry = (id, title, body = '') => `---\nid: ${id}\n---\n# ${title}\n\n${body}\n`;
  fs.writeFileSync(path.join(knowledge, 'real.md'), entry('real', 'needle real', 'real content'));
  fs.writeFileSync(path.join(knowledge, 'log.md'), entry('log', 'needle log', 'log content'));
  fs.writeFileSync(path.join(knowledge, 'index.md'), entry('index', 'needle index', 'index content'));
  fs.writeFileSync(path.join(knowledge, 'schema/field.md'), entry('schema', 'needle schema', 'schema content'));
  fs.writeFileSync(path.join(knowledge, 'raw-original.md'), entry('original', 'needle original', 'original content'));
  fs.writeFileSync(path.join(knowledge, 'archives/old.md'), entry('archive', 'needle archive', 'archive content'));

  const store = createMemoryStore({ rootPath: path.join(root, 'memory'), knowledgeRoots: [knowledge] });
  store.init();
  assert.equal(store.status().knowledge.files, 1);
  assert.deepEqual(store.recall({ query: 'needle' }).results.map(item => item.id), ['real']);

  const custom = createMemoryStore({
    rootPath: path.join(root, 'memory-custom'),
    knowledgeRoots: [knowledge],
    knowledgeExclude: ['extra.md'],
  });
  custom.init();
  assert.equal(custom.status().knowledge.files, 6);
  assert.ok(custom.recall({ query: 'needle' }).results.some(item => item.id === 'log'));
});

test('knowledge cards skip metadata fields and prioritize summary/match/signals/checks', () => {
  const root = tempRoot();
  const knowledge = path.join(root, 'knowledge');
  fs.mkdirSync(knowledge, { recursive: true });
  fs.writeFileSync(path.join(knowledge, 'entry.md'), `---
id: entry-1
type: source
source_sha256: abcdef123456
evidence_status: original-checked
created: 2026-12-01
updated: 2026-12-02
---
# needle guide

## Summary

Useful summary text.

## Details

- **match**：match text
- **signals**：key=needle
- **earlier_checks**：check this first
`);
  const store = createMemoryStore({ rootPath: path.join(root, 'memory'), knowledgeRoots: [knowledge] });
  store.init();
  const result = store.recall({ query: 'needle' });
  assert.equal(result.results.length, 1);
  const card = result.results[0].card;
  assert.match(card, /summary: Useful summary text/);
  assert.match(card, /匹配|match/);
  assert.match(card, /信号|signals/);
  assert.match(card, /更早检查|earlier_checks/);
  assert.doesNotMatch(card, /abcdef123456/);
  assert.doesNotMatch(card, /source_sha256|evidence_status|created:/);
  assert.ok(card.indexOf('summary:') < card.indexOf('match:'));
});

test('minScore filters weak text-only matches and can be overridden', () => {
  const root = tempRoot();
  const knowledge = path.join(root, 'knowledge');
  fs.mkdirSync(knowledge, { recursive: true });
  fs.writeFileSync(path.join(knowledge, 'strong.md'), `---\nid: strong\n---\n# needle strong\n\nbody\n`);
  fs.writeFileSync(path.join(knowledge, 'weak.md'), `---\nid: weak\n---\n# weak\n\nneedle\n`);
  const store = createMemoryStore({ rootPath: path.join(root, 'memory'), knowledgeRoots: [knowledge] });
  store.init();
  assert.deepEqual(store.recall({ query: 'needle' }).results.map(item => item.id), ['strong']);
  const all = store.recall({ query: 'needle', minScore: 0 });
  assert.ok(all.results.some(item => item.id === 'weak'));
});

test('search uses BM25 scoring, Chinese aliases, and an in-memory cache', () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: root });
  store.init();
  store.addNote({ text: '发布窗口前容量不足，任务执行失败。', kind: 'fact', title: 'deploy' });
  store.addNote({ text: '普通发布后出现错误率上升。', kind: 'fact', title: 'release' });
  const first = store.search({ query: '发布窗口 容量不足' });
  assert.ok(first.total >= 1);
  assert.ok(first.results[0].matched.length >= 1);
  assert.equal(typeof first.results[0].score, 'number');
  assert.ok(first.results.some(result => result.path.startsWith('notes/')));
  const second = store.search({ query: '发布窗口 容量不足' });
  assert.equal(second.total, first.total);
  assert.ok(store.status().searchCacheFiles > 0);
});

test('memory_forget archives a note and removes it from summary and search', async () => {
  const root = tempRoot();
  const tools = new Map();
  const ctx = {
    get: () => undefined,
    systemPrompt: { getSectionOrder: () => 2300, section: () => () => {} },
    tools: { register(tool) { tools.set(tool.name, tool); return () => {}; } },
    on: () => () => {},
  };
  const cleanup = apply(ctx, { rootPath: path.join(root, 'memory'), sessionMemory: true });
  try {
    const note = JSON.parse(await tools.get('memory_note').execute({
      text: 'Temporary wrong fact about deploy branch.',
      title: 'wrong fact',
      kind: 'fact',
    }, {}));
    const memoryRoot = path.join(root, 'memory');
    assert.match(fs.readFileSync(path.join(memoryRoot, 'memory_summary.md'), 'utf8'), /Temporary wrong fact/);
    const forgotten = JSON.parse(await tools.get('memory_forget').execute({
      path: note.file,
      reason: 'user corrected it',
    }, {}));
    assert.equal(forgotten.ok, true);
    assert.ok(forgotten.archived.startsWith('notes/archive/'));
    assert.doesNotMatch(fs.readFileSync(path.join(memoryRoot, 'memory_summary.md'), 'utf8'), /Temporary wrong fact/);
    assert.doesNotMatch(fs.readFileSync(path.join(memoryRoot, 'MEMORY.md'), 'utf8'), /Temporary wrong fact/);
    const store = createMemoryStore({ rootPath: memoryRoot });
    assert.equal(store.search({ query: 'Temporary wrong fact', scope: 'notes' }).total, 0);
    assert.ok(fs.existsSync(path.join(memoryRoot, forgotten.archived)));
    assert.throws(() => store.archiveNote({ path: '../outside.md' }), /escapes/);
  } finally {
    cleanup();
  }
});

test('custom redaction patterns and consolidated dedupe/caps work', () => {
  const root = tempRoot();
  const store = createMemoryStore({
    rootPath: root,
    redactPatterns: ['CUSTOM-\\d+'],
  });
  store.init();
  store.addNote({
    text: 'Cookie: session=abcdef1234567890; custom CUSTOM-12345; Authorization: Basic abcdef',
    kind: 'fact',
    title: 'secret',
  });
  const summary = fs.readFileSync(path.join(root, 'memory_summary.md'), 'utf8');
  assert.match(summary, /\[redacted\]/);
  assert.doesNotMatch(summary, /CUSTOM-12345/);
  assert.doesNotMatch(summary, /abcdef1234567890/);

  const normalized = normalizeConsolidated({
    preferences: ['same fact', 'Same fact', 'other fact'],
    workspace_notes: [{ cwd: '/tmp/ws', items: ['a', 'A', 'b'] }],
    reusable_knowledge: Array.from({ length: 60 }, (_, index) => `fact-${index}`),
  });
  assert.deepEqual(normalized.preferences, ['same fact', 'other fact']);
  assert.deepEqual(normalized.workspaceNotes[0].items, ['a', 'b']);
  store.saveConsolidated({ preferences: Array.from({ length: 40 }, (_, index) => `pref-${index}`) });
  store.consolidate();
  const rendered = fs.readFileSync(path.join(root, 'memory_summary.md'), 'utf8');
  assert.match(rendered, /pref-24/);
  assert.doesNotMatch(rendered, /pref-25/);
});

test('excluded workspaces are skipped during live summarization', () => {
  const root = tempRoot();
  const listeners = new Map();
  const ctx = {
    get: () => undefined,
    systemPrompt: { getSectionOrder: () => 2300, section: () => () => {} },
    tools: { register: () => () => {} },
    on(eventName, listener) { listeners.set(eventName, listener); return () => {}; },
  };
  const cleanup = apply(ctx, {
    rootPath: path.join(root, 'memory'),
    excludeWorkspaces: ['/tmp/secret-workspace'],
  });
  try {
    const session = {
      header: { id: 'secret-session', cwd: '/tmp/secret-workspace' },
      snapshotEvents: () => [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'secret task' }] } },
        { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'secret answer' }] } } },
        { type: 'turn/end', data: { turn: 1 } },
      ],
    };
    listeners.get('session/event')(session, { type: 'turn/end', data: { turn: 1 } });
    assert.equal(fs.readdirSync(path.join(root, 'memory', 'rollout_summaries')).length, 0);
  } finally {
    cleanup();
  }
});

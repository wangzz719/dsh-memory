import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMemoryStore } from '../memory.mjs';
import { apply } from '../index.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-guard-test-'));
}

function mockContext() {
  const tools = new Map();
  const sections = [];
  const contexts = [];
  const listeners = new Map();
  const ctx = {
    get: () => undefined,
    systemPrompt: {
      getSectionOrder: () => 2300,
      getContextOrder: () => 220,
      section(section) { sections.push(section); return () => {}; },
      context(entry) { contexts.push(entry); return () => {}; },
    },
    tools: {
      register(tool) { tools.set(tool.name, tool); return () => {}; },
    },
    on(eventName, listener) { listeners.set(eventName, listener); return () => {}; },
  };
  return { ctx, tools, sections, contexts, listeners };
}

test('tool schemas are byte-identical across plugin loads and have no dynamic tokens', () => {
  const root = tempRoot();
  const first = mockContext();
  const second = mockContext();
  const cleanupFirst = apply(first.ctx, { rootPath: path.join(root, 'memory-a'), sessionMemory: true });
  const cleanupSecond = apply(second.ctx, { rootPath: path.join(root, 'memory-b'), sessionMemory: true });
  try {
    const shape = tools => [...tools.values()]
      .map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const left = shape(first.tools);
    const right = shape(second.tools);
    assert.deepEqual(left, right);
    assert.deepEqual(left.map(tool => tool.name), [
      'memory_consolidate',
      'memory_forget',
      'memory_ingest',
      'memory_list',
      'memory_note',
      'memory_read',
      'memory_recall',
      'memory_search',
      'memory_status',
    ]);
    const serialized = JSON.stringify(left);
    assert.doesNotMatch(serialized, /memory-a|memory-b|\/tmp\/|session-/);
    const search = first.tools.get('memory_search');
    assert.match(search.description, /typo-tolerant matching/);
    assert.match(search.parameters.properties.query.description, /within the same heading/);
    assert.doesNotMatch(search.description, /literal substring/);
    const recall = first.tools.get('memory_recall');
    assert.ok(recall.parameters.properties.id, 'memory_recall exposes exact id lookup');
  } finally {
    cleanupFirst();
    cleanupSecond();
  }
});

test('memory prompt is static across sessions and contains no dynamic session fields', () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: path.join(root, 'memory') });
  store.init();
  const first = store.renderPrompt();
  const second = store.renderPrompt();
  assert.equal(first, second);
  assert.match(first, /Memory root:/);
  assert.doesNotMatch(first, /stats-session|Current workspace|\/tmp\/ws/);
  const other = createMemoryStore({ rootPath: path.join(root, 'memory') });
  other.init();
  assert.equal(other.renderPrompt(), first);
});

test('memory prompt puts skill and tool discovery before memory lookup', () => {
  const root = tempRoot();
  const knowledge = path.join(root, 'knowledge');
  fs.mkdirSync(knowledge, { recursive: true });
  const store = createMemoryStore({ rootPath: path.join(root, 'memory'), knowledgeRoots: [knowledge] });
  store.init();
  const prompt = store.renderPrompt();
  const skillEntry = prompt.indexOf('1. Confirm available skills and tool entry points first');
  const conventions = prompt.indexOf('2. Read project conventions');
  const memoryLookup = prompt.indexOf('3. Use memory only to fill in tool paths and historical context');
  const execute = prompt.indexOf('4. Execute the task.');
  assert.ok(skillEntry >= 0, 'prompt names skill and tool entry confirmation first');
  assert.ok(conventions > skillEntry, 'project conventions follow tool entry confirmation');
  assert.ok(memoryLookup > conventions, 'memory lookup follows project conventions');
  assert.ok(execute > memoryLookup, 'task execution follows memory lookup');
  assert.match(prompt, /memory never replaces tool discovery/);
  assert.match(prompt, /Quick memory pass \(after steps 1-2 above\):/);
  assert.match(prompt, /Reuse tool paths, conventions, and facts already established in the current conversation/);
  assert.match(prompt, /After Lookup order steps 1-2/);
  assert.match(prompt, /cite `memory_recall` knowledge entries inline/);
});

test('metrics recording does not alter prompts, context, summary, or search results', () => {
  const root = tempRoot();
  const memoryRoot = path.join(root, 'memory');
  const store = createMemoryStore({ rootPath: memoryRoot });
  store.init();
  store.addNote({ text: 'Metrics guard note.', kind: 'fact' });
  const beforePrompt = store.renderPrompt();
  const beforeContext = store.renderMemoryContext({ cwd: '/tmp/ws', sessionId: 'metrics-guard' });
  const beforeSummary = fs.readFileSync(path.join(memoryRoot, 'memory_summary.md'), 'utf8');
  const beforeSearch = store.search({ query: 'Metrics guard note' });

  store.recordMetric('llm_call', {
    kind: 'consolidate',
    trigger: 'manual',
    durationMs: 12,
    inputChars: 100,
    outputChars: 40,
    ok: true,
  });
  store.recordMetric('search', { durationMs: 1, results: 1 });

  assert.equal(store.renderPrompt(), beforePrompt);
  assert.equal(store.renderMemoryContext({ cwd: '/tmp/ws', sessionId: 'metrics-guard' }), beforeContext);
  assert.equal(fs.readFileSync(path.join(memoryRoot, 'memory_summary.md'), 'utf8'), beforeSummary);
  assert.deepEqual(store.search({ query: 'Metrics guard note' }), beforeSearch);
  assert.ok(fs.existsSync(path.join(memoryRoot, 'metrics.jsonl')));
  const searchAll = store.search({ query: 'metrics.jsonl', scope: 'all' });
  assert.ok(!searchAll.results.some(item => item.path === 'metrics.jsonl'));
});

test('summary and recall injection stay within budgets and never slice cards mid-entry', () => {
  const root = tempRoot();
  const knowledge = path.join(root, 'knowledge');
  fs.mkdirSync(knowledge, { recursive: true });
  const longEvidence = Array.from({ length: 30 }, (_, index) => `E${index + 1}: evidence line ${index + 1} with enough words to exceed the small card budget`).join(' ');
  fs.writeFileSync(path.join(knowledge, 'long.md'), `---\nid: long-entry\ntitle: Long entry\nstatus: active\n---\n# Long entry\n\n## Summary\n\nNeedle long entry summary.\n\n## Key Points\n\n- **signals**：topic=needle\n- **evidence**：${longEvidence}\n`);
  fs.writeFileSync(path.join(knowledge, 'short.md'), `---\nid: short-entry\ntitle: Short entry\n---\n# Short entry\n\n## Summary\n\nNeedle short entry summary.\n\n## Key Points\n\n- **signals**：topic=needle\n`);
  const store = createMemoryStore({
    rootPath: path.join(root, 'memory'),
    knowledgeRoots: [knowledge],
    recallMaxChars: 700,
    cardMaxChars: 400,
    maxSummaryChars: 1000,
  });
  store.init();
  const block = store.buildRecallBlock({ query: 'needle', minScore: 0 });
  assert.ok(block.block.length <= store.config.recallMaxChars);
  assert.ok(block.block.includes('- file:'));
  assert.ok(block.block.includes('- read:'));
  assert.ok(!block.block.includes('…'), 'recall block must not slice a card with an ellipsis');
  assert.ok(block.pointerIds.length >= 1);

  const byId = store.recall({ id: 'long-entry', minScore: 0 });
  assert.equal(byId.results[0].id, 'long-entry');
  assert.ok(byId.results[0].fields.evidence[0].includes('E30:'));
  assert.ok(byId.results[0].card.length <= store.config.cardMaxChars);
  assert.ok(byId.results[0].card.includes('- read:'));

  for (let index = 0; index < 40; index += 1) {
    store.addNote({ text: `Long summary note ${index}: ${'x'.repeat(80)}`, kind: 'fact', title: `note-${index}` });
  }
  const context = store.renderMemoryContext({ cwd: '/tmp/ws', sessionId: 'session-budget' });
  const match = /========= MEMORY_SUMMARY BEGINS =========\n([\s\S]*?)\n========= MEMORY_SUMMARY ENDS =========/.exec(context);
  assert.ok(match, 'expected summary markers');
  assert.ok(match[1].length <= store.config.maxSummaryChars);
});

test('recall cards, fields, and blocks redact secrets', () => {
  const root = tempRoot();
  const knowledge = path.join(root, 'knowledge');
  fs.mkdirSync(knowledge, { recursive: true });
  const secret = 'Bearer abcdefghijklmnopqrstuvwxyz012345';
  fs.writeFileSync(path.join(knowledge, 'secret.md'), `---\nid: secret-entry\ntitle: Secret entry\n---\n# Secret entry\n\n## Summary\n\nLeak ${secret} here.\n\n## Key Points\n\n- **signals**：topic=secret\n- **note**：token=abcdefghijklmnopqrstuvwxyz\n`);
  const store = createMemoryStore({ rootPath: path.join(root, 'memory'), knowledgeRoots: [knowledge] });
  store.init();
  const result = store.recall({ query: 'secret leak', minScore: 0 });
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /abcdefghijklmnopqrstuvwxyz/);
  assert.match(serialized, /\[redacted\]/);
  const block = store.buildRecallBlock({ query: 'secret leak', minScore: 0 });
  assert.doesNotMatch(block.block, /abcdefghijklmnopqrstuvwxyz/);
});

test('proactive recall enforces cardMaxChars before recallMaxChars', () => {
  const root = tempRoot();
  const knowledge = path.join(root, 'knowledge');
  fs.mkdirSync(knowledge, { recursive: true });
  fs.writeFileSync(path.join(knowledge, 'mid.md'), `---\nid: mid-entry\ntitle: Mid entry\n---\n# Mid entry\n\n## Summary\n\nneedle summary.\n\n## Details\n\n- **note**：${'word '.repeat(120)}\n`);
  const store = createMemoryStore({
    rootPath: path.join(root, 'memory'),
    knowledgeRoots: [knowledge],
    cardMaxChars: 400,
    recallMaxChars: 2200,
  });
  store.init();
  const block = store.buildRecallBlock({ query: 'needle', minScore: 0 });
  assert.ok(block.block.length <= store.config.recallMaxChars);
  assert.deepEqual(block.includedIds, []);
  assert.deepEqual(block.pointerIds, ['mid-entry']);
  assert.ok(block.block.includes('- read:'));
  assert.ok(block.block.length < store.config.cardMaxChars);
});

test('plugin sources contain no network client call sites', () => {
  const markers = ['node:http', 'node:https', 'node:net', 'node:tls', 'node:dns', 'node:dgram', 'fetch(', 'WebSocket', 'XMLHttpRequest', 'sendBeacon'];
  const files = [
    'index.js',
    'memory.mjs',
    'session-state.mjs',
    'llm.mjs',
    'host-runtime.js',
    ...fs.readdirSync(path.join(repoRoot, 'scripts')).filter(name => name.endsWith('.mjs')).map(name => `scripts/${name}`),
  ];
  const hits = [];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    const code = text.split('\n').filter(line => {
      const trimmed = line.trim();
      return !(trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*'));
    }).join('\n');
    for (const marker of markers) {
      if (code.includes(marker)) hits.push(`${rel}: ${marker}`);
    }
  }
  assert.deepEqual(hits, []);
});

test('proactive recall records injection, dedupe, repeat-ask, and explicit recall stats', async () => {
  const root = tempRoot();
  const knowledge = path.join(root, 'knowledge');
  fs.mkdirSync(knowledge, { recursive: true });
  fs.writeFileSync(path.join(knowledge, 'case.md'), `---\nid: case-drill\ntitle: Deploy drill capacity\n---\n# Deploy drill capacity\n\n## Summary\n\nCapacity precheck failed during a deploy drill.\n\n## Key Points\n\n- **signals**：topic=deployment; change=drill\n`);
  const { ctx, tools, listeners } = mockContext();
  const cleanup = apply(ctx, {
    rootPath: path.join(root, 'memory'),
    knowledgeRoots: [knowledge],
    sessionMemory: true,
    proactiveRecall: true,
    maxRecallCards: 2,
  });
  try {
    const session = { header: { id: 'stats-session', cwd: '/tmp/ws' }, snapshotEvents: () => [] };
    const message = text => ({
      id: `user-${text}`,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    });
    const preStep = listeners.get('agent/pre-step');
    const runStep = async text => preStep({
      agent: { session },
      messages: [message(text)],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [message(text)] }));
    await runStep('deploy drill capacity failed');
    await runStep('deploy drill capacity failed');
    await runStep('deploy drill capacity still failing');
    await tools.get('memory_recall').execute({ query: 'deploy drill capacity' }, {});
    const status = JSON.parse(await tools.get('memory_status').execute({}, {}));
    assert.equal(status.recallStats.proactiveInjected, 1);
    assert.equal(status.recallStats.proactiveDeduped, 2);
    assert.ok(status.recallStats.repeatAskAfterRecall >= 1);
    assert.equal(status.recallStats.toolRecalls, 1);
    assert.deepEqual(status.recallStats.lastInjected.ids, ['case-drill']);
    const persisted = JSON.parse(fs.readFileSync(path.join(root, 'memory', 'state.json'), 'utf8'));
    assert.equal(persisted.recallStats.proactiveInjected, 1);
  } finally {
    cleanup();
  }
});

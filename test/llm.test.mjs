import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemoryStore, digestEvents } from '../memory.mjs';
import { createMemoryEnhancer } from '../llm.mjs';
import { apply } from '../index.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-llm-test-'));
}

function sampleEvents() {
  return [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix the login page' }] } },
    {
      type: 'assistant/message',
      data: { turn: 1, message: { content: [{ type: 'text', text: 'Fixed the login page and ran tests.' }] } },
    },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'edit', arguments: '{"file_path":"src/login.tsx"}' } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', data: { title: 'Fix login page' } },
  ];
}

function makeCtx(responses, route = { provider: 'mock', model: 'mock-1' }) {
  const calls = [];
  const llm = {
    stream(options) {
      calls.push(options);
      const next = responses.length > 1 ? responses.shift() : responses[0];
      return (async function* stream() {
        yield { type: 'text-delta', text: typeof next === 'function' ? next(options) : next };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const ctx = {
    get(name) {
      if (name === 'llm') return llm;
      if (name === 'agentDefaultModel') return { currentSelection: () => route };
      return undefined;
    },
  };
  return { ctx, calls };
}

const EXTRACT_JSON = JSON.stringify({
  task: 'LLM extracted task',
  outcome: 'success',
  user_requests: ['Fix the login page'],
  assistant_outcomes: ['Login page fixed and tests pass'],
  preferences: ['Prefer focused fixes'],
  reusable_knowledge: ['Use the mock route for extraction tests'],
  failures: ['Did not run lint first'],
  references: ['src/login.tsx'],
});

const CONSOLIDATE_JSON = JSON.stringify({
  profile: 'Test profile for memory consolidation.',
  preferences: ['Prefer deterministic fallbacks'],
  workspace_notes: [{ cwd: '/tmp/ws', items: ['Use mock LLM for tests'] }],
  reusable_knowledge: ['Consolidated reusable fact'],
  failures: ['Consolidated failure lesson'],
  session_insights: ['Consolidated session insight'],
});

test('extractSession calls the model and writes an LLM-extracted rollout summary', async () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: root, sessionMemory: true });
  store.init();
  const { ctx, calls } = makeCtx([EXTRACT_JSON]);
  const enhancer = createMemoryEnhancer({ store, ctx });
  const digest = digestEvents('session-llm', { id: 'session-llm', cwd: '/tmp/ws', createdAt: Date.now() }, sampleEvents(), store.config);
  store.writeSessionSummary(digest);
  store.consolidate();
  const result = await enhancer.extractSession(digest, null);
  assert.equal(result.model, 'mock/mock-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, 'mock');
  assert.equal(calls[0].model, 'mock-1');
  assert.match(calls[0].messages[0].content[0].text, /Fix the login page/);
  const summaryFile = store.status().files.summaries;
  const file = fs.readdirSync(summaryFile).find(name => name.includes('session'));
  const text = fs.readFileSync(path.join(summaryFile, file), 'utf8');
  assert.match(text, /llm_extracted: true/);
  assert.match(text, /## Task/);
  assert.match(text, /LLM extracted task/);
  assert.match(text, /## Reusable knowledge/);
  assert.match(text, /Use the mock route/);
  const registry = fs.readFileSync(path.join(root, 'MEMORY.md'), 'utf8');
  assert.match(registry, /extracted_by: model/);
  assert.match(registry, /LLM extracted task/);
  const state = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'));
  assert.equal(state.llm.extract.ok, true);
  enhancer.close();
});

test('consolidateNow saves model-merged knowledge and renders summary and registry', async () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: root });
  store.init();
  store.addNote({ text: 'Prefer deterministic fallbacks.', kind: 'preference', cwd: '/tmp/ws' });
  const { ctx, calls } = makeCtx([CONSOLIDATE_JSON]);
  const enhancer = createMemoryEnhancer({ store, ctx });
  const result = await enhancer.consolidateNow({ useLlm: true });
  assert.equal(result.ok, true);
  assert.equal(result.llm, true);
  assert.equal(result.model, 'mock/mock-1');
  assert.equal(calls.length, 1);
  assert.match(calls[0].system, /merge persistent memory/);
  const consolidated = JSON.parse(fs.readFileSync(path.join(root, 'consolidated.json'), 'utf8'));
  assert.equal(consolidated.profile, 'Test profile for memory consolidation.');
  const summary = fs.readFileSync(path.join(root, 'memory_summary.md'), 'utf8');
  assert.match(summary, /Test profile for memory consolidation/);
  assert.match(summary, /Prefer deterministic fallbacks/);
  assert.match(summary, /Consolidated reusable fact/);
  assert.match(summary, /Consolidated failure lesson/);
  const registry = fs.readFileSync(path.join(root, 'MEMORY.md'), 'utf8');
  assert.match(registry, /## Consolidated Knowledge/);
  assert.match(registry, /Consolidated reusable fact/);
  const search = store.search({ query: 'Consolidated reusable fact' });
  assert.ok(search.results.some(hit => hit.path === 'MEMORY.md'));
  const state = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'));
  assert.equal(state.llm.consolidate.ok, true);
  enhancer.close();
});

test('consolidateNow falls back deterministically when the model response is invalid', async () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: root });
  store.init();
  const { ctx } = makeCtx(['not json at all']);
  const enhancer = createMemoryEnhancer({ store, ctx });
  const result = await enhancer.consolidateNow({ useLlm: true });
  assert.equal(result.ok, false);
  assert.equal(result.fallback, 'deterministic');
  assert.match(result.error, /JSON/);
  assert.ok(fs.existsSync(path.join(root, 'memory_summary.md')));
  const errors = fs.readFileSync(path.join(root, 'errors.log'), 'utf8');
  assert.match(errors, /consolidate:/);
  enhancer.close();
});

test('configured extract route overrides session and default routes', async () => {
  const root = tempRoot();
  const store = createMemoryStore({
    rootPath: root,
    sessionMemory: true,
    extractProvider: 'configured-provider',
    extractModel: 'configured-model',
  });
  store.init();
  const { ctx, calls } = makeCtx([EXTRACT_JSON]);
  const enhancer = createMemoryEnhancer({ store, ctx });
  const digest = digestEvents('session-route', { id: 'session-route', cwd: '/tmp/ws', createdAt: Date.now() }, sampleEvents(), store.config);
  await enhancer.extractSession(digest, { requestHeader: () => ({ config: { provider: 'session-provider', model: 'session-model' } }) });
  assert.equal(calls[0].provider, 'configured-provider');
  assert.equal(calls[0].model, 'configured-model');
  enhancer.close();
});

test('plugin apply schedules model extraction after a live turn ends', async () => {
  const root = tempRoot();
  const tools = new Map();
  const sections = [];
  const listeners = new Map();
  const { ctx: llmCtx, calls } = makeCtx([EXTRACT_JSON, CONSOLIDATE_JSON]);
  const ctx = {
    get: name => llmCtx.get(name),
    systemPrompt: {
      getSectionOrder: () => 2300,
      section(section) {
        sections.push(section);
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
  const cleanup = apply(ctx, { rootPath: root, sessionMemory: true });
  try {
    assert.ok(tools.has('memory_consolidate'));
    const session = {
      header: { id: 'live-llm-session', cwd: '/tmp/live', createdAt: Date.now() },
      snapshotEvents: () => sampleEvents(),
    };
    listeners.get('session/event')(session, { type: 'turn/end', data: { turn: 1 } });
    await new Promise(resolve => setTimeout(resolve, 800));
    assert.ok(calls.length >= 1);
    const summaryDir = path.join(root, 'rollout_summaries');
    const file = fs.readdirSync(summaryDir).find(name => name.includes('live'));
    assert.ok(file, 'expected a rollout summary for the live session');
    const text = fs.readFileSync(path.join(summaryDir, file), 'utf8');
    assert.match(text, /llm_extracted: true/);
    assert.match(text, /LLM extracted task/);
    const state = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'));
    assert.equal(state.llm.extract.ok, true);
    assert.equal(state.llm.consolidate.ok, true);
  } finally {
    cleanup();
  }
});

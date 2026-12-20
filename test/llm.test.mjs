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

function makeHangingCtx(route = { provider: 'mock', model: 'mock-1' }) {
  const calls = [];
  const llm = {
    stream(options) {
      calls.push(options);
      return (async function* stream() {
        await new Promise(resolve => {
          if (options.signal?.aborted) resolve();
          else options.signal?.addEventListener('abort', resolve, { once: true });
        });
        yield {
          type: 'finish',
          reason: { kind: 'aborted', failure: { code: 'UNKNOWN', message: 'This operation was aborted' } },
        };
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

test('consolidation prompt keeps recent notes when previous memory exceeds the input budget', async () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: root, maxLlmInputChars: 2000 });
  store.init();
  store.saveConsolidated({
    profile: 'old profile',
    preferences: Array.from({ length: 40 }, (_, index) => `old preference ${index} ${'x'.repeat(200)}`),
    workspace_notes: [],
    reusable_knowledge: [],
    failures: [],
    session_insights: [],
  });
  store.addNote({ text: 'RECENT_NOTE_MARKER: prefer concise answers.', kind: 'preference', cwd: '/tmp/ws' });
  const { ctx, calls } = makeCtx([CONSOLIDATE_JSON]);
  const enhancer = createMemoryEnhancer({ store, ctx });
  const result = await enhancer.consolidateNow({ useLlm: true });
  assert.equal(result.ok, true);
  const prompt = calls[0].messages[0].content[0].text;
  assert.ok(prompt.length <= 2000);
  assert.match(prompt, /RECENT_NOTE_MARKER/);
  assert.match(prompt, /Previous consolidated memory/);
  assert.match(prompt, /input truncated for model budget/);
  enhancer.close();
});

test('consolidateNow skips unchanged inputs after a successful merge', async () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: root });
  store.init();
  store.addNote({ text: 'Prefer deterministic fallbacks.', kind: 'preference', cwd: '/tmp/ws' });
  const { ctx, calls } = makeCtx([CONSOLIDATE_JSON]);
  const enhancer = createMemoryEnhancer({ store, ctx });
  const first = await enhancer.consolidateNow({ useLlm: true });
  assert.equal(first.ok, true);
  assert.equal(first.llm, true);
  const second = await enhancer.consolidateNow({ useLlm: true });
  assert.equal(second.ok, true);
  assert.equal(second.skipped, true);
  assert.equal(calls.length, 1);
  store.addNote({ text: 'New note should trigger consolidation.', kind: 'fact', cwd: '/tmp/ws' });
  const third = await enhancer.consolidateNow({ useLlm: true });
  assert.equal(third.ok, true);
  assert.equal(third.llm, true);
  assert.equal(third.skipped, undefined);
  assert.equal(calls.length, 2);
  enhancer.close();
});

test('consolidateNow reports a timeout instead of a generic abort', async () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: root, llmTimeoutMs: 1000 });
  store.init();
  const { ctx } = makeHangingCtx();
  const enhancer = createMemoryEnhancer({ store, ctx });
  const result = await enhancer.consolidateNow({ useLlm: true });
  assert.equal(result.ok, false);
  assert.match(result.error, /timed out after 1000ms/);
  const errors = fs.readFileSync(path.join(root, 'errors.log'), 'utf8');
  assert.match(errors, /consolidate: model call timed out after 1000ms/);
  enhancer.close();
});

test('consolidateNow runs memory sync before and after a model merge when enabled', async () => {
  const root = tempRoot();
  const marker = path.join(root, 'sync-calls.log');
  const script = path.join(root, 'fake-sync.mjs');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' ') + '\\n');\n`,
  );
  const store = createMemoryStore({
    rootPath: root,
    syncMemoryOnConsolidate: true,
    syncMemoryScript: script,
  });
  store.init();
  store.addNote({ text: 'Sync before and after merge.', kind: 'preference', cwd: '/tmp/ws' });
  const { ctx } = makeCtx([CONSOLIDATE_JSON]);
  const enhancer = createMemoryEnhancer({ store, ctx });
  const result = await enhancer.consolidateNow({ useLlm: true });
  assert.equal(result.ok, true);
  assert.equal(result.llm, true);
  const calls = fs.readFileSync(marker, 'utf8').trim().split('\n');
  assert.equal(calls.length, 2);
  assert.match(calls[0], /--pull-only/);
  assert.match(calls[1], /--root/);
  assert.doesNotMatch(calls[1], /--pull-only/);
  enhancer.close();
});

test('metrics log records model calls, skips, and a status summary', async () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: root });
  store.init();
  store.addNote({ text: 'Track memory operations.', kind: 'preference', cwd: '/tmp/ws' });
  const { ctx } = makeCtx([CONSOLIDATE_JSON]);
  const enhancer = createMemoryEnhancer({ store, ctx });
  const first = await enhancer.consolidateNow({ useLlm: true, trigger: 'manual' });
  assert.equal(first.ok, true);
  const second = await enhancer.consolidateNow({ useLlm: true, trigger: 'manual' });
  assert.equal(second.skipped, true);

  const metricsFile = path.join(root, 'metrics.jsonl');
  const events = fs.readFileSync(metricsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const call = events.find(event => event.event === 'llm_call' && event.kind === 'consolidate');
  assert.ok(call, 'expected a consolidate llm_call metric');
  assert.equal(call.ok, true);
  assert.equal(call.trigger, 'manual');
  assert.equal(typeof call.durationMs, 'number');
  assert.ok(call.inputChars > 0);
  assert.ok(call.outputChars > 0);
  assert.ok(events.some(event => event.event === 'consolidate_skip'));

  const status = store.status();
  assert.equal(status.metrics.enabled, true);
  assert.equal(status.metrics.llm.calls, 1);
  assert.equal(status.metrics.consolidateSkips, 1);
  assert.equal(status.files.metrics, metricsFile);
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
  const cleanup = apply(ctx, { rootPath: root, sessionMemory: true, consolidateEveryTurns: 1 });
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

test('plugin apply consolidates every N turns and flushes on session/disposed', async () => {
  const root = tempRoot();
  const tools = new Map();
  const sections = [];
  const listeners = new Map();
  const { ctx: llmCtx, calls } = makeCtx([
    options => options.system.includes('merge persistent memory') ? CONSOLIDATE_JSON : EXTRACT_JSON,
  ]);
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
  const cleanup = apply(ctx, {
    rootPath: root,
    sessionMemory: true,
    consolidateEveryTurns: 2,
    consolidateDisposeMinTurns: 1,
    consolidateDisposeMinChanges: 1,
  });
  const isConsolidate = call => call.system.includes('merge persistent memory');
  try {
    let events = sampleEvents();
    const session = {
      header: { id: 'turn-threshold-session', cwd: '/tmp/live', createdAt: Date.now() },
      snapshotEvents: () => events,
    };
    const addTurn = n => {
      events = [
        ...events,
        { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `Turn ${n}` }] } },
        { type: 'assistant/message', data: { turn: n, message: { content: [{ type: 'text', text: `Reply ${n}` }] } } },
        { type: 'turn/end', data: { turn: n, reason: { kind: 'completed' } } },
      ];
    };
    addTurn(2);
    listeners.get('session/event')(session, { type: 'turn/end', data: { turn: 2 } });
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(calls.filter(isConsolidate).length, 0, 'first turn should not consolidate');
    addTurn(3);
    listeners.get('session/event')(session, { type: 'turn/end', data: { turn: 3 } });
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(calls.filter(isConsolidate).length, 1, 'second turn should consolidate');

    const disposeEvents = sampleEvents();
    const disposeSession = {
      header: { id: 'dispose-flush-session', cwd: '/tmp/live', createdAt: Date.now() },
      snapshotEvents: () => disposeEvents,
    };
    listeners.get('session/event')(disposeSession, { type: 'turn/end', data: { turn: 1 } });
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(calls.filter(isConsolidate).length, 1, 'single turn below threshold should not consolidate');
    listeners.get('session/disposed')(disposeSession);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(calls.filter(isConsolidate).length, 2, 'session/disposed should flush pending consolidation');
  } finally {
    cleanup();
  }
});

test('session/disposed respects minimum turn and change thresholds', async () => {
  const root = tempRoot();
  const tools = new Map();
  const sections = [];
  const listeners = new Map();
  const { ctx: llmCtx, calls } = makeCtx([
    options => options.system.includes('merge persistent memory') ? CONSOLIDATE_JSON : EXTRACT_JSON,
  ]);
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
  const cleanup = apply(ctx, {
    rootPath: root,
    sessionMemory: true,
    consolidateEveryTurns: 5,
    consolidateDisposeMinTurns: 2,
    consolidateDisposeMinChanges: 2,
  });
  const isConsolidate = call => call.system.includes('merge persistent memory');
  const makeSession = (id, events = sampleEvents()) => ({
    header: { id, cwd: '/tmp/live', createdAt: Date.now() },
    snapshotEvents: () => events,
  });
  try {
    const sessionA = makeSession('threshold-session-a');
    listeners.get('session/event')(sessionA, { type: 'turn/end', data: { turn: 1 } });
    await new Promise(resolve => setTimeout(resolve, 650));
    listeners.get('session/disposed')(sessionA);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(calls.filter(isConsolidate).length, 0, 'single turn/change should not flush');

    const sessionB = makeSession('threshold-session-b');
    listeners.get('session/event')(sessionB, { type: 'turn/end', data: { turn: 1 } });
    await new Promise(resolve => setTimeout(resolve, 650));
    listeners.get('session/disposed')(sessionB);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(calls.filter(isConsolidate).length, 1, 'second pending change should flush');

    let eventsC = sampleEvents();
    const sessionC = makeSession('threshold-session-c', eventsC);
    listeners.get('session/event')(sessionC, { type: 'turn/end', data: { turn: 1 } });
    await new Promise(resolve => setTimeout(resolve, 650));
    eventsC = [
      ...eventsC,
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Second turn' }] } },
      { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'Second reply' }] } } },
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ];
    sessionC.snapshotEvents = () => eventsC;
    listeners.get('session/event')(sessionC, { type: 'turn/end', data: { turn: 2 } });
    await new Promise(resolve => setTimeout(resolve, 650));
    listeners.get('session/disposed')(sessionC);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(calls.filter(isConsolidate).length, 2, 'two-turn session should flush on dispose');
  } finally {
    cleanup();
  }
});

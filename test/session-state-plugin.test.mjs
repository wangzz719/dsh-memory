import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-state-plugin-test-'));
}

function mockContext() {
  const tools = new Map();
  const listeners = new Map();
  const ctx = {
    get: () => undefined,
    systemPrompt: {
      getSectionOrder: () => 2300,
      getContextOrder: () => 220,
      section: () => () => {},
      context: () => () => {},
    },
    tools: {
      register(tool) { tools.set(tool.name, tool); return () => {}; },
    },
    on(eventName, listener) { listeners.set(eventName, listener); return () => {}; },
  };
  return { ctx, tools, listeners };
}

function stateEvents() {
  return [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix the login page' }] } },
    { seq: 3, type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } },
    { seq: 4, type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'test failed' }] } } },
    { seq: 5, type: 'tool/call', data: { turn: 1, step: 1, callId: 'c2', name: 'edit', arguments: JSON.stringify({ file_path: 'src/app.ts', old_string: 'a', new_string: 'b' }) } },
    { seq: 6, type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'c2', isError: false, content: [] } } },
    { seq: 7, type: 'turn/end', data: { turn: 1 } },
    { seq: 8, type: 'turn/start', data: { turn: 2 } },
    { seq: 9, type: 'user/message', data: { turn: 2, source: { kind: 'user' }, content: [{ type: 'text', text: 'Retry the tests' }] } },
  ];
}

function userMessage(text) {
  return {
    id: `user-${text}`,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  };
}

function preStepArgs(session, text) {
  return {
    agent: { session },
    messages: [userMessage(text)],
    turn: 2,
    step: 1,
    signal: new AbortController().signal,
  };
}

test('sessionStateBlock is opt-in and injects a separate changed-only state message', async () => {
  const root = tempRoot();
  const { ctx, tools, listeners } = mockContext();
  const cleanup = apply(ctx, {
    rootPath: path.join(root, 'memory'),
    sessionMemory: false,
    sessionStateBlock: true,
    sessionStateBudgetBytes: 700,
    sessionStatePointerThresholdBytes: 240,
  });
  try {
    const events = stateEvents();
    const session = { header: { id: 'state-session', cwd: '/tmp/ws' }, snapshotEvents: () => events };
    const preStep = listeners.get('agent/pre-step');
    const enter = async (text = 'Retry the tests') => preStep(preStepArgs(session, text), async () => ({
      kind: 'enter',
      messages: [userMessage(text)],
    }));

    const first = await enter();
    assert.equal(first.messages.length, 2);
    const stateMessage = first.messages[1];
    assert.equal(stateMessage.source.kind, 'memory-state');
    const text = stateMessage.content.map(block => block.text || '').join('\n');
    assert.match(text, /Session State/);
    assert.match(text, /<session_state upto="9">/);
    assert.match(text, /prompt: Fix the login page/);
    assert.match(text, /error: cmd npm test/);
    assert.match(text, /edit: src\/app\.ts/);
    assert.doesNotMatch(text, /Retry the tests/, 'current user prompt is not duplicated in the state block');

    const unchanged = await enter();
    assert.equal(unchanged.messages.length, 1, 'unchanged state block is not injected again');

    events.push(
      { seq: 10, type: 'tool/call', data: { turn: 2, step: 1, callId: 'c3', name: 'write', arguments: JSON.stringify({ file_path: 'src/extra.ts', content: 'x' }) } },
      { seq: 11, type: 'tool/result', data: { turn: 2, step: 1, message: { toolCallId: 'c3', isError: false, content: [] } } },
    );
    const changed = await enter();
    assert.equal(changed.messages.length, 2);
    assert.match(changed.messages[1].content.map(block => block.text || '').join('\n'), /src\/extra\.ts/);

    listeners.get('session/event')(session, { type: 'compaction/summary' });
    const afterCompaction = await enter();
    assert.equal(afterCompaction.messages.length, 2, 'compaction clears the dedupe cache');

    listeners.get('session/disposed')(session);
    const afterDispose = await enter();
    assert.equal(afterDispose.messages.length, 2, 'session disposal clears the dedupe cache');

    const status = JSON.parse(await tools.get('memory_status').execute({}, {}));
    assert.equal(status.sessionStateBlock, true);
    assert.equal(status.metrics.sessionState.injected, 4);
    assert.equal(status.metrics.sessionState.unchanged, 1);
    assert.ok(status.metrics.sessionState.avgBlockChars > 0);
    const metricLines = fs.readFileSync(path.join(root, 'memory', 'metrics.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => JSON.parse(line))
      .filter(event => event.event === 'session_state');
    assert.deepEqual(metricLines.map(event => event.reason), ['injected', 'unchanged', 'injected', 'injected', 'injected']);
    assert.ok(metricLines.every(event => event.blockBytes <= 700));
  } finally {
    cleanup();
  }
});

test('sessionStateBlock defaults to off and leaves pre-step messages unchanged', async () => {
  const root = tempRoot();
  const { ctx, tools, listeners } = mockContext();
  const cleanup = apply(ctx, {
    rootPath: path.join(root, 'memory'),
    sessionMemory: false,
  });
  try {
    const events = stateEvents();
    const session = { header: { id: 'default-session', cwd: '/tmp/ws' }, snapshotEvents: () => events };
    const preStep = listeners.get('agent/pre-step');
    const decision = await preStep(preStepArgs(session, 'Retry the tests'), async () => ({
      kind: 'enter',
      messages: [userMessage('Retry the tests')],
    }));
    assert.equal(decision.messages.length, 1);
    const status = JSON.parse(await tools.get('memory_status').execute({}, {}));
    assert.equal(status.sessionStateBlock, false);
    assert.equal(status.metrics.sessionState.calls, 0);
  } finally {
    cleanup();
  }
});

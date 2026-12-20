import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSessionJournal,
  canonicalCommand,
  renderSessionStateBlock,
  selectSessionState,
} from '../session-state.mjs';

function prompt(seq, turn, text, source = { kind: 'user' }) {
  return {
    seq,
    type: 'user/message',
    data: { turn, source, content: [{ type: 'text', text }] },
  };
}

function toolCall(seq, turn, callId, name, args) {
  return {
    seq,
    type: 'tool/call',
    data: { turn, step: 1, callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  };
}

function toolResult(seq, turn, callId, { ok = true, text = '', error } = {}) {
  return {
    seq,
    type: 'tool/result',
    data: {
      turn,
      step: 1,
      message: {
        toolCallId: callId,
        isError: !ok,
        content: [{ type: 'text', text }],
      },
      ...error ? { error } : {},
    },
  };
}

function baseEvents() {
  return [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    prompt(2, 1, 'Fix the login page layout'),
    prompt(3, 1, 'Injected recall should not become a prompt', { kind: 'memory-recall' }),
    toolCall(4, 1, 'c1', 'bash', { command: 'npm   test', workdir: '/tmp/ws' }),
    toolResult(5, 1, 'c1', { ok: false, text: 'Exit code 1: test failed' }),
    toolCall(6, 1, 'c2', 'edit', { file_path: 'src/login.tsx', old_string: 'a', new_string: 'b' }),
    toolResult(7, 1, 'c2', { ok: true }),
    { seq: 8, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
}

test('journal projection is deterministic, filters injected user messages, and resolves errors', () => {
  const events = baseEvents();
  const first = renderSessionStateBlock(events, { sessionId: 'session-1' });
  const second = renderSessionStateBlock(events, { sessionId: 'session-1' });
  assert.equal(first.block, second.block);
  assert.deepEqual(first.rows, second.rows);
  assert.match(first.block, /prompt: Fix the login page layout/);
  assert.doesNotMatch(first.block, /Injected recall/);
  assert.match(first.block, /error: cmd npm test/);
  assert.match(first.block, /edit: src\/login\.tsx/);

  const resolved = [
    ...events,
    { seq: 9, type: 'turn/start', data: { turn: 2 } },
    prompt(10, 2, 'Retry tests after the fix'),
    toolCall(11, 2, 'c3', 'bash', { command: 'npm test', workdir: '/tmp/ws' }),
    toolResult(12, 2, 'c3', { ok: true }),
  ];
  const after = renderSessionStateBlock(resolved, { sessionId: 'session-1' });
  assert.doesNotMatch(after.block, /error: cmd npm test/);
  assert.match(after.block, /prompt: Retry tests after the fix/);
  assert.match(after.block, /edit: src\/login\.tsx/);
});

test('journal rows from another session are never rendered', () => {
  const rows = buildSessionJournal(baseEvents(), { sessionId: 'session-1' });
  const foreign = {
    ...rows[0],
    sessionId: 'session-2',
    body: 'foreign session secret',
    key: 'prompt:foreign session secret',
  };
  const result = selectSessionState([...rows, foreign], { sessionId: 'session-1' });
  assert.doesNotMatch(result.block, /foreign session secret/);
  const event = { ...prompt(99, 1, 'foreign event'), sessionId: 'session-2' };
  const built = buildSessionJournal([...baseEvents(), event], { sessionId: 'session-1' });
  assert.ok(built.every(row => !row.body.includes('foreign event')));
});

test('selection enforces the budget and turns oversized items into exact pointers', () => {
  const longText = `Long request ${'x'.repeat(1200)}`;
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    prompt(2, 1, longText),
    toolCall(3, 1, 'c1', 'edit', { file_path: 'src/app.ts' }),
    toolResult(4, 1, 'c1', { ok: true }),
  ];
  const result = renderSessionStateBlock(events, {
    budgetBytes: 500,
    pointerThresholdBytes: 200,
  });
  assert.ok(result.usedBytes <= 500);
  assert.ok(result.selected.some(item => item.pointer));
  assert.match(result.block, /session_event_read\(\{"seq":2\}\)/);
  assert.doesNotMatch(result.block, /Long request/);
  assert.doesNotMatch(result.block, /…/);
  assert.match(result.block, /<session_state upto="4">/);
  assert.ok(result.block.endsWith('</session_state>'));
});

test('structured decisions come only from ask_user_question answers and explicit decision notes', () => {
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    toolCall(2, 1, 'c1', 'ask_user_question', {
      questions: [{ id: 'q1', question: 'Which branch?' }],
    }),
    toolResult(3, 1, 'c1', {
      ok: true,
      text: JSON.stringify({
        answers: [
          { id: 'q1', selected: ['main'] },
          { id: 'q2', selected: [] },
        ],
      }),
    }),
    toolCall(4, 1, 'c2', 'memory_note', { kind: 'decision', title: 'rollback', text: 'Revert on failure' }),
    toolResult(5, 1, 'c2', { ok: true }),
    prompt(6, 1, 'We decided to keep the old API'),
  ];
  const result = renderSessionStateBlock(events);
  assert.match(result.block, /decision: Q: Which branch\? → A: main/);
  assert.match(result.block, /decision: A: rollback: Revert on failure/);
  assert.doesNotMatch(result.block, /We decided to keep the old API.*decision/);
  const rows = buildSessionJournal(events);
  assert.equal(rows.filter(row => row.kind === 'decision').length, 2);
});

test('failed non-shell tools are resolved by a later success with the same stable input', () => {
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    toolCall(2, 1, 'c1', 'read', { file_path: 'src/app.ts' }),
    toolResult(3, 1, 'c1', { ok: false, text: 'ENOENT' }),
    toolCall(4, 1, 'c2', 'read', { file_path: 'src/app.ts' }),
    toolResult(5, 1, 'c2', { ok: true, text: 'file body' }),
  ];
  const result = renderSessionStateBlock(events);
  assert.doesNotMatch(result.block, /error: read failed/);
  const rows = buildSessionJournal(events);
  assert.ok(rows.some(row => row.kind === 'toolerr'));
  assert.ok(rows.some(row => row.kind === 'tool' && row.ok));
});

test('malformed tool arguments and results do not throw', () => {
  const events = [
    { seq: 1, type: 'tool/call', data: { turn: 1, callId: 'bad', name: 'read', arguments: '{not json' } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'bad', isError: true, content: 'plain failure' } } },
    { seq: 3, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'missing' } } },
  ];
  assert.doesNotThrow(() => buildSessionJournal(events));
  const result = renderSessionStateBlock(events);
  assert.match(result.block, /error: read failed/);
});

test('canonicalCommand folds whitespace only outside quotes', () => {
  assert.equal(canonicalCommand('  git   status   --short  '), 'git status --short');
  assert.equal(canonicalCommand('echo "a   b"   c'), 'echo "a   b" c');
  assert.equal(canonicalCommand("printf 'x  y'"), "printf 'x  y'");
});

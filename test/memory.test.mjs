import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  createMemoryStore,
  digestEvents,
  encodeWorkspaceDir,
  readSessionFile,
} from '../memory.mjs';
import { apply } from '../index.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-test-'));
}

function sampleEvents() {
  return [
    { type: 'turn/start', data: { turn: 1 } },
    {
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Fix the login page layout and run tests' }],
      },
    },
    {
      type: 'assistant/message',
      data: {
        turn: 1,
        message: {
          content: [
            { type: 'text', text: 'I will inspect the login page first.' },
            { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"src/login.tsx"}' },
          ],
        },
      },
    },
    {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{"file_path":"src/login.tsx"}' },
    },
    {
      type: 'assistant/message',
      data: {
        turn: 1,
        message: {
          content: [{ type: 'text', text: 'Updated the login layout and all tests pass.' }],
        },
      },
    },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', data: { title: 'Fix login layout' } },
  ];
}

test('init creates layout and renders a prompt with the summary', () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: root });
  const status = store.init();
  assert.equal(status.summaries, 0);
  assert.equal(status.notes, 0);
  assert.ok(fs.existsSync(path.join(root, 'memory_summary.md')));
  assert.ok(fs.existsSync(path.join(root, 'MEMORY.md')));
  assert.ok(fs.existsSync(path.join(root, 'raw_memories.md')));
  assert.ok(fs.existsSync(path.join(root, 'rollout_summaries')));
  assert.ok(fs.existsSync(path.join(root, 'notes')));
  const prompt = store.renderPrompt('/tmp/example-workspace');
  assert.match(prompt, /memory_search/);
  assert.doesNotMatch(prompt, /\/tmp\/example-workspace/);
  const context = store.renderMemoryContext({ cwd: '/tmp/example-workspace', sessionId: 'session-example' });
  assert.match(context, /Current workspace: \/tmp\/example-workspace/);
  assert.match(context, /Current session id: session-example/);
  assert.match(context, /MEMORY_SUMMARY BEGINS/);
});

test('session digest writes a summary and consolidates into registry and raw memories', () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: root, sessionMemory: true });
  store.init();
  const header = { id: 'session-1', cwd: '/tmp/ws', createdAt: 1700000000000 };
  const digest = digestEvents('session-1', header, sampleEvents(), store.config);
  assert.equal(digest.title, 'Fix login layout');
  assert.deepEqual(digest.userRequests, ['Fix the login page layout and run tests']);
  assert.match(digest.assistantOutcomes.at(-1), /Updated the login layout/);
  assert.equal(digest.tools.read, 1);
  assert.deepEqual(digest.files, ['src/login.tsx']);
  const written = store.writeSessionSummary(digest);
  store.consolidate();
  assert.match(written.file, /^rollout_summaries\/.*session1.*\.md$/);
  const summaryFile = fs.readFileSync(path.join(root, written.file), 'utf8');
  assert.match(summaryFile, /Fix the login page layout/);
  const registry = fs.readFileSync(path.join(root, 'MEMORY.md'), 'utf8');
  assert.match(registry, /Fix login layout/);
  assert.match(registry, /src\/login\.tsx/);
  const raw = fs.readFileSync(path.join(root, 'raw_memories.md'), 'utf8');
  assert.match(raw, /## Session session-1/);
  const context = store.renderMemoryContext();
  assert.match(context, /Fix login layout/);
});

test('explicit notes are append-only, consolidated, and searchable', () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: root });
  store.init();
  const first = store.addNote({
    text: 'Always run tests with python3 -m unittest.',
    title: 'Test command',
    kind: 'preference',
    tags: ['testing', 'python'],
    cwd: '/tmp/ws',
    sessionId: 'session-2',
  });
  const second = store.addNote({
    text: 'The deploy branch is feature/login.',
    title: 'Test command',
    kind: 'fact',
    cwd: '/tmp/ws',
  });
  assert.equal(first.ok, true);
  assert.notEqual(first.file, second.file);
  const noteText = fs.readFileSync(path.join(root, first.file), 'utf8');
  assert.match(noteText, /kind: preference/);
  assert.match(noteText, /tags: testing, python/);
  const summary = fs.readFileSync(path.join(root, 'memory_summary.md'), 'utf8');
  assert.match(summary, /Always run tests/);
  assert.match(summary, /## User Profile/);
  const search = store.search({ query: 'unittest', scope: 'notes' });
  assert.ok(search.total >= 1);
  assert.equal(search.results[0].path, first.file);
  assert.ok(search.results[0].line > 0);
  const registrySearch = store.search({ query: 'feature/login' });
  assert.ok(registrySearch.results.some(result => result.path === 'MEMORY.md'));
});

test('read and list stay inside the memory root and return line numbers', () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: root });
  store.init();
  const read = store.read({ path: 'MEMORY.md', offset: 1, limit: 3 });
  assert.equal(read.offset, 1);
  assert.equal(read.lines[0].number, 1);
  assert.equal(read.lines.length, 3);
  const listing = store.list({});
  assert.ok(listing.entries.some(entry => entry.name === 'MEMORY.md' && entry.type === 'file'));
  assert.throws(() => store.read({ path: '../outside.md' }), /escapes the memory root/);
  assert.throws(() => store.list({ path: '../' }), /escapes the memory root/);
});

test('summary injection truncates the middle and keeps head and tail', () => {
  const root = tempRoot();
  const store = createMemoryStore({ rootPath: root, maxSummaryChars: 1000 });
  store.init();
  for (let index = 0; index < 20; index += 1) {
    store.addNote({ text: `HEAD_MARKER note ${index} ` + 'x'.repeat(180), kind: 'preference', title: `note-${index}` });
  }
  store.addNote({ text: 'TAIL_MARKER final preference', kind: 'preference', title: 'tail' });
  const prompt = store.renderMemoryContext();
  assert.match(prompt, /HEAD_MARKER/);
  assert.match(prompt, /TAIL_MARKER/);
  assert.match(prompt, /chars truncated/);
  assert.ok(prompt.length < 5000);
});

test('ingest reads compressed DSH session logs, skips subagents, and is incremental', () => {
  const root = tempRoot();
  const sessionsRoot = path.join(root, 'sessions');
  const cwd = '/tmp/ws';
  const workspaceDir = path.join(sessionsRoot, encodeWorkspaceDir(cwd));
  const writeSession = (id, header, events) => {
    const dir = path.join(workspaceDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const lines = [JSON.stringify({ type: 'session', version: 4, ...header }), ...events.map(event => JSON.stringify(event))];
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')));
  };
  writeSession('normal-1', { id: 'normal-1', cwd, createdAt: 1700000000000, isSeeded: false }, sampleEvents());
  writeSession('subagent-1', { id: 'subagent-1', cwd, createdAt: 1700000000000, isSeeded: false, origin: 'subagent' }, sampleEvents());

  const parsed = readSessionFile(path.join(workspaceDir, 'normal-1', 'session.v4.jsonl.zstd'));
  assert.equal(parsed.header.id, 'normal-1');
  assert.ok(parsed.events.length >= 5);

  const store = createMemoryStore({ rootPath: root, sessionsRoot: path.join(root, 'sessions') });
  store.init();
  const first = store.ingestSessions({ scope: 'workspace', cwd, maxSessions: 10, maxAgeDays: 30 });
  assert.equal(first.processed, 1);
  assert.ok(first.skipped >= 1);
  assert.equal(first.sessions[0].sessionId, 'normal-1');
  const second = store.ingestSessions({ scope: 'workspace', cwd, maxSessions: 10, maxAgeDays: 30 });
  assert.equal(second.processed, 0);
  assert.ok(second.skipped >= 1);
});

test('importDirectory copies selected snapshot files and exposes them to search and consolidation', () => {
  const root = tempRoot();
  const source = path.join(root, 'source-memory');
  fs.mkdirSync(path.join(source, 'rollout_summaries'), { recursive: true });
  fs.mkdirSync(path.join(source, 'extensions/ad_hoc/notes'), { recursive: true });
  fs.mkdirSync(path.join(source, 'skills/demo-skill'), { recursive: true });
  fs.mkdirSync(path.join(source, '.git'), { recursive: true });
  fs.writeFileSync(path.join(source, 'memory_summary.md'), '# External summary\n- imported preference marker\n');
  fs.writeFileSync(path.join(source, 'MEMORY.md'), '# External registry\n- imported reusable marker\n');
  fs.writeFileSync(path.join(source, 'rollout_summaries/session.md'), '# Session recap should not sync\n');
  fs.writeFileSync(path.join(source, 'extensions/ad_hoc/notes/note.md'), '# Note\n- imported note marker\n');
  fs.writeFileSync(path.join(source, 'skills/demo-skill/SKILL.md'), '# Demo skill\n');
  fs.writeFileSync(path.join(source, '.git/config'), 'ignored\n');
  const store = createMemoryStore({ rootPath: path.join(root, 'memory') });
  store.init();
  const manifest = store.importDirectory({
    name: 'external',
    source,
    include: ['memory_summary.md', 'MEMORY.md', 'extensions/ad_hoc', 'skills'],
  });
  assert.equal(manifest.name, 'external');
  assert.equal(manifest.counts.notes, 1);
  assert.equal(manifest.counts.rolloutSummaries, 0);
  assert.equal(manifest.counts.skills, 1);
  assert.ok(manifest.checksums['memory_summary.md']);
  const dest = path.join(root, 'memory', 'imports', 'external');
  assert.ok(fs.existsSync(path.join(dest, 'manifest.json')));
  assert.ok(fs.existsSync(path.join(dest, 'memory_summary.md')));
  assert.ok(fs.existsSync(path.join(dest, 'extensions/ad_hoc/notes/note.md')));
  assert.ok(fs.existsSync(path.join(dest, 'skills/demo-skill/SKILL.md')));
  assert.equal(fs.existsSync(path.join(dest, 'rollout_summaries')), false);
  assert.equal(fs.existsSync(path.join(dest, '.git')), false);
  const search = store.search({ query: 'imported reusable marker', scope: 'imports' });
  assert.ok(search.results.some(hit => hit.path === 'imports/external/MEMORY.md'));
  const summary = fs.readFileSync(path.join(root, 'memory', 'memory_summary.md'), 'utf8');
  assert.match(summary, /## Imported Memory/);
  assert.match(summary, /external/);
  const registry = fs.readFileSync(path.join(root, 'memory', 'MEMORY.md'), 'utf8');
  assert.match(registry, /## Imports/);
  const input = store.consolidationInput();
  assert.equal(input.imports.length, 1);
  assert.match(input.imports[0].summary, /imported preference marker/);
  assert.match(input.imports[0].registry, /imported reusable marker/);
});

test('plugin apply registers tools and section and summarizes a live session on turn end', async () => {
  const root = tempRoot();
  const tools = new Map();
  const sections = [];
  const listeners = new Map();
  const ctx = {
    get: () => undefined,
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
  const cleanup = apply(ctx, { rootPath: root, maxSummaryChars: 4000, sessionMemory: true });
  try {
    for (const toolName of ['memory_search', 'memory_read', 'memory_list', 'memory_status', 'memory_note', 'memory_ingest']) {
      assert.ok(tools.has(toolName), `missing tool ${toolName}`);
    }
    assert.equal(sections.length, 1);
    assert.equal(sections[0].interpolate, false);
    const prompt = sections[0].text({ session: { header: { cwd: '/tmp/live-ws' } } });
    assert.match(prompt, /## Memory/);

    const noteResult = JSON.parse(await tools.get('memory_note').execute(
      { text: 'Prefer plain text replies.', kind: 'preference', title: 'Reply style' },
      { agent: { id: 'live-session' } },
    ));
    assert.equal(noteResult.ok, true);
    assert.match(fs.readFileSync(path.join(root, 'memory_summary.md'), 'utf8'), /Prefer plain text replies/);

    const liveSession = {
      header: { id: 'live-session', cwd: '/tmp/live-ws', createdAt: Date.now() },
      snapshotEvents: () => sampleEvents(),
    };
    listeners.get('session/event')(liveSession, { type: 'turn/end', data: { turn: 1 } });
    const summary = fs.readFileSync(path.join(root, 'memory_summary.md'), 'utf8');
    assert.match(summary, /Fix login layout/);
    assert.match(summary, /\/tmp\/live-ws/);

    const status = JSON.parse(await tools.get('memory_status').execute({}, {}));
    assert.equal(status.notes, 1);
    assert.ok(status.summaries >= 1);
  } finally {
    cleanup();
  }
});

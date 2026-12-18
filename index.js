/**
 * DSH Host plugin: persistent file-based memory with prompt injection,
 * deterministic session summaries, search/read tools, and explicit notes.
 */

import { createMemoryStore, digestEvents } from './memory.mjs';
import { createMemoryEnhancer } from './llm.mjs';

export const name = 'dsh-memory';
export const inject = ['tools', 'systemPrompt'];

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
};

function agentCwd(ctx, exec) {
  try {
    const id = exec?.agent?.id;
    if (id && typeof ctx.get === 'function') {
      const sessions = ctx.get('sessions');
      const session = sessions?.get?.(id);
      if (session?.header?.cwd) return session.header.cwd;
    }
  } catch {
    // Fall through to process.cwd().
  }
  return process.cwd();
}

function agentSession(ctx, exec) {
  try {
    const id = exec?.agent?.id;
    if (id && typeof ctx.get === 'function') {
      return ctx.get('sessions')?.get?.(id) ?? null;
    }
  } catch {
    // Session lookup is optional; callers fall back to the default route.
  }
  return null;
}

function summarizeLiveSession(store, enhancer, session) {
  if (!store.config.autoSummarize) return;
  const header = session?.header;
  if (!header?.cwd) return;
  if (header.origin === 'subagent' || header.origin === 'side' || (header.delegationDepth ?? 0) > 0) return;
  let events;
  try {
    events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : [];
  } catch {
    events = [];
  }
  const digest = digestEvents(header.id, header, events, store.config);
  if (digest.userRequests.length === 0) return;
  store.writeSessionSummary(digest);
  store.consolidate();
  enhancer.scheduleExtract(digest, session);
}

function createTools(store, ctx, enhancer) {
  const tools = [
    {
      name: 'memory_search',
      host: 'independent',
      description: 'Search the DSH persistent memory files (registry, session summaries, explicit notes, raw digests, imported snapshots) for literal substring matches. Returns file paths, line numbers, and matching lines.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Literal query; all whitespace-separated terms must appear on the same line.' },
          scope: { type: 'string', enum: ['all', 'registry', 'summary', 'summaries', 'notes', 'raw', 'imports'], description: 'Optional file scope; defaults to all.' },
          limit: { type: 'integer', description: 'Maximum results to return (default 20, max 100).' },
        },
      },
      output: TEXT_OUTPUT,
      timeoutMs: 15000,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        return JSON.stringify(store.search(args), null, 2);
      },
    },
    {
      name: 'memory_read',
      host: 'independent',
      description: 'Read a DSH persistent memory file by relative path (for example MEMORY.md, rollout_summaries/foo.md, or notes/bar.md), optionally with a 1-based line offset and limit.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Path relative to the memory root.' },
          offset: { type: 'integer', description: '1-based first line to return (default 1).' },
          limit: { type: 'integer', description: 'Maximum lines to return (default 200, max 500).' },
        },
      },
      output: TEXT_OUTPUT,
      timeoutMs: 15000,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        return JSON.stringify(store.read(args), null, 2);
      },
    },
    {
      name: 'memory_list',
      host: 'independent',
      description: 'List immediate files and directories under a path in the DSH persistent memory store.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Directory relative to the memory root; defaults to the root.' },
        },
      },
      output: TEXT_OUTPUT,
      timeoutMs: 15000,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        return JSON.stringify(store.list(args), null, 2);
      },
    },
    {
      name: 'memory_status',
      host: 'independent',
      description: 'Report DSH persistent memory counts, file sizes, root paths, and the last consolidation time.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: TEXT_OUTPUT,
      timeoutMs: 15000,
      isConcurrencySafe: () => true,
      async execute() {
        return JSON.stringify({ ...store.status(), llmRuntime: enhancer.status() }, null, 2);
      },
    },
    {
      name: 'memory_note',
      host: 'independent',
      description: 'Append an explicit memory note when the user explicitly asks to remember, forget, or correct something. Notes are stored under notes/ and immediately consolidated into the summary and registry.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string', description: 'Verbatim Markdown note to persist (max 20000 characters).' },
          title: { type: 'string', description: 'Optional short title used for the note filename.' },
          kind: { type: 'string', enum: ['preference', 'decision', 'instruction', 'fact', 'note'], description: 'Note category; defaults to note.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Optional short tags.' },
        },
      },
      output: TEXT_OUTPUT,
      timeoutMs: 30000,
      async execute(args = {}, exec) {
        const result = store.addNote({
          text: args.text,
          title: args.title,
          kind: args.kind,
          tags: args.tags,
          cwd: agentCwd(ctx, exec),
          sessionId: exec?.agent?.id,
        });
        result.llmScheduled = enhancer.scheduleConsolidate(800, agentSession(ctx, exec));
        return JSON.stringify(result, null, 2);
      },
    },
    {
      name: 'memory_ingest',
      host: 'independent',
      description: 'Summarize existing DSH session logs into rollout summaries and rebuild the memory summary/registry. Uses model extraction by default when an LLM route is available; pass useLlm=false for deterministic-only ingestion.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: { type: 'string', enum: ['workspace', 'all'], description: 'Scan only the current workspace (default) or all workspaces.' },
          cwd: { type: 'string', description: 'Workspace directory to scan when scope=workspace; defaults to the current session cwd.' },
          maxSessions: { type: 'integer', description: 'Maximum sessions to summarize in this run (default 20, max 200).' },
          maxAgeDays: { type: 'integer', description: 'Only scan session logs modified within this many days (default 30).' },
          force: { type: 'boolean', description: 'Re-summarize sessions that were already processed.' },
          useLlm: { type: 'boolean', description: 'Use model extraction for processed sessions (default true); false keeps deterministic digests only.' },
        },
      },
      output: TEXT_OUTPUT,
      timeoutMs: 300000,
      async execute(args = {}, exec) {
        const useLlm = args.useLlm !== false;
        const session = agentSession(ctx, exec);
        const digests = [];
        const result = store.ingestSessions({
          scope: args.scope,
          cwd: args.cwd || agentCwd(ctx, exec),
          maxSessions: args.maxSessions,
          maxAgeDays: args.maxAgeDays,
          force: args.force,
          onDigest: digest => digests.push(digest),
        });
        if (useLlm && digests.length > 0) {
          if (!enhancer.status().canExtract) {
            result.llm = { requested: true, extracted: 0, failed: 0, error: 'LLM extraction is unavailable or disabled' };
          } else {
            let extracted = 0;
            const errors = [];
            for (const digest of digests) {
              try {
                await enhancer.extractSession(digest, session);
                extracted += 1;
              } catch (error) {
                errors.push({ sessionId: digest.sessionId, error: error?.message || String(error) });
              }
            }
            let consolidated = null;
            if (extracted > 0) consolidated = await enhancer.consolidateNow({ useLlm: true, session });
            result.llm = {
              requested: true,
              extracted,
              failed: errors.length,
              errors: errors.slice(0, 10),
              ...consolidated === null ? {} : {
                consolidated: { ok: consolidated.ok, model: consolidated.model, error: consolidated.error },
              },
            };
          }
        } else {
          result.llm = { requested: useLlm, extracted: 0 };
        }
        return JSON.stringify(result, null, 2);
      },
    },
    {
      name: 'memory_consolidate',
      host: 'independent',
      description: 'Run model-based consolidation of persistent memory from explicit notes and recent session extracts into memory_summary.md, MEMORY.md, and consolidated.json. Falls back to deterministic consolidation when the model is unavailable or fails.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          useLlm: { type: 'boolean', description: 'Use model consolidation (default true); false rebuilds deterministic files only.' },
        },
      },
      output: TEXT_OUTPUT,
      timeoutMs: 300000,
      async execute(args = {}, exec) {
        const result = await enhancer.consolidateNow({
          useLlm: args.useLlm !== false,
          session: agentSession(ctx, exec),
        });
        return JSON.stringify(result, null, 2);
      },
    },
  ];
  return store.config.sessionMemory ? tools : tools.filter(tool => tool.name !== 'memory_ingest');
}

export function apply(ctx, config = {}) {
  const store = createMemoryStore(config);
  store.init();
  const enhancer = createMemoryEnhancer({ store, ctx });
  const cleanups = [];

  const disposeSection = ctx.systemPrompt.section({
    name: 'memory:context',
    order: ctx.systemPrompt.getSectionOrder('TOOL_SESSION_QUERY'),
    interpolate: false,
    text: context => store.renderPrompt(context?.session?.header?.cwd),
    retirement: 'The DSH memory instructions no longer apply.',
  });
  if (typeof disposeSection === 'function') cleanups.push(disposeSection);

  for (const tool of createTools(store, ctx, enhancer)) {
    const dispose = ctx.tools.register(tool);
    if (typeof dispose === 'function') cleanups.push(dispose);
  }

  if (store.config.sessionMemory && typeof ctx.on === 'function') {
    const disposeTurnEnd = ctx.on('session/event', (session, event) => {
      if (event?.type !== 'turn/end') return;
      try {
        summarizeLiveSession(store, enhancer, session);
      } catch (error) {
        store.recordError(`live summary: ${error?.message || error}`);
      }
    });
    if (typeof disposeTurnEnd === 'function') cleanups.push(disposeTurnEnd);

    const disposeDisposed = ctx.on('session/disposed', (session) => {
      try {
        summarizeLiveSession(store, enhancer, session);
      } catch (error) {
        store.recordError(`disposed summary: ${error?.message || error}`);
      }
    });
    if (typeof disposeDisposed === 'function') cleanups.push(disposeDisposed);
  }

  cleanups.push(() => enhancer.close());

  return () => {
    for (const cleanup of cleanups.reverse()) {
      try {
        cleanup();
      } catch {
        // Disposal must continue even if one registration fails to unwind.
      }
    }
  };
}

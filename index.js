/**
 * DSH Host plugin: persistent file-based memory with prompt injection,
 * deterministic session summaries, search/read tools, and explicit notes.
 */

import { createMemoryStore, digestEvents } from './memory.mjs';
import { createMemoryEnhancer } from './llm.mjs';
import { hostModule } from './host-runtime.js';
import { renderSessionStateBlock } from './session-state.mjs';
import path from 'node:path';

const { createUserMessage } = await hostModule('@deepseek-ai/dsh-llm');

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

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

function lastUserMessageText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.source?.kind !== 'user') continue;
    const text = contentText(message.content);
    if (text.trim()) return text;
  }
  return '';
}

function queryTokens(text) {
  const lower = String(text ?? '').toLowerCase();
  const tokens = new Set();
  for (const word of lower.match(/[a-z0-9_./:-]+/g) || []) tokens.add(word);
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) || []) {
    for (let index = 0; index < run.length; index += 1) {
      tokens.add(run[index]);
      if (index + 1 < run.length) tokens.add(run.slice(index, index + 2));
    }
  }
  return tokens;
}

function isRepeatQuery(previous, next) {
  const left = String(previous ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const right = String(next ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!left || !right) return false;
  if (left === right) return true;
  const leftTokens = queryTokens(left);
  const rightTokens = queryTokens(right);
  if (leftTokens.size < 2 || rightTokens.size < 2) return false;
  let overlap = 0;
  for (const token of leftTokens) if (rightTokens.has(token)) overlap += 1;
  return overlap / Math.min(leftTokens.size, rightTokens.size) >= 0.6;
}

function summarizeLiveSession(store, enhancer, session, seen, options = {}) {
  if (!store.config.autoSummarize) return false;
  const header = session?.header;
  if (!header?.cwd) return false;
  if (header.origin === 'subagent' || header.origin === 'side' || (header.delegationDepth ?? 0) > 0) return false;
  if (store.config.excludeWorkspaces.some(root => {
    const resolved = path.resolve(header.cwd);
    return resolved === root || resolved.startsWith(root + path.sep);
  })) return false;
  let events;
  try {
    events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : [];
  } catch {
    events = [];
  }
  const digest = digestEvents(header.id, header, events, store.config);
  if (digest.userRequests.length === 0) return false;
  const signature = `${events.length}:${digest.turns}:${digest.userRequests.length}:${digest.assistantOutcomes.length}`;
  if (seen && seen.get(session) === signature) return false;
  if (seen) seen.set(session, signature);
  store.writeSessionSummary(digest);
  store.consolidate();
  return enhancer.scheduleExtract(digest, session, {
    disposeFlush: options.disposeFlush === true,
    trigger: options.disposeFlush ? 'dispose' : 'turn',
  });
}

function createTools(store, ctx, enhancer) {
  const tools = [
    {
      name: 'memory_search',
      host: 'independent',
      description: 'Search the DSH persistent memory files (registry, session summaries, explicit notes, raw digests, imported snapshots) by keyword, identifier, heading path, and typo-tolerant matching. Returns ranked file paths, line numbers, matching lines, and heading context.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Free-text query; terms match lines and nearby lines within the same heading, with normalized identifiers and small-typo fallback.' },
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
      name: 'memory_recall',
      host: 'independent',
      description: 'Recall structured knowledge entries from configured knowledgeRoots by free-text query and/or structured signals, or by exact id. Returns ranked entries with matched reasons, complete redacted fields, file:line pointers, and whole cards (oversized cards fall back to a pointer).',
      parameters: {
        type: 'object',
        additionalProperties: true,
        properties: {
          id: { type: 'string', description: 'Exact entry id; returns that entry with complete fields and card.' },
          query: { type: 'string', description: 'Free-text description of the current task or question.' },
          signals: {
            anyOf: [{ type: 'object', additionalProperties: true }, { type: 'string' }],
            description: 'Structured filters as an object or "key=value; key2=value2" string, e.g. {"domain":"example","tag":"capacity"}. Top-level extra keys are also treated as signals.',
          },
          filter: { type: 'object', additionalProperties: true, description: 'Optional structured filter object (alias for signals).' },
          limit: { type: 'integer', description: 'Maximum entries to return (default maxRecallCards, max 20).' },
          minScore: { type: 'number', description: 'Minimum match score; defaults to the plugin minScore (1.0). Use 0 to disable filtering.' },
          includeInactive: { type: 'boolean', description: 'Include entries with inactive statuses (default false).' },
        },
      },
      output: TEXT_OUTPUT,
      timeoutMs: 15000,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        return JSON.stringify(store.recall(args), null, 2);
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
      description: 'Report DSH persistent memory counts, file sizes, root paths, last consolidation time, recall feedback stats, and operational metrics.',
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
      description: 'Append an explicit memory note when the user explicitly asks to remember, forget, or correct something. Notes are stored under notes/, merged into the summary and registry immediately, and model-consolidated shortly after.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string', description: 'Verbatim Markdown note to persist (max 20000 characters).' },
          title: { type: 'string', description: 'Optional short title used for the note filename.' },
          kind: { type: 'string', enum: ['preference', 'decision', 'instruction', 'fact', 'note', 'correction', 'forget'], description: 'Note category; defaults to note. Use correction/forget for explicit corrections or forget requests.' },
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
      name: 'memory_forget',
      host: 'independent',
      description: 'Archive an existing explicit note under notes/ when the user explicitly asks to forget it. The archived file is moved to notes/archive/ and excluded from summary and search; audit history is preserved.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Note path relative to memory root or notes/, e.g. notes/foo.md.' },
          reason: { type: 'string', description: 'Optional reason recorded in the archived note.' },
        },
      },
      output: TEXT_OUTPUT,
      timeoutMs: 30000,
      async execute(args = {}, exec) {
        const result = store.archiveNote(args);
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
                await enhancer.extractSession(digest, session, { trigger: 'ingest' });
                extracted += 1;
              } catch (error) {
                errors.push({ sessionId: digest.sessionId, error: error?.message || String(error) });
              }
            }
            let consolidated = null;
            if (extracted > 0) consolidated = await enhancer.consolidateNow({ useLlm: true, session, trigger: 'ingest' });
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
          trigger: 'manual',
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
  const lastInjectedRecall = new Map();
  const lastPromptState = new Map();
  const lastSessionState = new Map();
  const summaryContextBySession = new Map();
  const summarizedDigests = new WeakMap();

  const disposeSection = ctx.systemPrompt.section({
    name: 'memory:instructions',
    order: ctx.systemPrompt.getSectionOrder('TOOL_SESSION_QUERY'),
    interpolate: false,
    text: () => store.renderPrompt(),
    retirement: 'The DSH memory instructions no longer apply.',
  });
  if (typeof disposeSection === 'function') cleanups.push(disposeSection);

  if (typeof ctx.systemPrompt.context === 'function') {
    const order = typeof ctx.systemPrompt.getContextOrder === 'function'
      ? ctx.systemPrompt.getContextOrder('PLUGIN_CLIS') + 10
      : 230;
    const disposeContext = ctx.systemPrompt.context({
      name: 'memory:context',
      order,
      required: false,
      interpolate: false,
      text: ({ agent }) => {
        const session = agent?.session;
        const sessionId = session?.header?.id;
        if (!sessionId) return '';
        let text = summaryContextBySession.get(sessionId);
        if (text === undefined) {
          text = store.renderMemoryContext({
            cwd: session?.header?.cwd,
            sessionId,
          });
          summaryContextBySession.set(sessionId, text);
        }
        return text;
      },
    });
    if (typeof disposeContext === 'function') cleanups.push(disposeContext);
  }

  for (const tool of createTools(store, ctx, enhancer)) {
    const dispose = ctx.tools.register(tool);
    if (typeof dispose === 'function') cleanups.push(dispose);
  }

  if (typeof ctx.on === 'function') {
    const disposeSessionEvent = ctx.on('session/event', (session, event) => {
      if (event?.type === 'compaction/summary') {
        if (session?.header?.id) lastSessionState.delete(session.header.id);
        return;
      }
      if (event?.type !== 'turn/end') return;
      if (store.config.sessionMemory) {
        try {
          summarizeLiveSession(store, enhancer, session, summarizedDigests);
        } catch (error) {
          store.recordError(`live summary: ${error?.message || error}`);
        }
      }
      if (session?.header?.id) lastInjectedRecall.delete(session.header.id);
    });
    if (typeof disposeSessionEvent === 'function') cleanups.push(disposeSessionEvent);

    if (typeof ctx.on === 'function') {
      const disposePreStep = ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next();
        if (decision.kind === 'reject') return decision;
        if (payload?.step !== 1) return decision;
        const session = payload?.agent?.session;
        const sessionId = session?.header?.id;
        if (!sessionId) return decision;
        const extraMessages = [];

        if (store.config.sessionStateBlock) {
          const startedAt = Date.now();
          try {
            let events = [];
            try {
              events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : [];
            } catch {
              events = [];
            }
            const stateInfo = renderSessionStateBlock(events, {
              sessionId,
              budgetBytes: store.config.sessionStateBudgetBytes,
              pointerThresholdBytes: store.config.sessionStatePointerThresholdBytes,
              redactPatterns: store.config.redactPatterns,
              omitLastPrompt: true,
            });
            const block = stateInfo.block || '';
            const metricBase = {
              blockChars: block.length,
              blockBytes: stateInfo.usedBytes || 0,
              selected: stateInfo.selected?.length || 0,
              pointers: (stateInfo.selected || []).filter(item => item.pointer).length,
              omitted: stateInfo.omitted || 0,
              durationMs: Date.now() - startedAt,
            };
            if (!block) {
              lastSessionState.delete(sessionId);
              store.recordMetric('session_state', { ...metricBase, injected: false, reason: 'empty' });
            } else if (lastSessionState.get(sessionId) === block) {
              store.recordMetric('session_state', { ...metricBase, injected: false, reason: 'unchanged' });
            } else {
              lastSessionState.set(sessionId, block);
              extraMessages.push(createUserMessage({
                source: { kind: 'memory-state', form: 'recall' },
                content: [{
                  type: 'text',
                  text: `## Session State\n\nDeterministic local session state; pointer items link to full details via session_event_read.\n\n${block}`,
                }],
              }));
              store.recordMetric('session_state', { ...metricBase, injected: true, reason: 'injected' });
            }
          } catch (error) {
            store.recordError(`session state: ${error?.message || error}`);
            store.recordMetric('session_state', { injected: false, reason: 'error', blockChars: 0, blockBytes: 0, durationMs: Date.now() - startedAt });
          }
        }

        if (store.config.proactiveRecall && store.config.recallEnabled && store.config.knowledgeRoots.length > 0) {
          const text = lastUserMessageText(payload.messages);
          if (text.trim()) {
            try {
              const previous = lastPromptState.get(sessionId);
              if (previous?.injected && previous.query && isRepeatQuery(previous.query, text)) {
                store.recordRecallFeedback('repeatAskAfterRecall');
              }
              const blockInfo = store.buildRecallBlock({
                query: text.slice(0, 4000),
                limit: store.config.maxRecallCards,
                minScore: store.config.proactiveRecallMinScore,
              });
              const { block } = blockInfo;
              if (!block) {
                lastInjectedRecall.delete(sessionId);
                lastPromptState.set(sessionId, { query: text, injected: false });
                store.recordProactiveSkip('noMatch');
              } else if (lastInjectedRecall.get(sessionId) === block) {
                lastPromptState.set(sessionId, { query: text, injected: true });
                store.recordProactiveSkip('deduped');
              } else {
                lastInjectedRecall.set(sessionId, block);
                lastPromptState.set(sessionId, { query: text, injected: true });
                const shownIds = [...new Set([
                  ...(blockInfo.includedIds || []),
                  ...(blockInfo.pointerIds || []),
                ])];
                const recalledIds = shownIds.length
                  ? shownIds
                  : [...new Set((blockInfo.result?.results || []).map(item => item.id))];
                store.recordProactiveRecall({ sessionId, query: text, ids: recalledIds });
                extraMessages.push(createUserMessage({
                  source: { kind: 'memory-recall', form: 'recall' },
                  content: [{
                    type: 'text',
                    text: `## Recalled Knowledge\n\nHistorical reference from configured knowledge roots; verify against current evidence before relying on it.\n\n${block}`,
                  }],
                }));
              }
            } catch (error) {
              store.recordError(`recall: ${error?.message || error}`);
            }
          }
        }

        if (extraMessages.length === 0) return decision;
        return { ...decision, messages: [...decision.messages, ...extraMessages] };
      });
      if (typeof disposePreStep === 'function') cleanups.push(disposePreStep);
    }

    const disposeDisposed = ctx.on('session/disposed', (session) => {
      if (store.config.sessionMemory) {
        try {
          const scheduled = summarizeLiveSession(store, enhancer, session, summarizedDigests, { disposeFlush: true });
          if (!scheduled) enhancer.flushConsolidation(session);
        } catch (error) {
          store.recordError(`disposed summary: ${error?.message || error}`);
        }
      }
      if (session?.header?.id) {
        lastInjectedRecall.delete(session.header.id);
        lastPromptState.delete(session.header.id);
        lastSessionState.delete(session.header.id);
        summaryContextBySession.delete(session.header.id);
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

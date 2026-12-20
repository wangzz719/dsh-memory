/**
 * Model-backed session extraction and memory consolidation for dsh-memory.
 *
 * Stage 1: turn one session digest into a structured rollout summary.
 * Stage 2: merge previous consolidated memory + explicit notes + recent
 * session extracts into a consolidated knowledge JSON.
 *
 * All calls go through ctx.llm.stream(); failures fall back to the
 * deterministic summary/registry written by memory.mjs.
 */

import { normalizeConsolidated, sanitizeText } from './memory.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const DEFAULT_SYNC_SCRIPT = fileURLToPath(new URL('./scripts/sync-memory.mjs', import.meta.url));

const EXTRACT_SYSTEM = `You extract durable memory from one agent session transcript.
Return ONLY valid JSON (no markdown fences) with this exact shape:
{
  "task": "one concise sentence describing the session task",
  "outcome": "success" | "partial" | "failure" | "unknown",
  "user_requests": ["..."],
  "assistant_outcomes": ["..."],
  "preferences": ["durable user preferences or corrections"],
  "reusable_knowledge": ["facts, commands, paths, or decisions reusable later"],
  "failures": ["what failed and how to do it differently next time"],
  "references": ["key file paths, URLs, session/ticket ids"]
}
Rules:
- Be concise and factual; do not invent details not present in the transcript.
- Prefer durable information over one-off details; omit secrets, credentials, tokens.
- Keep at most 8 items per array; each item is one line.
- If a field has no content, use an empty array (or "unknown" for outcome).`;

const CONSOLIDATE_SYSTEM = `You merge persistent memory for an AI agent across sessions.
You receive previous consolidated memory, imported external memory snapshots, explicit user notes, and recent session extracts.
Return ONLY valid JSON (no markdown fences) with this exact shape:
{
  "profile": "2-4 sentences describing the user's role, domains, working style and values",
  "preferences": ["durable user preferences, corrections, workflow rules"],
  "workspace_notes": [{"cwd": "/path or workflow:name", "items": ["project-specific conventions/facts"]}],
  "reusable_knowledge": ["cross-session reusable facts, commands, paths, decisions"],
  "failures": ["recurring mistakes and how to avoid them"],
  "session_insights": ["notable recent outcomes/lessons worth remembering"]
}
Rules:
- Preserve existing facts that remain valid; merge duplicates; update contradictions using newer evidence.
- Notes with kind=correction or kind=forget override earlier facts they contradict or revoke; remove the superseded/forgotten facts from the consolidated output instead of keeping both.
- Prefer durable knowledge over transient details; keep each bullet concise and self-contained.
- Do not invent facts; if evidence is absent, omit the bullet.
- Never include secrets, tokens, passwords, or full URLs with credentials.
- Limit each array to at most 20 items.`;

function limitText(text, maxChars) {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 30))}\n…input truncated for model budget…`;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeStringList(value, maxItems = 10, maxChars = 800, patterns = []) {
  if (!Array.isArray(value)) return [];
  return value
    .map(item => sanitizeText(typeof item === 'string' ? item : JSON.stringify(item), maxChars, patterns))
    .filter(Boolean)
    .slice(0, maxItems);
}

function parseJsonResponse(text) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new Error('model returned empty response');
  const unfenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('model response did not contain a JSON object');
  try {
    return JSON.parse(unfenced.slice(start, end + 1));
  } catch (error) {
    throw new Error(`model response was not valid JSON: ${error.message}`);
  }
}

function normalizeExtract(value, digest, patterns = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('extraction response must be a JSON object');
  }
  const rawOutcome = typeof value.outcome === 'string' ? value.outcome.trim().toLowerCase() : 'unknown';
  const outcome = ['success', 'partial', 'failure', 'unknown'].includes(rawOutcome) ? rawOutcome : 'unknown';
  const task = sanitizeText(
    typeof value.task === 'string' && value.task.trim() ? value.task : digest.title,
    500,
    patterns,
  );
  const userRequests = normalizeStringList(value.user_requests ?? value.userRequests, 20, 600, patterns);
  const assistantOutcomes = normalizeStringList(value.assistant_outcomes ?? value.assistantOutcomes, 20, 800, patterns);
  return {
    task,
    outcome,
    user_requests: userRequests.length ? userRequests : digest.userRequests,
    assistant_outcomes: assistantOutcomes.length ? assistantOutcomes : digest.assistantOutcomes,
    preferences: normalizeStringList(value.preferences, 10, 500, patterns),
    reusable_knowledge: normalizeStringList(value.reusable_knowledge ?? value.reusableKnowledge, 10, 800, patterns),
    failures: normalizeStringList(value.failures, 10, 800, patterns),
    references: normalizeStringList(value.references, 10, 500, patterns),
  };
}

function buildExtractPrompt(digest, maxChars) {
  const lines = [
    `Session: ${digest.sessionId}`,
    `Workspace: ${digest.cwd || 'unknown'}`,
    `Title: ${digest.title}`,
    `Turns: ${digest.turns}`,
    '',
    'User requests:',
    ...(digest.userRequests.length ? digest.userRequests.map((request, index) => `${index + 1}. ${request}`) : ['(none)']),
    '',
    'Assistant outcomes:',
    ...(digest.assistantOutcomes.length ? digest.assistantOutcomes.map(item => `- ${item}`) : ['(none)']),
    '',
    'Tools used:',
    ...(Object.keys(digest.tools).length ? Object.entries(digest.tools).map(([name, count]) => `- ${name} x ${count}`) : ['(none)']),
    '',
    'Files touched:',
    ...(digest.files.length ? digest.files.map(file => `- ${file}`) : ['(none)']),
    '',
    'Raw excerpts:',
  ];
  for (const excerpt of digest.rawExcerpts) {
    lines.push(`### Turn ${excerpt.turn}`);
    if (excerpt.user) lines.push(`User: ${excerpt.user}`);
    if (excerpt.assistant) lines.push(`Assistant: ${excerpt.assistant}`);
  }
  return limitText(lines.join('\n'), maxChars);
}

function buildConsolidatePrompt(input, config) {
  const { previous, notes, summaries, imports = [] } = input;
  const lines = [
    'Previous consolidated memory (JSON):',
    previous ? JSON.stringify(previous, null, 2) : '(none)',
    '',
    'Explicit user notes (newest first):',
  ];
  const noteSlice = notes.slice(0, config.maxLlmNotes);
  if (noteSlice.length === 0) lines.push('(none)');
  else {
    for (const note of noteSlice) {
      lines.push(`- [${note.date}] [${note.kind}] cwd=${note.cwd || 'unknown'} file=${note.file}: ${sanitizeText(note.content, 700, config.redactPatterns)}`);
    }
  }
  lines.push('', 'Recent session extracts (newest first):');
  const summarySlice = summaries.slice(0, config.maxLlmSummaries);
  if (summarySlice.length === 0) lines.push('(none)');
  else {
    for (const summary of summarySlice) {
      lines.push(`### ${summary.sessionId} | ${summary.title} | cwd=${summary.cwd || 'unknown'} | ${summary.date}`);
      if (summary.task) lines.push(`Task: ${sanitizeText(summary.task, 300, config.redactPatterns)}`);
      if (summary.outcome) lines.push(`Outcome: ${summary.outcome}`);
      if (summary.userRequests.length) {
        lines.push(`Requests: ${summary.userRequests.slice(0, 3).map(item => sanitizeText(item, 220, config.redactPatterns)).join(' | ')}`);
      }
      if (summary.preferenceSignals.length) {
        lines.push(`Preferences: ${summary.preferenceSignals.map(item => sanitizeText(item, 260, config.redactPatterns)).join(' | ')}`);
      }
      if (summary.reusableKnowledge.length) {
        lines.push(`Reusable: ${summary.reusableKnowledge.map(item => sanitizeText(item, 320, config.redactPatterns)).join(' | ')}`);
      }
      if (summary.failures.length) {
        lines.push(`Failures: ${summary.failures.map(item => sanitizeText(item, 320, config.redactPatterns)).join(' | ')}`);
      }
      lines.push('');
    }
  }
  lines.push('', 'Imported external memory snapshots:');
  if (imports.length === 0) lines.push('(none)');
  else {
    for (const item of imports) {
      lines.push(`### import ${item.name} (source: ${item.source || 'unknown'})`);
      if (item.summary) lines.push('memory_summary.md excerpt:', item.summary, '');
      if (item.registry) lines.push('MEMORY.md excerpt:', item.registry, '');
    }
  }
  return limitText(lines.join('\n'), config.maxLlmInputChars);
}

function consolidationFingerprint(input) {
  const material = {
    notes: input.notes.map(note => ({ file: note.file, kind: note.kind, date: note.date, content: note.content })),
    summaries: input.summaries.map(summary => ({ sessionId: summary.sessionId, text: summary.text })),
    imports: input.imports.map(item => ({ name: item.name, summary: item.summary, registry: item.registry })),
  };
  return crypto.createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

export function createMemoryEnhancer({ store, ctx, config = store.config }) {
  const activeControllers = new Set();
  const pendingExtract = new Map();
  let closed = false;
  let extractScheduled = false;
  let consolidateTimer = null;
  let consolidateSession = null;
  let lastConsolidationFingerprint = null;
  const pendingTurns = new Map();
  let consolidateDirty = false;
  let chain = Promise.resolve();

  function getLlm() {
    try {
      return typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm;
    } catch {
      return undefined;
    }
  }

  function defaultRoute() {
    try {
      const selection = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel')?.currentSelection?.() : undefined;
      if (selection?.provider && selection?.model) return { provider: selection.provider, model: selection.model };
    } catch {
      // Fall through to undefined.
    }
    return null;
  }

  function resolveRoute(kind, session) {
    if (kind === 'extract' && config.extractProvider && config.extractModel) {
      return { provider: config.extractProvider, model: config.extractModel };
    }
    if (kind === 'consolidate' && config.consolidationProvider && config.consolidationModel) {
      return { provider: config.consolidationProvider, model: config.consolidationModel };
    }
    try {
      const route = session?.requestHeader?.()?.config;
      if (route?.provider && route?.model) return { provider: route.provider, model: route.model };
    } catch {
      // Session route is optional.
    }
    return defaultRoute();
  }

  function resolveSyncScript() {
    const configured = config.syncMemoryScript;
    if (!configured) return DEFAULT_SYNC_SCRIPT;
    if (configured === '~') return os.homedir();
    if (configured.startsWith('~/')) return path.join(os.homedir(), configured.slice(2));
    return path.resolve(configured);
  }

  async function runMemorySync(phase) {
    if (!config.syncMemoryOnConsolidate) return null;
    const script = resolveSyncScript();
    if (!fs.existsSync(script)) throw new Error(`memory sync script not found: ${script}`);
    const args = [script, '--root', store.config.rootPath];
    if (phase === 'before') args.push('--pull-only');
    try {
      const result = await execFileAsync(process.execPath, args, {
        timeout: 120000,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      return { ok: true, stdout: result.stdout };
    } catch (error) {
      const stderr = error?.stderr ? String(error.stderr).trim() : '';
      throw new Error(`${phase} sync failed: ${error?.message || String(error)}${stderr ? ` | ${stderr}` : ''}`);
    }
  }

  async function callModel({ route, system, userText, maxTokens, timeoutMs }) {
    const llm = getLlm();
    if (!llm || typeof llm.stream !== 'function') throw new Error('LLM service is unavailable');
    if (!route?.provider || !route?.model) throw new Error('no provider/model configured for memory model call');
    const controller = new AbortController();
    activeControllers.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const stream = llm.stream({
        provider: route.provider,
        model: route.model,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
        maxTokens,
        signal: controller.signal,
      });
      let text = '';
      let blockText = '';
      let finish = null;
      for await (const chunk of stream) {
        if (!chunk || typeof chunk !== 'object') continue;
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
        else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') blockText += chunk.block.text;
        else if (chunk.type === 'finish') finish = chunk.reason;
      }
      if (!finish) throw new Error('model stream ended without a terminal finish');
      if (finish.kind === 'error' || finish.kind === 'aborted') {
        const failure = finish.failure || {};
        throw new Error(`model ended with ${finish.kind} ${failure.code || ''}: ${failure.message || ''}`.trim());
      }
      if (finish.kind !== 'stop') throw new Error(`model ended with ${finish.kind}`);
      const output = text.length > 0 ? text : blockText;
      if (!output.trim()) throw new Error('model returned empty text');
      return output;
    } catch (error) {
      if (timedOut) throw new Error(`model call timed out after ${timeoutMs}ms`);
      throw error;
    } finally {
      clearTimeout(timer);
      activeControllers.delete(controller);
    }
  }

  async function extractSession(digest, session) {
    if (!config.llmExtract) return null;
    if (!getLlm()) throw new Error('LLM service is unavailable');
    const route = resolveRoute('extract', session);
    const model = route ? `${route.provider}/${route.model}` : '';
    try {
      const raw = await callModel({
        route,
        system: EXTRACT_SYSTEM,
        userText: buildExtractPrompt(digest, config.maxLlmInputChars),
        maxTokens: config.extractMaxTokens,
        timeoutMs: config.llmTimeoutMs,
      });
      const parsed = normalizeExtract(parseJsonResponse(raw), digest, config.redactPatterns);
      store.writeSessionSummary(digest, { llm: parsed, llmModel: model });
      store.consolidate();
      store.recordLlm('extract', { at: new Date().toISOString(), ok: true, model });
      return { llm: parsed, model };
    } catch (error) {
      const message = error?.message || String(error);
      store.recordLlm('extract', { at: new Date().toISOString(), ok: false, model, error: message });
      store.recordError(`extract ${digest.sessionId}: ${message}`);
      throw error;
    }
  }

  async function consolidateNow({ useLlm = true, session = null } = {}) {
    if (!useLlm || !config.llmConsolidate) {
      const stats = store.consolidate();
      return { ok: true, llm: false, ...stats };
    }
    if (!getLlm()) {
      const stats = store.consolidate();
      return { ok: false, llm: false, error: 'LLM service is unavailable', fallback: 'deterministic', ...stats };
    }
    const route = resolveRoute('consolidate', session);
    const model = route ? `${route.provider}/${route.model}` : '';
    try {
      if (config.syncMemoryOnConsolidate) {
        try {
          await runMemorySync('before');
        } catch (error) {
          throw new Error(`memory sync before consolidate failed: ${error?.message || String(error)}`);
        }
      }
      const input = store.consolidationInput();
      const fingerprint = consolidationFingerprint(input);
      if (fingerprint === lastConsolidationFingerprint) {
        const stats = store.consolidate();
        consolidateDirty = false;
        pendingTurns.clear();
        return { ok: true, llm: false, skipped: true, reason: 'no new notes or session summaries', ...stats };
      }
      const raw = await callModel({
        route,
        system: CONSOLIDATE_SYSTEM,
        userText: buildConsolidatePrompt(input, config),
        maxTokens: config.consolidateMaxTokens,
        timeoutMs: config.llmTimeoutMs,
      });
      const parsed = parseJsonResponse(raw);
      const normalized = normalizeConsolidated(parsed, config.redactPatterns);
      if (!normalized || (!normalized.profile
        && normalized.preferences.length === 0
        && normalized.workspaceNotes.length === 0
        && normalized.reusableKnowledge.length === 0
        && normalized.failures.length === 0
        && normalized.sessionInsights.length === 0)) {
        throw new Error('consolidation response contained no memory content');
      }
      store.saveConsolidated(normalized);
      const stats = store.consolidate();
      lastConsolidationFingerprint = fingerprint;
      consolidateDirty = false;
      pendingTurns.clear();
      store.recordLlm('consolidate', { at: new Date().toISOString(), ok: true, model });
      let syncError = null;
      if (config.syncMemoryOnConsolidate) {
        try {
          await runMemorySync('after');
        } catch (error) {
          syncError = error?.message || String(error);
          store.recordError(`consolidate: ${syncError}`);
        }
      }
      return { ok: true, llm: true, model, ...(syncError ? { syncError } : {}), ...stats };
    } catch (error) {
      const message = error?.message || String(error);
      store.recordLlm('consolidate', { at: new Date().toISOString(), ok: false, model, error: message });
      store.recordError(`consolidate: ${message}`);
      try {
        store.consolidate();
      } catch {
        // Keep returning the original model error.
      }
      return { ok: false, llm: false, error: message, fallback: 'deterministic' };
    }
  }

  function enqueue(task) {
    const run = chain.then(task, task);
    chain = run.catch(() => {});
    return run;
  }

  function scheduleExtract(digest, session, options = {}) {
    if (closed || !config.llmExtract || !getLlm()) return false;
    const existing = pendingExtract.get(digest.sessionId);
    pendingExtract.set(digest.sessionId, {
      digest,
      session,
      forceConsolidate: Boolean(options.forceConsolidate || existing?.forceConsolidate),
    });
    if (extractScheduled) return true;
    extractScheduled = true;
    enqueue(async () => {
      await delay(400);
      extractScheduled = false;
      if (closed) return;
      const items = [...pendingExtract.values()];
      pendingExtract.clear();
      if (items.length === 0) return;
      let extracted = 0;
      for (const item of items) {
        try {
          await extractSession(item.digest, item.session);
          item.extracted = true;
          extracted += 1;
        } catch {
          // extractSession already recorded the error.
        }
      }
      if (config.llmConsolidate) {
        let shouldConsolidate = false;
        if (extracted > 0) {
          consolidateDirty = true;
          for (const item of items) {
            if (!item.extracted) continue;
            const sessionId = item.digest.sessionId;
            const count = (pendingTurns.get(sessionId) || 0) + 1;
            pendingTurns.set(sessionId, count);
            if (count >= config.consolidateEveryTurns) shouldConsolidate = true;
            if (item.forceConsolidate) shouldConsolidate = true;
          }
        }
        if (items.some(item => item.forceConsolidate) && consolidateDirty) shouldConsolidate = true;
        if (shouldConsolidate) {
          await consolidateNow({ useLlm: true, session: items.at(-1)?.session ?? null });
        }
      }
    }).catch(() => {});
    return true;
  }

  function flushConsolidation(session = null) {
    if (closed || !config.llmConsolidate || !consolidateDirty) return false;
    enqueue(async () => {
      if (!consolidateDirty) return;
      await consolidateNow({ useLlm: true, session });
    }).catch(() => {});
    return true;
  }

  function scheduleConsolidate(delayMs = 800, session = null) {
    if (closed || !config.llmConsolidate || !getLlm()) return false;
    if (session !== null) consolidateSession = session;
    if (consolidateTimer) clearTimeout(consolidateTimer);
    consolidateTimer = setTimeout(() => {
      consolidateTimer = null;
      enqueue(() => consolidateNow({ useLlm: true, session: consolidateSession })).catch(() => {});
    }, delayMs);
    return true;
  }

  function status() {
    const base = store.status();
    return {
      available: Boolean(getLlm()),
      canExtract: Boolean(config.llmExtract && getLlm()),
      canConsolidate: Boolean(config.llmConsolidate && getLlm()),
      extractRoute: resolveRoute('extract', null),
      consolidationRoute: resolveRoute('consolidate', null),
      pendingExtract: pendingExtract.size,
      pendingConsolidate: Boolean(consolidateTimer) || consolidateDirty,
      last: base.llm || null,
    };
  }

  function close() {
    closed = true;
    if (consolidateTimer) clearTimeout(consolidateTimer);
    consolidateTimer = null;
    pendingExtract.clear();
    for (const controller of activeControllers) {
      try {
        controller.abort();
      } catch {
        // Ignore abort failures during unload.
      }
    }
    activeControllers.clear();
  }

  return {
    extractSession,
    consolidateNow,
    scheduleExtract,
    scheduleConsolidate,
    flushConsolidation,
    status,
    close,
    resolveRoute,
  };
}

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
  "outcome": "success",
  "user_requests": ["..."],
  "assistant_outcomes": ["..."],
  "preferences": ["durable user preferences or corrections"],
  "reusable_knowledge": ["facts, commands, paths, or decisions reusable later"],
  "failures": ["what failed and how to do it differently next time"],
  "references": ["key file paths, URLs, session/ticket ids"]
}
Rules:
- "outcome" must be one of: success, partial, failure, unknown.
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
  const marker = '\n…input truncated for model budget…';
  if (maxChars <= marker.length) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - marker.length)}${marker}`;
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
  const newMaterial = lines.join('\n');
  const previousSection = [
    'Previous consolidated memory (JSON):',
    previous ? JSON.stringify(previous) : '(none)',
  ].join('\n');
  const maxChars = config.maxLlmInputChars;
  if (newMaterial.length + 2 + previousSection.length <= maxChars) {
    return `${newMaterial}\n\n${previousSection}`;
  }
  const previousCap = Math.floor(maxChars * 0.4);
  const newCap = Math.max(0, maxChars - previousCap - 2);
  const fittedNew = limitText(newMaterial, newCap);
  const previousBudget = Math.max(0, maxChars - fittedNew.length - 2);
  const fittedPrevious = limitText(previousSection, previousBudget);
  return `${fittedNew}\n\n${fittedPrevious}`;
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
  let pendingChanges = 0;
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

  function disposeThresholdMet(sessionId) {
    const turns = sessionId ? (pendingTurns.get(sessionId) || 0) : 0;
    return turns >= config.consolidateDisposeMinTurns
      || pendingChanges >= config.consolidateDisposeMinChanges;
  }

  async function runMemorySync(phase) {
    if (!config.syncMemoryOnConsolidate) return null;
    const startedAt = Date.now();
    const script = resolveSyncScript();
    if (!fs.existsSync(script)) {
      const message = `memory sync script not found: ${script}`;
      store.recordMetric('sync', { phase, ok: false, durationMs: Date.now() - startedAt, error: message.slice(0, 300) });
      throw new Error(message);
    }
    const args = [script, '--root', store.config.rootPath];
    if (phase === 'before') args.push('--pull-only');
    try {
      const result = await execFileAsync(process.execPath, args, {
        timeout: 120000,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      const durationMs = Date.now() - startedAt;
      store.recordMetric('sync', { phase, ok: true, durationMs });
      return { ok: true, stdout: result.stdout, durationMs };
    } catch (error) {
      const stderr = error?.stderr ? String(error.stderr).trim() : '';
      const durationMs = Date.now() - startedAt;
      const message = `${phase} sync failed: ${error?.message || String(error)}${stderr ? ` | ${stderr}` : ''}`;
      store.recordMetric('sync', { phase, ok: false, durationMs, error: message.slice(0, 300) });
      throw new Error(message);
    }
  }

  async function callModel({ route, system, userText, maxTokens, timeoutMs }) {
    const startedAt = Date.now();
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
    let usage = null;
    const mergeUsage = value => {
      if (!value || typeof value !== 'object') return;
      const numeric = {};
      for (const [key, entry] of Object.entries(value)) {
        if (typeof entry === 'number' && Number.isFinite(entry)) numeric[key] = entry;
      }
      if (Object.keys(numeric).length) usage = { ...(usage || {}), ...numeric };
    };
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
        if (chunk.usage) mergeUsage(chunk.usage);
        if (chunk.type === 'usage') mergeUsage(chunk);
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
        else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') blockText += chunk.block.text;
        else if (chunk.type === 'finish') {
          finish = chunk.reason;
          if (chunk.reason?.usage) mergeUsage(chunk.reason.usage);
        }
      }
      if (!finish) throw new Error('model stream ended without a terminal finish');
      if (finish.kind === 'error' || finish.kind === 'aborted') {
        const failure = finish.failure || {};
        throw new Error(`model ended with ${finish.kind} ${failure.code || ''}: ${failure.message || ''}`.trim());
      }
      if (finish.kind !== 'stop') throw new Error(`model ended with ${finish.kind}`);
      const output = text.length > 0 ? text : blockText;
      if (!output.trim()) throw new Error('model returned empty text');
      return { text: output, usage, durationMs: Date.now() - startedAt };
    } catch (error) {
      if (timedOut) throw new Error(`model call timed out after ${timeoutMs}ms`);
      throw error;
    } finally {
      clearTimeout(timer);
      activeControllers.delete(controller);
    }
  }

  async function extractSession(digest, session, options = {}) {
    if (!config.llmExtract) return null;
    if (!getLlm()) throw new Error('LLM service is unavailable');
    const route = resolveRoute('extract', session);
    const model = route ? `${route.provider}/${route.model}` : '';
    const trigger = options.trigger || 'turn';
    const sessionLabel = String(digest.sessionId || '').slice(0, 8);
    const userText = buildExtractPrompt(digest, config.maxLlmInputChars);
    const startedAt = Date.now();
    try {
      const result = await callModel({
        route,
        system: EXTRACT_SYSTEM,
        userText,
        maxTokens: config.extractMaxTokens,
        timeoutMs: config.llmTimeoutMs,
      });
      const raw = result.text;
      const parsed = normalizeExtract(parseJsonResponse(raw), digest, config.redactPatterns);
      store.writeSessionSummary(digest, { llm: parsed, llmModel: model });
      store.consolidate();
      store.recordLlm('extract', { at: new Date().toISOString(), ok: true, model });
      store.recordMetric('llm_call', {
        kind: 'extract',
        trigger,
        session: sessionLabel,
        provider: route?.provider || '',
        model,
        durationMs: result.durationMs ?? (Date.now() - startedAt),
        inputChars: userText.length,
        outputChars: raw.length,
        maxTokens: config.extractMaxTokens,
        ok: true,
        ...(result.usage ? { usage: result.usage } : {}),
      });
      return { llm: parsed, model };
    } catch (error) {
      const message = error?.message || String(error);
      store.recordLlm('extract', { at: new Date().toISOString(), ok: false, model, error: message });
      store.recordError(`extract ${digest.sessionId}: ${message}`);
      store.recordMetric('llm_call', {
        kind: 'extract',
        trigger,
        session: sessionLabel,
        provider: route?.provider || '',
        model,
        durationMs: Date.now() - startedAt,
        inputChars: userText.length,
        maxTokens: config.extractMaxTokens,
        ok: false,
        error: message.slice(0, 300),
      });
      throw error;
    }
  }

  async function consolidateNow({ useLlm = true, session = null, trigger = 'manual' } = {}) {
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
    const sessionLabel = String(session?.header?.id || session?.id || '').slice(0, 8);
    const pendingAtStart = pendingChanges;
    const startedAt = Date.now();
    let inputChars = 0;
    let syncBeforeMs = 0;
    try {
      if (config.syncMemoryOnConsolidate) {
        try {
          const syncResult = await runMemorySync('before');
          syncBeforeMs = syncResult?.durationMs || 0;
        } catch (error) {
          throw new Error(`memory sync before consolidate failed: ${error?.message || String(error)}`);
        }
      }
      const input = store.consolidationInput();
      const prompt = buildConsolidatePrompt(input, config);
      inputChars = prompt.length;
      const fingerprint = consolidationFingerprint(input);
      if (fingerprint === lastConsolidationFingerprint) {
        const stats = store.consolidate();
        consolidateDirty = false;
        pendingChanges = 0;
        pendingTurns.clear();
        store.recordMetric('consolidate_skip', {
          trigger,
          session: sessionLabel,
          durationMs: Date.now() - startedAt,
          pendingChanges: pendingAtStart,
          inputChars,
          summaries: input.summaries.length,
          notes: input.notes.length,
          reason: 'unchanged',
        });
        return { ok: true, llm: false, skipped: true, reason: 'no new notes or session summaries', ...stats };
      }
      const result = await callModel({
        route,
        system: CONSOLIDATE_SYSTEM,
        userText: prompt,
        maxTokens: config.consolidateMaxTokens,
        timeoutMs: config.llmTimeoutMs,
      });
      const raw = result.text;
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
      pendingChanges = 0;
      pendingTurns.clear();
      store.recordLlm('consolidate', { at: new Date().toISOString(), ok: true, model });
      let syncError = null;
      let syncAfterMs = 0;
      if (config.syncMemoryOnConsolidate) {
        try {
          const syncResult = await runMemorySync('after');
          syncAfterMs = syncResult?.durationMs || 0;
        } catch (error) {
          syncError = error?.message || String(error);
          store.recordError(`consolidate: ${syncError}`);
        }
      }
      store.recordMetric('llm_call', {
        kind: 'consolidate',
        trigger,
        session: sessionLabel,
        provider: route?.provider || '',
        model,
        durationMs: result.durationMs ?? (Date.now() - startedAt),
        inputChars,
        outputChars: raw.length,
        maxTokens: config.consolidateMaxTokens,
        ok: true,
        summaries: input.summaries.length,
        notes: input.notes.length,
        imports: input.imports.length,
        previousChars: input.previous ? JSON.stringify(input.previous).length : 0,
        pendingChanges: pendingAtStart,
        syncBeforeMs,
        syncAfterMs,
        ...(syncError ? { syncError: syncError.slice(0, 300) } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      });
      return { ok: true, llm: true, model, ...(syncError ? { syncError } : {}), ...stats };
    } catch (error) {
      const message = error?.message || String(error);
      store.recordLlm('consolidate', { at: new Date().toISOString(), ok: false, model, error: message });
      store.recordError(`consolidate: ${message}`);
      store.recordMetric('llm_call', {
        kind: 'consolidate',
        trigger,
        session: sessionLabel,
        provider: route?.provider || '',
        model,
        durationMs: Date.now() - startedAt,
        inputChars,
        maxTokens: config.consolidateMaxTokens,
        ok: false,
        pendingChanges: pendingAtStart,
        syncBeforeMs,
        error: message.slice(0, 300),
      });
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
    const disposeFlush = Boolean(options.disposeFlush || existing?.disposeFlush);
    pendingExtract.set(digest.sessionId, {
      digest,
      session,
      disposeFlush,
      trigger: options.trigger || existing?.trigger || (disposeFlush ? 'dispose' : 'turn'),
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
          await extractSession(item.digest, item.session, { trigger: item.trigger });
          item.extracted = true;
          extracted += 1;
        } catch {
          // extractSession already recorded the error.
        }
      }
      if (config.llmConsolidate) {
        let shouldConsolidate = false;
        let consolidateTrigger = 'turns';
        if (extracted > 0) {
          consolidateDirty = true;
          pendingChanges += extracted;
          for (const item of items) {
            if (!item.extracted) continue;
            const sessionId = item.digest.sessionId;
            const count = (pendingTurns.get(sessionId) || 0) + 1;
            pendingTurns.set(sessionId, count);
            if (count >= config.consolidateEveryTurns) {
              shouldConsolidate = true;
              consolidateTrigger = 'turns';
            }
          }
        }
        if (consolidateDirty) {
          for (const item of items) {
            if (item.disposeFlush && disposeThresholdMet(item.digest.sessionId)) {
              shouldConsolidate = true;
              consolidateTrigger = 'dispose';
            }
          }
        }
        if (shouldConsolidate) {
          await consolidateNow({ useLlm: true, session: items.at(-1)?.session ?? null, trigger: consolidateTrigger });
        }
      }
    }).catch(() => {});
    return true;
  }

  function flushConsolidation(session = null) {
    if (closed || !config.llmConsolidate || !consolidateDirty) return false;
    const sessionId = session?.header?.id || session?.id || '';
    if (!disposeThresholdMet(sessionId)) return false;
    enqueue(async () => {
      if (!consolidateDirty) return;
      await consolidateNow({ useLlm: true, session, trigger: 'dispose' });
    }).catch(() => {});
    return true;
  }

  function scheduleConsolidate(delayMs = 800, session = null) {
    if (closed || !config.llmConsolidate || !getLlm()) return false;
    consolidateDirty = true;
    pendingChanges += 1;
    if (session !== null) consolidateSession = session;
    if (consolidateTimer) clearTimeout(consolidateTimer);
    consolidateTimer = setTimeout(() => {
      consolidateTimer = null;
      enqueue(() => consolidateNow({ useLlm: true, session: consolidateSession, trigger: 'note' })).catch(() => {});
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
      pendingConsolidateChanges: pendingChanges,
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

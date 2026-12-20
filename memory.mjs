/**
 * File-based persistent memory for DeepSeek Harness.
 *
 * Layout under the memory root (default ~/.dsh/memory):
 *   memory_summary.md        injected into the system prompt (head/tail truncated)
 *   MEMORY.md                searchable registry of notes and session digests
 *   raw_memories.md          merged session digests
 *   rollout_summaries/*.md   one deterministic recap per session
 *   notes/*.md               append-only explicit user notes
 *   state.json               ingestion/consolidation bookkeeping
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

export const DEFAULT_MAX_SUMMARY_CHARS = 12000;
export const DEFAULT_MAX_SEARCH_RESULTS = 20;
export const MAX_READ_LIMIT = 500;

const NOTE_KINDS = new Set(['preference', 'decision', 'instruction', 'fact', 'note', 'correction', 'forget']);
const PREFERENCE_KINDS = new Set(['preference', 'decision', 'instruction']);
const MAX_FILE_SEARCH_BYTES = 5 * 1024 * 1024;
const MAX_KNOWLEDGE_FILES = 2000;
const MAX_KNOWLEDGE_FILE_BYTES = 5 * 1024 * 1024;
const SUMMARY_SECTION_LIMITS = Object.freeze({
  preferences: 25,
  workspaceNotes: 15,
  reusableKnowledge: 30,
  failures: 20,
  sessionInsights: 10,
});

const KNOWLEDGE_WALK_SKIP = new Set(['.git', '.DS_Store', '.tmp', 'node_modules']);
const DEFAULT_KNOWLEDGE_EXCLUDE = Object.freeze([
  'log.md',
  'index.md',
  'schema/**',
  '*-original.md',
  'archives/**',
  'log/**',
]);
const DEFAULT_CARD_EXCLUDE_FIELDS = Object.freeze([
  'id',
  'title',
  'status',
  'state',
  '状态',
  'type',
  'source_*',
  'evidence_*',
  'created',
  'updated',
  'sources',
  'document_id',
  'citation_checked',
  'root_cause_status',
]);
const DEFAULT_CARD_FIELD_PRIORITY = Object.freeze([
  'summary',
  '摘要',
  'description',
  'match',
  '匹配',
  'signals',
  '信号',
  'earlier_checks',
  '更早检查',
  'mechanism',
  '机制',
  'branches',
  '分支',
  'stop',
  '停止/反例',
  'key_points',
  'key points',
  'notes',
]);

const DEFAULT_REDACT_PATTERNS = [
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
  /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi,
  /\b(cookie|set-cookie)\s*[:=]\s*[^\n]+/gi,
  /\b(authorization)\s*[:=]\s*(?!Bearer\b)[^\s,;]+/gi,
  /\b(token|sig|signature)=([A-Za-z0-9._~+/-]{12,})/gi,
];

function expandHome(value) {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function defaultDshHome() {
  const configured = process.env.DSH_HOME;
  return configured ? path.resolve(expandHome(configured)) : path.join(os.homedir(), '.dsh');
}

export function defaultMemoryRoot() {
  return path.join(defaultDshHome(), 'memory');
}

export function resolveMemoryConfig(input = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  const rootPath = typeof raw.rootPath === 'string' && raw.rootPath.trim()
    ? path.resolve(expandHome(raw.rootPath.trim()))
    : defaultMemoryRoot();
  const sessionsRoot = typeof raw.sessionsRoot === 'string' && raw.sessionsRoot.trim()
    ? path.resolve(expandHome(raw.sessionsRoot.trim()))
    : path.join(defaultDshHome(), 'sessions');
  const positiveInt = (value, fallback, min, max, name) => {
    if (value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new TypeError(`${name} must be an integer between ${min} and ${max}`);
    }
    return value;
  };
  const pathList = (value) => {
    const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
    const result = [];
    for (const item of items) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const resolved = path.resolve(expandHome(item.trim()));
      if (!result.includes(resolved)) result.push(resolved);
    }
    return Object.freeze(result);
  };
  const stringList = (value) => {
    const items = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
    return Object.freeze(items.map(item => String(item)).filter(item => item.length > 0));
  };
  const nonNegativeNumber = (value, fallback, name) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10000) {
      throw new TypeError(`${name} must be a finite number between 0 and 10000`);
    }
    return value;
  };
  return Object.freeze({
    rootPath,
    sessionsRoot,
    maxSummaryChars: positiveInt(raw.maxSummaryChars, DEFAULT_MAX_SUMMARY_CHARS, 1000, 200000, 'maxSummaryChars'),
    maxSummaryNotes: positiveInt(raw.maxSummaryNotes, 80, 1, 1000, 'maxSummaryNotes'),
    maxSummarySessions: positiveInt(raw.maxSummarySessions, 30, 1, 500, 'maxSummarySessions'),
    maxUserRequests: positiveInt(raw.maxUserRequests, 30, 1, 200, 'maxUserRequests'),
    maxAssistantOutcomes: positiveInt(raw.maxAssistantOutcomes, 20, 1, 200, 'maxAssistantOutcomes'),
    maxUserRequestChars: positiveInt(raw.maxUserRequestChars, 600, 80, 4000, 'maxUserRequestChars'),
    maxAssistantChars: positiveInt(raw.maxAssistantChars, 1200, 80, 8000, 'maxAssistantChars'),
    sessionMemory: raw.sessionMemory !== false,
    autoSummarize: raw.sessionMemory !== false && raw.autoSummarize !== false,
    llmExtract: raw.llmExtract !== false,
    llmConsolidate: raw.llmConsolidate !== false,
    consolidateEveryTurns: positiveInt(raw.consolidateEveryTurns, 5, 1, 1000, 'consolidateEveryTurns'),
    consolidateDisposeMinTurns: positiveInt(raw.consolidateDisposeMinTurns, 2, 1, 1000, 'consolidateDisposeMinTurns'),
    consolidateDisposeMinChanges: positiveInt(raw.consolidateDisposeMinChanges, 2, 1, 1000, 'consolidateDisposeMinChanges'),
    syncMemoryOnConsolidate: raw.syncMemoryOnConsolidate === true,
    syncMemoryScript: typeof raw.syncMemoryScript === 'string' ? raw.syncMemoryScript.trim() : '',
    metricsEnabled: raw.metricsEnabled !== false,
    metricsMaxBytes: positiveInt(raw.metricsMaxBytes, 5 * 1024 * 1024, 64 * 1024, 100 * 1024 * 1024, 'metricsMaxBytes'),
    sessionStateBlock: raw.sessionStateBlock === true,
    sessionStateBudgetBytes: positiveInt(raw.sessionStateBudgetBytes, 2048, 256, 20000, 'sessionStateBudgetBytes'),
    sessionStatePointerThresholdBytes: positiveInt(raw.sessionStatePointerThresholdBytes, 640, 128, 20000, 'sessionStatePointerThresholdBytes'),
    extractProvider: typeof raw.extractProvider === 'string' ? raw.extractProvider.trim() : '',
    extractModel: typeof raw.extractModel === 'string' ? raw.extractModel.trim() : '',
    consolidationProvider: typeof raw.consolidationProvider === 'string' ? raw.consolidationProvider.trim() : '',
    consolidationModel: typeof raw.consolidationModel === 'string' ? raw.consolidationModel.trim() : '',
    llmTimeoutMs: positiveInt(raw.llmTimeoutMs, 60000, 1000, 600000, 'llmTimeoutMs'),
    extractMaxTokens: positiveInt(raw.extractMaxTokens, 2048, 128, 32000, 'extractMaxTokens'),
    consolidateMaxTokens: positiveInt(raw.consolidateMaxTokens, 4096, 128, 32000, 'consolidateMaxTokens'),
    maxLlmInputChars: positiveInt(raw.maxLlmInputChars, 40000, 2000, 400000, 'maxLlmInputChars'),
    maxLlmSummaries: positiveInt(raw.maxLlmSummaries, 12, 1, 100, 'maxLlmSummaries'),
    maxLlmNotes: positiveInt(raw.maxLlmNotes, 40, 1, 500, 'maxLlmNotes'),
    maxImportChars: positiveInt(raw.maxImportChars, 30000, 1000, 200000, 'maxImportChars'),
    knowledgeRoots: pathList(raw.knowledgeRoots),
    recallEnabled: raw.recallEnabled !== false,
    maxRecallCards: positiveInt(raw.maxRecallCards, 3, 1, 10, 'maxRecallCards'),
    recallMaxChars: positiveInt(raw.recallMaxChars, 2200, 400, 20000, 'recallMaxChars'),
    cardMaxChars: positiveInt(raw.cardMaxChars, 4000, 400, 20000, 'cardMaxChars'),
    proactiveRecall: raw.proactiveRecall === true,
    minScore: nonNegativeNumber(raw.minScore, 1, 'minScore'),
    proactiveRecallMinScore: nonNegativeNumber(raw.proactiveRecallMinScore, 2, 'proactiveRecallMinScore'),
    knowledgeExclude: stringList(raw.knowledgeExclude ?? DEFAULT_KNOWLEDGE_EXCLUDE),
    cardExcludeFields: stringList(raw.cardExcludeFields ?? DEFAULT_CARD_EXCLUDE_FIELDS),
    cardFieldPriority: stringList(raw.cardFieldPriority ?? DEFAULT_CARD_FIELD_PRIORITY),
    redactPatterns: stringList(raw.redactPatterns),
    excludeWorkspaces: pathList(raw.excludeWorkspaces),
    inactiveStatuses: stringList(raw.inactiveStatuses ?? ['retired', 'archived', 'deprecated', 'obsolete', '失效', '已归档', '废弃']),
  });
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writeAtomic(file, content) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function resolveInside(root, relative) {
  if (typeof relative !== 'string') throw new Error('path must be a string');
  const cleaned = relative.replace(/^[/\\]+/, '');
  const rootAbs = path.resolve(root);
  const abs = path.resolve(rootAbs, cleaned);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    throw new Error('path escapes the memory root');
  }
  try {
    const realRoot = fs.realpathSync(rootAbs);
    const realAbs = fs.realpathSync(abs);
    if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) {
      throw new Error('path escapes the memory root via symlink');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return abs;
}

function compileRedactionPatterns(patterns) {
  const compiled = [];
  for (const pattern of patterns || []) {
    if (pattern instanceof RegExp) compiled.push(pattern);
    else if (typeof pattern === 'string' && pattern.trim()) {
      try {
        compiled.push(new RegExp(pattern, 'gi'));
      } catch {
        // Ignore invalid user-supplied patterns rather than breaking memory writes.
      }
    }
  }
  return compiled;
}

function redactSecrets(text, extraPatterns = []) {
  let value = String(text ?? '');
  value = value
    .replace(DEFAULT_REDACT_PATTERNS[0], '[redacted-jwt]')
    .replace(DEFAULT_REDACT_PATTERNS[1], 'Bearer [redacted]')
    .replace(DEFAULT_REDACT_PATTERNS[2], '$1$2[redacted]')
    .replace(DEFAULT_REDACT_PATTERNS[3], '$1: [redacted]')
    .replace(DEFAULT_REDACT_PATTERNS[4], '$1: [redacted]')
    .replace(DEFAULT_REDACT_PATTERNS[5], '$1=[redacted]');
  for (const pattern of compileRedactionPatterns(extraPatterns)) {
    value = value.replace(pattern, '[redacted]');
  }
  return value;
}

function collapse(text, maxChars, extraPatterns = []) {
  const value = redactSecrets(text, extraPatterns).replace(/\s+/g, ' ').trim();
  if (maxChars === undefined || value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function sanitizeText(text, maxChars, extraPatterns = []) {
  return collapse(text, maxChars, extraPatterns);
}

function truncateKeepingLines(text, maxChars, extraPatterns = []) {
  const value = redactSecrets(text, extraPatterns).trim();
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

function truncateMiddle(text, maxChars) {
  if (text.length <= maxChars) return text;
  let marker = '';
  let head = 0;
  let tail = 0;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const available = Math.max(0, maxChars - marker.length);
    head = Math.floor(available * 0.65);
    tail = available - head;
    const omitted = Math.max(0, text.length - head - tail);
    const next = `\n…${omitted} chars truncated; search MEMORY.md for full details…\n`;
    if (next.length === marker.length) {
      marker = next;
      break;
    }
    marker = next;
  }
  const result = `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
  return result.length <= maxChars ? result : result.slice(0, maxChars);
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function collectFilePaths(value, output, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) collectFilePaths(item, output, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && /^(path|file_path|filePath|target_file|filename|file|notebook_path|paths|file_paths)$/i.test(key)) {
      const candidate = item.trim();
      if (candidate && candidate.length <= 300 && !/^https?:\/\//i.test(candidate) && !candidate.includes('\n')) {
        output.add(candidate);
      }
    } else if (item && typeof item === 'object') {
      collectFilePaths(item, output, depth + 1);
    }
  }
}

export function digestEvents(sessionId, header = {}, events = [], config = resolveMemoryConfig()) {
  const tools = new Map();
  const files = new Set();
  const turns = new Set();
  const turnUsers = new Map();
  const lastAssistantByTurn = new Map();
  const userRequests = [];
  let currentTurn = 0;
  let title = '';

  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue;
    const { type, data = {} } = event;
    if (type === 'turn/start') {
      if (Number.isFinite(data.turn)) currentTurn = data.turn;
      if (Number.isFinite(data.turn)) turns.add(data.turn);
    } else if (type === 'turn/end') {
      if (Number.isFinite(data.turn)) turns.add(data.turn);
    } else if (type === 'session/title') {
      if (typeof data.title === 'string' && data.title.trim()) title = collapse(data.title, 200, config.redactPatterns);
    } else if (type === 'user/message') {
      const kind = data.source?.kind;
      if (kind && kind !== 'user') continue;
      const text = extractText(data.content);
      if (!text.trim()) continue;
      const clean = collapse(text, config.maxUserRequestChars, config.redactPatterns);
      if (!clean) continue;
      userRequests.push(clean);
      const turn = currentTurn;
      if (!turnUsers.has(turn)) turnUsers.set(turn, []);
      turnUsers.get(turn).push(clean);
    } else if (type === 'assistant/message') {
      const turn = Number.isFinite(data.turn) ? data.turn : currentTurn;
      const text = extractText(data.message?.content);
      if (!text.trim()) continue;
      const clean = collapse(text, config.maxAssistantChars, config.redactPatterns);
      if (!clean) continue;
      lastAssistantByTurn.set(turn, clean);
      turns.add(turn);
    } else if (type === 'tool/call') {
      if (typeof data.name === 'string' && data.name.trim()) {
        const name = data.name.trim().slice(0, 80);
        tools.set(name, (tools.get(name) || 0) + 1);
      }
      if (typeof data.arguments === 'string') {
        try {
          const parsed = JSON.parse(data.arguments);
          collectFilePaths(parsed, files);
        } catch {
          // Non-JSON arguments are ignored rather than persisted.
        }
      }
    }
  }

  const boundedRequests = userRequests.slice(0, config.maxUserRequests);
  const sortedTurns = [...new Set([...turns, ...turnUsers.keys(), ...lastAssistantByTurn.keys()])]
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const assistantOutcomes = [];
  for (const turn of sortedTurns) {
    const text = lastAssistantByTurn.get(turn);
    if (text) assistantOutcomes.push(text);
  }
  const boundedOutcomes = assistantOutcomes.slice(-config.maxAssistantOutcomes);
  const rawExcerpts = [];
  for (const turn of sortedTurns.slice(0, 20)) {
    const user = turnUsers.get(turn)?.[0] ?? '';
    const assistant = lastAssistantByTurn.get(turn) ?? '';
    if (!user && !assistant) continue;
    rawExcerpts.push({
      turn,
      user: truncateKeepingLines(user, 800, config.redactPatterns),
      assistant: truncateKeepingLines(assistant, 1000, config.redactPatterns),
    });
  }
  if (rawExcerpts.length === 0) {
    for (const request of boundedRequests.slice(0, 20)) rawExcerpts.push({ turn: 0, user: request, assistant: '' });
  }

  const createdAt = Number.isFinite(header.createdAt) ? header.createdAt : Date.now();
  const updatedAt = Date.now();
  return {
    sessionId: String(sessionId),
    cwd: typeof header.cwd === 'string' ? header.cwd : '',
    createdAt,
    updatedAt,
    title: title || boundedRequests[0] || `Session ${String(sessionId).slice(0, 8)}`,
    turns: Math.max(turns.size, turnUsers.size, lastAssistantByTurn.size),
    userRequests: boundedRequests,
    assistantOutcomes: boundedOutcomes,
    tools: Object.fromEntries([...tools.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
    files: [...files].sort().slice(0, 100),
    rawExcerpts,
  };
}

function isoDate(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function dateOnly(value) {
  const iso = isoDate(value);
  return iso.slice(0, 10);
}

function serializeFrontmatter(meta) {
  const lines = ['---'];
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined || value === null) continue;
    const text = Array.isArray(value) ? value.join(', ') : String(value);
    lines.push(`${key}: ${text.replace(/\s+/g, ' ').trim()}`);
  }
  lines.push('---');
  return `${lines.join('\n')}\n`;
}

function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { meta: {}, body: text };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const index = line.indexOf(':');
    if (index <= 0) continue;
    meta[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return { meta, body: text.slice(match[0].length) };
}

function parseMetaList(value) {
  if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(Boolean);
  const text = String(value ?? '').trim();
  if (!text || text === '[]') return [];
  if (text.startsWith('[') && text.endsWith(']')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(item => String(item).trim()).filter(Boolean);
    } catch {
      // Fall back to comma splitting below.
    }
  }
  return text.replace(/^\[|\]$/g, '').split(/[,，]/).map(item => item.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}

function dedupeStrings(items) {
  const seen = new Set();
  const output = [];
  for (const item of items) {
    const key = String(item).trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    output.push(item);
  }
  return output;
}

function globToRegExp(pattern) {
  const normalized = String(pattern ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  let regex = '^';
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        regex += '.*';
        index += 1;
        if (normalized[index + 1] === '/') index += 1;
      } else {
        regex += '[^/]*';
      }
    } else if (char === '?') {
      regex += '[^/]';
    } else {
      regex += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`${regex}$`, 'i');
}

function compilePatternList(patterns) {
  return (patterns || []).map(pattern => {
    const normalized = String(pattern ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
    return {
      pattern: normalized,
      regex: globToRegExp(normalized),
      basenameOnly: !normalized.includes('/'),
    };
  });
}

function matchesPattern(value, compiled) {
  const normalized = String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  const basename = path.posix.basename(normalized);
  for (const item of compiled) {
    if (item.basenameOnly) {
      if (item.regex.test(basename) || item.regex.test(normalized)) return true;
    } else if (item.regex.test(normalized)) {
      return true;
    }
  }
  return false;
}

function tokenizeSearchText(text) {
  const lower = String(text ?? '').toLowerCase();
  const tokens = [];
  for (const word of lower.match(/[a-z0-9_./:-]+/g) || []) tokens.push(word);
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) || []) {
    for (let index = 0; index < run.length; index += 1) {
      tokens.push(run[index]);
      if (index + 1 < run.length) tokens.push(run.slice(index, index + 2));
    }
  }
  return tokens;
}

function normalizeIdentifier(value) {
  return String(value ?? '').toLowerCase().replace(/[-/.:]+/g, '_');
}

function trigramSet(value) {
  const text = normalizeIdentifier(value);
  const grams = new Set();
  for (let index = 0; index + 3 <= text.length; index += 1) grams.add(text.slice(index, index + 3));
  return grams;
}

function trigramSimilarity(left, right) {
  const leftText = normalizeIdentifier(left);
  const rightText = normalizeIdentifier(right);
  if (leftText.length < 4 || rightText.length < 4) return 0;
  if (Math.min(leftText.length, rightText.length) / Math.max(leftText.length, rightText.length) < 0.6) return 0;
  const leftGrams = trigramSet(left);
  const rightGrams = trigramSet(right);
  if (leftGrams.size === 0 || rightGrams.size === 0) return 0;
  let overlap = 0;
  for (const gram of leftGrams) {
    if (rightGrams.has(gram)) overlap += 1;
  }
  return overlap / Math.min(leftGrams.size, rightGrams.size);
}

function makeSearchHaystack(text) {
  const lower = String(text ?? '').toLowerCase();
  const tokens = tokenizeSearchText(text);
  return {
    lower,
    normalized: normalizeIdentifier(lower),
    tokens,
    tokenSet: new Set(tokens),
  };
}

const RECALL_RESERVED_KEYS = new Set([
  'id',
  'query',
  'signals',
  'filter',
  'filters',
  'limit',
  'includeInactive',
  'include_inactive',
  'includeRetired',
  'include_retired',
]);

function normalizeFieldKey(value) {
  return String(value ?? '')
    .trim()
    .replace(/^\*+|\*+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function splitFieldValues(value) {
  return parseMetaList(value).map(item => String(item).trim()).filter(Boolean);
}

function parseKeyValuePairs(value) {
  const fields = {};
  for (const part of String(value ?? '').split(/[;；\n]+/)) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const key = normalizeFieldKey(part.slice(0, index));
    const values = splitFieldValues(part.slice(index + 1));
    if (!key || values.length === 0) continue;
    fields[key] = [...(fields[key] || []), ...values];
  }
  return fields;
}

function addField(fields, key, values) {
  if (!key || values.length === 0) return;
  fields[key] = [...(fields[key] || []), ...values];
}

function parseStructuredFields(section) {
  const fields = {};
  for (const rawLine of String(section ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let match = /^(?:[-*]\s*)?\*\*([^*]+)\*\*\s*[:：]\s*(.+)$/.exec(line);
    if (!match) match = /^[-*]\s*([^:：\n]{1,60})\s*[:：]\s*(.+)$/.exec(line);
    if (!match) continue;
    const key = normalizeFieldKey(match[1]);
    if (!key || key.startsWith('#')) continue;
    const value = match[2].trim();
    if (!value) continue;
    addField(fields, key, splitFieldValues(value));
    if (key === 'signals' || key === '信号' || key === 'fields' || key === 'metadata') {
      for (const [inlineKey, inlineValues] of Object.entries(parseKeyValuePairs(value))) {
        addField(fields, inlineKey, inlineValues);
      }
    }
  }
  return fields;
}

function parseEntryFields(meta, body) {
  const fields = {};
  for (const [rawKey, value] of Object.entries(meta || {})) {
    const key = normalizeFieldKey(rawKey);
    addField(fields, key, splitFieldValues(value));
  }
  for (const [key, values] of Object.entries(parseStructuredFields(body))) {
    addField(fields, key, values);
  }
  return fields;
}

function entryStatus(fields) {
  const values = [
    ...(fields.status || []),
    ...(fields.state || []),
    ...(fields['状态'] || []),
  ];
  const raw = values.join(' ').trim().toLowerCase();
  if (!raw) return '';
  return raw.split(/[;；,，。\n]/)[0].trim() || raw;
}

function isInactiveStatus(status, config) {
  if (!status) return false;
  const list = config.inactiveStatuses || [];
  return list.some(item => status.includes(String(item).toLowerCase()));
}

function splitKnowledgeChunks(body, bodyStartLine, baseTitle) {
  const lines = String(body ?? '').split(/\r?\n/);
  const chunks = [];
  const stack = [{ level: 1, title: baseTitle }];
  let current = { path: baseTitle, line: bodyStartLine, lines: [] };
  const flush = endLine => {
    const content = current.lines.join('\n').trim();
    if (!content) return;
    chunks.push({
      path: current.path,
      line: current.line,
      endLine,
      text: `${current.path}\n${content}`.toLowerCase(),
    });
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const headingMatch = /^(#{2,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!headingMatch) {
      current.lines.push(line);
      continue;
    }
    flush(bodyStartLine + index - 1);
    const level = headingMatch[1].length;
    const title = headingMatch[2].trim();
    while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, title });
    const headingPath = stack.map(item => item.title).filter(Boolean).join(' > ');
    current = { path: headingPath, line: bodyStartLine + index, lines: [] };
  }
  flush(bodyStartLine + lines.length - 1);
  if (chunks.length === 0) {
    const content = String(body ?? '').trim();
    if (content) {
      chunks.push({
        path: baseTitle,
        line: bodyStartLine,
        endLine: bodyStartLine + lines.length - 1,
        text: `${baseTitle}\n${content}`.toLowerCase(),
      });
    }
  }
  return chunks;
}

function extractIdentifiers(text, fields) {
  const identifiers = new Set();
  const add = value => {
    for (const token of String(value ?? '').toLowerCase().match(/[a-z0-9][a-z0-9_./:-]{2,}/g) || []) identifiers.add(token);
  };
  add(text);
  for (const values of Object.values(fields || {})) {
    for (const value of values) add(value);
  }
  return [...identifiers].slice(0, 500);
}

function scanKnowledge(roots, excludePatterns = DEFAULT_KNOWLEDGE_EXCLUDE) {
  const entries = [];
  const files = [];
  const excludeMatchers = compilePatternList(excludePatterns);
  for (const root of roots) {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) continue;
    const markdownFiles = walkFiles(root, (_file, name) => name.endsWith('.md'), {
      maxDepth: 8,
      maxFiles: MAX_KNOWLEDGE_FILES,
      skip: KNOWLEDGE_WALK_SKIP,
    });
    for (const file of markdownFiles) {
      const relative = path.relative(root, file).split(path.sep).join('/');
      if (matchesPattern(relative, excludeMatchers)) continue;
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (stat.size > MAX_KNOWLEDGE_FILE_BYTES) continue;
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      files.push(file);
      const base = path.basename(file, '.md');
      const { meta, body } = parseFrontmatter(text);
      const bodyStartLine = text.slice(0, text.length - body.length).split(/\r?\n/).length;
      const totalLines = text.split(/\r?\n/).length;
      const headingMatch = /^#\s+(.+)$/m.exec(body);
      const heading = headingMatch?.[1]?.trim() || meta.title || base;
      const headingLine = headingMatch
        ? bodyStartLine + body.slice(0, headingMatch.index).split(/\r?\n/).length - 1
        : bodyStartLine;
      const explicitId = meta.id || meta.case_id || meta.slug;
      const sections = [];
      let sectionMatch;
      const sectionPattern = /^##\s+(.+)$/gm;
      while ((sectionMatch = sectionPattern.exec(body)) !== null) {
        const title = sectionMatch[1].trim();
        const start = sectionMatch.index + sectionMatch[0].length;
        const next = /^##\s+/m.exec(body.slice(start));
        const section = (next ? body.slice(start, start + next.index) : body.slice(start)).trim();
        const lineInBody = body.slice(0, sectionMatch.index).split(/\r?\n/).length;
        sections.push({
          title,
          section,
          fields: parseStructuredFields(section),
          line: bodyStartLine + lineInBody - 1,
          endLine: bodyStartLine + lineInBody - 1 + Math.max(0, section.split(/\r?\n/).length - 1),
        });
      }
      const structuredSections = sections.filter(section => Object.keys(section.fields).length > 0);
      const isMultiEntry = !explicitId && sections.length > 0 && structuredSections.length >= 2;
      const isSingleEntry = Boolean(explicitId) || meta.type === 'source' || meta.type === 'document' || meta.type === 'entry' || !isMultiEntry;
      if (isSingleEntry) {
        const fields = parseEntryFields(meta, body);
        const status = entryStatus(fields);
        const summary = markdownSection(body, 'Summary')
          || markdownSection(body, '摘要')
          || body.split(/\r?\n\s*\r?\n/).find(part => part.trim() && !part.trim().startsWith('#'))
          || '';
        const chunks = splitKnowledgeChunks(body, bodyStartLine, heading);
        entries.push({
          id: explicitId || base,
          title: heading,
          heading,
          status,
          fields,
          excerpt: summary.replace(/\s+/g, ' ').trim(),
          file,
          line: headingLine,
          endLine: totalLines,
          text: `${heading}\n${body}`.toLowerCase(),
          chunks,
          identifiers: extractIdentifiers(`${heading}\n${body}`, fields),
        });
        continue;
      }
      for (const section of structuredSections) {
        const status = entryStatus(section.fields);
        const sectionText = `${section.title}\n${section.section}`.toLowerCase();
        entries.push({
          id: section.title,
          title: section.title,
          heading: section.title,
          status,
          fields: section.fields,
          excerpt: Object.keys(section.fields).length > 0 ? '' : collapse(section.section, 420),
          file,
          line: section.line,
          endLine: section.endLine,
          text: sectionText,
          chunks: [{
            path: section.title,
            line: section.line,
            endLine: section.endLine,
            text: sectionText,
          }],
          identifiers: extractIdentifiers(sectionText, section.fields),
        });
      }
    }
  }
  return { entries, files };
}

function extractQuerySignals(input = {}) {
  const signals = {};
  const add = (key, value) => {
    const normalizedKey = normalizeFieldKey(key);
    if (!normalizedKey) return;
    addField(signals, normalizedKey, splitFieldValues(value));
  };
  const consume = value => {
    if (value === null || value === undefined) return;
    if (typeof value === 'string') {
      for (const [key, values] of Object.entries(parseKeyValuePairs(value))) add(key, values);
    } else if (typeof value === 'object' && !Array.isArray(value)) {
      for (const [key, item] of Object.entries(value)) add(key, item);
    }
  };
  consume(input.signals);
  consume(input.filter);
  consume(input.filters);
  for (const [key, value] of Object.entries(input)) {
    if (RECALL_RESERVED_KEYS.has(key)) continue;
    add(key, value);
  }
  const queryText = typeof input.query === 'string' ? input.query : '';
  for (const [key, values] of Object.entries(parseKeyValuePairs(queryText))) add(key, values);
  return signals;
}

function scoreKnowledgeEntry(entry, querySignals, queryTokens) {
  let structuredScore = 0;
  let textScore = 0;
  const matched = [];
  for (const [key, values] of Object.entries(querySignals)) {
    const candidateKeys = new Set([key]);
    if (key.endsWith('s')) candidateKeys.add(key.slice(0, -1));
    else {
      candidateKeys.add(`${key}s`);
      if (key.endsWith('y')) candidateKeys.add(`${key.slice(0, -1)}ies`);
    }
    const entryValues = [...candidateKeys].flatMap(candidate => entry.fields[candidate] || []);
    if (entryValues.length === 0) continue;
    for (const value of values) {
      const lowered = String(value).toLowerCase();
      if (entryValues.some(candidate => {
        const normalized = String(candidate).toLowerCase();
        return normalized === lowered || normalized.includes(lowered);
      })) {
        structuredScore += 5;
        matched.push(`${key}=${value}`);
      }
    }
  }
  let bestChunk = null;
  if (queryTokens.length) {
    let tokenHits = 0;
    for (const token of queryTokens) {
      if (entry.text.includes(token)) tokenHits += 1;
    }
    let bestChunkScore = -1;
    for (const chunk of entry.chunks || []) {
      let chunkScore = 0;
      for (const token of queryTokens) {
        if (chunk.text.includes(token)) {
          chunkScore += 1;
          if (chunk.path.toLowerCase().includes(token)) chunkScore += 0.5;
        }
      }
      if (chunkScore > bestChunkScore) {
        bestChunkScore = chunkScore;
        bestChunk = chunk;
      }
    }
    if (tokenHits) {
      const lengthFactor = Math.sqrt(Math.max(1, (bestChunk?.text.length || entry.text.length) / 2000));
      textScore += Math.min(4, tokenHits * 0.5) / lengthFactor;
      matched.push(`text=${tokenHits}`);
    }
    let fieldExact = 0;
    let fieldPartial = 0;
    for (const [key, values] of Object.entries(entry.fields)) {
      if (key === 'id' || key === 'title' || key === 'tags') continue;
      for (const value of values) {
        const loweredValue = String(value).toLowerCase();
        for (const token of queryTokens) {
          if (loweredValue === token) fieldExact += 1;
          else if (token.length >= 4 && loweredValue.includes(token)) fieldPartial += 1;
        }
      }
    }
    if (fieldExact || fieldPartial) {
      structuredScore += Math.min(4, fieldExact * 0.75 + fieldPartial * 0.2);
      matched.push(`fields=${Math.min(fieldExact + fieldPartial, 9)}`);
    }
    let identifierHits = 0;
    for (const token of queryTokens) {
      if (token.length < 4) continue;
      const identifierLike = /[^a-z0-9]/.test(token);
      if (entry.text.includes(token) && !identifierLike) continue;
      const normalizedToken = normalizeIdentifier(token);
      const hit = (entry.identifiers || []).some(identifier => {
        return normalizeIdentifier(identifier).includes(normalizedToken)
          || trigramSimilarity(identifier, token) >= 0.7;
      });
      if (hit) identifierHits += 1;
    }
    if (identifierHits) {
      structuredScore += Math.min(3, identifierHits);
      matched.push(`identifier=${Math.min(identifierHits, 9)}`);
    }
    const titleLower = `${entry.id} ${entry.title}`.toLowerCase();
    const titleHits = queryTokens.filter(token => titleLower.includes(token)).length;
    if (titleHits) {
      textScore += Math.min(6, titleHits * 1.5);
      matched.push(`title=${titleHits}`);
    }
  }
  const rootTitles = new Set([entry.title, entry.heading].filter(Boolean));
  return {
    score: structuredScore + textScore,
    structuredScore,
    textScore,
    matched: dedupeStrings(matched),
    chunk: bestChunk && !rootTitles.has(bestChunk.path)
      ? { heading: bestChunk.path, line: bestChunk.line, endLine: bestChunk.endLine }
      : null,
  };
}

function renderKnowledgeCard(entry, config = resolveMemoryConfig(), options = {}) {
  const header = `### ${entry.id}${entry.title && entry.title !== entry.id ? ` — ${entry.title}` : ''}${entry.status ? ` [${entry.status}]` : ''}`;
  const fileLine = `${entry.file}${entry.line > 1 ? `:${entry.line}` : ''}`;
  if (options.compact) {
    return [
      header,
      '',
      `- file: ${fileLine}`,
      `- read: open ${fileLine} with the read tool, or call memory_recall({"id":"${entry.id}"}) for the full entry.`,
    ].join('\n');
  }
  const lines = [header, ''];
  const excluded = compilePatternList(config.cardExcludeFields.map(key => String(key).trim().toLowerCase()));
  const priority = new Map(config.cardFieldPriority.map((key, index) => [normalizeFieldKey(key), index]));
  const matchedKeys = new Set();
  for (const item of entry.matched || []) {
    if (item.startsWith('text=') || item.startsWith('title=')) continue;
    const index = item.indexOf('=');
    if (index <= 0) continue;
    const key = normalizeFieldKey(item.slice(0, index));
    matchedKeys.add(key);
    if (key.endsWith('s')) matchedKeys.add(key.slice(0, -1));
    else matchedKeys.add(`${key}s`);
  }
  const fieldEntries = Object.entries(entry.fields)
    .filter(([key, values]) => values.length > 0 && !matchesPattern(normalizeFieldKey(key), excluded));
  const rank = ([key]) => {
    const normalized = normalizeFieldKey(key);
    if (matchedKeys.has(normalized)) return 0;
    if (priority.has(normalized)) return 1 + priority.get(normalized);
    return 1000;
  };
  fieldEntries.sort((left, right) => rank(left) - rank(right));
  if (entry.excerpt) lines.push(`- summary: ${collapse(entry.excerpt, undefined, config.redactPatterns)}`);
  for (const [key, values] of fieldEntries) {
    lines.push(`- ${key}: ${collapse(values.join(', '), undefined, config.redactPatterns)}`);
  }
  lines.push(`- file: ${fileLine}`);
  const card = lines.join('\n');
  if (!options.ignoreMax && card.length > config.cardMaxChars) return renderKnowledgeCard(entry, config, { compact: true });
  return card;
}

function recallKnowledge(knowledge, input = {}, config = resolveMemoryConfig()) {
  const exactId = typeof input.id === 'string' ? input.id.trim() : '';
  const queryText = typeof input.query === 'string' ? input.query : '';
  const querySignals = extractQuerySignals(input);
  const rawQueryTokens = tokenizeSearchText(queryText);
  const hasCjkBigram = rawQueryTokens.some(token => /^[\u4e00-\u9fff]{2}$/.test(token));
  const queryTokens = dedupeStrings(hasCjkBigram
    ? rawQueryTokens.filter(token => !/^[\u4e00-\u9fff]$/.test(token))
    : rawQueryTokens).slice(0, 40);
  const includeInactive = input.includeInactive === true
    || input.include_inactive === true
    || input.includeRetired === true
    || input.include_retired === true;
  const minScore = typeof input.minScore === 'number' && Number.isFinite(input.minScore) && input.minScore >= 0
    ? input.minScore
    : config.minScore;
  const limit = Number.isSafeInteger(input.limit) && input.limit > 0 ? Math.min(input.limit, 20) : config.maxRecallCards;
  const results = [];
  for (const entry of knowledge.entries) {
    if (!includeInactive && isInactiveStatus(entry.status, config)) continue;
    if (exactId && entry.id.toLowerCase() !== exactId.toLowerCase()) continue;
    if (exactId) {
      results.push({
        ...entry,
        score: 100,
        structuredScore: 100,
        textScore: 0,
        matched: [`id=${entry.id}`],
        rrfScore: 1,
        chunk: null,
      });
      continue;
    }
    const scored = scoreKnowledgeEntry(entry, querySignals, queryTokens);
    if (scored.score > 0 && scored.score >= minScore) results.push({ ...entry, ...scored });
  }
  if (!exactId && results.length > 0) {
    const byStructured = results
      .filter(entry => entry.structuredScore > 0)
      .sort((a, b) => b.structuredScore - a.structuredScore || a.id.localeCompare(b.id));
    const byText = results
      .filter(entry => entry.textScore > 0)
      .sort((a, b) => b.textScore - a.textScore || a.id.localeCompare(b.id));
    const structuredRank = new Map();
    const textRank = new Map();
    byStructured.forEach((entry, index) => structuredRank.set(entry.id, index + 1));
    byText.forEach((entry, index) => textRank.set(entry.id, index + 1));
    for (const entry of results) {
      const structured = structuredRank.get(entry.id);
      const text = textRank.get(entry.id);
      entry.rrfScore = (structured ? 1 / (60 + structured) : 0) + (text ? 1 / (60 + text) : 0);
      entry.fusedScore = entry.score + entry.rrfScore * 100;
    }
    results.sort((a, b) => b.fusedScore - a.fusedScore || b.score - a.score || a.id.localeCompare(b.id));
  } else {
    results.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  }
  const top = results.slice(0, limit);
  return {
    ok: true,
    query: queryText,
    signals: querySignals,
    results: top.map(entry => ({
      id: entry.id,
      title: entry.title,
      status: entry.status,
      score: Number(entry.score.toFixed(2)),
      matched: entry.matched,
      fields: Object.fromEntries(Object.entries(entry.fields).map(([key, values]) => [
        key,
        values.map(value => collapse(value, undefined, config.redactPatterns)),
      ])),
      file: entry.file,
      line: entry.line,
      endLine: entry.endLine,
      heading: entry.heading || entry.title,
      ...entry.chunk ? { chunk: entry.chunk } : {},
      card: renderKnowledgeCard(entry, config),
    })),
    total: results.length,
    filesScanned: knowledge.files.length,
  };
}

function markdownSection(body, heading) {
  const pattern = new RegExp(`^## ${heading}\\s*$`, 'm');
  const match = pattern.exec(body);
  if (!match) return '';
  const start = match.index + match[0].length;
  const rest = body.slice(start);
  const next = /^## /m.exec(rest);
  return (next ? rest.slice(0, next.index) : rest).trim();
}

function listLines(section) {
  return section
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => line.replace(/^(?:[-*]|\d+\.)\s+/, '').trim())
    .filter(Boolean);
}

function renderSessionSummary(digest, llm = null, patterns = []) {
  const meta = {
    session_id: digest.sessionId,
    cwd: digest.cwd,
    created_at: isoDate(digest.createdAt),
    updated_at: isoDate(digest.updatedAt),
    turns: digest.turns,
    ...llm === null ? {} : {
      llm_extracted: 'true',
      ...llm.outcome ? { outcome: llm.outcome } : {},
    },
  };
  const lines = [serializeFrontmatter(meta), `# ${collapse(digest.title, 200, patterns)}`, ''];
  if (llm !== null) {
    lines.push('## Task', '', collapse(llm.task || digest.title, 500, patterns), '');
    lines.push('## Outcome', '', llm.outcome || 'unknown', '');
  }
  lines.push('## User requests', '');
  const userRequests = llm?.user_requests?.length ? llm.user_requests : digest.userRequests;
  if (userRequests.length === 0) lines.push('(none)');
  else userRequests.forEach((request, index) => lines.push(`${index + 1}. ${request}`));
  lines.push('', '## Assistant outcomes', '');
  const assistantOutcomes = llm?.assistant_outcomes?.length ? llm.assistant_outcomes : digest.assistantOutcomes;
  if (assistantOutcomes.length === 0) lines.push('(none)');
  else for (const outcome of assistantOutcomes) lines.push(`- ${outcome}`);
  if (llm !== null) {
    const extraSections = [
      ['Preference signals', llm.preferences],
      ['Reusable knowledge', llm.reusable_knowledge],
      ['Failures and how to do differently', llm.failures],
      ['References', llm.references],
    ];
    for (const [heading, items] of extraSections) {
      lines.push('', `## ${heading}`, '');
      if (!Array.isArray(items) || items.length === 0) lines.push('(none)');
      else for (const item of items) lines.push(`- ${collapse(item, 1000, patterns)}`);
    }
  }
  lines.push('', '## Tools used', '');
  const toolEntries = Object.entries(digest.tools);
  if (toolEntries.length === 0) lines.push('(none)');
  else for (const [name, count] of toolEntries) lines.push(`- \`${name}\` x ${count}`);
  lines.push('', '## Files touched', '');
  if (digest.files.length === 0) lines.push('(none)');
  else for (const file of digest.files) lines.push(`- ${file}`);
  lines.push('', '## Raw excerpts', '');
  if (digest.rawExcerpts.length === 0) lines.push('(none)');
  else {
    for (const excerpt of digest.rawExcerpts) {
      lines.push(`### Turn ${excerpt.turn}`, '');
      if (excerpt.user) lines.push(`User: ${excerpt.user}`, '');
      if (excerpt.assistant) lines.push(`Assistant: ${excerpt.assistant}`, '');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function parseSummary(text) {
  const { meta, body } = parseFrontmatter(text);
  const titleMatch = /^#\s+(.+)$/m.exec(body);
  return {
    meta,
    title: titleMatch ? titleMatch[1].trim() : (meta.title || meta.session_id || 'Session'),
    task: markdownSection(body, 'Task'),
    outcome: markdownSection(body, 'Outcome') || meta.outcome || '',
    userRequests: listLines(markdownSection(body, 'User requests')),
    assistantOutcomes: listLines(markdownSection(body, 'Assistant outcomes')),
    preferenceSignals: listLines(markdownSection(body, 'Preference signals')),
    reusableKnowledge: listLines(markdownSection(body, 'Reusable knowledge')),
    failures: listLines(markdownSection(body, 'Failures and how to do differently')),
    references: listLines(markdownSection(body, 'References')),
    tools: listLines(markdownSection(body, 'Tools used')),
    files: listLines(markdownSection(body, 'Files touched')),
    body,
  };
}

function normalizeStringArray(value, maxItems = 200, maxChars = 1000, patterns = []) {
  if (!Array.isArray(value)) return [];
  return dedupeStrings(value
    .map(item => collapse(typeof item === 'string' ? item : JSON.stringify(item), maxChars, patterns))
    .filter(Boolean)).slice(0, maxItems);
}

export function normalizeConsolidated(value, patterns = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const workspaceNotes = [];
  const rawNotes = value.workspace_notes ?? value.workspaceNotes;
  if (Array.isArray(rawNotes)) {
    for (const entry of rawNotes) {
      if (typeof entry === 'string') {
        const text = collapse(entry, 1000, patterns);
        if (text) workspaceNotes.push({ cwd: 'global', items: [text] });
      } else if (entry && typeof entry === 'object') {
        const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd.trim() : 'global';
        const items = normalizeStringArray(entry.items ?? entry.notes ?? [], 100, 1000, patterns);
        if (items.length) workspaceNotes.push({ cwd, items });
      }
    }
  } else if (rawNotes && typeof rawNotes === 'object') {
    for (const [cwd, items] of Object.entries(rawNotes)) {
      const normalized = normalizeStringArray(Array.isArray(items) ? items : [items], 100, 1000, patterns);
      if (normalized.length) workspaceNotes.push({ cwd: cwd || 'global', items: normalized });
    }
  }
  return {
    profile: collapse(typeof value.profile === 'string' ? value.profile : '', 4000, patterns),
    preferences: normalizeStringArray(value.preferences, 200, 1000, patterns),
    workspaceNotes,
    reusableKnowledge: normalizeStringArray(value.reusable_knowledge ?? value.reusableKnowledge, 300, 1000, patterns),
    failures: normalizeStringArray(value.failures, 200, 1000, patterns),
    sessionInsights: normalizeStringArray(value.session_insights ?? value.sessionInsights, 200, 1000, patterns),
  };
}

function slugify(value) {
  const slug = String(value ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'note';
}

function compactTimestamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
}

export function encodeWorkspaceDir(cwd) {
  const resolved = path.resolve(expandHome(String(cwd))).replace(/\/+$/, '') || '/';
  return `-${resolved.replaceAll('/', '-')}--`;
}

export function readSessionFile(filePath) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('This Node runtime does not support zstd decompression required to read DSH session logs');
  }
  const compressed = fs.readFileSync(filePath);
  const text = zlib.zstdDecompressSync(compressed).toString('utf8');
  let header = null;
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!header && parsed.type === 'session') {
      header = parsed;
    } else if (parsed.type && parsed.type !== 'session') {
      events.push(parsed);
    }
  }
  if (!header) throw new Error(`session file has no header: ${filePath}`);
  return { header, events };
}

function listFiles(dir, suffix) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(suffix))
    .map(entry => entry.name)
    .sort();
}

function walkFiles(dir, predicate, options = {}) {
  const maxDepth = options.maxDepth ?? 8;
  const maxFiles = options.maxFiles ?? 2000;
  const skip = options.skip ?? new Set(['.git', '.DS_Store']);
  const output = [];
  const visit = (current, depth) => {
    if (depth > maxDepth || output.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      if (output.length >= maxFiles) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full, depth + 1);
      else if (entry.isFile() && predicate(full, entry.name)) output.push(full);
    }
  };
  visit(dir, 0);
  return output;
}

function sha256File(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return undefined;
  }
}

export function createMemoryStore(inputConfig = {}) {
  const config = resolveMemoryConfig(inputConfig);
  const root = config.rootPath;
  const paths = {
    root,
    summary: path.join(root, 'memory_summary.md'),
    registry: path.join(root, 'MEMORY.md'),
    raw: path.join(root, 'raw_memories.md'),
    consolidated: path.join(root, 'consolidated.json'),
    summaries: path.join(root, 'rollout_summaries'),
    notes: path.join(root, 'notes'),
    imports: path.join(root, 'imports'),
    state: path.join(root, 'state.json'),
    errors: path.join(root, 'errors.log'),
    metrics: path.join(root, 'metrics.jsonl'),
  };
  let summaryCache = { mtimeMs: -1, size: -1, text: '' };
  const searchCache = new Map();
  let knowledgeCache = { signature: '', data: null };

  function ensureLayout() {
    ensureDir(root);
    ensureDir(paths.summaries);
    ensureDir(paths.notes);
  }

  function loadState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(paths.state, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          version: 1,
          sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
          lastConsolidatedAt: parsed.lastConsolidatedAt || null,
          llm: parsed.llm && typeof parsed.llm === 'object' ? parsed.llm : null,
          recall: parsed.recall && typeof parsed.recall === 'object' ? parsed.recall : null,
          recallStats: normalizeRecallStats(parsed.recallStats),
        };
      }
    } catch {
      // Missing or corrupt state is rebuilt below.
    }
    return { version: 1, sessions: {}, lastConsolidatedAt: null, llm: null, recall: null, recallStats: normalizeRecallStats(null) };
  }

  function normalizeRecallStats(value) {
    const raw = value && typeof value === 'object' ? value : {};
    const count = key => Number.isFinite(raw[key]) && raw[key] >= 0 ? Math.floor(raw[key]) : 0;
    return {
      proactiveInjected: count('proactiveInjected'),
      proactiveSkipped: count('proactiveSkipped'),
      proactiveDeduped: count('proactiveDeduped'),
      toolRecalls: count('toolRecalls'),
      repeatAskAfterRecall: count('repeatAskAfterRecall'),
      lastInjected: raw.lastInjected && typeof raw.lastInjected === 'object' ? raw.lastInjected : null,
    };
  }

  function updateRecallStats(mutator) {
    const state = loadState();
    state.recallStats = normalizeRecallStats(state.recallStats);
    mutator(state.recallStats);
    saveState(state);
    return state.recallStats;
  }

  function recordProactiveRecall(input = {}) {
    const query = typeof input.query === 'string' ? input.query : '';
    const ids = Array.isArray(input.ids) ? input.ids.map(String) : [];
    return updateRecallStats(stats => {
      stats.proactiveInjected += 1;
      stats.lastInjected = {
        at: new Date().toISOString(),
        sessionId: typeof input.sessionId === 'string' ? input.sessionId : '',
        ids,
        queryHash: crypto.createHash('sha256').update(query).digest('hex').slice(0, 16),
        queryChars: query.length,
      };
    });
  }

  function recordProactiveSkip(kind = '') {
    return updateRecallStats(stats => {
      if (kind === 'deduped') stats.proactiveDeduped += 1;
      else stats.proactiveSkipped += 1;
    });
  }

  function recordRecallFeedback(kind = 'repeatAskAfterRecall') {
    return updateRecallStats(stats => {
      if (kind === 'repeatAskAfterRecall') stats.repeatAskAfterRecall += 1;
    });
  }

  function saveState(state) {
    writeAtomic(paths.state, `${JSON.stringify(state, null, 2)}\n`);
  }

  function readSummary() {
    try {
      const stat = fs.statSync(paths.summary);
      if (stat.mtimeMs !== summaryCache.mtimeMs || stat.size !== summaryCache.size) {
        summaryCache = { mtimeMs: stat.mtimeMs, size: stat.size, text: fs.readFileSync(paths.summary, 'utf8') };
      }
      return summaryCache.text;
    } catch {
      return '';
    }
  }

  function readNotes() {
    const notes = [];
    for (const name of listFiles(paths.notes, '.md')) {
      const filePath = path.join(paths.notes, name);
      const text = fs.readFileSync(filePath, 'utf8');
      const { meta, body } = parseFrontmatter(text);
      const stat = fs.statSync(filePath);
      const kind = NOTE_KINDS.has(meta.kind) ? meta.kind : 'note';
      const tags = meta.tags ? meta.tags.split(',').map(tag => tag.trim()).filter(Boolean) : [];
      if (meta.status === 'archived') continue;
      notes.push({
        name,
        file: `notes/${name}`,
        meta,
        date: meta.date || new Date(stat.mtimeMs).toISOString(),
        mtimeMs: stat.mtimeMs,
        cwd: meta.cwd || '',
        sessionId: meta.session_id || '',
        kind,
        status: meta.status || 'active',
        tags,
        content: body.trim(),
      });
    }
    notes.sort((a, b) => (Date.parse(b.date) || b.mtimeMs) - (Date.parse(a.date) || a.mtimeMs) || a.name.localeCompare(b.name));
    return notes;
  }

  function readSummaries() {
    const summaries = [];
    for (const name of listFiles(paths.summaries, '.md')) {
      const filePath = path.join(paths.summaries, name);
      const text = fs.readFileSync(filePath, 'utf8');
      const parsed = parseSummary(text);
      const stat = fs.statSync(filePath);
      const date = parsed.meta.updated_at || parsed.meta.created_at || new Date(stat.mtimeMs).toISOString();
      summaries.push({
        name,
        file: `rollout_summaries/${name}`,
        meta: parsed.meta,
        title: parsed.title,
        task: parsed.task,
        outcome: parsed.outcome,
        date,
        mtimeMs: stat.mtimeMs,
        sessionId: parsed.meta.session_id || name.replace(/\.md$/, ''),
        cwd: parsed.meta.cwd || '',
        turns: Number(parsed.meta.turns) || 0,
        llmExtracted: parsed.meta.llm_extracted === 'true',
        userRequests: parsed.userRequests,
        assistantOutcomes: parsed.assistantOutcomes,
        preferenceSignals: parsed.preferenceSignals,
        reusableKnowledge: parsed.reusableKnowledge,
        failures: parsed.failures,
        references: parsed.references,
        tools: parsed.tools,
        files: parsed.files,
        text,
      });
    }
    summaries.sort((a, b) => (Date.parse(b.date) || b.mtimeMs) - (Date.parse(a.date) || a.mtimeMs) || a.name.localeCompare(b.name));
    return summaries;
  }

  function buildSummary(notes, summaries, consolidated = null) {
    const lines = ['v1', ''];
    const clean = (text, maxChars) => collapse(text, maxChars, config.redactPatterns);
    const take = (items, limit) => dedupeStrings(items).slice(0, limit);
    if (consolidated) {
      lines.push('## User Profile', '', clean(consolidated.profile || '(none)', 2000), '');
      lines.push('## User Preferences', '');
      if (consolidated.preferences.length === 0) lines.push('(none)');
      else for (const item of take(consolidated.preferences, SUMMARY_SECTION_LIMITS.preferences)) lines.push(`- ${clean(item, 800)}`);
      lines.push('', '## Workspace Notes', '');
      if (consolidated.workspaceNotes.length === 0) lines.push('(none)');
      else {
        for (const group of consolidated.workspaceNotes) {
          lines.push(`### ${group.cwd}`, '');
          for (const item of take(group.items, SUMMARY_SECTION_LIMITS.workspaceNotes)) lines.push(`- ${clean(item, 800)}`);
          lines.push('');
        }
      }
      lines.push('## Reusable Knowledge', '');
      if (consolidated.reusableKnowledge.length === 0) lines.push('(none)');
      else for (const item of take(consolidated.reusableKnowledge, SUMMARY_SECTION_LIMITS.reusableKnowledge)) lines.push(`- ${clean(item, 800)}`);
      lines.push('', '## Failures and How to Do Differently', '');
      if (consolidated.failures.length === 0) lines.push('(none)');
      else for (const item of take(consolidated.failures, SUMMARY_SECTION_LIMITS.failures)) lines.push(`- ${clean(item, 800)}`);
      if (consolidated.sessionInsights.length) {
        lines.push('', '## Session Insights', '');
        for (const item of take(consolidated.sessionInsights, SUMMARY_SECTION_LIMITS.sessionInsights)) lines.push(`- ${clean(item, 800)}`);
      }
      const haystack = JSON.stringify(consolidated).toLowerCase();
      const unrepresented = notes.filter(note => {
        const needle = clean(note.content, 120).toLowerCase().slice(0, 40);
        return needle.length > 0 && !haystack.includes(needle);
      }).slice(0, config.maxSummaryNotes);
      if (unrepresented.length) {
        lines.push('', '## Explicit Notes', '');
        for (const note of unrepresented) {
          const cwd = note.cwd ? `; cwd: ${note.cwd}` : '';
          lines.push(`- [${dateOnly(note.date)}] [${note.kind}] ${clean(note.content, 600)} (note: ${note.file}${cwd})`);
        }
      }
    } else {
      const preferences = notes.filter(note => PREFERENCE_KINDS.has(note.kind)).slice(0, Math.min(config.maxSummaryNotes, SUMMARY_SECTION_LIMITS.preferences));
      const workspaceNotes = notes.filter(note => !PREFERENCE_KINDS.has(note.kind)).slice(0, config.maxSummaryNotes);
      lines.push('## User Profile', '');
      if (preferences.length === 0) lines.push('- (no explicit preferences recorded yet)', '');
      else {
        for (const note of preferences) {
          const cwd = note.cwd ? `; cwd: ${note.cwd}` : '';
          lines.push(`- [${dateOnly(note.date)}] [${note.kind}] ${clean(note.content, 600)} (note: ${note.file}${cwd})`);
        }
      }
      lines.push('', '## Workspace Notes', '');
      if (workspaceNotes.length === 0) lines.push('(none)', '');
      else {
        const grouped = new Map();
        for (const note of workspaceNotes) {
          const key = note.cwd || 'global';
          if (!grouped.has(key)) grouped.set(key, []);
          grouped.get(key).push(note);
        }
        for (const cwd of [...grouped.keys()].sort()) {
          lines.push(`### ${cwd}`, '');
          for (const note of grouped.get(cwd)) {
            lines.push(`- [${dateOnly(note.date)}] [${note.kind}] ${clean(note.content, 600)} (note: ${note.file})`);
          }
          lines.push('');
        }
      }
    }
    if (config.sessionMemory) {
      lines.push('## Recent Sessions', '');
      const recent = summaries.slice(0, config.maxSummarySessions);
      if (recent.length === 0) lines.push('(none)');
      else {
        const grouped = new Map();
        for (const summary of recent) {
          const key = summary.cwd || 'unknown';
          if (!grouped.has(key)) grouped.set(key, []);
          grouped.get(key).push(summary);
        }
        for (const cwd of [...grouped.keys()].sort()) {
          lines.push(`### ${cwd}`, '');
          for (const summary of grouped.get(cwd)) {
            const request = summary.task ? clean(summary.task, 180) : summary.userRequests[0] ? clean(summary.userRequests[0], 180) : 'no user request';
            const outcome = summary.outcome ? `; outcome: ${summary.outcome}` : '';
            lines.push(`- [${dateOnly(summary.date)}] ${clean(summary.title, 160)} — ${request} (${summary.turns} turns${outcome}; summary: ${summary.file})`);
          }
          lines.push('');
        }
      }
    }
    const imports = readImports();
    lines.push('', '## Imported Memory', '');
    if (imports.length === 0) lines.push('(none)');
    else {
      for (const item of imports) {
        const counts = item.counts || {};
        lines.push(`- ${item.name} (source: ${item.source || 'unknown'}; imported_at: ${item.importedAt || 'unknown'}; files: ${item.files ?? '?'}; notes: ${counts.notes ?? 0}; rollout_summaries: ${counts.rolloutSummaries ?? 0}; skills: ${counts.skills ?? 0})`);
        const keyFiles = Array.isArray(item.keyFiles) ? item.keyFiles.slice(0, 6) : [];
        if (keyFiles.length) lines.push(`  - key files: ${keyFiles.join(', ')}`);
        lines.push(`  - search with memory_search scope=imports; read files under imports/${item.name}/`);
      }
    }
    return `${lines.join('\n').trimEnd()}\n`;
  }

  function buildRegistry(notes, summaries, consolidated = null) {
    const clean = (text, maxChars) => collapse(text, maxChars, config.redactPatterns);
    const lines = [
      '# DSH Memory Registry',
      '',
      `Generated by dsh-memory at ${new Date().toISOString()}. This is the searchable registry; memory_summary.md is the injected summary.`,
      'Do not edit generated files directly. Add explicit notes with memory_note, or edit notes/ and run consolidation.',
      '',
    ];
    if (consolidated) {
      lines.push('## Consolidated Knowledge', '');
      lines.push('Model-consolidated summary derived from notes and rollout summaries; open the cited note/session files when precision matters.', '');
      if (consolidated.profile) lines.push('### User profile', '', consolidated.profile, '');
      if (consolidated.preferences.length) {
        lines.push('### User preferences', '');
        for (const item of consolidated.preferences) lines.push(`- ${clean(item, 1000)}`);
        lines.push('');
      }
      if (consolidated.workspaceNotes.length) {
        lines.push('### Workspace notes', '');
        for (const group of consolidated.workspaceNotes) {
          lines.push(`#### ${group.cwd}`, '');
          for (const item of group.items) lines.push(`- ${clean(item, 1000)}`);
          lines.push('');
        }
      }
      if (consolidated.reusableKnowledge.length) {
        lines.push('### Reusable knowledge', '');
        for (const item of consolidated.reusableKnowledge) lines.push(`- ${clean(item, 1000)}`);
        lines.push('');
      }
      if (consolidated.failures.length) {
        lines.push('### Failures and how to do differently', '');
        for (const item of consolidated.failures) lines.push(`- ${clean(item, 1000)}`);
        lines.push('');
      }
      if (consolidated.sessionInsights.length) {
        lines.push('### Session insights', '');
        for (const item of consolidated.sessionInsights) lines.push(`- ${clean(item, 1000)}`);
        lines.push('');
      }
    }
    lines.push('## Notes', '');
    if (notes.length === 0) lines.push('(none)', '');
    else {
      for (const note of notes) {
        lines.push(`### ${note.file}`, '');
        lines.push(`- date: ${isoDate(note.date)}`);
        if (note.cwd) lines.push(`- cwd: ${note.cwd}`);
        if (note.sessionId) lines.push(`- session_id: ${note.sessionId}`);
        lines.push(`- kind: ${note.kind}`);
        if (note.tags.length) lines.push(`- tags: ${note.tags.join(', ')}`);
        lines.push('', truncateKeepingLines(note.content, 4000, config.redactPatterns), '');
      }
    }
    if (config.sessionMemory) {
      lines.push('## Sessions', '');
      if (summaries.length === 0) lines.push('(none)');
      else {
        const grouped = new Map();
        for (const summary of summaries) {
          const key = summary.cwd || 'unknown';
          if (!grouped.has(key)) grouped.set(key, []);
          grouped.get(key).push(summary);
        }
        for (const cwd of [...grouped.keys()].sort()) {
          lines.push(`### ${cwd}`, '');
          for (const summary of grouped.get(cwd)) {
            lines.push(`#### ${clean(summary.title, 200)}`, '');
            lines.push(`- session_id: ${summary.sessionId}`);
            lines.push(`- updated_at: ${isoDate(summary.date)}`);
            lines.push(`- summary: ${summary.file}`);
            if (summary.task) lines.push(`- task: ${clean(summary.task, 400)}`);
            if (summary.outcome) lines.push(`- outcome: ${summary.outcome}`);
            if (summary.llmExtracted) lines.push('- extracted_by: model');
            if (summary.userRequests.length) {
              lines.push(`- user requests: ${summary.userRequests.slice(0, 5).map(item => clean(item, 220)).join(' | ')}`);
            }
            if (summary.assistantOutcomes.length) {
              lines.push(`- assistant outcomes: ${summary.assistantOutcomes.slice(-3).map(item => clean(item, 260)).join(' | ')}`);
            }
            if (summary.preferenceSignals.length) {
              lines.push(`- preference signals: ${summary.preferenceSignals.slice(0, 8).map(item => clean(item, 260)).join(' | ')}`);
            }
            if (summary.reusableKnowledge.length) {
              lines.push(`- reusable knowledge: ${summary.reusableKnowledge.slice(0, 8).map(item => clean(item, 300)).join(' | ')}`);
            }
            if (summary.failures.length) {
              lines.push(`- failures: ${summary.failures.slice(0, 8).map(item => clean(item, 300)).join(' | ')}`);
            }
            if (summary.tools.length) lines.push(`- tools: ${summary.tools.join(', ')}`);
            if (summary.files.length) lines.push(`- files: ${summary.files.slice(0, 20).join(', ')}`);
            lines.push('');
          }
        }
      }
    }
    const imports = readImports();
    lines.push('## Imports', '');
    if (imports.length === 0) lines.push('(none)');
    else {
      for (const item of imports) {
        lines.push(`### imports/${item.name}`, '');
        lines.push(`- source: ${item.source || 'unknown'}`);
        lines.push(`- imported_at: ${item.importedAt || 'unknown'}`);
        lines.push(`- files: ${item.files ?? '?'} (${item.bytes ?? '?'} bytes)`);
        const counts = item.counts || {};
        lines.push(`- counts: notes=${counts.notes ?? 0}, rollout_summaries=${counts.rolloutSummaries ?? 0}, skills=${counts.skills ?? 0}`);
        if (Array.isArray(item.keyFiles) && item.keyFiles.length) {
          lines.push(`- key files: ${item.keyFiles.join(', ')}`);
        }
        if (item.checksums && Object.keys(item.checksums).length) {
          const entries = Object.entries(item.checksums).slice(0, 8);
          lines.push(`- checksums: ${entries.map(([key, value]) => `${key}=${String(value).slice(0, 12)}`).join(', ')}`);
        }
        lines.push('');
      }
    }
    return `${lines.join('\n').trimEnd()}\n`;
  }

  function readImports() {
    if (!fs.existsSync(paths.imports)) return [];
    const result = [];
    let entries;
    try {
      entries = fs.readdirSync(paths.imports, { withFileTypes: true });
    } catch {
      return [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(paths.imports, entry.name, 'manifest.json');
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        result.push({ name: entry.name, ...manifest });
      } catch {
        // Directories without a manifest are still searchable but not listed.
      }
    }
    result.sort((a, b) => String(b.importedAt || '').localeCompare(String(a.importedAt || '')) || a.name.localeCompare(b.name));
    return result;
  }

  function buildRaw(summaries) {
    const lines = [
      '# Raw Memories',
      '',
      `Merged session digests (newest first). Generated at ${new Date().toISOString()}.`,
      '',
    ];
    if (summaries.length === 0) lines.push('No session digests yet.', '');
    else {
      for (const summary of summaries) {
        lines.push(`## Session ${summary.sessionId}`, '');
        lines.push(summary.text.trim(), '');
      }
    }
    return `${lines.join('\n').trimEnd()}\n`;
  }

  function readConsolidated() {
    try {
      const parsed = JSON.parse(fs.readFileSync(paths.consolidated, 'utf8'));
      return normalizeConsolidated(parsed, config.redactPatterns);
    } catch {
      return null;
    }
  }

  function consolidationInput() {
    const imports = readImports().map(item => {
      const base = path.join(paths.imports, item.name);
      const readExcerpt = relative => {
        try {
          return fs.readFileSync(path.join(base, relative), 'utf8').slice(0, config.maxImportChars);
        } catch {
          return '';
        }
      };
      return {
        name: item.name,
        source: item.source || '',
        summary: readExcerpt('memory_summary.md'),
        registry: readExcerpt('MEMORY.md'),
      };
    }).filter(item => item.summary || item.registry);
    return {
      previous: readConsolidated(),
      notes: readNotes(),
      summaries: config.sessionMemory ? readSummaries() : [],
      imports,
    };
  }

  function saveConsolidated(value) {
    const normalized = normalizeConsolidated(value, config.redactPatterns);
    if (!normalized) throw new Error('consolidated memory must be a JSON object');
    const stored = { version: 1, updatedAt: new Date().toISOString(), ...normalized };
    writeAtomic(paths.consolidated, `${JSON.stringify(stored, null, 2)}\n`);
    return stored;
  }

  function consolidate() {
    ensureLayout();
    const notes = readNotes();
    const summaries = readSummaries();
    const consolidated = readConsolidated();
    writeAtomic(paths.summary, buildSummary(notes, summaries, consolidated));
    writeAtomic(paths.registry, buildRegistry(notes, summaries, consolidated));
    writeAtomic(paths.raw, buildRaw(summaries));
    const state = loadState();
    state.lastConsolidatedAt = new Date().toISOString();
    saveState(state);
    return {
      notes: notes.length,
      summaries: summaries.length,
      consolidated: Boolean(consolidated),
      lastConsolidatedAt: state.lastConsolidatedAt,
    };
  }

  function init() {
    ensureLayout();
    if (!fs.existsSync(paths.summary) || !fs.existsSync(paths.registry) || !fs.existsSync(paths.raw)) {
      consolidate();
    } else if (!fs.existsSync(paths.state)) {
      saveState(loadState());
    }
    return status();
  }

  function status() {
    const state = loadState();
    const consolidated = readConsolidated();
    const knowledge = getKnowledgeIndex();
    const sizeOf = file => {
      try {
        return fs.statSync(file).size;
      } catch {
        return 0;
      }
    };
    return {
      root,
      sessionsRoot: config.sessionsRoot,
      autoSummarize: config.autoSummarize,
      sessionMemory: config.sessionMemory,
      maxSummaryChars: config.maxSummaryChars,
      knowledgeRoots: [...config.knowledgeRoots],
      knowledgeExclude: [...config.knowledgeExclude],
      recallEnabled: config.recallEnabled,
      proactiveRecall: config.proactiveRecall,
      maxRecallCards: config.maxRecallCards,
      minScore: config.minScore,
      proactiveRecallMinScore: config.proactiveRecallMinScore,
      knowledge: {
        entries: knowledge.entries.length,
        files: knowledge.files.length,
      },
      searchCacheFiles: searchCache.size,
      llmExtract: config.llmExtract,
      llmConsolidate: config.llmConsolidate,
      consolidateEveryTurns: config.consolidateEveryTurns,
      consolidateDisposeMinTurns: config.consolidateDisposeMinTurns,
      consolidateDisposeMinChanges: config.consolidateDisposeMinChanges,
      syncMemoryOnConsolidate: config.syncMemoryOnConsolidate,
      metricsEnabled: config.metricsEnabled,
      metricsMaxBytes: config.metricsMaxBytes,
      sessionStateBlock: config.sessionStateBlock,
      sessionStateBudgetBytes: config.sessionStateBudgetBytes,
      sessionStatePointerThresholdBytes: config.sessionStatePointerThresholdBytes,
      extractRoute: config.extractProvider && config.extractModel
        ? { provider: config.extractProvider, model: config.extractModel }
        : null,
      consolidationRoute: config.consolidationProvider && config.consolidationModel
        ? { provider: config.consolidationProvider, model: config.consolidationModel }
        : null,
      notes: listFiles(paths.notes, '.md').length,
      summaries: listFiles(paths.summaries, '.md').length,
      knownSessions: Object.keys(state.sessions).length,
      summaryBytes: sizeOf(paths.summary),
      registryBytes: sizeOf(paths.registry),
      rawBytes: sizeOf(paths.raw),
      hasConsolidated: Boolean(consolidated),
      consolidatedBytes: sizeOf(paths.consolidated),
      imports: readImports().map(item => ({
        name: item.name,
        source: item.source,
        importedAt: item.importedAt,
        files: item.files,
        bytes: item.bytes,
        counts: item.counts,
      })),
      llm: state.llm || null,
      lastRecall: state.recall || null,
      recallStats: state.recallStats || null,
      lastConsolidatedAt: state.lastConsolidatedAt,
      metrics: metricsSummary(),
      files: {
        summary: paths.summary,
        registry: paths.registry,
        raw: paths.raw,
        consolidated: paths.consolidated,
        notes: paths.notes,
        summaries: paths.summaries,
        imports: paths.imports,
        metrics: paths.metrics,
      },
    };
  }

  function writeSessionSummary(digest, extra = {}) {
    ensureLayout();
    const { llm = null, llmModel, ...stateExtra } = extra;
    const state = loadState();
    const existing = state.sessions[digest.sessionId];
    const existingFile = existing?.file;
    let name;
    if (existingFile && existingFile.startsWith('rollout_summaries/') && fs.existsSync(path.join(root, existingFile))) {
      name = path.basename(existingFile);
    } else {
      const stamp = compactTimestamp(new Date(digest.updatedAt || Date.now()));
      const slug = slugify(digest.title);
      name = `${stamp}-${String(digest.sessionId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}-${slug}.md`;
      let suffix = 2;
      while (fs.existsSync(path.join(paths.summaries, name))) {
        name = `${stamp}-${String(digest.sessionId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}-${slug}-${suffix}.md`;
        suffix += 1;
      }
    }
    const file = `rollout_summaries/${name}`;
    writeAtomic(path.join(paths.summaries, name), renderSessionSummary(digest, llm, config.redactPatterns));
    state.sessions[digest.sessionId] = {
      file,
      cwd: digest.cwd,
      title: digest.title,
      updatedAt: isoDate(digest.updatedAt),
      createdAt: isoDate(digest.createdAt),
      turns: digest.turns,
      ...llm === null ? {} : {
        llmExtracted: true,
        ...llmModel ? { llmModel } : {},
        ...llm.outcome ? { outcome: llm.outcome } : {},
      },
      ...stateExtra,
    };
    saveState(state);
    return { sessionId: digest.sessionId, file, path: path.join(root, file), title: digest.title };
  }

  function recordLlm(kind, data) {
    const state = loadState();
    state.llm = {
      ...(state.llm && typeof state.llm === 'object' ? state.llm : {}),
      [kind]: data,
    };
    saveState(state);
  }

  function addNote(input = {}) {
    ensureLayout();
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) throw new Error('memory note text must be non-empty');
    if (text.length > 20000) throw new Error('memory note text is too long (max 20000 characters)');
    const kind = NOTE_KINDS.has(input.kind) ? input.kind : 'note';
    const tags = Array.isArray(input.tags)
      ? input.tags.map(tag => String(tag).trim()).filter(Boolean).slice(0, 20)
      : [];
    const date = new Date();
    const titleSlug = slugify(input.title || text.slice(0, 80));
    const stamp = compactTimestamp(date);
    let name = `${stamp}-${titleSlug}.md`;
    let suffix = 2;
    while (fs.existsSync(path.join(paths.notes, name))) {
      name = `${stamp}-${titleSlug}-${suffix}.md`;
      suffix += 1;
    }
    const meta = {
      date: date.toISOString(),
      kind,
      cwd: typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : undefined,
      session_id: typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined,
      tags: tags.length ? tags : undefined,
    };
    writeAtomic(path.join(paths.notes, name), `${serializeFrontmatter(meta)}\n${text}\n`);
    const consolidated = consolidate();
    return { ok: true, file: `notes/${name}`, path: path.join(paths.notes, name), kind, tags, consolidated };
  }

  function importDirectory(input = {}) {
    ensureLayout();
    const name = String(input.name || '').trim().replace(/[^a-zA-Z0-9._-]/g, '-');
    if (!name) throw new Error('import name must be non-empty');
    if (typeof input.source !== 'string' || !input.source.trim()) throw new Error('import source directory is required');
    const source = path.resolve(expandHome(input.source.trim()));
    if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) {
      throw new Error(`import source is not a directory: ${source}`);
    }
    const include = Array.isArray(input.include) && input.include.length > 0 ? input.include : ['.'];
    const exclude = new Set(Array.isArray(input.exclude) ? input.exclude : []);
    const dest = path.join(paths.imports, name);
    const temp = path.join(paths.imports, `${name}.tmp-${process.pid}-${Date.now()}`);
    ensureDir(paths.imports);
    fs.mkdirSync(temp, { recursive: true, mode: 0o700 });
    let files = 0;
    let bytes = 0;
    const copyPath = relative => {
      const src = path.join(source, relative);
      if (!fs.existsSync(src)) return;
      const normalized = relative.split(path.sep).join('/');
      if (exclude.has(normalized)) return;
      const stat = fs.statSync(src);
      if (stat.isDirectory()) {
        for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
          if (entry.name === '.git' || entry.name === '.DS_Store' || exclude.has(entry.name)) continue;
          copyPath(path.join(relative, entry.name));
        }
        return;
      }
      if (!stat.isFile()) return;
      const dst = path.join(temp, relative);
      ensureDir(path.dirname(dst));
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, 0o600);
      files += 1;
      bytes += stat.size;
    };
    try {
      for (const relative of include) copyPath(relative);
      const countFiles = relative => {
        const target = path.join(temp, relative);
        if (!fs.existsSync(target)) return 0;
        if (fs.statSync(target).isFile()) return 1;
        return walkFiles(target, () => true).length;
      };
      const skillsDir = path.join(temp, 'skills');
      const skills = fs.existsSync(skillsDir)
        ? fs.readdirSync(skillsDir, { withFileTypes: true }).filter(entry => entry.isDirectory()).length
        : 0;
      const keyFiles = [];
      for (const candidate of ['memory_summary.md', 'MEMORY.md', 'raw_memories.md', 'extensions/ad_hoc/notes', 'rollout_summaries', 'skills']) {
        if (fs.existsSync(path.join(temp, candidate))) keyFiles.push(candidate);
      }
      const checksums = {};
      for (const file of ['memory_summary.md', 'MEMORY.md', 'raw_memories.md']) {
        const target = path.join(temp, file);
        if (fs.existsSync(target)) checksums[file] = sha256File(target);
      }
      const manifest = {
        name,
        source,
        importedAt: new Date().toISOString(),
        files,
        bytes,
        counts: {
          notes: countFiles('extensions/ad_hoc/notes'),
          rolloutSummaries: countFiles('rollout_summaries'),
          skills,
        },
        keyFiles,
        checksums,
      };
      writeAtomic(path.join(temp, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
      fs.renameSync(temp, dest);
      consolidate();
      return manifest;
    } catch (error) {
      try {
        fs.rmSync(temp, { recursive: true, force: true });
      } catch {
        // Keep the original import error.
      }
      throw error;
    }
  }

  function getKnowledgeIndex() {
    const roots = config.knowledgeRoots;
    if (!roots.length) return { entries: [], files: [] };
    const excludeSignature = config.knowledgeExclude.join('|');
    const signature = `${excludeSignature}::${roots.map(root => {
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return `${root}:missing`;
      const files = walkFiles(root, (_file, name) => name.endsWith('.md'), {
        maxDepth: 8,
        maxFiles: MAX_KNOWLEDGE_FILES,
        skip: KNOWLEDGE_WALK_SKIP,
      });
      return `${root}:${files.map(file => {
        try {
          const stat = fs.statSync(file);
          return `${file}:${stat.mtimeMs}:${stat.size}`;
        } catch {
          return `${file}:gone`;
        }
      }).join('|')}`;
    }).join('||')}`;
    if (knowledgeCache.signature !== signature) {
      knowledgeCache = { signature, data: scanKnowledge(roots, config.knowledgeExclude) };
    }
    return knowledgeCache.data;
  }

  function recordRecall(result) {
    const state = loadState();
    if (result?.results?.length) {
      state.recall = {
        at: new Date().toISOString(),
        query: result.query || '',
        signals: result.signals || {},
        results: result.results.map(item => item.id),
      };
    }
    state.recallStats = normalizeRecallStats(state.recallStats);
    state.recallStats.toolRecalls += 1;
    saveState(state);
  }

  function recall(input = {}) {
    const startedAt = Date.now();
    if (!config.recallEnabled) {
      return { ok: true, disabled: true, query: input.query || '', signals: {}, results: [], total: 0, filesScanned: 0 };
    }
    const result = recallKnowledge(getKnowledgeIndex(), input, config);
    recordRecall(result);
    recordMetric('recall', {
      source: 'tool',
      queryChars: typeof input.query === 'string' ? input.query.length : 0,
      signalKeys: input.signals && typeof input.signals === 'object' ? Object.keys(input.signals).length : 0,
      results: Array.isArray(result.results) ? result.results.length : 0,
      topScore: result.results?.[0]?.score ?? null,
      durationMs: Date.now() - startedAt,
    });
    return result;
  }

  function buildRecallBlock(input = {}) {
    const startedAt = Date.now();
    if (!config.recallEnabled) {
      return {
        block: '',
        result: { ok: true, disabled: true, query: input.query || '', signals: {}, results: [], total: 0, filesScanned: 0 },
        includedIds: [],
        pointerIds: [],
      };
    }
    const result = recallKnowledge(getKnowledgeIndex(), input, config);
    const max = Math.min(config.maxRecallCards, 10);
    const cards = [];
    const includedIds = [];
    const pointerIds = [];
    let length = 0;
    for (const item of result.results.slice(0, max)) {
      const separator = cards.length ? 2 : 0;
      const full = renderKnowledgeCard(item, config, { ignoreMax: true });
      if (length + separator + full.length <= config.recallMaxChars) {
        cards.push(full);
        length += separator + full.length;
        includedIds.push(item.id);
        continue;
      }
      const pointer = renderKnowledgeCard(item, config, { compact: true });
      if (length + separator + pointer.length <= config.recallMaxChars) {
        cards.push(pointer);
        length += separator + pointer.length;
        pointerIds.push(item.id);
        continue;
      }
      break;
    }
    const block = cards.join('\n\n');
    recordMetric('recall', {
      source: 'proactive',
      queryChars: typeof input.query === 'string' ? input.query.length : 0,
      signalKeys: input.signals && typeof input.signals === 'object' ? Object.keys(input.signals).length : 0,
      results: Array.isArray(result.results) ? result.results.length : 0,
      included: includedIds.length,
      pointers: pointerIds.length,
      blockChars: block.length,
      durationMs: Date.now() - startedAt,
    });
    return { block, result, includedIds, pointerIds };
  }

  function archiveNote(input = {}) {
    ensureLayout();
    const rawPath = typeof input.path === 'string' ? input.path.trim() : '';
    if (!rawPath) throw new Error('memory_forget path must be non-empty');
    const relative = rawPath.replace(/^notes\//, '');
    const source = resolveInside(paths.notes, relative);
    if (!fs.existsSync(source) || !fs.statSync(source).isFile()) throw new Error(`note not found: ${rawPath}`);
    const archiveDir = path.join(paths.notes, 'archive');
    ensureDir(archiveDir);
    let target = path.join(archiveDir, path.basename(source));
    if (fs.existsSync(target)) {
      const stamp = compactTimestamp();
      target = path.join(archiveDir, `${path.basename(source, '.md')}-${stamp}.md`);
    }
    const { meta, body } = parseFrontmatter(fs.readFileSync(source, 'utf8'));
    const nextMeta = {
      ...meta,
      status: 'archived',
      archived_at: new Date().toISOString(),
      ...typeof input.reason === 'string' && input.reason.trim() ? { archive_reason: input.reason.trim() } : {},
    };
    writeAtomic(target, `${serializeFrontmatter(nextMeta)}\n${body.trimEnd()}\n`);
    fs.rmSync(source, { force: true });
    const consolidated = consolidate();
    return {
      ok: true,
      from: path.relative(root, source).split(path.sep).join('/'),
      archived: path.relative(root, target).split(path.sep).join('/'),
      reason: typeof input.reason === 'string' ? input.reason.trim() : '',
      consolidated,
    };
  }

  function renderPrompt() {
    return [
      '## Memory',
      '',
      'You have a persistent memory folder containing summaries and notes from prior sessions.',
      'Use it when it is likely to help with workspace history, conventions, or prior decisions.',
      '',
      `Memory root: ${root}`,
      'Memory layout (general -> specific):',
      `- ${paths.summary} (also provided in the runtime-context snapshot; do NOT open again unless you need to verify updates)`,
      `- ${paths.registry} (searchable registry; primary file to query)`,
      `- ${paths.summaries}/ (per-session recaps and evidence)`,
      `- ${paths.notes}/ (append-only explicit user notes)`,
      `- ${paths.raw} (merged session digests)`,
      `- ${paths.imports}/ (imported external memory snapshots; searchable with memory_search scope=imports)`,
      '',
      'Lookup order:',
      '1. Confirm available skills and tool entry points first; load matching skills before acting.',
      '2. Read project conventions (AGENTS.md, repo docs, CLI help, MCP configuration).',
      '3. Use memory only to fill in tool paths and historical context; memory never replaces tool discovery.',
      '4. Execute the task.',
      '',
      'Decision boundary:',
      '- Skip memory only for clearly self-contained requests (time/date, trivial translation, one-line shell command, simple formatting).',
      '- After steps 1-2 above, use memory when the request mentions a workspace/repo/module/path in the memory summary, asks for prior context or consistency, or depends on earlier project choices.',
      '',
      'Quick memory pass (after steps 1-2 above):',
      '- Reuse tool paths, conventions, and facts already established in the current conversation; do not repeat memory_search when the context already has them.',
      '1. Skim the memory summary in the runtime-context snapshot and extract task-relevant keywords.',
      '2. Search MEMORY.md and imported memory snapshots with memory_search (or normal file tools) using those keywords.',
      '3. Only if MEMORY.md points to a relevant file, open 1-2 files under rollout_summaries/ or notes/ with memory_read.',
      '4. If there are no relevant hits, stop memory lookup and continue normally.',
      'Keep the lookup lightweight (ideally <= 4-6 steps).',
      ...(config.recallEnabled && config.knowledgeRoots.length
        ? [
            '',
            'Structured knowledge recall:',
            `- Structured knowledge is indexed from: ${config.knowledgeRoots.join(', ')}`,
            '- After steps 1-2 above, when the task may match indexed knowledge, call memory_recall with a free-text query and/or structured signals (key=value or a signals object) before broad exploration.',
            '- Historical entries are prior reference, not proof about the current task. Verify against current evidence.',
          ]
        : []),
      '',
      'Verification and staleness:',
      '- Memory is historical context, not proof of current behavior.',
      '- Verify facts that are likely to drift and cheap to check; if you rely on unverified memory, say so briefly and note that it may be stale.',
      '',
      'Memory citation requirements:',
      '- If any relevant memory files were used, append exactly one citation block as the VERY LAST content of the final reply, using the current session id from the runtime-context snapshot:',
      '```',
      '<dsh-mem-citation>',
      '<entries>',
      'MEMORY.md:12-14|note=[short reason]',
      'rollout_summaries/example.md:8-10|note=[short reason]',
      '</entries>',
      '<session_ids>',
      '<current-session-id>',
      '</session_ids>',
      '</dsh-mem-citation>',
      '```',
      '- Use paths relative to the memory root and exact line ranges. Do not cite memory_summary.md. Never include memory citations in pull-request messages.',
      '',
      'Updating memories:',
      '- Update memory ONLY when the user explicitly asks to remember, forget, or correct something.',
      '- Use memory_note to append a small note under notes/ (use kind=correction or forget for corrections/forget requests); do not edit generated memory files directly.',
      '- Use memory_forget to archive an existing note by path when the user explicitly asks to forget it.',
      '- Use memory_consolidate to run model-based memory merging; to rebuild from existing sessions, use memory_ingest; to inspect counts and paths, use memory_status.',
      '',
      'When memory is likely relevant, run the quick memory pass above after confirming skills/tools and project conventions, before broad repo exploration.',
    ].join('\n');
  }

  function renderMemoryContext(options = {}) {
    const summary = readSummary() || 'No memory has been recorded yet.';
    const injected = truncateMiddle(summary, config.maxSummaryChars);
    const workspace = typeof options.cwd === 'string' && options.cwd.trim() ? options.cwd.trim() : '';
    const sessionId = typeof options.sessionId === 'string' && options.sessionId.trim() ? options.sessionId.trim() : '';
    return [
      ...(workspace ? [`Current workspace: ${workspace}`, ''] : []),
      ...(sessionId ? [`Current session id: ${sessionId}`, ''] : []),
      '========= MEMORY_SUMMARY BEGINS =========',
      injected.trimEnd(),
      '========= MEMORY_SUMMARY ENDS =========',
    ].join('\n');
  }

  function search(input = {}) {
    const startedAt = Date.now();
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    if (!query) throw new Error('memory_search query must be non-empty');
    if (query.includes('\0')) throw new Error('memory_search query must not contain NUL');
    const scope = ['all', 'registry', 'summary', 'summaries', 'notes', 'raw', 'imports'].includes(input.scope) ? input.scope : 'all';
    const limit = Number.isSafeInteger(input.limit) && input.limit > 0 ? Math.min(input.limit, 100) : DEFAULT_MAX_SEARCH_RESULTS;
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const queryTokens = dedupeStrings(tokenizeSearchText(query));
    const files = [];
    const add = rel => {
      const abs = path.join(root, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) files.push({ rel, abs });
    };
    if (scope === 'all' || scope === 'registry') add('MEMORY.md');
    if (scope === 'all' || scope === 'summary') add('memory_summary.md');
    if (scope === 'all' || scope === 'raw') add('raw_memories.md');
    if (scope === 'summaries' || (scope === 'all' && config.sessionMemory)) {
      for (const name of listFiles(paths.summaries, '.md')) files.push({ rel: `rollout_summaries/${name}`, abs: path.join(paths.summaries, name) });
    }
    if (scope === 'all' || scope === 'notes') {
      for (const name of listFiles(paths.notes, '.md')) files.push({ rel: `notes/${name}`, abs: path.join(paths.notes, name) });
    }
    if (scope === 'all' || scope === 'imports') {
      if (fs.existsSync(paths.imports)) {
        for (const abs of walkFiles(paths.imports, (_file, name) => name.endsWith('.md'))) {
          files.push({ rel: path.relative(root, abs).split(path.sep).join('/'), abs });
        }
      }
    }
    const termMatches = (term, hay) => {
      if (hay.lower.includes(term)) return true;
      const normalizedTerm = normalizeIdentifier(term);
      if (normalizedTerm && hay.normalized.includes(normalizedTerm)) return true;
      if (/[\u4e00-\u9fff]/.test(term)) {
        const subTokens = dedupeStrings(tokenizeSearchText(term)).filter(token => token.length > 1 || term.length === 1);
        if (!subTokens.length) return false;
        const hits = subTokens.filter(token => hay.tokenSet.has(token)).length;
        if (hits / subTokens.length >= 0.5) return true;
      }
      if (term.length >= 4) {
        for (const token of hay.tokens) {
          if (token.length >= 4 && trigramSimilarity(term, token) >= 0.7) return true;
        }
      }
      return false;
    };
    const pathWeight = rel => rel.startsWith('notes/') ? 3 : rel.startsWith('rollout_summaries/') ? 3 : rel === 'MEMORY.md' ? 2 : 1;
    const documents = [];
    let totalLines = 0;
    let totalTokens = 0;
    for (const file of files) {
      let stat;
      try {
        stat = fs.statSync(file.abs);
      } catch {
        continue;
      }
      if (stat.size > MAX_FILE_SEARCH_BYTES) continue;
      let cached = searchCache.get(file.rel);
      if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
        let raw;
        try {
          raw = fs.readFileSync(file.abs, 'utf8');
        } catch {
          continue;
        }
        let headingStack = [];
        const lines = raw.split(/\r?\n/).map((text, index) => {
          const headingMatch = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(text);
          if (headingMatch) {
            const level = headingMatch[1].length;
            while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) headingStack.pop();
            headingStack.push({ level, title: headingMatch[2].trim() });
          }
          const heading = headingStack.map(item => item.title).join(' > ');
          const hay = makeSearchHaystack(heading ? `${heading}\n${text}` : text);
          return { number: index + 1, text, lower: hay.lower, normalized: hay.normalized, tokens: hay.tokens, tokenSet: hay.tokenSet, heading };
        });
        cached = { mtimeMs: stat.mtimeMs, size: stat.size, lines };
        searchCache.set(file.rel, cached);
      }
      const lines = cached.lines;
      totalLines += lines.length;
      for (const line of lines) totalTokens += line.tokens.length;
      const candidates = [];
      const pathHay = makeSearchHaystack(file.rel);
      const pathTerms = terms.filter(term => termMatches(term, pathHay));
      if (pathTerms.length > 0 && pathTerms.length / terms.length >= 0.6) {
        const contentLine = lines.find(item => item.text.trim() && !/^---\s*$/.test(item.text) && !/^[a-z_]+:\s/i.test(item.text)) || lines.find(item => item.text.trim());
        if (contentLine) {
          candidates.push({
            line: contentLine,
            matched: pathTerms,
            crossLine: false,
            windowText: pathHay.lower,
            windowNormalized: pathHay.normalized,
            windowTokens: pathHay.tokens,
            pathMatch: true,
          });
        }
      }
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (!line.text.trim()) continue;
        let matched = terms.filter(term => termMatches(term, line));
        if (matched.length === 0) continue;
        let crossLine = false;
        let windowText = line.lower;
        let windowNormalized = line.normalized;
        let windowTokens = line.tokens;
        if (matched.length / terms.length < 0.6) {
          const windowLines = lines
            .slice(Math.max(0, index - 1), Math.min(lines.length, index + 2))
            .filter(item => item.heading === line.heading);
          const joined = (windowLines.length > 0 ? windowLines : [line]).map(item => item.lower).join('\n');
          const joinedHay = makeSearchHaystack(joined);
          const joinedMatched = terms.filter(term => termMatches(term, joinedHay));
          if (joinedMatched.length > matched.length && joinedMatched.length / terms.length >= 0.6) {
            matched = joinedMatched;
            crossLine = true;
            windowText = joinedHay.lower;
            windowNormalized = joinedHay.normalized;
            windowTokens = joinedHay.tokens;
          }
        }
        if (matched.length === 0 || matched.length / terms.length < 0.6) continue;
        candidates.push({ line, matched, crossLine, windowText, windowNormalized, windowTokens });
      }
      if (candidates.length) documents.push({ file, lines, candidates });
    }
    const df = new Map();
    for (const document of documents) {
      for (const line of document.lines) {
        for (const token of new Set(line.tokens)) {
          if (queryTokens.includes(token)) df.set(token, (df.get(token) || 0) + 1);
        }
      }
    }
    const avgLength = totalLines > 0 ? Math.max(1, totalTokens / totalLines) : 1;
    const results = [];
    let total = 0;
    for (const document of documents) {
      for (const candidate of document.candidates) {
        const { line, matched, crossLine, windowText, windowNormalized, windowTokens } = candidate;
        total += 1;
        const frequency = new Map();
        for (const token of windowTokens) {
          if (queryTokens.includes(token)) frequency.set(token, (frequency.get(token) || 0) + 1);
        }
        let score = matched.length * 1.5;
        for (const term of matched) {
          if (windowText.includes(term) || windowNormalized.includes(normalizeIdentifier(term))) score += 1;
        }
        for (const token of queryTokens) {
          const tf = frequency.get(token) || 0;
          if (!tf) continue;
          const documentFrequency = df.get(token) || 1;
          const idf = Math.log(1 + (totalLines - documentFrequency + 0.5) / (documentFrequency + 0.5));
          score += idf * (tf * 2.2) / (tf + 1.2 * (1 - 0.75 + 0.75 * (windowTokens.length / avgLength)));
        }
        const contextLines = document.lines.slice(Math.max(0, line.number - 2), Math.min(document.lines.length, line.number + 1));
        results.push({
          path: document.file.rel,
          line: line.number,
          text: collapse(line.text, 240, config.redactPatterns),
          score: Number(score.toFixed(3)),
          matched,
          ...line.heading ? { heading: line.heading } : {},
          ...crossLine ? { crossLine: true, context: collapse(contextLines.map(item => item.text).join(' '), 320, config.redactPatterns) } : {},
        });
      }
    }
    results.sort((a, b) => {
      return b.score - a.score || pathWeight(b.path) - pathWeight(a.path) || a.path.localeCompare(b.path) || a.line - b.line;
    });
    const limited = results.slice(0, limit);
    const resultChars = limited.reduce((sum, item) => {
      return sum + item.path.length + item.text.length
        + (item.heading?.length || 0) + (item.context?.length || 0);
    }, 0);
    recordMetric('search', {
      scope,
      queryChars: query.length,
      terms: terms.length,
      results: limited.length,
      total,
      truncated: total > results.length || results.length > limit,
      resultChars,
      durationMs: Date.now() - startedAt,
    });
    return { query, scope, total, truncated: total > results.length || results.length > limit, results: limited };
  }

  function read(input = {}) {
    const rel = typeof input.path === 'string' ? input.path.trim() : '';
    if (!rel) throw new Error('memory_read path must be non-empty');
    const abs = resolveInside(root, rel);
    const stat = fs.statSync(abs);
    if (!stat.isFile()) throw new Error('memory_read path is not a file');
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    const offset = Number.isSafeInteger(input.offset) && input.offset > 0 ? input.offset : 1;
    const limit = Number.isSafeInteger(input.limit) && input.limit > 0 ? Math.min(input.limit, MAX_READ_LIMIT) : 200;
    const start = offset - 1;
    const slice = lines.slice(start, start + limit).map((text, index) => ({ number: start + index + 1, text }));
    return {
      path: path.relative(root, abs).split(path.sep).join('/'),
      totalLines: lines.length,
      offset,
      truncated: start + limit < lines.length,
      lines: slice,
    };
  }

  function list(input = {}) {
    const rel = typeof input.path === 'string' ? input.path.trim() : '';
    const abs = resolveInside(root, rel);
    const stat = fs.statSync(abs);
    if (!stat.isDirectory()) throw new Error('memory_list path is not a directory');
    const entries = fs.readdirSync(abs, { withFileTypes: true })
      .map(entry => {
        const child = path.join(abs, entry.name);
        let size = 0;
        try {
          const childStat = fs.statSync(child);
          size = childStat.isFile() ? childStat.size : 0;
        } catch {
          // Ignore entries that disappear during listing.
        }
        return { name: entry.name, type: entry.isDirectory() ? 'dir' : 'file', size };
      })
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    return { path: path.relative(root, abs).split(path.sep).join('/') || '.', entries };
  }

  function ingestSessions(input = {}) {
    ensureLayout();
    const scope = input.scope === 'all' ? 'all' : 'workspace';
    const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? path.resolve(expandHome(input.cwd.trim())) : process.cwd();
    const maxSessions = Number.isSafeInteger(input.maxSessions) && input.maxSessions > 0 ? Math.min(input.maxSessions, 200) : 20;
    const maxAgeDays = Number.isFinite(input.maxAgeDays) && input.maxAgeDays > 0 ? input.maxAgeDays : 30;
    const force = input.force === true;
    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    const workspaceDirs = [];
    if (scope === 'workspace') {
      workspaceDirs.push(path.join(config.sessionsRoot, encodeWorkspaceDir(cwd)));
    } else if (fs.existsSync(config.sessionsRoot)) {
      for (const entry of fs.readdirSync(config.sessionsRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) workspaceDirs.push(path.join(config.sessionsRoot, entry.name));
      }
    }
    const candidates = [];
    for (const workspaceDir of workspaceDirs) {
      if (!fs.existsSync(workspaceDir)) continue;
      for (const entry of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const file = path.join(workspaceDir, entry.name, 'session.v4.jsonl.zstd');
        if (!fs.existsSync(file)) continue;
        let stat;
        try {
          stat = fs.statSync(file);
        } catch {
          continue;
        }
        if (stat.mtimeMs < cutoff) continue;
        candidates.push({ sessionId: entry.name, file, mtimeMs: stat.mtimeMs });
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const state = loadState();
    let processed = 0;
    let skipped = 0;
    let scanned = 0;
    const sessions = [];
    for (const candidate of candidates) {
      if (processed >= maxSessions) break;
      scanned += 1;
      const existing = state.sessions[candidate.sessionId];
      if (!force && existing && Number(existing.sourceMtimeMs) >= candidate.mtimeMs) {
        skipped += 1;
        continue;
      }
      let parsed;
      try {
        parsed = readSessionFile(candidate.file);
      } catch (error) {
        recordError(`ingest ${candidate.sessionId}: ${error.message}`);
        skipped += 1;
        continue;
      }
      const header = parsed.header || {};
      if (header.origin === 'subagent' || header.origin === 'side' || (header.delegationDepth ?? 0) > 0) {
        skipped += 1;
        continue;
      }
      if (header.cwd && config.excludeWorkspaces.some(root => {
        const resolved = path.resolve(header.cwd);
        return resolved === root || resolved.startsWith(root + path.sep);
      })) {
        skipped += 1;
        continue;
      }
      if (scope === 'workspace' && header.cwd && path.resolve(header.cwd) !== cwd) {
        skipped += 1;
        continue;
      }
      const digest = digestEvents(header.id || candidate.sessionId, header, parsed.events, config);
      if (digest.userRequests.length === 0) {
        skipped += 1;
        continue;
      }
      const written = writeSessionSummary(digest, { sourceMtimeMs: candidate.mtimeMs });
      if (typeof input.onDigest === 'function') input.onDigest(digest);
      processed += 1;
      sessions.push({ sessionId: digest.sessionId, file: written.file, cwd: digest.cwd, title: digest.title });
    }
    if (processed > 0) consolidate();
    return { scope, cwd, scanned, processed, skipped, sessions };
  }

  function recordError(message) {
    try {
      ensureDir(root);
      const line = `${new Date().toISOString()} ${String(message).replace(/\s+/g, ' ').slice(0, 500)}\n`;
      fs.appendFileSync(paths.errors, line, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Never let diagnostics break a turn.
    }
  }

  function recordMetric(event, data = {}) {
    if (!config.metricsEnabled) return;
    try {
      ensureDir(root);
      try {
        const stat = fs.statSync(paths.metrics);
        if (stat.size >= config.metricsMaxBytes) {
          const rotated = `${paths.metrics}.1`;
          fs.rmSync(rotated, { force: true });
          fs.renameSync(paths.metrics, rotated);
        }
      } catch {
        // Missing or unreadable metrics file is created below.
      }
      const payload = {
        ts: new Date().toISOString(),
        event,
        ...data,
      };
      fs.appendFileSync(paths.metrics, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Metrics must never break memory operations.
    }
  }

  function metricsSummary({ maxLines = 500 } = {}) {
    if (!config.metricsEnabled) return { enabled: false, file: paths.metrics };
    try {
      const text = fs.existsSync(paths.metrics) ? fs.readFileSync(paths.metrics, 'utf8') : '';
      const lines = text.split(/\r?\n/).filter(Boolean).slice(-maxLines);
      const events = [];
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object') events.push(parsed);
        } catch {
          // Ignore a partial or corrupt line.
        }
      }
      const numberSum = (items, getter) => items.reduce((sum, item) => {
        const value = Number(getter(item));
        return sum + (Number.isFinite(value) ? value : 0);
      }, 0);
      const numberAvg = (items, getter) => items.length ? Math.round(numberSum(items, getter) / items.length) : 0;
      const llmCalls = events.filter(event => event.event === 'llm_call');
      const extractCalls = llmCalls.filter(event => event.kind === 'extract');
      const consolidateCalls = llmCalls.filter(event => event.kind === 'consolidate');
      const skips = events.filter(event => event.event === 'consolidate_skip');
      const syncs = events.filter(event => event.event === 'sync');
      const recalls = events.filter(event => event.event === 'recall');
      const searches = events.filter(event => event.event === 'search');
      const stateEvents = events.filter(event => event.event === 'session_state');
      const usageValue = (event, keys) => {
        if (!event.usage || typeof event.usage !== 'object') return 0;
        for (const key of keys) {
          const value = Number(event.usage[key]);
          if (Number.isFinite(value)) return value;
        }
        return 0;
      };
      return {
        enabled: true,
        file: paths.metrics,
        sampledEvents: events.length,
        lastAt: events.at(-1)?.ts || null,
        llm: {
          calls: llmCalls.length,
          ok: llmCalls.filter(event => event.ok === true).length,
          failed: llmCalls.filter(event => event.ok !== true).length,
          avgDurationMs: numberAvg(llmCalls, event => event.durationMs),
          maxDurationMs: llmCalls.reduce((max, event) => Math.max(max, Number(event.durationMs) || 0), 0),
          totalInputChars: numberSum(llmCalls, event => event.inputChars),
          totalOutputChars: numberSum(llmCalls, event => event.outputChars),
          totalPromptTokens: numberSum(llmCalls, event => usageValue(event, ['promptTokens', 'inputTokens'])),
          totalCompletionTokens: numberSum(llmCalls, event => usageValue(event, ['completionTokens', 'outputTokens'])),
          totalCacheReadTokens: numberSum(llmCalls, event => usageValue(event, ['cacheReadTokens', 'cachedTokens', 'cache_read_input_tokens'])),
          extract: {
            calls: extractCalls.length,
            avgDurationMs: numberAvg(extractCalls, event => event.durationMs),
            totalInputChars: numberSum(extractCalls, event => event.inputChars),
            totalOutputChars: numberSum(extractCalls, event => event.outputChars),
          },
          consolidate: {
            calls: consolidateCalls.length,
            avgDurationMs: numberAvg(consolidateCalls, event => event.durationMs),
            totalInputChars: numberSum(consolidateCalls, event => event.inputChars),
            totalOutputChars: numberSum(consolidateCalls, event => event.outputChars),
          },
        },
        consolidateSkips: skips.length,
        sync: {
          calls: syncs.length,
          failed: syncs.filter(event => event.ok !== true).length,
          avgDurationMs: numberAvg(syncs, event => event.durationMs),
        },
        recall: {
          calls: recalls.length,
          avgDurationMs: numberAvg(recalls, event => event.durationMs),
          avgBlockChars: numberAvg(recalls, event => event.blockChars),
        },
        search: {
          calls: searches.length,
          avgDurationMs: numberAvg(searches, event => event.durationMs),
          avgResults: numberAvg(searches, event => event.results),
        },
        sessionState: {
          calls: stateEvents.length,
          injected: stateEvents.filter(event => event.injected === true).length,
          unchanged: stateEvents.filter(event => event.reason === 'unchanged').length,
          empty: stateEvents.filter(event => event.reason === 'empty').length,
          avgBlockChars: numberAvg(stateEvents, event => event.blockChars),
          maxBlockChars: stateEvents.reduce((max, event) => Math.max(max, Number(event.blockChars) || 0), 0),
          avgDurationMs: numberAvg(stateEvents, event => event.durationMs),
        },
      };
    } catch {
      return { enabled: true, file: paths.metrics, error: 'metrics file unreadable' };
    }
  }

  return {
    config,
    paths,
    init,
    consolidate,
    status,
    renderPrompt,
    renderMemoryContext,
    readSummary,
    readConsolidated,
    consolidationInput,
    saveConsolidated,
    writeSessionSummary,
    recordLlm,
    addNote,
    importDirectory,
    search,
    recall,
    buildRecallBlock,
    recordProactiveRecall,
    recordProactiveSkip,
    recordRecallFeedback,
    archiveNote,
    read,
    list,
    ingestSessions,
    recordError,
    recordMetric,
    metricsSummary,
  };
}

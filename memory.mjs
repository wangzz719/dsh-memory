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

const NOTE_KINDS = new Set(['preference', 'decision', 'instruction', 'fact', 'note']);
const PREFERENCE_KINDS = new Set(['preference', 'decision', 'instruction']);
const MAX_FILE_SEARCH_BYTES = 5 * 1024 * 1024;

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

function redactSecrets(text) {
  return String(text ?? '')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[redacted-jwt]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, 'Bearer [redacted]')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1$2[redacted]');
}

function collapse(text, maxChars) {
  const value = redactSecrets(text).replace(/\s+/g, ' ').trim();
  if (maxChars === undefined || value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function sanitizeText(text, maxChars) {
  return collapse(text, maxChars);
}

function truncateKeepingLines(text, maxChars) {
  const value = redactSecrets(text).trim();
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

function truncateMiddle(text, maxChars) {
  if (text.length <= maxChars) return text;
  const markerBase = '\n… chars truncated; search MEMORY.md for full details …\n';
  const available = Math.max(0, maxChars - markerBase.length);
  const head = Math.floor(available * 0.65);
  const tail = available - head;
  const omitted = Math.max(0, text.length - head - tail);
  const marker = `\n…${omitted} chars truncated; search MEMORY.md for full details…\n`;
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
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
      if (typeof data.title === 'string' && data.title.trim()) title = collapse(data.title, 200);
    } else if (type === 'user/message') {
      const kind = data.source?.kind;
      if (kind && kind !== 'user') continue;
      const text = extractText(data.content);
      if (!text.trim()) continue;
      const clean = collapse(text, config.maxUserRequestChars);
      if (!clean) continue;
      userRequests.push(clean);
      const turn = currentTurn;
      if (!turnUsers.has(turn)) turnUsers.set(turn, []);
      turnUsers.get(turn).push(clean);
    } else if (type === 'assistant/message') {
      const turn = Number.isFinite(data.turn) ? data.turn : currentTurn;
      const text = extractText(data.message?.content);
      if (!text.trim()) continue;
      const clean = collapse(text, config.maxAssistantChars);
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
      user: truncateKeepingLines(user, 800),
      assistant: truncateKeepingLines(assistant, 1000),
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

function renderSessionSummary(digest, llm = null) {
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
  const lines = [serializeFrontmatter(meta), `# ${collapse(digest.title, 200)}`, ''];
  if (llm !== null) {
    lines.push('## Task', '', collapse(llm.task || digest.title, 500), '');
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
      else for (const item of items) lines.push(`- ${collapse(item, 1000)}`);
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

function normalizeStringArray(value, maxItems = 200, maxChars = 1000) {
  if (!Array.isArray(value)) return [];
  return value
    .map(item => collapse(typeof item === 'string' ? item : JSON.stringify(item), maxChars))
    .filter(Boolean)
    .slice(0, maxItems);
}

export function normalizeConsolidated(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const workspaceNotes = [];
  const rawNotes = value.workspace_notes ?? value.workspaceNotes;
  if (Array.isArray(rawNotes)) {
    for (const entry of rawNotes) {
      if (typeof entry === 'string') {
        const text = collapse(entry, 1000);
        if (text) workspaceNotes.push({ cwd: 'global', items: [text] });
      } else if (entry && typeof entry === 'object') {
        const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd.trim() : 'global';
        const items = normalizeStringArray(entry.items ?? entry.notes ?? [], 100, 1000);
        if (items.length) workspaceNotes.push({ cwd, items });
      }
    }
  } else if (rawNotes && typeof rawNotes === 'object') {
    for (const [cwd, items] of Object.entries(rawNotes)) {
      const normalized = normalizeStringArray(Array.isArray(items) ? items : [items], 100, 1000);
      if (normalized.length) workspaceNotes.push({ cwd: cwd || 'global', items: normalized });
    }
  }
  return {
    profile: collapse(typeof value.profile === 'string' ? value.profile : '', 4000),
    preferences: normalizeStringArray(value.preferences, 200, 1000),
    workspaceNotes,
    reusableKnowledge: normalizeStringArray(value.reusable_knowledge ?? value.reusableKnowledge, 300, 1000),
    failures: normalizeStringArray(value.failures, 200, 1000),
    sessionInsights: normalizeStringArray(value.session_insights ?? value.sessionInsights, 200, 1000),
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
  };
  let summaryCache = { mtimeMs: -1, size: -1, text: '' };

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
        };
      }
    } catch {
      // Missing or corrupt state is rebuilt below.
    }
    return { version: 1, sessions: {}, lastConsolidatedAt: null, llm: null };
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
      notes.push({
        name,
        file: `notes/${name}`,
        meta,
        date: meta.date || new Date(stat.mtimeMs).toISOString(),
        mtimeMs: stat.mtimeMs,
        cwd: meta.cwd || '',
        sessionId: meta.session_id || '',
        kind,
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
    if (consolidated) {
      lines.push('## User Profile', '', consolidated.profile || '(none)', '');
      lines.push('## User Preferences', '');
      if (consolidated.preferences.length === 0) lines.push('(none)');
      else for (const item of consolidated.preferences) lines.push(`- ${collapse(item, 800)}`);
      lines.push('', '## Workspace Notes', '');
      if (consolidated.workspaceNotes.length === 0) lines.push('(none)');
      else {
        for (const group of consolidated.workspaceNotes) {
          lines.push(`### ${group.cwd}`, '');
          for (const item of group.items) lines.push(`- ${collapse(item, 800)}`);
          lines.push('');
        }
      }
      lines.push('## Reusable Knowledge', '');
      if (consolidated.reusableKnowledge.length === 0) lines.push('(none)');
      else for (const item of consolidated.reusableKnowledge) lines.push(`- ${collapse(item, 800)}`);
      lines.push('', '## Failures and How to Do Differently', '');
      if (consolidated.failures.length === 0) lines.push('(none)');
      else for (const item of consolidated.failures) lines.push(`- ${collapse(item, 800)}`);
      if (consolidated.sessionInsights.length) {
        lines.push('', '## Session Insights', '');
        for (const item of consolidated.sessionInsights) lines.push(`- ${collapse(item, 800)}`);
      }
      const haystack = JSON.stringify(consolidated).toLowerCase();
      const unrepresented = notes.filter(note => {
        const needle = collapse(note.content, 120).toLowerCase().slice(0, 40);
        return needle.length > 0 && !haystack.includes(needle);
      }).slice(0, config.maxSummaryNotes);
      if (unrepresented.length) {
        lines.push('', '## Explicit Notes', '');
        for (const note of unrepresented) {
          const cwd = note.cwd ? `; cwd: ${note.cwd}` : '';
          lines.push(`- [${dateOnly(note.date)}] [${note.kind}] ${collapse(note.content, 600)} (note: ${note.file}${cwd})`);
        }
      }
    } else {
      const preferences = notes.filter(note => PREFERENCE_KINDS.has(note.kind)).slice(0, config.maxSummaryNotes);
      const workspaceNotes = notes.filter(note => !PREFERENCE_KINDS.has(note.kind)).slice(0, config.maxSummaryNotes);
      lines.push('## User Profile', '');
      if (preferences.length === 0) lines.push('- (no explicit preferences recorded yet)', '');
      else {
        for (const note of preferences) {
          const cwd = note.cwd ? `; cwd: ${note.cwd}` : '';
          lines.push(`- [${dateOnly(note.date)}] [${note.kind}] ${collapse(note.content, 600)} (note: ${note.file}${cwd})`);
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
            lines.push(`- [${dateOnly(note.date)}] [${note.kind}] ${collapse(note.content, 600)} (note: ${note.file})`);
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
            const request = summary.task ? collapse(summary.task, 180) : summary.userRequests[0] ? collapse(summary.userRequests[0], 180) : 'no user request';
            const outcome = summary.outcome ? `; outcome: ${summary.outcome}` : '';
            lines.push(`- [${dateOnly(summary.date)}] ${collapse(summary.title, 160)} — ${request} (${summary.turns} turns${outcome}; summary: ${summary.file})`);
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
    const lines = [
      '# DSH Memory Registry',
      '',
      `Generated by dsh-memory at ${new Date().toISOString()}. This is the searchable registry; memory_summary.md is the injected summary.`,
      'Do not edit generated files directly. Add explicit notes with memory_note, or edit notes/ and run consolidation.',
      '',
    ];
    if (consolidated) {
      lines.push('## Consolidated Knowledge', '');
      if (consolidated.profile) lines.push('### User profile', '', consolidated.profile, '');
      if (consolidated.preferences.length) {
        lines.push('### User preferences', '');
        for (const item of consolidated.preferences) lines.push(`- ${collapse(item, 1000)}`);
        lines.push('');
      }
      if (consolidated.workspaceNotes.length) {
        lines.push('### Workspace notes', '');
        for (const group of consolidated.workspaceNotes) {
          lines.push(`#### ${group.cwd}`, '');
          for (const item of group.items) lines.push(`- ${collapse(item, 1000)}`);
          lines.push('');
        }
      }
      if (consolidated.reusableKnowledge.length) {
        lines.push('### Reusable knowledge', '');
        for (const item of consolidated.reusableKnowledge) lines.push(`- ${collapse(item, 1000)}`);
        lines.push('');
      }
      if (consolidated.failures.length) {
        lines.push('### Failures and how to do differently', '');
        for (const item of consolidated.failures) lines.push(`- ${collapse(item, 1000)}`);
        lines.push('');
      }
      if (consolidated.sessionInsights.length) {
        lines.push('### Session insights', '');
        for (const item of consolidated.sessionInsights) lines.push(`- ${collapse(item, 1000)}`);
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
        lines.push('', truncateKeepingLines(note.content, 4000), '');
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
            lines.push(`#### ${collapse(summary.title, 200)}`, '');
            lines.push(`- session_id: ${summary.sessionId}`);
            lines.push(`- updated_at: ${isoDate(summary.date)}`);
            lines.push(`- summary: ${summary.file}`);
            if (summary.task) lines.push(`- task: ${collapse(summary.task, 400)}`);
            if (summary.outcome) lines.push(`- outcome: ${summary.outcome}`);
            if (summary.llmExtracted) lines.push('- extracted_by: model');
            if (summary.userRequests.length) {
              lines.push(`- user requests: ${summary.userRequests.slice(0, 5).map(item => collapse(item, 220)).join(' | ')}`);
            }
            if (summary.assistantOutcomes.length) {
              lines.push(`- assistant outcomes: ${summary.assistantOutcomes.slice(-3).map(item => collapse(item, 260)).join(' | ')}`);
            }
            if (summary.preferenceSignals.length) {
              lines.push(`- preference signals: ${summary.preferenceSignals.slice(0, 8).map(item => collapse(item, 260)).join(' | ')}`);
            }
            if (summary.reusableKnowledge.length) {
              lines.push(`- reusable knowledge: ${summary.reusableKnowledge.slice(0, 8).map(item => collapse(item, 300)).join(' | ')}`);
            }
            if (summary.failures.length) {
              lines.push(`- failures: ${summary.failures.slice(0, 8).map(item => collapse(item, 300)).join(' | ')}`);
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
      return normalizeConsolidated(parsed);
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
    const normalized = normalizeConsolidated(value);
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
      llmExtract: config.llmExtract,
      llmConsolidate: config.llmConsolidate,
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
      lastConsolidatedAt: state.lastConsolidatedAt,
      files: {
        summary: paths.summary,
        registry: paths.registry,
        raw: paths.raw,
        consolidated: paths.consolidated,
        notes: paths.notes,
        summaries: paths.summaries,
        imports: paths.imports,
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
    writeAtomic(path.join(paths.summaries, name), renderSessionSummary(digest, llm));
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

  function renderPrompt(cwd) {
    const summary = readSummary() || 'No memory has been recorded yet.';
    const injected = truncateMiddle(summary, config.maxSummaryChars);
    const workspace = cwd || process.cwd();
    return [
      '## Memory',
      '',
      'You have a persistent memory folder containing summaries and notes from prior sessions.',
      'Use it when it is likely to help with workspace history, conventions, or prior decisions.',
      '',
      `Memory root: ${root}`,
      'Memory layout (general -> specific):',
      `- ${paths.summary} (already provided below; do NOT open again)`,
      `- ${paths.registry} (searchable registry; primary file to query)`,
      `- ${paths.summaries}/ (per-session recaps and evidence)`,
      `- ${paths.notes}/ (append-only explicit user notes)`,
      `- ${paths.raw} (merged session digests)`,
      `- ${paths.imports}/ (imported external memory snapshots; searchable with memory_search scope=imports)`,
      '',
      'Decision boundary:',
      '- Skip memory only for clearly self-contained requests (time/date, trivial translation, one-line shell command, simple formatting).',
      '- Use memory by default when the request mentions a workspace/repo/module/path in MEMORY_SUMMARY, asks for prior context or consistency, or depends on earlier project choices.',
      '',
      'Quick memory pass:',
      '1. Skim MEMORY_SUMMARY below and extract task-relevant keywords.',
      '2. Search MEMORY.md and imported memory snapshots with memory_search (or normal file tools) using those keywords.',
      '3. Only if MEMORY.md points to a relevant file, open 1-2 files under rollout_summaries/ or notes/ with memory_read.',
      '4. If there are no relevant hits, stop memory lookup and continue normally.',
      'Keep the lookup lightweight (ideally <= 4-6 steps).',
      '',
      'Verification and staleness:',
      '- Memory is historical context, not proof of current behavior.',
      '- Verify facts that are likely to drift and cheap to check; if you rely on unverified memory, say so briefly and note that it may be stale.',
      '',
      'Memory citation requirements:',
      '- If any relevant memory files were used, append exactly one citation block as the VERY LAST content of the final reply:',
      '```',
      '<dsh-mem-citation>',
      '<entries>',
      'MEMORY.md:12-14|note=[short reason]',
      'rollout_summaries/example.md:8-10|note=[short reason]',
      '</entries>',
      '<session_ids>',
      '019c6e27-e55b-73d1-87d8-4e01f1f75043',
      '</session_ids>',
      '</dsh-mem-citation>',
      '```',
      '- Use paths relative to the memory root and exact line ranges. Do not cite memory_summary.md. Never include memory citations in pull-request messages.',
      '',
      'Updating memories:',
      '- Update memory ONLY when the user explicitly asks to remember, forget, or correct something.',
      '- Use memory_note to append a small note under notes/; do not edit generated memory files directly.',
      '- Use memory_consolidate to run model-based memory merging; to rebuild from existing sessions, use memory_ingest; to inspect counts and paths, use memory_status.',
      '',
      `Current workspace: ${workspace}`,
      '',
      '========= MEMORY_SUMMARY BEGINS =========',
      injected.trimEnd(),
      '========= MEMORY_SUMMARY ENDS =========',
      '',
      'When memory is likely relevant, start with the quick memory pass above before deep repo exploration.',
    ].join('\n');
  }

  function search(input = {}) {
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    if (!query) throw new Error('memory_search query must be non-empty');
    if (query.includes('\0')) throw new Error('memory_search query must not contain NUL');
    const scope = ['all', 'registry', 'summary', 'summaries', 'notes', 'raw', 'imports'].includes(input.scope) ? input.scope : 'all';
    const limit = Number.isSafeInteger(input.limit) && input.limit > 0 ? Math.min(input.limit, 100) : DEFAULT_MAX_SEARCH_RESULTS;
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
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
    const results = [];
    let total = 0;
    for (const file of files) {
      let stat;
      try {
        stat = fs.statSync(file.abs);
      } catch {
        continue;
      }
      if (stat.size > MAX_FILE_SEARCH_BYTES) continue;
      let lines;
      try {
        lines = fs.readFileSync(file.abs, 'utf8').split(/\r?\n/);
      } catch {
        continue;
      }
      let fileMatches = 0;
      for (let index = 0; index < lines.length; index += 1) {
        const lower = lines[index].toLowerCase();
        if (!terms.every(term => lower.includes(term))) continue;
        fileMatches += 1;
        total += 1;
        if (fileMatches <= 8) {
          results.push({
            path: file.rel,
            line: index + 1,
            text: collapse(lines[index], 240),
          });
        }
      }
    }
    results.sort((a, b) => {
      const score = r => (r.path === 'MEMORY.md' ? 3 : r.path.startsWith('rollout_summaries/') ? 2 : r.path.startsWith('notes/') ? 2 : 1);
      return score(b) - score(a) || a.path.localeCompare(b.path) || a.line - b.line;
    });
    return { query, scope, total, truncated: total > results.length || results.length > limit, results: results.slice(0, limit) };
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

  return {
    config,
    paths,
    init,
    consolidate,
    status,
    renderPrompt,
    readSummary,
    readConsolidated,
    consolidationInput,
    saveConsolidated,
    writeSessionSummary,
    recordLlm,
    addNote,
    importDirectory,
    search,
    read,
    list,
    ingestSessions,
    recordError,
  };
}

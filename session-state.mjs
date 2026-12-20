/**
 * Deterministic session-state journal and renderer.
 *
 * Pure functions over DSH session events: no I/O, no clock, no LLM, no
 * randomness. The same events and options always produce the same journal and
 * the same rendered block.
 */
import { sanitizeText } from './memory.mjs';

export const DEFAULT_STATE_BUDGET_BYTES = 2048;
export const DEFAULT_POINTER_THRESHOLD_BYTES = 640;
export const DEFAULT_DECAY_HALF_LIFE = 4;
export const DEFAULT_MAX_CANDIDATES = 340;
export const DEFAULT_SECTION_WEIGHTS = Object.freeze({
  openErrors: 900,
  decision: 600,
  prompt: 500,
  edit: 400,
  index: 200,
});

const SECTION_ORDER = Object.freeze([
  'last_request',
  'open_errors',
  'changed_files',
  'decisions',
  'earlier_requests',
  'indexed_sources',
]);

// 1000 * (0.25 + 0.75 * 2^(-age/4)), rounded to integers.
const DECAY_TABLE = Object.freeze([
  1000, 840, 710, 600, 500, 420, 360, 300, 250, 210, 180, 150, 130, 110, 95, 80, 70,
]);
// 1000 * 0.7^k: decaying gain per section keeps sections mixed.
const SECTION_GAIN = Object.freeze([
  1000, 700, 490, 343, 240, 168, 118, 83, 58, 41, 29, 20,
]);
const EDIT_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor']);
const SHELL_TOOLS = new Set(['bash', 'pwsh']);
const encoder = new TextEncoder();

export function utf8Bytes(text) {
  return encoder.encode(String(text ?? '')).length;
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => stableJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort(compareText);
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

/**
 * Fold whitespace outside quotes to one space and trim the result.
 * Quoted content is kept verbatim so two different commands never collide.
 */
export function canonicalCommand(text) {
  const source = String(text ?? '');
  let quote = '';
  let escaped = false;
  let pendingSpace = false;
  let output = '';
  for (const char of source) {
    if (escaped) {
      output += char;
      escaped = false;
      continue;
    }
    if (quote === '"' && char === '\\') {
      output += char;
      escaped = true;
      continue;
    }
    if (quote !== '') {
      output += char;
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      if (pendingSpace && output !== '') output += ' ';
      pendingSpace = false;
      quote = char;
      output += char;
      continue;
    }
    if (/\s/.test(char)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace && output !== '') output += ' ';
    pendingSpace = false;
    output += char;
  }
  return output.trim();
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

function parseArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function patchPaths(input) {
  const paths = [];
  for (const line of String(input ?? '').split(/\r?\n/)) {
    const match = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line)
      || /^\*\*\* Move to:\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    const candidate = match[1].trim();
    if (candidate && !paths.includes(candidate)) paths.push(candidate);
  }
  return paths;
}

function resultFailure(data) {
  if (data?.message?.isError === true) return true;
  return data?.error !== undefined && data?.error !== null;
}

function resultError(data, patterns) {
  const reason = typeof data?.error?.reason === 'string' ? data.error.reason : '';
  const code = typeof data?.error?.code === 'string' ? data.error.code : '';
  const text = contentText(data?.message?.content);
  const raw = [reason || code, text].filter(Boolean).join(': ');
  return sanitizeText(raw, undefined, patterns);
}

function rowBase(fields) {
  return {
    sessionId: fields.sessionId || '',
    seq: fields.seq,
    order: fields.order,
    turn: Number.isFinite(fields.turn) ? fields.turn : 0,
    kind: fields.kind,
    key: fields.key,
    tool: fields.tool || '',
    path: fields.path || '',
    ok: fields.ok !== false,
    body: fields.body || '',
    error: fields.error || '',
  };
}

function pushRow(rows, fields) {
  rows.push(rowBase({ ...fields, order: rows.length }));
}

/**
 * Project DSH session events into structured journal rows.
 *
 * Event types used: `turn/start`, `turn/end`, `user/message`, `tool/call`,
 * `tool/result`. Injected user messages (source.kind !== 'user') are ignored.
 */
export function buildSessionJournal(events = [], options = {}) {
  const patterns = Array.isArray(options.redactPatterns) ? options.redactPatterns : [];
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId : '';
  const rows = [];
  const calls = new Map();
  let currentTurn = 0;
  const list = Array.isArray(events) ? events : [];
  for (let index = 0; index < list.length; index += 1) {
    const event = list[index];
    if (!event || typeof event !== 'object') continue;
    if (sessionId && typeof event.sessionId === 'string' && event.sessionId !== sessionId) continue;
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    const seq = Number.isFinite(event.seq) ? event.seq : index + 1;
    const type = event.type;
    if (type === 'turn/start' || type === 'turn/end') {
      if (Number.isFinite(data.turn)) currentTurn = data.turn;
      continue;
    }
    if (type === 'user/message') {
      const sourceKind = data.source?.kind;
      if (sourceKind && sourceKind !== 'user') continue;
      const text = sanitizeText(contentText(data.content), undefined, patterns);
      if (!text) continue;
      pushRow(rows, {
        sessionId,
        seq,
        turn: Number.isFinite(data.turn) ? data.turn : currentTurn,
        kind: 'prompt',
        key: `prompt:${text}`,
        ok: true,
        body: text,
      });
      continue;
    }
    if (type === 'tool/call') {
      const callId = typeof data.callId === 'string' ? data.callId : '';
      const name = typeof data.name === 'string' ? data.name.trim() : '';
      if (!callId || !name) continue;
      calls.set(callId, {
        turn: Number.isFinite(data.turn) ? data.turn : currentTurn,
        name,
        args: parseArguments(data.arguments),
        rawArgs: typeof data.arguments === 'string' ? data.arguments : '',
      });
      continue;
    }
    if (type !== 'tool/result') continue;
    const callId = typeof data.message?.toolCallId === 'string'
      ? data.message.toolCallId
      : typeof data.callId === 'string' ? data.callId : '';
    const call = calls.get(callId);
    if (!call) continue;
    calls.delete(callId);
    const turn = Number.isFinite(data.turn) ? data.turn : call.turn;
    const failed = resultFailure(data);
    const ok = !failed;
    const error = failed ? resultError(data, patterns) : '';
    const resultText = contentText(data.message?.content);
    const tool = call.name;
    if (SHELL_TOOLS.has(tool)) {
      const command = typeof call.args.command === 'string' ? call.args.command : call.rawArgs;
      const canonical = canonicalCommand(command);
      if (!canonical) continue;
      const workdir = typeof call.args.workdir === 'string' ? call.args.workdir : '';
      pushRow(rows, {
        sessionId,
        seq,
        turn,
        kind: 'cmd',
        key: `cmd:${tool}:${workdir}:${canonical}`,
        tool,
        ok,
        body: canonical,
        error,
      });
      continue;
    }
    if (EDIT_TOOLS.has(tool)) {
      let paths = [];
      if (tool === 'apply_patch') {
        paths = patchPaths(call.args.input || call.args.patch || call.rawArgs);
      } else if (tool === 'str_replace_editor') {
        const pathValue = call.args.path || call.args.file_path;
        if (typeof pathValue === 'string' && pathValue.trim()) paths = [pathValue.trim()];
      } else {
        const pathValue = call.args.file_path || call.args.path;
        if (typeof pathValue === 'string' && pathValue.trim()) paths = [pathValue.trim()];
      }
      if (paths.length === 0) {
        pushRow(rows, {
          sessionId,
          seq,
          turn,
          kind: 'toolerr',
          key: `tool:${tool}:${stableJson(call.args)}`,
          tool,
          ok,
          body: tool,
          error,
        });
        continue;
      }
      for (const filePath of paths) {
        pushRow(rows, {
          sessionId,
          seq,
          turn,
          kind: 'edit',
          key: `edit:${filePath}`,
          tool,
          path: filePath,
          ok,
          body: filePath,
          error,
        });
      }
      continue;
    }
    if (tool === 'ask_user_question') {
      if (!ok) {
        pushRow(rows, {
          sessionId,
          seq,
          turn,
          kind: 'toolerr',
          key: `tool:${tool}:${stableJson(call.args)}`,
          tool,
          ok: false,
          body: tool,
          error,
        });
        continue;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(resultText);
      } catch {
        parsed = null;
      }
      const answers = Array.isArray(parsed?.answers) ? parsed.answers : [];
      const questions = new Map();
      for (const question of Array.isArray(call.args.questions) ? call.args.questions : []) {
        if (question && typeof question.id === 'string') {
          questions.set(question.id, typeof question.question === 'string' ? question.question : question.id);
        }
      }
      for (const answer of answers) {
        if (!answer || typeof answer.id !== 'string') continue;
        const selected = Array.isArray(answer.selected) ? answer.selected.filter(item => typeof item === 'string' && item.trim()) : [];
        const custom = typeof answer.custom === 'string' && answer.custom.trim() ? answer.custom.trim() : '';
        if (selected.length === 0 && !custom) continue;
        const question = questions.get(answer.id) || answer.id;
        const answerText = selected.length ? selected.join(' | ') : custom;
        const body = sanitizeText(`Q: ${question} → A: ${answerText}`, undefined, patterns);
        pushRow(rows, {
          sessionId,
          seq,
          turn,
          kind: 'decision',
          key: `decision:${answer.id}`,
          tool,
          ok: true,
          body,
        });
      }
      continue;
    }
    if (tool === 'memory_note' && ok) {
      const title = typeof call.args.title === 'string' ? call.args.title.trim() : '';
      const text = typeof call.args.text === 'string' ? call.args.text : '';
      if (call.args.kind === 'decision') {
        const body = sanitizeText(`A: ${title ? `${title}: ` : ''}${text}`, undefined, patterns);
        if (body) {
          pushRow(rows, {
            sessionId,
            seq,
            turn,
            kind: 'decision',
            key: `decision:note:${title || body.slice(0, 80)}`,
            tool,
            ok: true,
            body,
          });
        }
      } else {
        const body = sanitizeText(title ? `note: ${title}` : `note: ${text.slice(0, 80)}`, undefined, patterns);
        if (body) {
          pushRow(rows, {
            sessionId,
            seq,
            turn,
            kind: 'index',
            key: `index:note:${title || body.slice(0, 80)}`,
            tool,
            ok: true,
            body,
          });
        }
      }
      continue;
    }
    if ((tool === 'memory_ingest' || tool === 'memory_consolidate') && ok) {
      pushRow(rows, {
        sessionId,
        seq,
        turn,
        kind: 'index',
        key: `index:${tool}`,
        tool,
        ok: true,
        body: tool,
      });
      continue;
    }
    const key = `tool:${tool}:${stableJson(call.args)}`;
    pushRow(rows, {
      sessionId,
      seq,
      turn,
      kind: ok ? 'tool' : 'toolerr',
      key,
      tool,
      ok,
      body: tool,
      error,
    });
  }
  return rows;
}

function decayMilli(age) {
  if (age <= 0) return DECAY_TABLE[0];
  if (age >= DECAY_TABLE.length) return DECAY_TABLE[DECAY_TABLE.length - 1];
  return DECAY_TABLE[age];
}

function repeatBonus(count) {
  return 1 + Math.floor(Math.log2(Math.max(1, count)));
}

function pointerLine(row, bytes) {
  return `- [${row.kind}] #${row.seq} (${bytes} B) session_event_read({"seq":${row.seq}})`;
}

function candidateText(section, row, extra = {}) {
  if (section === 'last_request' || section === 'earlier_requests') return `- prompt: ${row.body}`;
  if (section === 'open_errors') {
    if (row.kind === 'cmd') return `- error: cmd ${row.body}${row.error ? ` — ${row.error}` : ''}`;
    if (row.kind === 'edit') return `- error: edit ${row.path || row.body}${row.error ? ` — ${row.error}` : ''}`;
    return `- error: ${row.tool || 'tool'} failed${row.error ? ` — ${row.error}` : ''}`;
  }
  if (section === 'changed_files') return `- edit: ${row.path}${extra.count > 1 ? ` (x${extra.count})` : ''}`;
  if (section === 'decisions') return `- decision: ${row.body}`;
  return `- indexed: ${row.body}`;
}

function collectCandidates(rows, options = {}) {
  const weights = { ...DEFAULT_SECTION_WEIGHTS, ...(options.weights || {}) };
  const maxCandidates = Number.isSafeInteger(options.maxCandidates) && options.maxCandidates > 0
    ? options.maxCandidates
    : DEFAULT_MAX_CANDIDATES;
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId : '';
  const filtered = rows.filter(row => !sessionId || !row.sessionId || row.sessionId === sessionId);
  const currentTurn = Number.isFinite(options.currentTurn)
    ? options.currentTurn
    : filtered.reduce((max, row) => Math.max(max, row.turn || 0), 0);
  const repeatCounts = new Map();
  for (const row of filtered) repeatCounts.set(row.key, (repeatCounts.get(row.key) || 0) + 1);

  const openErrors = new Map();
  for (const row of filtered) {
    if (row.ok) {
      if (row.kind === 'cmd' || row.kind === 'edit' || row.kind === 'toolerr' || row.kind === 'tool') {
        openErrors.delete(row.key);
      }
      continue;
    }
    if (row.kind === 'cmd' || row.kind === 'edit' || row.kind === 'toolerr') openErrors.set(row.key, row);
  }
  const changedFiles = new Map();
  for (const row of filtered) {
    if (row.kind !== 'edit' || !row.ok || !row.path) continue;
    const previous = changedFiles.get(row.path);
    changedFiles.set(row.path, { row, count: (previous?.count || 0) + 1 });
  }
  const prompts = filtered.filter(row => row.kind === 'prompt');
  const lastPrompt = prompts.length ? prompts[prompts.length - 1] : null;
  const decisions = filtered.filter(row => row.kind === 'decision');
  const indexes = filtered.filter(row => row.kind === 'index');

  const make = (section, row, weight, extra = {}) => {
    const text = candidateText(section, row, extra);
    const bytes = utf8Bytes(text);
    const pointer = pointerLine(row, bytes);
    const age = Math.max(0, currentTurn - (row.turn || 0));
    const bonus = repeatBonus(repeatCounts.get(row.key) || 1);
    return {
      section,
      row,
      seq: row.seq,
      order: row.order,
      text,
      bytes,
      pointer,
      pointerBytes: utf8Bytes(pointer),
      score: weight * decayMilli(age) * bonus,
      pinned: extra.pinned === true,
    };
  };
  const candidates = [];
  if (lastPrompt && options.omitLastPrompt !== true) {
    candidates.push(make('last_request', lastPrompt, weights.prompt, { pinned: true }));
  }
  for (const row of openErrors.values()) candidates.push(make('open_errors', row, weights.openErrors));
  for (const entry of changedFiles.values()) candidates.push(make('changed_files', entry.row, weights.edit, { count: entry.count }));
  for (const row of decisions) candidates.push(make('decisions', row, weights.decision));
  for (const row of prompts) {
    if (row === lastPrompt) continue;
    candidates.push(make('earlier_requests', row, weights.prompt));
  }
  for (const row of indexes) candidates.push(make('indexed_sources', row, weights.index));
  if (candidates.length <= maxCandidates) return candidates;
  return candidates
    .sort((left, right) => Number(right.pinned) - Number(left.pinned) || right.score - left.score || right.seq - left.seq || right.order - left.order)
    .slice(0, maxCandidates);
}

function compareCandidatePriority(left, right) {
  return right.seq - left.seq
    || right.order - left.order
    || SECTION_ORDER.indexOf(left.section) - SECTION_ORDER.indexOf(right.section);
}

/**
 * Select and render journal rows into a deterministic, budgeted block.
 *
 * Whole items are selected by score/decay/repeat; an item over the pointer
 * threshold, or one that no longer fits the remaining budget, becomes a
 * pointer that names the exact `session_event_read` call. Items are never cut.
 */
export function selectSessionState(rows = [], options = {}) {
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId : '';
  const filtered = (Array.isArray(rows) ? rows : [])
    .filter(row => !sessionId || !row.sessionId || row.sessionId === sessionId);
  const upto = filtered.reduce((max, row) => Math.max(max, Number.isFinite(row.seq) ? row.seq : 0), 0);
  const budgetBytes = Number.isSafeInteger(options.budgetBytes) && options.budgetBytes > 0
    ? options.budgetBytes
    : DEFAULT_STATE_BUDGET_BYTES;
  const pointerThresholdBytes = Number.isSafeInteger(options.pointerThresholdBytes) && options.pointerThresholdBytes > 0
    ? options.pointerThresholdBytes
    : DEFAULT_POINTER_THRESHOLD_BYTES;
  const candidates = collectCandidates(filtered, options);
  if (candidates.length === 0) {
    return { block: '', rows: filtered, selected: [], omitted: 0, budgetBytes, usedBytes: 0, upto };
  }
  const wrapperOpen = `<session_state upto="${upto}">\n`;
  const wrapperClose = '\n</session_state>';
  let remaining = budgetBytes - utf8Bytes(wrapperOpen + wrapperClose);
  const lines = [];
  const selected = [];
  const sectionCounts = new Map();
  const place = candidate => {
    const separator = lines.length ? 1 : 0;
    const fullAllowed = candidate.bytes <= pointerThresholdBytes;
    if (fullAllowed && separator + candidate.bytes <= remaining) {
      lines.push(candidate.text);
      remaining -= separator + candidate.bytes;
      selected.push({ ...candidate, rendered: candidate.text, pointer: false });
      return true;
    }
    if (separator + candidate.pointerBytes <= remaining) {
      lines.push(candidate.pointer);
      remaining -= separator + candidate.pointerBytes;
      selected.push({ ...candidate, rendered: candidate.pointer, pointer: true });
      return true;
    }
    return false;
  };
  const pinned = candidates.filter(candidate => candidate.pinned);
  const rest = candidates.filter(candidate => !candidate.pinned);
  for (const candidate of pinned) {
    if (place(candidate)) {
      sectionCounts.set(candidate.section, (sectionCounts.get(candidate.section) || 0) + 1);
    }
  }
  const pool = rest.slice();
  while (pool.length > 0) {
    let bestIndex = -1;
    let bestRatio = -1;
    for (let index = 0; index < pool.length; index += 1) {
      const candidate = pool[index];
      const taken = sectionCounts.get(candidate.section) || 0;
      const gain = SECTION_GAIN[Math.min(taken, SECTION_GAIN.length - 1)];
      const ratio = Math.floor((candidate.score * gain * 1000) / Math.max(1, candidate.bytes));
      if (ratio > bestRatio
        || (ratio === bestRatio && bestIndex >= 0 && compareCandidatePriority(candidate, pool[bestIndex]) < 0)) {
        bestRatio = ratio;
        bestIndex = index;
      }
    }
    const [candidate] = pool.splice(bestIndex, 1);
    if (place(candidate)) {
      sectionCounts.set(candidate.section, (sectionCounts.get(candidate.section) || 0) + 1);
    }
  }
  selected.sort((left, right) => {
    return SECTION_ORDER.indexOf(left.section) - SECTION_ORDER.indexOf(right.section)
      || left.seq - right.seq
      || left.order - right.order;
  });
  const body = selected.map(item => item.rendered).join('\n');
  const block = body ? `${wrapperOpen}${body}${wrapperClose}` : '';
  return {
    block,
    rows: filtered,
    selected,
    omitted: candidates.length - selected.length,
    budgetBytes,
    usedBytes: utf8Bytes(block),
    upto,
  };
}

export function renderSessionStateBlock(events = [], options = {}) {
  const rows = buildSessionJournal(events, options);
  return selectSessionState(rows, options);
}

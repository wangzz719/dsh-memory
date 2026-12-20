#!/usr/bin/env node
/**
 * Compare two metrics.jsonl files (for example before/after enabling
 * sessionStateBlock) and print LLM usage and session-state overhead deltas.
 *
 * Usage:
 *   node scripts/compare-metrics.mjs --before <metrics.jsonl> --after <metrics.jsonl> [--json]
 */
import fs from 'node:fs';

function parseArgs(argv) {
  const args = { before: '', after: '', json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') args.json = true;
    else if (arg === '--before') args.before = argv[++index] || '';
    else if (arg === '--after') args.after = argv[++index] || '';
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/compare-metrics.mjs --before <metrics.jsonl> --after <metrics.jsonl> [--json]');
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!args.before || !args.after) throw new Error('--before and --after are required');
  return args;
}

function readEvents(file) {
  if (!fs.existsSync(file)) throw new Error(`metrics file not found: ${file}`);
  const events = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') events.push(parsed);
    } catch {
      // Ignore a partial or corrupt line, as memory_status does.
    }
  }
  return events;
}

function usageValue(event, keys) {
  if (!event.usage || typeof event.usage !== 'object') return 0;
  for (const key of keys) {
    const value = Number(event.usage[key]);
    if (Number.isFinite(value)) return value;
  }
  return 0;
}

function sum(items, getter) {
  return items.reduce((total, item) => {
    const value = Number(getter(item));
    return total + (Number.isFinite(value) ? value : 0);
  }, 0);
}

function summarize(events) {
  const llm = events.filter(event => event.event === 'llm_call');
  const state = events.filter(event => event.event === 'session_state');
  const avg = (items, getter) => items.length ? Math.round(sum(items, getter) / items.length) : 0;
  return {
    events: events.length,
    llm: {
      calls: llm.length,
      failed: llm.filter(event => event.ok !== true).length,
      totalInputChars: sum(llm, event => event.inputChars),
      totalOutputChars: sum(llm, event => event.outputChars),
      totalPromptTokens: sum(llm, event => usageValue(event, ['promptTokens', 'inputTokens'])),
      totalCompletionTokens: sum(llm, event => usageValue(event, ['completionTokens', 'outputTokens'])),
      totalCacheReadTokens: sum(llm, event => usageValue(event, ['cacheReadTokens', 'cachedTokens', 'cache_read_input_tokens'])),
      avgInputChars: avg(llm, event => event.inputChars),
      avgDurationMs: avg(llm, event => event.durationMs),
    },
    sessionState: {
      calls: state.length,
      injected: state.filter(event => event.injected === true).length,
      unchanged: state.filter(event => event.reason === 'unchanged').length,
      empty: state.filter(event => event.reason === 'empty').length,
      avgBlockChars: avg(state, event => event.blockChars),
      maxBlockChars: state.reduce((max, event) => Math.max(max, Number(event.blockChars) || 0), 0),
      avgDurationMs: avg(state, event => event.durationMs),
    },
  };
}

function delta(before, after) {
  const result = {};
  for (const [key, value] of Object.entries(after)) {
    if (value && typeof value === 'object') result[key] = delta(before?.[key] || {}, value);
    else if (typeof value === 'number' && typeof before?.[key] === 'number') result[key] = value - before[key];
  }
  return result;
}

function row(label, before, after, change, signed = true) {
  const format = value => typeof value === 'number' ? String(value) : String(value ?? '');
  const changeText = typeof change === 'number' && signed
    ? `${change >= 0 ? '+' : ''}${change}`
    : format(change);
  return `${label.padEnd(26)} ${format(before).padStart(12)} ${format(after).padStart(12)} ${changeText.padStart(12)}`;
}

const args = parseArgs(process.argv.slice(2));
const before = summarize(readEvents(args.before));
const after = summarize(readEvents(args.after));
const changes = delta(before, after);
const output = { before, after, delta: changes };
if (args.json) {
  console.log(JSON.stringify(output, null, 2));
} else {
  console.log(`${'Metric'.padEnd(26)} ${'Before'.padStart(12)} ${'After'.padStart(12)} ${'Delta'.padStart(12)}`);
  console.log(row('events', before.events, after.events, changes.events));
  console.log(row('llm calls', before.llm.calls, after.llm.calls, changes.llm.calls));
  console.log(row('llm failed', before.llm.failed, after.llm.failed, changes.llm.failed));
  console.log(row('prompt tokens', before.llm.totalPromptTokens, after.llm.totalPromptTokens, changes.llm.totalPromptTokens));
  console.log(row('completion tokens', before.llm.totalCompletionTokens, after.llm.totalCompletionTokens, changes.llm.totalCompletionTokens));
  console.log(row('cache read tokens', before.llm.totalCacheReadTokens, after.llm.totalCacheReadTokens, changes.llm.totalCacheReadTokens));
  console.log(row('llm input chars', before.llm.totalInputChars, after.llm.totalInputChars, changes.llm.totalInputChars));
  console.log(row('llm output chars', before.llm.totalOutputChars, after.llm.totalOutputChars, changes.llm.totalOutputChars));
  console.log(row('session-state calls', before.sessionState.calls, after.sessionState.calls, changes.sessionState.calls));
  console.log(row('session-state injected', before.sessionState.injected, after.sessionState.injected, changes.sessionState.injected));
  console.log(row('state avg block chars', before.sessionState.avgBlockChars, after.sessionState.avgBlockChars, changes.sessionState.avgBlockChars));
  console.log(row('state max block chars', before.sessionState.maxBlockChars, after.sessionState.maxBlockChars, changes.sessionState.maxBlockChars));
}

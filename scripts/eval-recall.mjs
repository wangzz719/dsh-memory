#!/usr/bin/env node
/**
 * Offline evaluation for structured knowledge recall and file memory search.
 *
 * Usage:
 *   node scripts/eval-recall.mjs [--knowledge <dir>] [--queries <jsonl>]
 *                                [--notes <jsonl>] [--search-queries <jsonl>]
 *                                [--top <n>] [--json]
 *
 * Metrics:
 *   recall@1 / recall@top / MRR for the first expected id
 *   avgInjectedChars / maxInjectedChars for buildRecallBlock
 *   searchRecall@top / searchMRR for memory_search
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMemoryStore } from '../memory.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

function parseArgs(argv) {
  const args = {
    knowledge: path.join(repoRoot, 'eval', 'knowledge'),
    queries: path.join(repoRoot, 'eval', 'queries.jsonl'),
    notes: path.join(repoRoot, 'eval', 'notes.jsonl'),
    searchQueries: path.join(repoRoot, 'eval', 'search-queries.jsonl'),
    top: 3,
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') args.json = true;
    else if (arg === '--knowledge') args.knowledge = path.resolve(argv[++index]);
    else if (arg === '--queries') args.queries = path.resolve(argv[++index]);
    else if (arg === '--notes') args.notes = path.resolve(argv[++index]);
    else if (arg === '--search-queries') args.searchQueries = path.resolve(argv[++index]);
    else if (arg === '--top') args.top = Number.parseInt(argv[++index], 10) || 3;
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/eval-recall.mjs [--knowledge <dir>] [--queries <jsonl>] [--notes <jsonl>] [--search-queries <jsonl>] [--top <n>] [--json]');
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function rankOf(expected, ids) {
  for (const id of expected) {
    const index = ids.findIndex(value => value === id);
    if (index >= 0) return index + 1;
  }
  return Infinity;
}

function rankOfContains(expected, ids) {
  const index = ids.findIndex(value => expected.some(item => value.includes(item)));
  return index >= 0 ? index + 1 : Infinity;
}

function summarize(ranks, top) {
  const count = ranks.length || 1;
  return {
    queries: ranks.length,
    recallAt1: ranks.filter(rank => rank === 1).length / count,
    recallAtTop: ranks.filter(rank => rank <= top).length / count,
    mrr: ranks.reduce((sum, rank) => sum + (Number.isFinite(rank) ? 1 / rank : 0), 0) / count,
  };
}

function evalKnowledge(args, tempDir) {
  const store = createMemoryStore({
    rootPath: path.join(tempDir, 'memory'),
    knowledgeRoots: [args.knowledge],
    maxRecallCards: args.top,
    recallMaxChars: 2200,
  });
  store.init();
  const queries = readJsonl(args.queries);
  const rows = [];
  let injectedTotal = 0;
  let injectedMax = 0;
  for (const query of queries) {
    const input = {
      query: query.query || '',
      ...query.signals ? { signals: query.signals } : {},
      ...query.minScore !== undefined ? { minScore: query.minScore } : {},
    };
    const result = store.recall(input);
    const ids = result.results.map(item => item.id);
    const rank = rankOf(query.expected || [], ids);
    const { block } = store.buildRecallBlock(input);
    injectedTotal += block.length;
    injectedMax = Math.max(injectedMax, block.length);
    rows.push({
      id: query.id,
      expected: query.expected || [],
      returned: ids,
      rank: Number.isFinite(rank) ? rank : null,
      blockChars: block.length,
      pointerOnly: Boolean(block) && !block.includes('- summary:') && block.includes('- file:'),
    });
  }
  const summary = summarize(rows.map(row => row.rank ?? Infinity), args.top);
  return {
    ...summary,
    avgInjectedChars: rows.length ? Math.round(injectedTotal / rows.length) : 0,
    maxInjectedChars: injectedMax,
    rows,
  };
}

function evalSearch(args, tempDir) {
  const notes = readJsonl(args.notes);
  const queries = readJsonl(args.searchQueries);
  if (notes.length === 0 || queries.length === 0) return null;
  const store = createMemoryStore({ rootPath: path.join(tempDir, 'search-memory') });
  store.init();
  for (const note of notes) store.addNote(note);
  const rows = [];
  for (const query of queries) {
    const result = store.search({ query: query.query, limit: args.top });
    const rank = rankOfContains([query.expected], result.results.map(item => item.path));
    rows.push({
      id: query.id,
      query: query.query,
      expected: query.expected,
      returned: result.results.map(item => item.path),
      rank: Number.isFinite(rank) ? rank : null,
    });
  }
  const summary = summarize(rows.map(row => row.rank ?? Infinity), args.top);
  return {
    ...summary,
    rows,
  };
}

const args = parseArgs(process.argv.slice(2));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-eval-'));
try {
  const knowledge = evalKnowledge(args, tempDir);
  const search = evalSearch(args, tempDir);
  const output = { top: args.top, knowledge, search };
  if (args.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(`Knowledge recall (${knowledge.queries} queries, top ${args.top})`);
    console.log(`  recall@1: ${(knowledge.recallAt1 * 100).toFixed(1)}%`);
    console.log(`  recall@${args.top}: ${(knowledge.recallAtTop * 100).toFixed(1)}%`);
    console.log(`  MRR: ${knowledge.mrr.toFixed(3)}`);
    console.log(`  avg injected chars: ${knowledge.avgInjectedChars} (max ${knowledge.maxInjectedChars})`);
    for (const row of knowledge.rows) {
      console.log(`  ${row.id} rank=${row.rank ?? '-'} chars=${row.blockChars} expected=${row.expected.join(',')} returned=${row.returned.join(',')}`);
    }
    if (search) {
      console.log(`Memory search (${search.queries} queries, top ${args.top})`);
      console.log(`  recall@1: ${(search.recallAt1 * 100).toFixed(1)}%`);
      console.log(`  recall@${args.top}: ${(search.recallAtTop * 100).toFixed(1)}%`);
      console.log(`  MRR: ${search.mrr.toFixed(3)}`);
      for (const row of search.rows) {
        console.log(`  ${row.id} rank=${row.rank ?? '-'} query=${row.query} returned=${row.returned.join(',')}`);
      }
    }
  }
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}

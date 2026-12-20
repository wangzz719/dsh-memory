# TODO

Open follow-ups from the context-mode design review and the first recall-hardening pass
(2026-12-20). Completed work is documented in `README.md` and `eval/README.md`.

## Status snapshot

- Done: whole-card-or-pointer knowledge recall, exact `id` read-back, `file:line` /
  `heading` pointers, recall redaction, `recallStats` / lost-bet counters, guard tests,
  the offline evaluation set (`npm run eval:recall`), and the full retrieval upgrade
  (heading-path chunks, normalized identifier/trigram matching, RRF fusion, expanded
  fixtures).
- Partially done: deterministic session-state journal module, opt-in injection/config, and
  `session_state` metrics (real-session before/after comparison pending).
- Not started: proactive recall threshold tuning, DSH-native spill/pruner follow-ups.

## 1. Deterministic session-state block (priority: high)

Status: in progress. The pure journal projection/renderer and golden tests are in
`session-state.mjs` and `test/session-state.test.mjs`; opt-in `sessionStateBlock` config,
changed-only `agent/pre-step` injection (with compaction re-injection), and `session_state`
metrics are wired. Real-session before/after token and LLM-call comparison remains.
(Use `node scripts/compare-metrics.mjs --before <file> --after <file>` on two
`metrics.jsonl` snapshots.)

Replace reliance on LLM-extracted summaries for short-term session state with a
deterministic block derived from structured session events.

- Record structured journal rows such as `prompt`, `edit`, `cmd`, `toolerr`, `index`,
  and `decision`; keep long-term knowledge extraction/consolidation on the LLM path.
- Score candidates with integer weights, turn decay, and repeat bonus; resolve open
  errors structurally (a later success clears an earlier failure); record decisions only
  from explicit structured evidence, never from prose keyword lists.
- Select whole items under a fixed byte/character budget; replace oversized items with
  pointers instead of cutting them. Include no clock or session-foreign rows, and make
  identical inputs produce byte-identical output.
- Inject once per turn through the existing cache-safe context/pre-step channel.
- Acceptance: golden tests for byte-identical output, budget enforcement, foreign-session
  isolation, resolved-error removal, and no mid-item truncation; before/after token and
  LLM-call metrics; no regression in prompt-cache stability.

Related code: `session-state.mjs` (journal projection, scoring, selection, rendering),
`memory.mjs` (session digest / summary / context rendering), `index.js`
(`session/event` and `agent/pre-step` hooks), `llm.mjs` (extraction/consolidation).

## 2. Complete the retrieval upgrade (priority: medium)

Status: done (2026-12-20).

Landed:

- Heading-path-aware chunks for Markdown knowledge entries, exposed as `chunk` with
  `line`/`endLine`; `memory_search` tracks the heading path and keeps cross-line windows
  inside one heading.
- Normalized identifier matching and a trigram fallback for punctuation variants, partial
  identifiers, and small typos in both structured recall and `memory_search`.
- Reciprocal rank fusion (RRF) combining structured-field and text rankings, with raw
  score preserved as the dominant term.
- Expanded fixtures: 16 knowledge queries and 10 search queries covering path, identifier,
  cross-line, bilingual, and typo cases.

Acceptance: `npm run eval:recall` shows no recall/MRR regression, injected-block size stays
within `recallMaxChars`, and latency stays within the tool timeout budget.

## 3. Proactive recall tuning and lost-bet loop (priority: medium)

Status: data collection; `proactiveRecall` remains off by default.

- Use `recallStats` and `metrics.jsonl` (`proactiveInjected`, `proactiveDeduped`,
  `repeatAskAfterRecall`, `toolRecalls`) to evaluate `proactiveRecallMinScore`,
  `maxRecallCards`, `recallMaxChars`, and `cardMaxChars`.
- Consider per-session lost-bet suppression: if the same injected entries are followed by a
  repeated user question, skip or down-rank them for the rest of the session.
- Decide whether any default threshold should change; keep changes evidence-based and
  document the measurement in `eval/README.md`.

Acceptance: an evaluation report comparing settings on the labeled fixtures and real
metrics; no increase in prompt-prefix churn or per-turn token overhead without a measured
recall benefit.

## 4. DSH-native tool-output spill/pruner follow-ups (priority: low, outside this repo)

Status: not started.

Track separately from `dsh-memory` (the DSH profile / native plugin layer owns these):

- Make tool-output replacement class-aware (shell output vs full-file reads) instead of one
  global threshold.
- Record lost bets when the agent re-reads a spilled result; after the first lost bet for a
  path or tool key in a session, pass the whole result through.
- Apply the same output budget to subagents, and track subagent compaction/re-read rates.

Acceptance: before/after task-cost and re-read metrics on representative large-output
sessions; no change to `dsh-memory` data layout or tool schemas.

## Traceability

- 2026-12-20: context-mode design review completed; first recall-hardening pass and
  offline evaluation landed (see `eval/README.md` for baseline vs. after metrics).
- 2026-12-20: deterministic session-state journal projection/renderer and golden tests
  landed; injection and metrics comparison remain open.
- 2026-12-20: opt-in `sessionStateBlock` injection, compaction re-injection, and
  `session_state` metrics landed; real-session before/after metrics comparison remains open.
- 2026-12-20: full retrieval upgrade landed; expanded evaluation reached 100% recall@1
  and MRR 1.000 on both knowledge recall and memory search.
- Update this file when an item lands, or move completed items to the relevant docs with
  the commit reference.

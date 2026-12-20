# TODO

Open follow-ups from the context-mode design review and the recall-hardening passes
(2026-12-20). Completed work is documented in `README.md` and `eval/README.md`.

## 1. Deterministic session-state block (priority: high)

Status: implemented and opt-in (`sessionStateBlock`, default false); real-session
before/after comparison pending. The journal projection/renderer, golden tests, changed-only
injection with compaction re-injection, and `session_state` metrics are in
`session-state.mjs`, `test/session-state.test.mjs`, `test/session-state-plugin.test.mjs`,
`index.js`, and `memory.mjs`.

Remaining acceptance:

- Compare token and LLM-call metrics from real sessions before and after enabling
  `sessionStateBlock` with `node scripts/compare-metrics.mjs --before <file> --after <file>`;
  record the result and confirm no prompt-cache regression.

## 2. Proactive recall tuning and lost-bet loop (priority: medium)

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

## 3. DSH-native tool-output spill/pruner follow-ups (priority: low, outside this repo)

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

- 2026-12-20: recall hardening, session-state block, and retrieval upgrade landed; see
  `README.md` and `eval/README.md` for behavior and measurements.
- Update this file when an item lands, or move completed items to the relevant docs with
  the commit reference.

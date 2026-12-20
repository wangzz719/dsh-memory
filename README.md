# DSH persistent memory

English | [中文](README.zh.md)

A Host-only DSH plugin that adds a persistent memory system to DeepSeek Harness:

- Keeps a stable system-prompt instruction section and injects a budgeted `memory_summary.md` through a session-frozen runtime-context snapshot, avoiding repeated system-message growth.
- Records per-session recaps under `rollout_summaries/` when a turn ends, and can ingest existing DSH session logs.
- Uses the configured DSH LLM route to extract structured memory from sessions and merge memory across sessions.
- Maintains a searchable `MEMORY.md` registry, merged `raw_memories.md`, consolidated knowledge, and append-only explicit notes under `notes/`.
- Supports importing external memory snapshots under `imports/<name>/` (with a manifest and checksums) and searching them through `memory_search`.
- Recalls structured knowledge patterns and cases from configured `knowledgeRoots` through `memory_recall`; optional `proactiveRecall` injects compact cards on user messages. Cards are whole entries or `file:line` pointers.
- Uses BM25-style line/context scoring with Chinese bigrams, path-name and heading-path matching, normalized identifier/trigram matching, RRF fusion for structured recall, an in-memory search cache, and per-section summary budgets.
- Exposes `memory_search`, `memory_recall`, `memory_read`, `memory_list`, `memory_status`, `memory_note`, `memory_forget`, `memory_ingest`, and `memory_consolidate` tools.

## Storage

Default root: `~/.dsh/memory/` (or `$DSH_HOME/memory/`). It contains:

- `memory_summary.md` — injected summary, head/tail truncated to `maxSummaryChars`.
- `MEMORY.md` — searchable registry of consolidated knowledge, notes, and session summaries.
- `raw_memories.md` — merged session digests.
- `consolidated.json` — model-merged knowledge (profile, preferences, workspace notes, reusable knowledge, failures, session insights).
- `rollout_summaries/` — one recap per session, deterministic or model-extracted.
- `notes/` — explicit notes written only when the user asks to remember, forget, or correct something.
- `notes/archive/` — notes archived by `memory_forget`; preserved for audit and excluded from summary/search.
- `imports/<name>/` — imported external memory snapshots, with `manifest.json` recording source, file counts, and checksums.
- `state.json` — ingestion, consolidation, model-call bookkeeping, and proactive-recall feedback counters (`recallStats`).
- `metrics.jsonl` — host-local append-only operational metrics (model call latency, input/output sizes, usage if provided, consolidation skips, sync timings, recall/search timings); never contains query text or secrets.

## Importing external memory

Import selected files from another memory directory without touching the source:

```sh
node scripts/import-snapshot.mjs --name external \
  --source /path/to/external-memory \
  --include memory_summary.md,MEMORY.md,extensions/ad_hoc,skills
```

Imported snapshots are copied under `imports/external/`, listed in `memory_summary.md` and `MEMORY.md`, searched by `memory_search` (scope `imports` or `all`), and included as excerpts in model consolidation input.

## Model extraction and consolidation

Stage 1 extraction turns one session digest into structured JSON (task, outcome, user requests, assistant outcomes, preferences, reusable knowledge, failures, references) through `ctx.llm.stream()`.

Stage 2 consolidation merges previous `consolidated.json`, explicit notes, and recent session extracts into updated knowledge, which is rendered into `memory_summary.md` and `MEMORY.md`.

Both stages fall back to deterministic summaries/consolidation when the model is unavailable, times out, or returns invalid JSON. Model calls are scheduled in the background after live turns and notes; `memory_ingest` and `memory_consolidate` run them synchronously when invoked.

For cost control, point `extractProvider`/`extractModel` and `consolidationProvider`/`consolidationModel` at a cheaper model and lower `extractMaxTokens` / `consolidateMaxTokens`.

Live summary writes are de-duplicated per session event signature so `turn/end` and `session/disposed` do not extract the same state twice. Live model consolidation runs only every `consolidateEveryTurns` successful extracts per session (default 5), and pending consolidation is flushed on `session/disposed` only when the disposing session has at least `consolidateDisposeMinTurns` pending extracts (default 2) or total pending changes reach `consolidateDisposeMinChanges` (default 2). Explicit notes still consolidate after a short debounce, and manual tools run immediately.

Consolidation is also skipped when notes, session summaries, and imported snapshots are unchanged since the last successful merge. A model call that exceeds `llmTimeoutMs` reports `model call timed out after <ms>ms` instead of a generic abort.

## Structured knowledge recall

Configure one or more read-only knowledge directories with `knowledgeRoots`; the format is domain-agnostic. Any Markdown file can be indexed:

- **Single-entry document**: frontmatter fields plus body; entry id comes from `id`, `case_id`, or `slug` (falling back to the filename), and title from the first `#` heading or `title`.
- **Multi-entry document**: a Markdown file without an id frontmatter and with `##` headings is split into one entry per heading.
- **Structured fields**: frontmatter keys and field lines such as `- **field**：value`, `- field: value`, or `**field**: value` become searchable fields. Inside `signals` / `fields` / `metadata` fields, `key=value; key2=value2` pairs are also parsed into fields.

`memory_recall` accepts a free-text `query`, a `signals` object or `key=value; key2=value2` string (top-level extra keys are also treated as signals), an exact entry `id`, `limit`, and `includeInactive`.

Entries whose `status` / `state` / `状态` contains an inactive value (default: `retired`, `archived`, `deprecated`, `obsolete`, `失效`, `已归档`, `废弃`) are skipped unless `includeInactive` is true. Results are ranked by structured-field matches and text overlap, and include matched reasons, complete redacted fields, exact `file:line`/`heading`/`endLine` pointers, and a rendered card.

Default exclusions keep index/log/raw/schema/archive files out of the knowledge index (`log.md`, `index.md`, `schema/**`, `*-original.md`, `archives/**`, `log/**`); override them with `knowledgeExclude`.

Cards skip metadata fields by default (`type`, `source_*`, `evidence_*`, timestamps, etc.), prioritize `summary` / `match` / `signals` / `earlier_checks` and other configured `cardFieldPriority` fields, and show query-matched fields first. `minScore` (default `1.0`) filters weak text-only hits; structured field matches are weighted higher than free-text overlap. Exact field-value matches also count toward the score, so identifier queries such as `cert-expiry` match without being supplied as a signal.

Long Markdown entries are chunked by heading path (`A > B > C`); when the best chunk is below the entry root, it is reported as `chunk` with its `line`/`endLine`. Normalized identifiers match punctuation variants (`ERR-UPSTREAM-TIMEOUT` vs `ERR_UPSTREAM_TIMEOUT_502`), and a trigram fallback handles partial identifiers and small typos. Structured-field and text rank lists are fused with reciprocal rank fusion (RRF) before the final ordering.

Card rendering follows a whole-card-or-pointer rule: a full card is rendered without truncating field values (secrets redacted), up to `cardMaxChars`; a card over that budget becomes a compact pointer with `file:line` and a `memory_recall({"id":"..."})` read-back instruction. The JSON `fields` object always carries the complete redacted field values, and the exact `id` lookup returns the entry directly.

`memory_search` results include `path`, `line`, the nearest Markdown `heading` path, and a redacted line snippet. Search matches heading-path context, normalized identifiers, and trigram typos, and windows never cross a heading boundary. Read the full source with `memory_read` using `offset=line`.

The stable system-prompt section tells the agent when to call `memory_recall`.

If `proactiveRecall` is enabled (default false), step 1 of each turn computes a compact recall block (up to `maxRecallCards`, bounded by `recallMaxChars`, filtered by `proactiveRecallMinScore` default 2) and appends it as a separate recall-only user message via `agent/pre-step`; it does not change the runtime-context snapshot or resend the memory summary. The block packs whole cards, replacing a card that does not fit with its compact pointer. Identical consecutive recall blocks for the same session are skipped. Recalled entries are historical reference, not proof about the current task.

`memory_status` (and `state.json`) reports `recallStats`: `proactiveInjected`, `proactiveSkipped`, `proactiveDeduped`, `toolRecalls`, `repeatAskAfterRecall`, and `lastInjected` (session id, shown entry ids, query hash and length). `repeatAskAfterRecall` counts a new user message similar to the previous one after a proactive block was injected, giving a lightweight lost-bet signal for tuning `proactiveRecallMinScore` and the card budget.

### Context injection and token behavior

- `memory:instructions` is a static system-prompt section (memory usage, citation, verification, update rules) with no workspace or session-specific fields, so it is identical across sessions and committed once per session instead of appending replacement system messages every turn.
- `memory:context` is a runtime-context section carrying the current workspace, current session id, and budgeted memory summary. It is frozen per session (computed on first use and reused until the session is disposed), so the runtime-context snapshot changes once per session rather than on every memory update. New sessions read the latest summary; live files remain searchable with `memory_search`.
- `proactiveRecall: true` appends only the recall block (bounded by `recallMaxChars`, default 2,200 characters) as a separate `memory-recall` message when it changes; the frozen memory-summary snapshot is not re-sent. This keeps per-turn overhead bounded, while still preserving prior conversation prefix cache.
- `sessionStateBlock: true` (default false) appends a deterministic short-term state block as a separate `memory-state` message on step 1 of a turn, only when the rendered block changed or after a compaction. It never touches `memory:instructions` or the frozen `memory:context` snapshot.
- The state block is built by `session-state.mjs` from structured session events (prompts, edits, failed/retried commands and tools, structured decisions), bounded by `sessionStateBudgetBytes` (default 2,048). Items over `sessionStatePointerThresholdBytes` (default 640) or the remaining budget become `session_event_read({"seq":N})` pointers instead of being cut. Each evaluation records a `session_state` metric; `memory_status.metrics.sessionState` summarizes injected/unchanged/empty counts, block size, and duration so token overhead and `llm_call` usage can be compared before and after enabling it.

## Corrections, forgetting, and privacy

- `memory_note` accepts `kind=correction` and `kind=forget`; consolidation treats them as overriding earlier facts.
- `memory_forget` archives an explicit note to `notes/archive/` and rebuilds summary/registry/search so it no longer appears.
- Secrets are redacted by default (JWT, Bearer/Authorization, cookies, token/signature query params, common API key/password patterns). Add custom regex strings with `redactPatterns`.
- `excludeWorkspaces` skips live summarization and ingestion for matching workspace paths.

## Configuration

Example plugin row config (the repository's active values are in `cordis.patch.yml`):

```yaml
- insert:
    - id: dsh-memory
      name: '@local/dsh-memory'
      config:
        maxSummaryChars: 12000
        sessionMemory: true
        autoSummarize: true
        llmExtract: true
        llmConsolidate: true
        knowledgeRoots:
          - /path/to/knowledge
        maxRecallCards: 3
        recallMaxChars: 2200
```

Optional keys:

- Routes: `extractProvider`, `extractModel`, `consolidationProvider`, `consolidationModel`. If omitted, the session route or DSH default model selection is used.
- Budgets: `maxSummaryChars`, `maxSummaryNotes`, `maxSummarySessions`, `maxUserRequests`, `maxAssistantOutcomes`, `maxUserRequestChars`, `maxAssistantChars`, `maxLlmInputChars`, `maxLlmSummaries`, `maxLlmNotes`.
- Model controls: `llmTimeoutMs`, `extractMaxTokens`, `consolidateMaxTokens`, `llmExtract`, `llmConsolidate`, `consolidateEveryTurns` (live consolidation cadence, default 5; 1 restores per-turn consolidation), `consolidateDisposeMinTurns` and `consolidateDisposeMinChanges` (minimum thresholds for `session/disposed` flush, default 2 each; 1 restores unconditional flush).
- Session memory: `sessionMemory` (default true) enables automatic session summaries and the `memory_ingest` tool; `autoSummarize` (default true when `sessionMemory` is true) controls live turn-end summarization; set `sessionMemory: false` for a knowledge-only profile.
- Import controls: `maxImportChars` bounds how much of each imported `memory_summary.md` / `MEMORY.md` is included in consolidation prompts.
- Shared memory sync: `syncMemoryOnConsolidate` (default false) runs `scripts/sync-memory.mjs` before (`--pull-only`) and after model consolidation; `syncMemoryScript` optionally overrides the script path.
- Metrics: `metricsEnabled` (default true) writes `metrics.jsonl`; `metricsMaxBytes` (default 5 MiB) rotates it to `metrics.jsonl.1` when full.
- Deterministic session state: `sessionStateBlock` (default false), `sessionStateBudgetBytes` (default 2,048), `sessionStatePointerThresholdBytes` (default 640).
- Paths: `rootPath`, `sessionsRoot`.
- Structured recall: `knowledgeRoots`, `knowledgeExclude`, `recallEnabled`, `proactiveRecall`, `maxRecallCards`, `recallMaxChars`, `cardMaxChars`, `minScore`, `proactiveRecallMinScore`, `inactiveStatuses`, `cardExcludeFields`, `cardFieldPriority`.
- Privacy: `redactPatterns`, `excludeWorkspaces`.

## Notes and limits

- Deterministic digests never call an LLM; model extraction is additive and can be disabled with `llmExtract: false`.
- The plugin never stores tool outputs; it stores user/assistant text with basic secret redaction plus tool names and file paths.
- Structured recall reads `knowledgeRoots` read-only and never writes to them; `knowledgeRoots` are not copied into `~/.dsh/memory`.
- Generated files (`memory_summary.md`, `MEMORY.md`, `raw_memories.md`) should not be edited directly. Add notes with `memory_note` or edit `notes/`, then run `memory_consolidate`.
- `memory_ingest` reads DSH `session.v4.jsonl.zstd` logs and requires Node.js with zstd support.

## Sharing memory between hosts

`scripts/sync-memory.mjs` syncs the shared parts of a memory folder through a private Git repository. It tracks `notes/`, `rollout_summaries/`, `imports/`, and `consolidated.json`; host-local `state.json`, `errors.log`, `metrics.jsonl`, and generated `memory_summary.md` / `MEMORY.md` / `raw_memories.md` stay untracked and are rebuilt deterministically after each pull.

```bash
# First host: initialize the memory repo and push to a private bare repo
node scripts/sync-memory.mjs --root ~/.dsh/memory --init --remote user@host:/path/to/dsh-memory-data.git

# Other host: clone the bare repo to ~/.dsh/memory, restore its local state.json,
# then run the same sync command
node scripts/sync-memory.mjs --root ~/.dsh/memory
```

For two-host use, enable `syncMemoryOnConsolidate: true` on both hosts: before every model consolidation the plugin runs the sync script with `--pull-only` to fetch the latest shared memory, and after saving `consolidated.json` it runs a full sync (commit, rebase, push). Conflicts on `consolidated.json` are auto-resolved by keeping the local merge and rebasing it on top of the remote; other conflicts still stop and require manual resolution. A simpler alternative is a single writer: keep `llmConsolidate: true` on one host and `llmConsolidate: false` on the other; the non-writer still writes summaries and deterministic views, which are absorbed on the next writer consolidation.

## Operational metrics

When `metricsEnabled` is true, the plugin appends one JSON object per line to `metrics.jsonl`:

- `llm_call`: `kind` (`extract` / `consolidate`), `trigger` (`turn` / `dispose` / `note` / `manual` / `ingest`), `model`, `durationMs`, `inputChars`, `outputChars`, `ok`, `error`, and `usage` when the provider reports token counts
- `consolidate_skip`: fingerprint-based skip with `trigger`, `pendingChanges`, and input sizes
- `sync`: sync phase, duration, and success/failure
- `recall` / `search`: latency, result counts, and injected/returned character counts (no query text)
- `session_state`: `injected`, `reason` (`injected` / `unchanged` / `empty` / `error`), `blockChars`, `blockBytes`, `selected`, `pointers`, `omitted`, and `durationMs`

`memory_status` includes a `metrics` summary over the most recent 500 events. The file is host-local and excluded from shared memory sync. Metrics are never injected into system prompts, memory context, or search/recall results, so enabling them does not change the session prompt prefix or cache behavior.

To compare token and LLM-call changes before and after enabling `sessionStateBlock`, keep a `metrics.jsonl` snapshot from each period and run:

```sh
node scripts/compare-metrics.mjs --before before.jsonl --after after.jsonl
```

## Offline evaluation and guard tests

`npm run eval:recall` runs the labeled fixtures under `eval/` (16 structured-knowledge queries and 10 memory-search queries) and reports `recall@1`, `recall@top`, MRR, and injected-block sizes. `test/guards.test.mjs` locks in tool-schema byte stability, static prompt text, injection budgets, no mid-card slicing, secret redaction, zero network client call sites, and proactive-recall feedback counters. `test/retrieval.test.mjs` covers heading-path chunks, identifier/trigram matching, and heading-context search. `test/session-state.test.mjs` and `test/session-state-plugin.test.mjs` cover the deterministic journal, opt-in injection, compaction re-injection, and metrics. `test/eval.test.mjs` keeps the evaluation above its quality and budget thresholds.

Open follow-ups are tracked in [TODO.md](TODO.md).

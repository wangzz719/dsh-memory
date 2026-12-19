# DSH persistent memory

A Host-only DSH plugin that adds a persistent memory system to DeepSeek Harness:

- Keeps a stable system-prompt instruction section and injects a budgeted `memory_summary.md` through a session-frozen runtime-context snapshot, avoiding repeated system-message growth.
- Records per-session recaps under `rollout_summaries/` when a turn ends, and can ingest existing DSH session logs.
- Uses the configured DSH LLM route to extract structured memory from sessions and merge memory across sessions.
- Maintains a searchable `MEMORY.md` registry, merged `raw_memories.md`, consolidated knowledge, and append-only explicit notes under `notes/`.
- Supports importing external memory snapshots under `imports/<name>/` (with a manifest and checksums) and searching them through `memory_search`.
- Recalls structured knowledge patterns and cases from configured `knowledgeRoots` through `memory_recall`; optional `proactiveRecall` injects compact cards on user messages.
- Uses BM25-style line/context scoring with Chinese bigrams, an in-memory search cache, and per-section summary budgets.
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
- `state.json` — ingestion, consolidation, and model-call bookkeeping.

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

For cost control, point `extractProvider`/`extractModel` and `consolidationProvider`/`consolidationModel` at a cheaper model and lower `extractMaxTokens` / `consolidateMaxTokens`; live summary writes are de-duplicated per session event signature so `turn/end` and `session/disposed` do not extract the same state twice.

## Structured knowledge recall

Configure one or more read-only knowledge directories with `knowledgeRoots`; the format is domain-agnostic. Any Markdown file can be indexed:

- **Single-entry document**: frontmatter fields plus body; entry id comes from `id`, `case_id`, or `slug` (falling back to the filename), and title from the first `#` heading or `title`.
- **Multi-entry document**: a Markdown file without an id frontmatter and with `##` headings is split into one entry per heading.
- **Structured fields**: frontmatter keys and field lines such as `- **field**：value`, `- field: value`, or `**field**: value` become searchable fields. Inside `signals` / `fields` / `metadata` fields, `key=value; key2=value2` pairs are also parsed into fields.

`memory_recall` accepts a free-text `query`, a `signals` object or `key=value; key2=value2` string (top-level extra keys are also treated as signals), `limit`, and `includeInactive`. Entries whose `status` / `state` / `状态` contains an inactive value (default: `retired`, `archived`, `deprecated`, `obsolete`, `失效`, `已归档`, `废弃`) are skipped unless `includeInactive` is true. Results are ranked by structured-field matches and text overlap, and include matched reasons, fields, file path, and a rendered card.

Default exclusions keep index/log/raw/schema/archive files out of the knowledge index (`log.md`, `index.md`, `schema/**`, `*-original.md`, `archives/**`, `log/**`); override them with `knowledgeExclude`. Cards skip metadata fields by default (`type`, `source_*`, `evidence_*`, timestamps, etc.), prioritize `summary` / `match` / `signals` / `earlier_checks` and other configured `cardFieldPriority` fields, and show query-matched fields first. `minScore` (default `1.0`) filters weak text-only hits; structured field matches are weighted higher than free-text overlap.

The stable system-prompt section tells the agent when to call `memory_recall`. If `proactiveRecall` is enabled (default false), step 1 of each turn computes a compact recall block (up to `maxRecallCards`, bounded by `recallMaxChars`, filtered by `proactiveRecallMinScore` default 2) and appends it as a separate recall-only user message via `agent/pre-step`; it does not change the runtime-context snapshot or resend the memory summary. Identical consecutive recall blocks for the same session are skipped. Recalled entries are historical reference, not proof about the current task.

### Context injection and token behavior

- `memory:instructions` is a static system-prompt section (memory usage, citation, verification, update rules) with no workspace or session-specific fields, so it is identical across sessions and committed once per session instead of appending replacement system messages every turn.
- `memory:context` is a runtime-context section carrying the current workspace, current session id, and budgeted memory summary. It is frozen per session (computed on first use and reused until the session is disposed), so the runtime-context snapshot changes once per session rather than on every memory update. New sessions read the latest summary; live files remain searchable with `memory_search`.
- `proactiveRecall: true` appends only the recall block (typically ~500-600 tokens) as a separate `memory-recall` message when it changes; the frozen memory-summary snapshot is not re-sent. This keeps per-turn overhead bounded, while still preserving prior conversation prefix cache.

## Corrections, forgetting, and privacy

- `memory_note` accepts `kind=correction` and `kind=forget`; consolidation treats them as overriding earlier facts.
- `memory_forget` archives an explicit note to `notes/archive/` and rebuilds summary/registry/search so it no longer appears.
- Secrets are redacted by default (JWT, Bearer/Authorization, cookies, token/signature query params, common API key/password patterns). Add custom regex strings with `redactPatterns`.
- `excludeWorkspaces` skips live summarization and ingestion for matching workspace paths.

## Configuration

Plugin row config in `cordis.patch.yml`:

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
- Model controls: `llmTimeoutMs`, `extractMaxTokens`, `consolidateMaxTokens`, `llmExtract`, `llmConsolidate`.
- Session memory: `sessionMemory` (default true) enables automatic session summaries and the `memory_ingest` tool; set false for a knowledge-only profile.
- Import controls: `maxImportChars` bounds how much of each imported `memory_summary.md` / `MEMORY.md` is included in consolidation prompts.
- Paths: `rootPath`, `sessionsRoot`.
- Structured recall: `knowledgeRoots`, `knowledgeExclude`, `recallEnabled`, `proactiveRecall`, `maxRecallCards`, `recallMaxChars`, `minScore`, `proactiveRecallMinScore`, `inactiveStatuses`, `cardExcludeFields`, `cardFieldPriority`.
- Privacy: `redactPatterns`, `excludeWorkspaces`.

## Notes and limits

- Deterministic digests never call an LLM; model extraction is additive and can be disabled with `llmExtract: false`.
- The plugin never stores tool outputs; it stores user/assistant text with basic secret redaction plus tool names and file paths.
- Structured recall reads `knowledgeRoots` read-only and never writes to them; `knowledgeRoots` are not copied into `~/.dsh/memory`.
- Generated files (`memory_summary.md`, `MEMORY.md`, `raw_memories.md`) should not be edited directly. Add notes with `memory_note` or edit `notes/`, then run `memory_consolidate`.
- `memory_ingest` reads DSH `session.v4.jsonl.zstd` logs and requires Node.js with zstd support.

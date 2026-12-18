# DSH persistent memory

A Host-only DSH plugin that adds a Trae-CLI-like memory system to DeepSeek Harness:

- Injects a budgeted `memory_summary.md` into the system prompt with memory usage, citation, verification, and update rules.
- Records per-session recaps under `rollout_summaries/` when a turn ends, and can ingest existing DSH session logs.
- Uses the configured DSH LLM route to extract structured memory from sessions and merge memory across sessions.
- Maintains a searchable `MEMORY.md` registry, merged `raw_memories.md`, consolidated knowledge, and append-only explicit notes under `notes/`.
- Supports importing external memory snapshots under `imports/<name>/` (with a manifest and checksums) and searching them through `memory_search`.
- Exposes `memory_search`, `memory_read`, `memory_list`, `memory_status`, `memory_note`, `memory_ingest`, and `memory_consolidate` tools.

## Storage

Default root: `~/.dsh/memory/` (or `$DSH_HOME/memory/`). It contains:

- `memory_summary.md` — injected summary, head/tail truncated to `maxSummaryChars`.
- `MEMORY.md` — searchable registry of consolidated knowledge, notes, and session summaries.
- `raw_memories.md` — merged session digests.
- `consolidated.json` — model-merged knowledge (profile, preferences, workspace notes, reusable knowledge, failures, session insights).
- `rollout_summaries/` — one recap per session, deterministic or model-extracted.
- `notes/` — explicit notes written only when the user asks to remember, forget, or correct something.
- `imports/<name>/` — imported external memory snapshots, with `manifest.json` recording source, file counts, and checksums.
- `state.json` — ingestion, consolidation, and model-call bookkeeping.

## Importing external memory

Import selected files from another memory directory without touching the source:

```sh
node scripts/import-snapshot.mjs --name traecli \
  --source ~/.trae/cli/memories \
  --include memory_summary.md,MEMORY.md,extensions/ad_hoc,skills
```

Imported snapshots are copied under `imports/traecli/`, listed in `memory_summary.md` and `MEMORY.md`, searched by `memory_search` (scope `imports` or `all`), and included as excerpts in model consolidation input.

## Model extraction and consolidation

Stage 1 extraction turns one session digest into structured JSON (task, outcome, user requests, assistant outcomes, preferences, reusable knowledge, failures, references) through `ctx.llm.stream()`.

Stage 2 consolidation merges previous `consolidated.json`, explicit notes, and recent session extracts into updated knowledge, which is rendered into `memory_summary.md` and `MEMORY.md`.

Both stages fall back to deterministic summaries/consolidation when the model is unavailable, times out, or returns invalid JSON. Model calls are scheduled in the background after live turns and notes; `memory_ingest` and `memory_consolidate` run them synchronously when invoked.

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
```

Optional keys:

- Routes: `extractProvider`, `extractModel`, `consolidationProvider`, `consolidationModel`. If omitted, the session route or DSH default model selection is used.
- Budgets: `maxSummaryChars`, `maxSummaryNotes`, `maxSummarySessions`, `maxUserRequests`, `maxAssistantOutcomes`, `maxUserRequestChars`, `maxAssistantChars`, `maxLlmInputChars`, `maxLlmSummaries`, `maxLlmNotes`.
- Model controls: `llmTimeoutMs`, `extractMaxTokens`, `consolidateMaxTokens`, `llmExtract`, `llmConsolidate`.
- Session memory: `sessionMemory` (default true) enables automatic session summaries and the `memory_ingest` tool; set false for a knowledge-only profile.
- Import controls: `maxImportChars` bounds how much of each imported `memory_summary.md` / `MEMORY.md` is included in consolidation prompts.
- Paths: `rootPath`, `sessionsRoot`.

## Notes and limits

- Deterministic digests never call an LLM; model extraction is additive and can be disabled with `llmExtract: false`.
- The plugin never stores tool outputs; it stores user/assistant text with basic secret redaction plus tool names and file paths.
- Generated files (`memory_summary.md`, `MEMORY.md`, `raw_memories.md`) should not be edited directly. Add notes with `memory_note` or edit `notes/`, then run `memory_consolidate`.
- `memory_ingest` reads DSH `session.v4.jsonl.zstd` logs and requires Node.js with zstd support.

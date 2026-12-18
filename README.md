# DSH persistent memory

A Host-only DSH plugin that adds a Trae-CLI-like memory system to DeepSeek Harness:

- Injects a budgeted `memory_summary.md` into the system prompt with memory usage, citation, verification, and update rules.
- Records deterministic per-session recaps under `rollout_summaries/` when a turn ends (and ingests existing DSH session logs on demand).
- Maintains a searchable `MEMORY.md` registry, merged `raw_memories.md`, and append-only explicit notes under `notes/`.
- Exposes `memory_search`, `memory_read`, `memory_list`, `memory_status`, `memory_note`, and `memory_ingest` tools.

## Storage

Default root: `~/.dsh/memory/` (or `$DSH_HOME/memory/`). It contains:

- `memory_summary.md` — injected summary, head/tail truncated to `maxSummaryChars`.
- `MEMORY.md` — searchable registry of notes and session summaries.
- `raw_memories.md` — merged session digests.
- `rollout_summaries/` — one recap per session.
- `notes/` — explicit notes written only when the user asks to remember, forget, or correct something.
- `state.json` — ingestion and consolidation bookkeeping.

## Configuration

Plugin row config in `cordis.patch.yml`:

```yaml
- insert:
    - id: dsh-memory
      name: '@local/dsh-memory'
      config:
        maxSummaryChars: 12000
        autoSummarize: true
```

Optional keys: `rootPath`, `sessionsRoot`, `maxSummaryNotes`, `maxSummarySessions`, `maxUserRequests`, `maxAssistantOutcomes`, `maxUserRequestChars`, `maxAssistantChars`.

## Notes and limits

- Session recaps are deterministic digests (user requests, assistant outcomes, tool names, file paths) and do not call an LLM.
- The plugin never stores tool outputs; it stores user/assistant text with basic secret redaction plus tool names and file paths.
- Generated files (`memory_summary.md`, `MEMORY.md`, `raw_memories.md`) should not be edited directly. Add notes with `memory_note` or edit `notes/` and run consolidation.
- `memory_ingest` reads DSH `session.v4.jsonl.zstd` logs and requires Node.js with zstd support.

# Recall evaluation

Run:

```sh
npm run eval:recall
node scripts/eval-recall.mjs --json
```

Fixtures:

- `knowledge/` — three case files and one multi-entry pattern file used by the 12 queries in `queries.jsonl`.
- `notes.jsonl` — four explicit notes used to populate a temporary memory root for the 6 queries in `search-queries.jsonl`.

Metrics:

- `recall@1`, `recall@top`, `MRR` for the first expected entry/path.
- `avgInjectedChars`, `maxInjectedChars` for `buildRecallBlock`.

Measured on 2026-12-20 with the fixture in this directory:

| Metric | Before | After |
|---|---:|---:|
| Knowledge recall@1 | 91.7% | 100% |
| Knowledge MRR | 0.917 | 1.000 |
| Knowledge avg injected chars | 730 | 787 |
| Knowledge max injected chars | 1,420 | 1,516 |
| Memory search recall@1 | 0% | 100% |
| Memory search MRR | 0.417 | 1.000 |

The "before" column is the baseline before whole-card/pointer rendering, exact field matching, path-name search, heading context, and empty-line filtering. The injected block grows slightly because cards are now whole instead of truncated; it remains bounded by `recallMaxChars` (2,200 in this fixture).

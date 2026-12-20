# Recall evaluation

Run:

```sh
npm run eval:recall
node scripts/eval-recall.mjs --json
```

Fixtures:

- `knowledge/` — four case files and one multi-entry pattern file used by the 16 queries in `queries.jsonl`.
- `notes.jsonl` — five explicit notes used to populate a temporary memory root for the 10 queries in `search-queries.jsonl`.

Metrics:

- `recall@1`, `recall@top` (top 3 by default, printed as `recall@3`), `MRR` for the first expected entry/path.
- `avgInjectedChars`, `maxInjectedChars` for `buildRecallBlock`.

Measured on 2026-12-20 with the fixture in this directory, before and after the retrieval
upgrade (heading-path chunks, normalized identifier/trigram matching, RRF fusion, expanded
fixtures):

| Metric | Before | After |
|---|---:|---:|
| Knowledge recall@1 | 81.3% | 100% |
| Knowledge MRR | 0.813 | 1.000 |
| Knowledge avg injected chars | 765 | 966 |
| Knowledge max injected chars | 1,516 | 1,516 |
| Memory search recall@1 | 70.0% | 100% |
| Memory search MRR | 0.700 | 1.000 |

The "before" column is the expanded-fixture baseline before heading-path chunking,
identifier/trigram matching, and RRF fusion. Average injected characters rise because
queries that previously returned no results now return relevant cards; the maximum stays
within `recallMaxChars` (2,200 in this fixture). The earlier whole-card/pointer pass (12
knowledge queries and 6 search queries) took knowledge recall@1 from 91.7% to 100% and
search recall@1 from 0% to 100%.

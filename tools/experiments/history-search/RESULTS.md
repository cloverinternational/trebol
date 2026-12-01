# HistorySearch evaluation: results

Aggregate numbers only. Queries, labels and per-query output are in the ignored
`artifacts/history-search/`. Protocol: `PREREG.md` (three amendments, all committed before the
runs they affect, in the working repository's local history; the release squashes that history,
so the commit trail is not in the published one).

## Sealed set: 119 queries (90 T, 29 M), 45 query sessions, frozen 11.9 GB snapshot

Session-level nDCG@10, the decision metric after amendment 2.

| System | nDCG@10 | recall@5 | recall@10 |
|---|---|---|---|
| S0 current tool at `c377cde` | 0.000 | 0.000 | 0.000 |
| S1 `rg` term counts | 0.572 | 0.655 | 0.765 |
| FULL (complete, any-term, BM25, tool fields, phrase tier) | 0.683 | 0.790 | 0.899 |
| Shipped defaults (FULL without tool fields and phrase tier; post hoc) | 0.698 | 0.807 | 0.874 |
| Search subagent, first design (FULL + snapshot of 24 candidates) | 0.749 | 0.815 | 0.899 |

S0 completed 0 of 119 scans (`maxTotalBytes`).

| Comparison | Difference | 99.375% CI over queries | 99.375% CI over sessions | Decision |
|---|---|---|---|---|
| FULL − S0 | +0.683 | [+0.594, +0.767] | [+0.550, +0.808] | better |
| FULL − S1 | +0.111 | [+0.008, +0.220] | [+0.003, +0.229] | better |
| complete scan (FULL − A1) | +0.683 | [+0.592, +0.768] | [+0.542, +0.808] | kept |
| any-term match (FULL − A2) | +0.181 | [+0.097, +0.271] | [+0.104, +0.278] | kept |
| BM25 (FULL − A3) | +0.211 | [+0.128, +0.296] | [+0.111, +0.304] | kept |
| tool fields (FULL − A4) | −0.015 | [−0.088, +0.061] | [−0.101, +0.069] | dropped, no effect |
| phrase tier (FULL − A5) | −0.025 | [−0.058, +0.006] | [−0.067, +0.011] | dropped, no effect |
| subagent, first design − FULL | +0.065 | [+0.012, +0.124] | [+0.008, +0.138] | kept |

Entry level (descriptive): nDCG@10 0.014 for FULL and 0.088 for the first-design subagent. A gold
entry was among the three shown for its session in 12 of 107 found sessions (FULL) and 21 of 107
(subagent). With tool fields off it is 1 of 104: the gold entries are tool results.

By stratum, M alone (n = 29): FULL − S1 +0.201 [+0.052, +0.352]; tool fields +0.065
[−0.042, +0.171], insufficient data; subagent − FULL −0.020 [−0.085, +0.038].

## The shipped subagent was not the preregistered one

The preregistered subagent received a pre-built snapshot. The shipped one (search / read /
submit, requested by the user) was run on the sealed set afterwards and stopped at 80 of 119
queries. On those 80, against the first design on the same 80:

| | first design | search / read / submit |
|---|---|---|
| submitted a result | 71 of 80 | 80 of 80 |
| median seconds | 27.2 | 14.8 |
| median input tokens summed over turns | 189,226 | 54,967 |
| session nDCG@10 (FULL on these 80: 0.689) | 0.739 | 0.779 |
| difference from FULL, 99.375% CI over queries | +0.050 [−0.012, +0.121] | +0.090 [+0.016, +0.175] |

This comparison is post hoc and partial. For the shipped design, median fresh input was 19,955
tokens, cached input 22,456, peak context 12,810, output 1,893, over 7 model turns
(`clover-plexus/glm-5p3-flash`).

## Checks

- Index equivalence: the indexed exact matcher returned the same results as the old code with an
  unbounded raw scan on 30 of 30 calls, for index version 1 (178 ms against 30.8 s median) and
  again for version 2 as merged (187 ms against 27.9 s).
- rg differential oracle, 200 exact strings from message text: rg found 1,039 (string, session)
  hits; exact search returned 337. All 702 gaps are explained: 583 occur only in bookkeeping,
  system prompts, reasoning or images, 119 only in tool calls or results. Unexplained: 0. Ranked
  top 50 contained 557 of the 1,039.
- Determinism: 101 calls, two processes, identical SHA-256 (subagent off).
- Redaction canaries (licence key, SSH private key, GitHub, OpenAI, Slack, AWS, JWT, password):
  none in search, read, segment, regex or subagent tool output, and none in files outside the
  session store and index during the real-Pi run. The canary test first failed: previews and
  segment output leaked five families in the existing code; fixed in `history-matching.ts`.
- Mutants: 28 of 28 killed (`mutation-check.mjs`).
- Real Pi, scripted provider, 8 synthetic tasks: baseline 0/8, indexed exact matcher 1/8, ranked
  8/8 with tool fields on (before they were dropped from the default). Re-run on the release
  with the shipped defaults and the subagent off: ranked 6/8. The two misses are the tasks whose
  answer sits only in a tool result with none of the query words in user or assistant text, which
  is the case the subagent, whose own search covers tool results, exists for.
- Latency, all-workspace ranked query, subagent off: index build plus first query 3.0 s; warm
  median 196 ms; tier page cache dropped 246 ms; under `CPUQuota=50%`, `MemoryMax=1G` 519 ms warm
  and 9.0 s for a build from scratch with the raw files' page cache dropped. Index 87 MB on disk
  (9.2 MB prose, 77 MB full) for 11.9 GB raw. Every run complete.
- Reads until a gold entry (one search with limit 50, then up to 5 `entry_id` reads): reached in
  23 of 119, median 2 calls and about 17,000 estimated tokens, most of it the 50-result search.
  S0 returned no result to read for any query.

## Decisions

- Index: required. A complete raw scan, even skipping bookkeeping lines before parsing, takes
  4.8 s warm against a 2 s threshold; the indexed path meets every threshold.
- Language: TypeScript. It meets the thresholds; no Rust toolchain is installed, so a native
  path and its N-API cost were not measured.
- Field selection: typed JSON kept; 0 malformed calls in the census.
- Not built, no failure to fix: fuzzy matching, spill (history output is capped at 64 KiB, below
  the 100 KB spill threshold), a branch level, embedding fusion.

## Deviations from the preregistration

1. The shipped subagent is a different design from the one preregistered; see above.
2. After the sealed run, documents for the history tools' own calls were excluded and redaction
   was widened. Re-running the arms changed no reported metric at three decimals; session order
   was identical for 97 of 119 queries.
3. The shipped default (prose fields, no phrase tier) is a combination that was not itself an
   arm; its row above is post hoc.
4. The real-Pi A/B fixtures were written by the author of the ranker.
6. The shipped subagent was verified end to end through real Pi (`tools/e2e/history-search-agent.mjs`,
   scripted, and once with the child on `clover-plexus/glm-5p3-flash`), not on the sealed set through the tool.
5. Cold latency was measured by dropping page cache per file, not with a system-wide flush.

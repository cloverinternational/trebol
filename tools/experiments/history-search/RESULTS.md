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

The preregistered subagent received a pre-built snapshot. The shipped one (search / read / submit,
requested by the user) was run on the same sealed set afterwards: 80 queries before the release,
the remaining 39 after it, with the same harness and model (`clover-plexus/glm-5p3-flash`). The
comparison is post hoc.

| All 119 queries | first design | search / read / submit (shipped) |
|---|---|---|
| submitted a result | 104 of 119 | 119 of 119 |
| median / 90th percentile seconds | 26.2 / 45.0 | 12.6 / 21.3 |
| median input tokens summed over turns | 179,803 | 53,062 |
| median output tokens | 4,475 | 1,821 |
| session nDCG@10 (FULL: 0.683) | 0.749 | 0.792 |
| difference from FULL, 99.375% CI over queries | +0.065 [+0.012, +0.124] | +0.109 [+0.044, +0.181] |
| same, over sessions | [+0.008, +0.138] | [+0.028, +0.204] |
| entry nDCG@10 (FULL: 0.014) | 0.088 | 0.116 |
| gold entry shown in its session's top 3 | 21 of 107 | 28 of 110 |

For the shipped design the median fresh input was 13,902 tokens, cached input 28,928, peak context
12,310, over 7 model turns. By stratum: T +0.135 [+0.053, +0.219]; M +0.030 [-0.057, +0.158],
insufficient data.

## Confirmatory test of the shipped subagent (preregistered)

`PREREG-confirm.md`, committed before the gold was judged; the verified set's hash was committed
before either system ran. Fresh queries from the unused dev split: 84 (66 T, 18 M), 103 gold pairs,
36 query sessions; second-pass kappa 0.626 [0.429, 0.799]. One hypothesis, 95% intervals.

| n = 84 | ranker | shipped subagent |
|---|---|---|
| session nDCG@10 | 0.684 | 0.819 |
| recall@5 / @10 | 0.869 / 0.929 | 0.917 / 0.940 |
| entry nDCG@10 | 0.081 | 0.163 |
| gold entry shown in its session's top 3 | 16 of 78 | 24 of 79 |

Difference in session nDCG@10: **+0.135**, 95% CI [+0.075, +0.195] over queries and
[+0.053, +0.203] over sessions. Both exclude zero: **confirmed**. The subagent submitted on 84 of
84 runs (81 with entries, 3 "nothing found"); median 10.8 s, 90th percentile 15.4 s, median fresh
input 12,325 tokens, cached 35,584, output 1,685. By stratum, without decisions: T +0.153
[+0.087, +0.224]; M +0.066 [-0.056, +0.186] on 18 queries, which cannot settle anything.
For reference the shipped default ranker (prose fields, no phrase tier) scores 0.732 here.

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
  With the subagent on, as shipped, and its child on `clover-plexus/glm-5p3-flash`
  (`history-search-ab.mjs --live`): 8/8, one tool call each, 2.6 to 10.5 s per task.
- Unprompted use, real model, whole Trebol package loaded, synthetic store, six prompts that refer
  to earlier work without naming a tool (`tools/e2e/history-search-unprompted.mjs`,
  `clover-plexus/glm-5p3-flash`): HistorySearch called in 6 of 6, correct answer in 6 of 6,
  `memory_history` also called in 5, raw session files read in 0, median 12 s. One model, six
  synthetic tasks, one run each. Repeated with ten such prompts and four control prompts that
  refer to no earlier work, two runs each: HistorySearch called for 20 of 20 referring prompts,
  20 of 20 answered correctly, `memory_history` also called in 16, raw session files read in 0;
  HistorySearch called for 0 of 8 control prompts; median 11 s. A second model could not be
  measured: at the time of the run the gateway had no healthy target for
  `clover-plexus-anthropic/claude-haiku-5-5` (28 of 28 runs errored before the model answered), nor
  for `claude-opus-5-5`, `sol` or `gpt-54-mini`, and `deepinfer` refused the connection. So this
  remains a one-model result on synthetic tasks.
- `/reload`, typed into Pi's terminal UI in a pseudo-terminal (`tools/e2e/hook-state-reload.py`):
  a hook toggle survives it and the hook engine keeps running (76 executions before, 153 after, four
  hook-state entries totalling 5.2 KB). The same script on the code from before the turn-counter
  fix: 76 before, 77 after.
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

1. The shipped subagent is a different design from the one preregistered in `PREREG.md`; its sealed-set
   numbers are post hoc. The confirmatory test above was preregistered separately and is not.
2. After the sealed run, documents for the history tools' own calls were excluded and redaction
   was widened. Re-running the arms changed no reported metric at three decimals; session order
   was identical for 97 of 119 queries.
3. The shipped default (prose fields, no phrase tier) is a combination that was not itself an
   arm; its row above is post hoc.
4. The real-Pi A/B fixtures were written by the author of the ranker.
6. The shipped subagent's sealed-set numbers come from the evaluation harness, which calls the same
   parent function and child worker as the tool but scopes each query (as-of time, calling session
   excluded, TaskManage entries excluded for T). The tool has no such scoping parameters, so the sealed
   set cannot be run through the tool itself; the tool path is covered by the end-to-end checks.
5. Cold latency was measured by dropping page cache per file, not with a system-wide flush.

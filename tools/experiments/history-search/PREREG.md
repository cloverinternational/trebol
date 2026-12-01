# HistorySearch evaluation: preregistration

Committed before any system (baseline or candidate) is run on the sealed set.
No corpus text, query text or labels appear in tracked files; they live in the
ignored `artifacts/history-search/`. Hashes below pin them.

## 1. What was already known when this was written (disclosed)

- Phase 1 census on the frozen snapshot (manifest sha256
  `7db7ce219089335e1ffbe6d1e65e7b885f851a1e5ff51818f2b097ce7c4dd8ad`, 269 files): 12 real
  HistorySearch/HistoryGet calls; 10 of 11 searches incomplete (`maxTotalBytes`); 4 recall
  misses, 3 caused by the all-terms-in-prose predicate, 1 by the budget; 0 malformed calls.
- The opportunity population in the request (user messages that refer to past work) is empty:
  0 of 740 strict, 2 lenient. **The evaluated population is therefore redefined, after seeing
  that result**, as retrieval needs that the sessions themselves document (section 2).
- The author has read the current implementation and the 12 calls, and has written (not run on
  sealed data) the ranking module. No candidate has been run on sealed or dev queries.

## 2. Sealed set

Gold candidates come from session structure only, never from matching query words:

- **T** — a TaskManage answer whose `evidence` cites `tool:<Name>` (the latest result of that tool
  before the completing call, resolved exactly as `.pi/lib/state/answer-evidence.ts` does).
  Query = the task question text, written when the task was created. Gold = the cited entry.
  Citations with an explicit `#n` are excluded: a blind check found them no better than random
  same-session entries (15/40 relevant against 13/40 for decoys).
- **M** — a real `memory_history` search/recall/ask query issued by an agent, whose returned
  records cite `<earlier-session>.jsonl#<entry>`. Query = that query. Gold = the cited entries in
  sessions that started before the call. Evaluated as-of: only sessions that started before the
  call, and never the calling session, count as results.

Split by `sha256("split-v1:" + session)`: odd first nibble = sealed. Sealed candidates: all 45 M
queries (at most 6 gold each) and a seeded random 150 of 362 T queries; 343 pairs plus 44 decoys.
Every pair was judged blind (yes / partial / no) by a model that saw only question and entry.
Kept: yes (gain 2) and partial (gain 1).

| | judged relevant | decoys judged relevant |
|---|---|---|
| T | 93/157 (0.59) | 6/35 (0.17) |
| M | 70/186 (0.38) | 1/9 (0.11) |

Blind second pass by a different model on a random 120 items: 3-way agreement 98/120, Cohen's
kappa 0.660 [0.532, 0.776]; relevant-vs-not 107/120, kappa 0.774 [0.647, 0.880].

**Verified sealed set: 119 queries (90 T, 29 M), 163 gold pairs, 45 query sessions.**
`gold-sealed-verified.json` sha256 `f9d86345cca2cc756f23aae2c7f5d8b4f90d8e42da721b40f23f4706e025e18c`
(candidates before judging: `gold-sealed.json` sha256
`93dd28e73780b782f8c0a60dbb0a52116f00e940d8fac97033b105f59187bfc5`). The dev split
(`gold-dev.json`, unverified) is used only for smoke tests; no parameter is tuned on it.

Known limits of this gold, stated now: (a) T queries are task questions, a proxy for what an
agent would ask of history, and their gold lies in the query's own session; (b) M gold was
surfaced by another retriever (`memory_history`), so it favours entries that retriever can reach;
(c) relevance is a model judgement with kappa 0.77, not human; (d) other relevant entries are
unlabelled, so absolute scores are lower bounds and only paired differences are interpreted.

## 3. Systems

All run over `artifacts/history-search/snapshot/main` with all-workspace scope.

- **S0 current tool**: `historySearch` at commit `c377cde`, `{query, scope:"all", limit:50,
  snippet:true}`. Session-level output only.
- **S1 rg**: for each query term (the candidate's own tokenizer), `rg -c -i -F <term>` over the
  raw files; sessions ranked by distinct terms matched, then total matching lines, then path.
  Session-level only.
- **FULL candidate**: complete scan, any-term match, BM25 over entries, tool-call and
  tool-result fields included, whole-phrase tier first.
- **Ablations**, each FULL with one part removed:
  A1 `-complete` (the 256 MiB raw-byte budget in discovery order);
  A2 `-any` (every term must occur somewhere in the session);
  A3 `-bm25` (distinct-term count, newest first);
  A4 `-toolfields` (user/assistant text and titles only);
  A5 `-phrase` (no phrase tier).
- **AGENT arm** (added at the user's request after Phase 1): an isolated Pi child
  (`clover-plexus/luna`, 45 s limit, at most 12 tool calls) that sees FULL's top 24 entries and
  the outlines of their sessions, may read entries, and returns at most 5 entry ids. Its ranking
  is its selection in order, followed by FULL's remaining order. One run per query.
- **Outline arm** (tokens metric only): FULL followed by `HistoryGet` with `entry_id`.

## 4. Metrics

Gains: 2 / 1 as judged; unlabelled = 0.
- Entry level (FULL, ablations, AGENT): results flattened as sessions in rank order, at most 3
  entries per session in rank order, first 10. nDCG@10, recall@5, recall@10 (any gold in top k).
- Session level (S0, S1 against FULL): a session's gain is its best gold entry. Same three.
- For M queries, results from sessions that started at or after the call, or from the calling
  session, are removed before truncation, for every system.
- **Primary metric: nDCG@10** (entry level for ablations and AGENT; session level for S0 and S1).
- Cost: for S0 and the outline arm, tool calls and estimated tokens (UTF-8 bytes / 4 of tool
  output) until a gold entry id is among messages returned by `HistoryGet`. Fixed policy: one
  HistorySearch, then HistoryGet on results in rank order with default parameters (S0) or with
  `entry_id` (candidate), at most 5 reads; failure is censored at the total spent.
- AGENT additionally: wall time and child model tokens per query.
- Latency: cold (page cache dropped per file with `dd iflag=nocache`) and warm, median of 5;
  index size on disk.

## 5. Analysis and decision rules

- Paired bootstrap over queries, 10,000 resamples, seed 20261201, percentile intervals.
  Sensitivity analysis: the same with whole query sessions resampled (45 clusters). A decision
  needs both intervals to agree.
- Family: FULL-S0, FULL-S1, FULL-A1..A5, AGENT-FULL = 8 comparisons. Bonferroni: decisions use
  99.375% intervals; 95% intervals are reported beside them.
- **A component is kept only if FULL minus its ablation has an interval that excludes zero and is
  positive. Otherwise it is dropped**, and reported as "no effect" if the interval half-width is
  at most 0.10 and as "insufficient data" otherwise.
- AGENT is kept only if AGENT minus FULL excludes zero and is positive; its cost is reported
  either way. It is exempt from the byte-identical determinism check; that is reported.
- Minimum detectable effect, assuming a paired-difference SD of 0.40 in nDCG@10, 80% power and
  the corrected two-sided level (z = 2.73 + 0.84): **0.13 at n = 119**, 0.21 if the 45 sessions
  are the effective sample, 0.27 for M alone (n = 29). Effects below these may be real and
  undetected. T and M are also reported separately, without decisions.
- Index/scan decision: a persistent index is required only if a complete scan without it fails
  any of: complete = true on the full snapshot; warm median at most 2 s; cold at most 10 s;
  complete within the 30 s deadline under `CPUQuota=50%`, `MemoryMax=1G`.
- Language: TypeScript unless the TypeScript path fails the thresholds above and a native path
  would meet them. No Rust toolchain is installed on this machine, so the N-API crossing cost
  cannot be measured here and is reported as not measured.

## 6. Other checks (pass/fail, no statistics)

- rg differential oracle: for 200 seeded exact strings sampled from message text in the
  snapshot, every session rg finds must be returned by the candidate's phrase search; each gap is
  listed with its cause.
- Redaction canaries in fixture sessions (license key, SSH private key, token patterns): none may
  appear in results or any spill file.
- Mutation checks on ranker and redaction filter: every mutant must fail a test.
- Determinism: two runs over the snapshot, byte-identical output (deterministic paths only).
- Downstream A/B through real Pi with a scripted provider on fixture sessions. The scripted
  provider cannot show whether a model chooses the tool unprompted; that is reported as not
  verified.

## 7. Not built, because Phase 1 gives no failure to fix

Fuzzy/typo matching; a GraphQL-like field selector (0 malformed calls with typed JSON); spill
through `swarm-toolout.ts` (largest observed result 14 KB against a 64 KiB cap); a branch level
in the outline (36 branch points in 196 sessions); embedding fusion.

Any deviation from this file is listed in the final report.

## 8. Amendments made before any run on the sealed set

Both follow a smoke test of the harness on 20 **dev** queries with unverified gold (no sealed
query, and no verified gold, was touched). Committed before the sealed run.

1. **Query-source leakage (T).** A T query is the text of a TaskManage question, and that text is
   stored verbatim in the TaskManage calls and results of the session. Those entries would rank
   first for every T query and make the task trivial. For T queries, entries whose tool is
   `TaskManage` are removed from the candidate corpus of FULL and every ablation. S0 and S1 are
   left as they are, which favours them on T.
2. **Primary metric level.** On the smoke test, entry-level nDCG@10 was 0.000 for every arm: one
   labelled entry among roughly 44,000, with other equally relevant entries unlabelled, is at the
   floor and cannot separate arms. **All decisions (baselines, ablations, AGENT) therefore use
   session-level nDCG@10.** Entry-level nDCG@10/recall is still reported for every arm, without
   decisions, together with one added descriptive number: how often a gold entry is among the
   three entries shown for its session when that session is in the top 10.

The family size (8), the intervals, the drop rule and the minimum detectable effects are unchanged.
3. **AGENT model.** At the user's instruction the search subagent runs on
   `clover-plexus/glm-5p3-flash`, not `clover-plexus/luna`. Made before the AGENT arm was built
   or run. (The deterministic sealed run had started; it does not depend on this.)

# HistorySearch subagent: confirmatory preregistration

Committed before the confirmatory gold is judged and before any system is run on it.

## Why

The shipped search subagent (search / read / submit) replaced the preregistered design after the
sealed set was unblinded, so its result there (`RESULTS.md`) is post hoc. This is one planned,
single-hypothesis test of the shipped design on queries it has never been run on.

## Fixed in advance

- **Systems.** RANKER: `createHistoryRanker(query, { fields: "all", phraseFirst: true })` over the
  frozen snapshot (the same configuration the subagent was compared with before). SUBAGENT:
  `searchHistoryWithAgent` at commit `fb519c7`, child model `clover-plexus/glm-5p3-flash`, one run
  per query, its ranking being its submitted entries' sessions in order followed by RANKER's order.
  A run that submits nothing falls back to RANKER's order. No code in `.pi/lib/tools/history-*`
  changes between this commit and the run.
- **Data.** The frozen snapshot (manifest sha256 `7db7ce21…c4dd8ad`). Candidates are the dev split of
  the session-derived gold (`sha256("split-v1:" + session)` even first nibble), minus the 22 dev
  queries already used to smoke-test the harness: all 36 remaining M queries (at most 6 gold each)
  and a seeded random 110 T queries with a latest-result citation. 254 candidate pairs plus decoys,
  judged blind as in the first study (yes = gain 2, partial = gain 1, no = dropped); a different
  model re-judges a random 70. The hash of the verified set is recorded in a second commit before
  any system runs. Disclosure: aggregate metrics of the ranker on 20 other dev queries with
  unverified gold were seen during harness development; no subagent result on any dev query exists.
- **Rules carried over.** M queries are evaluated as-of (sessions that started before the call,
  never the calling session). For T queries, TaskManage entries are not candidates.
- **Hypothesis and metric.** SUBAGENT minus RANKER in session-level nDCG@10 is positive.
- **Analysis.** Paired bootstrap, 10,000 resamples, seed 20261201, 95% percentile interval, over
  queries and again over query sessions. One comparison, no correction.
- **Decision.** Confirmed if both intervals exclude zero and are positive. Not confirmed otherwise,
  reported as "no effect" if the wider half-width is at most 0.10 and "insufficient data" if not.
  Either outcome is reported; the subagent stays the default only if confirmed, and otherwise the
  default becomes `agent: false`.
- **Also reported, without decisions.** recall@5/@10, entry-level nDCG@10, how often a gold entry is
  among the three shown for its session, submission rate, seconds, tokens; T and M separately; the
  shipped default ranker (prose fields, no phrase tier) for reference.
- **Power.** With a paired-difference SD of 0.35 (0.30 observed on the sealed set), 80% power and a
  two-sided 5% level, the minimum detectable effect is 0.11 at n = 80 and 0.14 at n = 50.

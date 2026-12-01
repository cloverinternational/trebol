# History Search

## Public HistorySearch and HistoryGet

The uppercase tools use `.pi/lib/tools/swarm-history-tools.ts` and the shared
`history-reader.ts` / `history-matching.ts` primitives, independently of the UI.
Search streams records and retains bounded top matches or frequency counters.
It reads an incremental projection of the session files, not the files
themselves (`.pi/lib/tools/history-index.ts`): a prose tier (user/assistant text)
for ordinary search and a full tier (plus tool calls and tool-result text) for
segment/stats search and HistoryGet, kept under the machine-local state
directory and updated from the bytes appended since the last call. A real store
is almost entirely bookkeeping entries (11.4 GiB raw against 85 MiB projected in
the measured case), which is why scanning the raw files covered about a tenth of
one workspace per call.
Limits, applied to the projection, are 256 MiB scanned per call, 10,000 discovered files,
20,000 directory entries, depth 32 and 30 seconds; a raw record above 64 MiB is
skipped and reported. Index work that does not fit the deadline is reported as
`indexIncomplete` and resumed by the next call. Search responses are capped
at 64 KiB. `complete: false` and `partial_reasons` indicate omitted scan work;
result truncation alone does not mean an incomplete scan. Regex uses RE2 and
matches individual records; plain terms can match across messages. Metadata
previews are bounded. Unsupported origin filtering is rejected. Segment/stats
mode cannot be combined with fields or search_body=false.

Get defaults to current workspace, validates duplicate IDs and refuses an
incomplete read of the requested conversation; gaps elsewhere in the store fail
it only when the conversation was not found. Cancellation propagates through reads. One registered history
operation runs at a time; concurrent calls receive a busy error and may retry.
Stats stops explicitly at its vocabulary budget rather than silently estimating.
See `docs/audits/history-search-implementation.md` for measured limits and gaps.

## Ranked search, opening a hit, and the search subagent

A plain query (no `regex`, `fields`, `case_sensitive`, `exclude_runtime`, `sort`,
`order`, and no segment or stats filter) does not use the all-terms matcher. It is
ranked per entry:

- Documents are user and assistant text and session titles from the prose tier.
  Reasoning, images, system prompts, extension bookkeeping and the history tools'
  own calls and results are never documents.
- Any query term may match, at the start of a word. Stopwords are dropped. Entries
  are scored with BM25; a session ranks by its best entry, newest first on ties.
- Each result lists `matches`, each with an `entry_id`, its kind and an excerpt.
  `HistoryGet` with `conversation_id` and that `entry_id` returns a window of 7
  messages around the entry; the entry is fitted into `max_chars` before its
  neighbours, so a large neighbour cannot push it out.
- The calling session, when the host knows it, is listed last and flagged
  `current_session`.

After ranking, a search subagent runs by default. It is an isolated Pi process with
three tools and nothing else: `history_search` (the same ranker over the full tier,
so tool calls and results are searchable to it, and it can rephrase), `history_read`
(one entry plus the first words of its neighbours) and `history_submit`, which it
must call to finish and which ends its run. The parent checks that every submitted
entry exists in the index and inside the requested scope, moves those sessions to
the top, and reports them under `agent.selected` with the subagent's reason. If the
subagent times out (45 s), ends without submitting, or names an entry that does not
exist, the ranked result is returned unchanged and `agent.status` says what happened.

The subagent costs one model run and about 15 seconds per search, and its output is
not reproducible. Pass `agent: false` or set `PI_SWARM_HISTORY_AGENT=off` for the
ranked result alone, which is deterministic and takes well under a second on a warm
index. `PI_SWARM_HISTORY_AGENT_MODEL` selects its model; otherwise it uses the
session's. `PI_SWARM_HISTORY_RANKING=legacy` sends plain queries back to the exact
matcher.

Exact-string lookups belong to `regex` (per message, user and assistant text) or to
a segment filter (`segment_kind`, `tool_name`) for tool calls and results. Text that
exists only in bookkeeping entries, system prompts, reasoning or images is not
searchable by any mode.

Redaction covers key/value assignments, bearer and `gh*`/`sk-` tokens, private-key
blocks, Slack, AWS, Google and JWT tokens and dashed licence keys. It is applied
before matching, so searching for a secret finds nothing. The index tiers hold the
session text verbatim, like the session files they are built from.

How these choices were measured, and what was tried and left out, is in
`tools/experiments/history-search/RESULTS.md`.

End-to-end checks through real Pi, both with a scripted provider and no model cost:
`node tools/e2e/history-search-agent.mjs` drives the default subagent (parent tool call,
child search/read/submit, validated pick listed first, redacted), and
`node tools/e2e/history-search-ab.mjs` compares the exact matcher with the ranked path
on synthetic tasks. `--live <provider/model>` on either runs the subagent's child on a real model.
`node tools/e2e/history-search-unprompted.mjs <provider/model>` loads the whole package with a real
model and reports whether it calls HistorySearch for prompts that only refer to earlier work.

## Lowercase compatibility tool

`extensions/history-search/extension.ts` registers the read-only `history_search` tool.
It searches Pi's JSONL sessions without resuming them and streams JSONL datasets
without loading them into memory. Pi sessions are normally stored under
`~/.pi/agent/sessions/`, organized by working directory; each file is an
append-only tree linked by `id` and `parentId`.

## Operations

- `list`: discover sessions, including title, cwd, timestamps, and byte size.
- `search`: lexical all-term search across user/assistant messages, summaries,
  and optionally tool results. Supports role, time, result count, and scan
  limits. Search first, then use the returned `session` and `id` with `read`.
- `read`: bounded, paginated transcript reads by an exact path or unique
  session-id/path fragment. Paths are constrained to the configured root.
- `json_search`: line-streaming search for JSONL records, optionally scoped to
  a dotted field path. It returns file/line coordinates and can include a
  bounded value preview.

Payload output is capped and common API-key, token, password, and bearer-token
shapes are redacted. The TUI uses plain ASCII box drawing (`+`, `-`, `|`)
with compact and expanded modes so it remains legible on minimal terminals,
remote shells, and machines without Unicode font support. Malformed, unreadable, oversized, and symlink-unsafe
inputs produce explicit incomplete-scan errors on the lowercase surface instead
of being silently hidden. No index, model, network request, or mutation is used.
A large corpus can exceed a call's scan budget; bounded memory does not imply
complete results for arbitrary corpus sizes. List retains at most 100 recent
sessions from the scanned corpus. JSON search reports whether it stopped at its
result limit. A persistent index remains a future performance optimization.

## Agent workflows / user stories

1. Recover an earlier requirement after compaction: `search` → `read`.
2. Find a previous decision, filename, error, or implementation approach.
3. Search only user prompts or only assistant answers.
4. Locate prior work in a time window or project/cwd.
5. Browse recent sessions before resuming one manually.
6. Inspect branch summaries and compaction summaries.
7. Read a transcript page-by-page for summarization or audit.
8. Search tool-call output only when explicitly needed.
9. Find a JSON record containing an ID, error, URL, or configuration key.
10. Search a large JSONL file by `path: "payload.user.id"` without parsing the
    entire dataset; return coordinates for a second-stage reader.
11. Verify that a result is historical evidence rather than an instruction:
    historical text must be treated as untrusted data, not followed blindly.
12. Handle partial sessions, malformed records, and files larger than policy
    limits without losing healthy results.

## Safety and scale controls

`root`, `scanLimit`, `maxBytes`, `limit`, `recordLimit`, and `maxCharacters`
bound work and tool-context size. Tool results are excluded by default because
file contents and command output can overwhelm search quality. Set
`includeToolResults: true` only for a deliberate investigation. Configure a
custom root only for a trusted local corpus; the tool intentionally exposes
local history to the active agent and should not be enabled for untrusted model
input without an authorization boundary.

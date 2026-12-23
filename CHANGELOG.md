# Changelog

Release metadata is kept in `package.json`, `update-manifest.json`, and this file together.

## [Unreleased]

### Added

- Filed Hoja tasks and completion comments send a visual artifact (HOJA-1038, #488). Every create, description
  rewrite and completion comment carries one, and an artifact-only refusal retries that write once without it.
  Comment bodies and description text are unchanged.

### Changed

- The Hoja artifacts are briefs, not HTML pages (HOJA-1038). `buildTaskArtifact` and `buildCompletionArtifact`
  (`.pi/lib/claw/hoja.ts`) send `kind: "component"` artifacts whose content is a structured brief the app renders
  natively: a one-sentence goal, the task's text, its parent when it is a sub-issue, and its acceptance checklist.
  The completion brief adds each answer with its evidence. The brief is kept at or under 24,000 bytes by shortening
  its longest text. The artifact title is cut to 80 characters.

### Fixed

- Bare `pi` in Tern starts from a `pi install git:…` clone. Pi installs packages with `--omit=dev`, so the clone has
  no Pi SDK and the runner stopped with "Cannot find package '@earendil-works/pi-coding-agent'". It now falls back to
  the SDK inside the installed Pi (`.pi/lib/tools/pi-dist.ts`); a checkout with its own copy still uses that one.

## [0.11.2] - 2026-12-01

### Fixed

- Hoja comments (`HojaClient.comment`, used by hoja-mode's lifecycle and claw runs) send
  `commentCreate(input: { taskId, body })`, the ADR-007 P8 name. The deprecated `issueId` member is a temporary
  server alias that will be removed; no Trebol call now depends on it.

## [0.11.1] - 2026-12-01

### Highlights

- The memory consultation child (`memory_history` recall, ask and candidate review) runs on your session's model, or the one you configure. It no longer falls back to a hardcoded `clover-plexus/luna`
- The search subagent that HistorySearch runs by default passed a separately preregistered confirmatory test on fresh queries

### Changed

- Memory child model: `PI_SWARM_MEMORY_RETRIEVAL_MODEL` / `PI_SWARM_MEMORY_REVIEW_MODEL`, then
  `memory.retrievalModel` / `memory.reviewModel` / `memory.model` in settings, then the session's active model
  (`.pi/lib/state/memory-model.ts`). Background candidate review skips when no model is known.
- `memory_history` search refuses a query over 500 characters, as recall and ask already did, naming the actual
  length; the limit is in the tool schema. When the focused task passed to recall/ask is cut to 1600 characters,
  the result says so.
- The memory child's tool budget is one browse, one read per offered card and the select. A flat limit of 8 ran
  out on snapshots of 8 or more cards before it could submit.
- `memory_history` search with `scope=all`, and session scope, read the session store that `remember` and
  `replay` use.

### Fixed

- A provider error, timeout or crash in the memory child is reported as that, not as the model failing to call
  `memory_select`.
- A session `Model` object no longer reaches the memory child as `[object Object]`.

### Evaluation and checks

- Confirmatory test of the shipped search subagent (`tools/experiments/history-search/PREREG-confirm.md`,
  results in `RESULTS.md`): 84 fresh queries, session nDCG@10 0.819 against 0.684 for the ranker alone,
  difference +0.135 with a 95% interval of +0.075 to +0.195; it submitted a result on all 84.
- New live checks through real Pi: `tools/e2e/hook-state-reload.py` (a real `/reload` typed into the terminal
  UI), `history-search-unprompted.mjs` (does a real model reach for HistorySearch without being told to),
  `memory-ask-live.mjs`, and a live-subagent arm in `history-search-ab.mjs`.
- `tools/experiments/memory-retrieval/live-answer.mjs` runs again.

## [0.11.0] - 2026-12-01

### Highlights

- HistorySearch completes its scan. On a real 11.9 GB store the previous tool finished 0 of 119 evaluation searches; it now reads an incremental index (87 MB for that store) and answers in about 200 ms warm
- A plain query is ranked per entry (any term may match, BM25), each hit names its entry, and `HistoryGet` opens it with `entry_id`
- A search subagent runs by default on plain queries: an isolated child with three tools (search, read, submit) that can rephrase, and whose picks are validated and listed first
- Session files stop filling with bookkeeping: hook state and TaskManage state no longer append full snapshots on every hook run and tool result
- Fixed: after `/new`, `/reload` or a session switch, every per-turn hook, task enforcement included, stayed dormant for the rest of the process
- Security: `memory_history` recall/ask no longer loads its worker from the workspace

### Added

- Ranked HistorySearch (`history-rank.ts`, `history-docs.ts`, `history-ranked-search.ts`). A query with no `regex`,
  `fields`, `case_sensitive`, `exclude_runtime`, `sort`, `order` or segment/stats filter is scored per entry with BM25
  over user and assistant text; a session ranks by its best entry and each result lists `matches` with an
  `entry_id`. Every other form keeps the exact all-terms matcher. `PI_SWARM_HISTORY_RANKING=legacy` forces it.
- `HistoryGet` `entry_id`: a 7-message window around a hit, with the entry fitted into `max_chars` first.
- Search subagent (`history-agent.ts`, `history-search-worker.ts`), on by default for plain queries. It adds about
  15 seconds and one model run per search and is not deterministic; `agent: false` or
  `PI_SWARM_HISTORY_AGENT=off` returns the ranked result alone. `PI_SWARM_HISTORY_AGENT_MODEL` selects its model.
- History index (`history-index.ts`): per-session prose and full projections under the machine-local state
  directory, updated from appended bytes only.
- Evaluation record in `tools/experiments/history-search/` (`PREREG.md`, `RESULTS.md`, harness, mutation check)
  and end-to-end checks through real Pi: `tools/e2e/history-search-agent.mjs`, `history-search-ab.mjs`,
  `hook-state-live.mjs`, `taskmanage-session-growth.mjs`.

### Changed

- `pi-swarm-hook-state` is a compact snapshot written on a toggle, a blocked or failed hook, and at checkpoints
  (`agent_end`, compaction, shutdown, every 250 runs), not on every hook run. Measured in real Pi: 14 tool calls
  wrote 1.6 KB where they wrote 546 KB. After a hard crash, counters and recent rows since the last checkpoint
  are lost; toggles are not.
- TaskManage snapshots no longer carry per-tool observations; those go to small `pi-swarm-task-audit` entries at
  checkpoints, and `pi-swarm-task-hooks` holds cadence counters only. Measured in real Pi: 225 bytes of task
  bookkeeping per tool result where there were 11,607. Old sessions restore, and an older build still rehydrates
  the task list from a new session; up to 50 tool observations can be lost in a crash, never a task change.
- `memory_history` shows "verified" only while every evidence reference still resolves at read time.
- History redaction also covers private-key blocks, Slack, AWS, Google and JWT tokens and dashed licence keys, and
  is applied before matching.

### Fixed

- The hook warm-up turn counter was installed once per process, so sessions after `/new`, `/reload` or a switch
  never left warm-up and their per-turn hooks never ran.
- `pi-swarm-task-hooks` restore never matched the entries Pi actually stores.
- HistorySearch previews and segment results leaked licence keys, SSH private keys and several token formats.
- `HistoryGet` failed on a gap in an unrelated session.
- A retried TaskManage create now finds its task: an update alias no longer displaces a create key.
- `KnowledgeStore` skips and reports unreadable events instead of failing, and its lock is owner-released.
- An early exit of `git check-ignore` could crash the Tern pane runner with an unhandled `EPIPE`.
- Hoja clients work against production after the ADR-007 deploy, which deleted the Linear-compatible `issue*`
  GraphQL names with no aliases. `hoja_list` and the Claw/publish client (`.pi/lib/claw/hoja.ts`) now use
  `tasks`/`TaskFilter`, `task(id:)`, `taskCreate`/`TaskCreateInput` (payload `task`) and
  `taskUpdate`/`TaskUpdateInput`; `buildIssueFilter` is renamed `buildTaskFilter`


## [0.10.0] - 2026-12-01

### Highlights

- Agent whiteboards in Tern: a `whiteboard` tool opens, reads, edits, verifies, undoes and redoes canvas blocks through a small window-Lua bridge plugin, with composites (`sticky`, `table`, `chart`, `diagram`), SVG rasterization and free-space placement
- The pane is omp's chat surface on Tern 0.9.40 — native reader and composer skin, the Spindle working row, folded thought sections — and it paints before Pi loads: first frame 870 → 54 ms, ready to type 1,105 → 959 ms
- Claw no longer requires Hoja: a `claw_spawn` without a project starts a local run, and a worker's `claw_finish` can no longer be batched with another call
- Whiteboard edit failures are traceable: the `edits` schema declares its fields and every failure names the board, the edit as written, the keys that arrived and the likely cause
- Fixed: transcript and composer prose draw in the UI face with code re-pinned to mono, and `npm run lint:tern` measures that face with a coverage guard

### Added

- Tern 0.9.40 native look. The pane opens as omp's chat surface (`role: "omp.session"`) and the transcript uses
  omp's `omp.user` / `omp.assistant` roles, so Tern's chat skin draws it: the user's bubble, sans prose and mono
  code in the reader column, and the floating composer. While a turn runs, the dock shows omp's working row with
  Tern's Spindle animation (a `starburst` spinner in `omp.working`, `composer-view.ts` `workingNodes`). That row
  replaces the composer-bar clock. Model reasoning is shown as folded native thought sections ("Thought for
  Ns", a live Spindle head while it streams). Shell fences in replies keep Run, pinned to the session folder.
  Steps in the turn card keep their native icons and indentation. Research notes: `artifacts/tern-0.9.40/`.
- Faster pane startup: `run.ts` paints the startup card, the Spindle "Starting Pi…" row and the composer from the
  hello reply, then loads Pi, and the bridge adopts that surface. Input typed during loading is replayed
  instead of dropped. The startup card's file watchers skip git-ignored folders and start 2 s after startup.
  Warm median: first frame 870 → 54 ms, ready to type 1,105 → 959 ms.

### Fixed

- Claw no longer requires Hoja. A `claw_spawn` (or `Agent`) without `project` starts a local run whose record is the Claw
  store: `Run.noIssue`, `project: ""`, no issue created, no outbox retried against a board that does not exist, and a
  task file that says there is no issue instead of naming `(pending)`. Naming a project or a parent on a daemon with no
  board used to fail at the first `claw_spawn` with `Hoja project … not found` after a half-created run record; it now
  refuses before anything is written and names `HOJA_API_URL`/`HOJA_TOKEN`. `/claw on` stops depending on a check that
  only surfaced at spawn time: `daemon-main.ts` decides once whether a configured `HojaClient` exists and logs
  `Hoja is not configured … Claw runs local-only`. `claw_resume` no longer dereferences a missing `run.hoja`, and the
  outbox keeps a board-backed run's writes pending (with `syncError`) instead of dropping them when the board is absent.
  Tests: `.pi/test/claw/local-run.test.ts` (9 cases, six of which fail on the previous code).
- Tern: a tool step's timer no longer restarts on every streamed argument (`age: 0` before the call started).
  `empty` states draw their explanatory line (`text`, not `description`), and the MCP loading skeleton uses
  `shape`/`rows`. The turn card no longer draws the plug icon (`name: "work"` is not a Tern icon). The CSS that
  restated the composer's sizes and faces is gone (`npm run lint:tern` was failing on 24 type-scale errors).
  `lint:tern:self-test` now accounts for 0.9.40 accepting `:has()` and `~`.

- Agent whiteboards in Tern: a `whiteboard` tool (`.pi/lib/tern/whiteboard.ts`, registered by
  `extensions/tern-browser` on the native runtime only) lets the agent open, read, edit, look at, undo and
  redo Tern canvas blocks — shapes, labelled arrows bound to shapes, text, ink, images, styles, grouping and
  `layout` — one undo step per edit call, nothing applied when any edit fails. Tern 0.9.40 offers this only
  to window Lua (`cx.whiteboard`), so `tern-plugins/whiteboard` is a small window plugin that answers
  `tern open <id>.trebol-wb.json` requests through `tern.route.open`; the tool links it with `op: "setup"`
  and refuses to send a request while the plugin is not Ready. Unit: `.pi/test/tern/whiteboard.test.ts`;
  live: `node --experimental-strip-types tools/e2e/tern-whiteboard.mjs`.
- Whiteboard as a scratchboard: `edit` takes `sticky`, `table`, `chart` (bar, line, pie) and `diagram` ops that
  expand into native, editable Tern shapes grouped under one ref and placed in free space in the user's view;
  SVG files and inline `svg` markup are rasterized with resvg (new runtime dependency `@resvg/resvg-js`), which
  `cx.whiteboard` refuses on its own; and every edit is verified — read back, checked for overlaps, arrows through
  shapes, labels that do not fit and shapes outside the view, and pictured — so the agent fixes problems before
  calling a drawing done (`.pi/lib/tern/whiteboard-compose.ts`).
- Whiteboard concurrency without stealing focus: `look` and the after-edit verification now capture through
  the composer's non-focusing `capturePreview` path (a passive screen shot when the block is on screen, else the
  hash-addressed document render, polled briefly because the document lags an edit) instead of `captureCanvas`'s
  focus-then-return, so an agent checking its work never yanks the user's viewport. Composite placement now holds
  a per-board lock across read→expand→edit, so concurrent agents can no longer read the same free-space snapshot
  and stack on the same slot (`.pi/lib/tern/whiteboard.ts` `withBoardLock`). Unit: `.pi/test/tern/whiteboard.test.ts`
  (concurrent stickies land apart; stale and live locks).

- Work registration (HOJA-757, `.pi/lib/runtime/work-registration.ts`). Real session traces showed 18 of 91
  working prompts registered as tasks, no sub-issue ever created, and users typing "please update your task". Each
  user-authored prompt now carries one line telling the agent how to register it: create a task, activate an open
  one, or decide root vs child when a new request arrives mid-task. Once per turn at `agent_before_settle`, a turn
  whose acting work left the focused task unreconciled (or did work with no task) is continued with a reminder to
  complete it with evidence or add a note. It never blocks a tool, and harness-injected turns
  (`<task-notification>` and similar) are not treated as requests. Guarded by `.pi/test/runtime/work-registration.test.ts`.

### Changed

- Hoja publication files a child of a task this chat filed as a sub-issue of its parent's issue by default;
  `metadata.hoja: "local"` keeps a mechanical step out, and children of unfiled or adopted parents stay local.
  Before, children stayed local unless promoted, and agents never promoted one. `HOJA_RULE` and the TaskManage
  prompt guidance are rewritten as a four-step registration protocol (HOJA-757).

- The `tern` tool now checks which pane runtime actually exists instead of failing every call with
  `spawn tern ENOENT`. Detection resolves an absolute path (the pane's inherited `PATH` is not a
  user's `PATH`, which is what made an installed `tern` invisible) and reports herdr as a pane-only
  fallback whose panes, tabs, `send`, `read`, `split`, `focus` and `close` are served over its CLI.
  Browser operations are **omitted from the tool schema** on that fallback rather than advertised
  and then refused, and with no runtime at all the tool is not registered. A `/pane-runtime` command
  and one dismissible session-start prompt offer to install a missing runtime, showing the exact
  command and remembering a decline per workspace in the machine-local state store. Tern ships as a
  manual download, so that half only points at the docs; herdr uses its published installer. Guarded
  by `.pi/test/panes/` (probe, schema filtering, dispatcher, adapter) and a live suite that runs
  against a real `herdr server` with `HERDR_LIVE=1`.

### Fixed

- A Pi pane that opens on a phone now draws the touch composer from its first frame. The runner always
  assumed 100 columns and only learned the real width from `resize`, which Tern never sends for a pane
  whose width did not change: entering from a phone therefore drew a desktop composer, and the whole
  `<56`-column breakpoint (labelled Send, tappable target) never applied. `detectTern` now keeps the `cols`
  the hello reports and the runner seeds the bridge with it before the first render. Guarded by a hello
  test and a bridge test that opens at 55 columns.

- A Tern pane that narrows to a phone now draws the composer's Send as a labelled touch target instead of
  keeping OMP's `⏎` keycap. `resize` only set the bridge's column count and re-rendered when a sheet owned
  the dock, so the dock kept whatever Send it drew when the pane opened on a desktop: on a phone the only
  control was a keycap that cannot be pressed, and a send typed on the on-screen keyboard had nothing to
  tap. Crossing the 56-column breakpoint now re-renders in both directions, so a window that comes back
  also regains its keycap. Guarded by a bridge test that narrows to 44 columns and back.

- The ask dialog's free-form answer is a real Tern field. The card replaces the composer in the dock, so
  every frame still named the removed `composer` in its `focus` op and drew the answer as a text row: on a
  phone there was nothing to focus, and tapping "Type something" opened an editor with no on-screen
  keyboard. The dialog now draws `ask-editor` as an `editor` and owns the focus naming it, and routes that
  field's native `edit`/`undo` events — caret placement, selection replacement, undo — through
  `DraftEditor`, so typing keeps reaching the dialog with the `edit` feature advertised. Guarded by a
  bridge test asserting the focus id exists in the frame that ships it, unit tests for the field and its
  edits, and the 390 px fixture requiring `role="textbox"` with `.focused`.

- The Hoja endpoint guidance now names the live tenant host `https://clover.hoja.work/graphql`
  instead of the dead `hoja.clover4.app` host and the shared `app.hoja.work` host that rejects a
  valid API token with 401. The client still has no baked default (tokens authenticate per tenant),
  so `HOJA_API_URL` remains required; only the comment, the hint example and
  `docs/reference/hoja-task-publication.md` changed.

- The transcript and the composer draw their prose in the UI face instead of the terminal face. Tern draws every
  surface in the terminal font by default and a scoped program sheet cannot restyle its region, so
  `.pi/lib/tern/composer-style.ts` now sets `--sans` where the text is drawn — every `.sf-md .md` (answers, user
  bubbles, work narration, `/btw`) and the composer's `.sf-editor` — and re-pins code fences, inline `code`,
  mermaid sources and the `.sf-t-*` machine tokens to `--tv-font`. The old rule covered user bubbles and a single
  `:last-child` assistant column, so most of the transcript stayed mono. `npm run lint:tern` measures the computed
  `fontFamily` of those boxes (`text-face`) with a coverage guard, so a selector that stops matching fails instead
  of passing with zero elements.
- Claw workers may use `Subagent` for in-session sub-agents. `Agent`, `Delegate`, `BackgroundTask` and the `claw_*`
  spawners stay blocked, so a worker still cannot start another worker.
- `claw_spawn` accepts `parent` (an existing Hoja identifier). The worker's issue is created as a sub-issue of it, in
  the same team; an unknown or other-team parent is refused before anything is written.
- A Claw worker's first turn no longer sends it to a tool that cannot read its task file. The launch instruction said
  `Read and execute your Claw task file in full: <path>`, but `Read` in this harness is the artifact viewer
  (`readArtifact`), which accepts images, SVG and PDF only and answers a `.md` path with an ERROR telling the caller to
  use `sed`. The instruction is now `taskInstruction()` in `.pi/lib/claw/spawn.ts`, names the shell and spells out the
  command; the tests, the byte-identity case with `/upgrade` and `tools/e2e/claw-goal-always.mjs` all read that one
  function, so the wording can no longer drift from the tool. Proven by running the named command against a real task
  file and by calling `readArtifact` on it (`.pi/test/claw/upgrade-launch.test.ts`).
- A Claw worker's ending call can no longer be batched. Pi's default tool mode executes sibling calls from one
  assistant message concurrently, so a `claw_finish` sent alongside another tool reported the run's outcome while that
  work was still running — and the run's tab can be closed on the report. The tool now declares `executionMode:
  "sequential"` and the worker's `tool_call` preflight refuses a finish that shares its assistant message with any other
  call (or that a tool issued via codemode/`executeTool`), recording nothing and telling the model to call it alone;
  it fails closed when the batch cannot be established. Proven with Pi's real agent loop plus controls that measure the
  concurrent defect and the serialization: `.pi/test/claw/finish-never-batched.test.ts`.
- Whiteboard tool errors are now traceable. The `edits` schema declares every field an edit accepts and sets
  `additionalProperties: true`: a client that validated a call against the old schema (only `op` declared) sent
  every `add` back as `{"op":"add"}`, which surfaced only as Tern's "add toma un `type`" — in Spanish, with no
  sign of what the tool had received (trebol#482). A `type`-less `add` is now refused before any request file is
  written, and a Tern edit failure is framed by `editFailure` with the board, the edit count, the edit as the
  caller wrote it (its own index, not Tern's expanded position), the keys that actually arrived, bounded JSON and
  the field list for `add`; Tern's own wording is kept verbatim as the evidence. Tests:
  `.pi/test/tern/whiteboard.test.ts` (48 pass).
- `npm run test:integration` no longer reports success without running anything. With
  `PI_SWARM_POSTGRES_URL` set it printed "Optional integration path enabled" and exited 0 while
  exercising no database and no worker. It now refuses: it writes
  "NOT IMPLEMENTED: no live Postgres/Absurd acceptance test is wired" and exits 2 either way, so a
  green integration run can only mean a real suite ran.
- The footer's output-token count no longer changes shape with the host locale. `footerMetricsLine` called a
  bare `toLocaleString()`, the only surface that did: the same count read `↓ 1,234 tok` under `en-US` and
  `↓ 1234 tok` under `es_ES`, because Spanish drops the thousands separator below ten thousand. It now pins
  `"en-US"` like `session-tree.ts` and `context-panel.ts` already do, so the footer reads the same everywhere
  and `.pi/test/ui/conversation-metrics.test.ts` no longer depends on the machine that runs it.
- The ask-user dialog in a Tern pane is a solid card instead of a glass one. Tern's `.sf-card` fill is white
  55% in light and white 2.8% in dark, which is right for a transcript block and wrong for a form the user has
  to read: the question and the panel behind it were the same colour, and on a glass window the desktop showed
  through the dialog. `ask-style.ts` now feeds Tern's own `--sf-card-bg` with the kit's opaque `--card` fill
  (falling back to `--fog`, never to the translucent-in-glass `--page`/`--panel`), scoped to
  `.sf-card[data-role='pi.ask']` so every other card keeps its glass, and the sheet is registered at surface
  start because a flow can be the pane's first frame. Measured by `tools/e2e/tern-ask-card-surface.mjs` against
  a real headless Tern: the card computes `rgb(255,255,255)` in light and an opaque theme card in dark, while a
  role-less card still computes `rgba(255,255,255,0.55)` / `rgba(255,255,255,0.028)` in the same run.
- Tern bridge stays fast in long and resumed sessions and on weak hosts. Typing re-projected and diffed the whole
  transcript on every key (14.7 ms per key at 500 turns); settled segments are now memoized and identical
  subtrees skipped, so a key costs about 0.13 ms at any length. Resuming re-sent every turn ever (13 MB, 7.9 s
  at 3000 turns); the transcript now opens on its last 50 turns behind a "show earlier" row (236 KB, 47 ms).
  Restoring looked tool results up with a forward scan (O(n²)), and frame chunking allocated a TextEncoder per
  character; both are linear now. Providers that reuse tool call ids per message no longer show restored
  repeats as interrupted, drop live repeats, or put duplicate node ids on the wire. Guarded by
  `.pi/test/tern/bridge-perf.test.ts` (scaling gates plus wire and cache oracles); measure with
  `tools/perf/tern-bridge-bench.mjs`.
- Tern bridge no longer grows without bound in panes left open for hours. Every step kept its full output,
  so the heap rose about 140 KB per turn (out of memory after roughly 500 turns under a 128 MB heap); each
  step now keeps a 256 KB tail behind an exact "earlier lines not kept" count, image previews drop their
  bytes once sent, and a long-running command's live updates no longer re-split its whole output. A failed
  git read no longer freezes the composer's git facts for the rest of the session. Soak:
  `tools/perf/tern-bridge-soak.mjs`.

- Claw finds the Tern CLI the Tern app installed, instead of declaring Tern missing on a machine that is running it. `/claw on` reported `Claw needs tern and it is not installed (spawn tern ENOENT)` on a host where Tern 0.9.12 owned the very pane the session ran in and worked: the app puts a `tern` symlink in `~/.local/bin` and the binary under its data dir, and nothing adds that directory to the PATH of the process pi runs in. The probe now follows `TERN_BIN`, then the app's own install locations, then `tern` on PATH, and `ternBinary` resolves the same candidates in the same order — before, the gate could pass on a name that the real spawn then failed to find. `npm run doctor` accepts the same off-PATH copies, and the fix line no longer reads as "install Tern" when Tern is installed (`.pi/lib/claw/prereqs.ts`, `.pi/lib/claw/launcher.ts`, `tools/install/doctor.mjs`).

- `/claw on` no longer reports a missing Tern CLI as a tab-rename problem. `pi`, `tern` and `rg` are mandatory (`.pi/lib/claw/prereqs.ts`): a missing one is named with why Claw needs it and the exact step that installs it, the install is offered through a confirm (a No, an unavailable dialog or a cancelled one all mean "install it yourself"), and nothing is enabled and no daemon starts until the tools exist. Reproduced on a machine without the Tern CLI, where the old message was `Tab not named: spawn tern ENOENT. Name it "Claw" yourself.`; the cause was `execFile("tern")` in the launcher, reported as a failed rename. The launcher now honours `TERN_BIN`, `rg` counts when Pi downloaded its own copy into the agent bin dir, and the daemon refuses a run *before* creating its Hoja issue when the Tern CLI is unusable, so a missing tool can no longer leave an issue for a worker that could never start. `npm run doctor` checks the same three tools.

### Changed

- Experimental worker code is out of the local agents package. The Absurd daemon, control plane and
  general-agent adapter moved from `packages/tools/agents/src/` to a private
  `packages/experimental/absurd-worker` (`npm run build:experimental`), and `@pi-swarm/agents` no
  longer declares `absurd-sdk` or `pg`. `tests/architecture-boundaries.test.ts` now fails if the
  local agents source graph reaches `absurd`, `experimental`, `runtime-contracts/dist` or `pg`.
- Three packages with no consumer were removed: `packages/policy/policy` (its `checkAllowedPath`
  was never called; path boundaries live in `.pi/lib/tools/path-guard.ts`),
  `packages/runtime/contract` (the profile/capability contracts nothing imported, plus
  `docs/reference/profiles.md`), and the session-identity/event-journal half of
  `packages/runtime/core`, which now exports only the shared tool renderer. AGENTS.md and README
  described all three as load-bearing; the documentation now matches what the code does.
  `packages/runtime/runtime-contracts/src/general-agent.{js,d.ts}` were dead duplicates of the
  tracked `general-agent.ts` and are gone.
- Tern's collapse-work card shows the work, not the prompt, and its rows are jobs, not tool names. The head
  target is now the newest running tool call's label while live, and the last call's label between calls and
  once settled; the user request no longer appears in the head (it stays in the user bubble). The opened card
  went from six buttons (Activity / All steps / Collapse work plus All / Active / Failed / Search & inspect)
  to one quiet `Inspect steps` line, one glyph at the head, and no repeated step icon. A Bash row is the
  model's description (`bashLabel`: description -> caller name -> bounded command) with no "Bash" verb;
  opening it shows the command and then the output, separated by Tern's single section hairline, and with no
  description the command is the label and the body is output only. The `omp.run` box, the state foot and the
  "completed" badge that repeated `Done` are gone; steps are a tree by indentation (18px, bodies 12px more).
  Measured in a real `tern serve` on the same five-step turn, expanded: icons 6 -> 1, in-card controls
  5 -> 1, card height 866.8px -> 601.3px; the two hairlines are the intentional command/output separators.
  The live head read `1 running · Re-run the login tests`, the settled head `Done · Re-run the login tests`
  (`node tools/e2e/tern-work-tree-measure.mjs`). Tests updated in `work-table`, `turn-work`, `bridge`,
  `turn-groups`, `work-inspector` and `bridge-perf`.

- Tern's composer carries running work as one pulse instead of a standing card.
  The dock prepended a `pi.background` card — a head, up to five job rows with
  timers and stop buttons, and a "View all work" button — for as long as anything
  ran, and kept a "Recent background work" button for fifteen minutes after it
  settled, so the pane permanently lost rows above the input box. The bar now
  holds one `pi.composer.work` pulse immediately after the git facts: a Tern-drawn
  `spinner` (orbit, info/blue) and the live count, with the newest job's name
  revealed on hover or keyboard focus (10.5px, `display: none` at rest — hidden,
  never faded — so it is gone the moment the pointer leaves). Tern clocks the
  spinner itself, so a ten-minute job costs Pi no frames. There is deliberately no
  floating hover panel: measured in Tern, the bar's status band clips its own
  children (an absolutely positioned card inside it painted only the 18px that fit
  the band), so the list, per-job output and stop stay where they already worked —
  the work sheet, opened by clicking the pulse or typing `/work`. With nothing live
  the dock adds no node at all. Measured with the real bridge in Tern: the composer
  is 72px with and without live work, the revealed name stays inside the 24px bar,
  and the old card is gone (`node tools/e2e/tern-composer-work-chip.mjs`). Tests:
  `.pi/test/tern/composer-view.test.ts`, `.pi/test/tern/dock.test.ts`,
  `.pi/test/tern/turn-work.test.ts`.

- Tern's composer no longer draws its own task list. The input box kept a second,
  compact task card (`task-top`, role `pi.tasks`: summary line, accent focus line,
  acceptance questions, next task and a hover list/board popover) next to the
  transcript's `Tasks · N open · M done` block directly above it, so one screen
  listed the same tasks twice. Only the transcript block remains, which already
  shows every task with its questions and evidence; the composer is the input
  again (context meter, editor line, bar). The removed card's popover, question
  fold, click-to-reference and their stylesheet rules went with it
  (`.pi/lib/tern/bridge.ts`, `.pi/lib/tern/composer-style.ts`); the result is
  guarded by `node tools/e2e/tern-composer-width.mjs`, and the obsolete
  `tools/e2e/tern-task-board.mjs` was deleted. The transcript `tasks-block` is
  unchanged and still renders above the composer, while the composer column now
  holds only its context meter, input line and bar.

- That remaining transcript task block now shows live work only, at a smaller
  size. It used to draw one row per task — finished ones included — with every
  acceptance question as a full tool row and the evidence under the answered
  ones, so a session with six tasks spent 291px of the transcript on it. It now
  draws the work in progress and the work that is blocked, with only their open
  acceptance questions as plain text lines; pending, done and answered work is
  a count in the one-line head (`Tasks · 1 active · 2 pending · 3 done ·
  1 blocked`), and at most 4 live rows with 3 open questions each are drawn.
  Row text moves one step down the design type scale (11px from 12.5px) and
  question lines to 10px from 13px. Measured in Tern with the real bridge:
  291px → 114.5px for the same six-task snapshot
  (`node tools/e2e/tern-task-block-measure.mjs`). Tests:
  `.pi/test/tern/task-rows.test.ts`, `.pi/test/tern/dock.test.ts`.

### Fixed

- Hoja credentials now resolve the canonical pair first. `.pi/lib/claw/hoja.ts`
  read the deprecated `LINEAR_TOKEN`/`LINEAR_API_URL` names only, so a session
  whose environment exposed `HOJA_TOKEN`/`HOJA_API_URL` (the documented names,
  e.g. from `~/.config/hoja/pi.env`) got `{"error":"LINEAR_TOKEN is not set;
  Hoja is unavailable"}` for every read and for TaskManage filing (issue #415).
  Each value is now resolved `HOJA_TOKEN` → `LINEAR_TOKEN` and `HOJA_API_URL` →
  `LINEAR_API_URL` → the default endpoint, so the alias still works but never
  wins; a blank variable counts as unset rather than sending an empty bearer.
  With no token at all the error names both variables consulted and labels the
  alias a deprecated fallback. Tests: `.pi/test/claw/hoja-credentials.test.ts`.

- The Hoja client's default endpoint moved to `https://app.hoja.work/graphql`.
  The old default, `https://hoja.clover4.app/graphql`, answers 404 for every
  path including `/`, so an unset `HOJA_API_URL`/`LINEAR_API_URL` reported a
  misleading `Hoja HTTP 404` even though the token was valid. `HOJA_API_URL`
  still overrides the default for a deployment on another host.

- Trebol no longer litters the repository it runs in. The bootstrap/Jev/memory-capture
  review logs wrote one untracked `.swarmpi/<area>/<timestamp>-<uuid>.json` per captured
  memory candidate into whatever worktree Pi was running in — invisible in this
  repository only because its own `.gitignore` lists `.swarmpi/`, and untracked spam in
  everyone else's `git status` (reported as "ill have to add .swarmpi/* to my git
  ignore"). Diagnostics are now opt-in (`PI_SWARM_DIAGNOSTICS=1`) and land outside the
  tree, in `$PI_SWARM_DIAGNOSTICS_DIR`, else
  `$XDG_STATE_HOME/pi-swarm/diagnostics`, under a per-workspace
  `<basename>-<path-hash>/<area>/` folder; the 7-day / 500-file / 32 KiB / 0700 bounds
  are unchanged. Nothing reads the old folders and they are safe to delete
  (`.pi/lib/context/execution-log.ts`).

- Claw and the scheduler no longer write their own state into the workspace.
  `ClawStore.forWorkspace` created `<workspace>/.swarm/claw/` with `control.json`,
  `supervisor.json` and one `sessions/<uuid>.json` per orchestrator, and `/loop` and
  `/goal` persisted `.swarm/scheduled_tasks.json` next to it — all untracked in a
  user's repository, which is the reporter's second finding (`claw also made these …
  should i git ignore those?`). Gitignoring was the wrong answer: this state is
  machine-local (session cursors, daemon lock, run logs) and `.swarm/` also holds
  user-authored inputs such as `AGENTS.md` and project skills. Both now resolve
  through `.pi/lib/state/workspace-state.ts` — `$PI_SWARM_STATE_DIR`, else
  `$XDG_STATE_HOME/pi-swarm`, else `~/.local/state/pi-swarm`, one
  `<basename>-<path-hash>` folder per workspace — with existing in-repo state adopted
  once (rename, staged copy across devices; a conflict is never merged). Claw's
  directories are created 0700. Tests isolate the state root through
  `tests/setup/isolate-state.ts`.

## [0.9.0] - 2026-11-04

### Highlights

- Tern's task popover renders tasks the way the transcript renders a turn: one native `tool` card per task with the ring, left bar, fold chevron and counters, `checklist` rings for the phase row and one acceptance question per row, instead of a hand-drawn panel that needed its own look.
- Hoja mode publishes coarse work by default: one issue per top-level task, an existing issue linked by `metadata.hojaIssue`, marker-based reconciliation so a timed-out create is never duplicated, a promoted child deferred rather than filed as a root, and a `no_project` skip retried once corrected metadata names a project.
- `/upgradegoal` makes the `/upgrade` prompt both the goal condition and the submitted turn, and refuses without sending anything when the goal cannot actually start.
- The Tern git panel follows OMP's native git app (unified/split diffs, staging, discard, commit), Tern messages gain Edit and Resend through Pi's own `navigateTree`, and the composer takes multi-file paste/drop plus native click-to-caret editing.
- Fixed: a hook block never ends the agent run, `/trebol-update install` really updates a local checkout, several Claw orchestrator sessions on one workspace no longer merge, and the startup card's shamrock is never clipped or dimmed.

### Fixed

- The hook tripwire no longer fails on a tool result that legitimately ends the turn. It was written to prove a *hook block* never carries `terminate` but flagged every occurrence under `.pi/lib`, `extensions` and `packages`, so `exit_plan_mode`'s approved-with-clear path — a successful tool result that ends the turn so the host resumes from the cleaned session — broke it from `dc53429` and took *Build and test* down for every branch. The scan now allows that one file with its reason recorded, and an allowance that stops matching fails, so the entry cannot silently hide a block (`.pi/test/tools/hook-block-never-stops.test.ts`).

- Tern mobile no longer has a dead Send tap or an ask dialog with no touch path forward. The composer's Send control carried `actions.click: "submit"` but no payload, so the bridge submitted an empty string; it now runs the same path as Enter. A software keyboard's CRLF Return is normalized to Enter instead of falling through unnamed. At phone width the composer shows a labelled Send target and the ask dialog replaces hidden tabs/keyboard hints with Back, Next/Review, Save answer, Close editor and Cancel controls; answers still submit only through an explicit Review → Submit, and long freeform text wraps instead of clipping in an item detail. Native 390px fixtures: `tools/e2e/tern-mobile-composer-ask.mjs`. A real iOS device tap/keyboard trace remains unverified.
- Tern plain Enter now queues steering at the next agent boundary instead of waiting for a final yield through long tool loops. Alt+Enter remains an explicit follow-up. Attempt-end events no longer prematurely mark an active Pi session idle during settlement.
- Tern `/mcp` now reads Pi's live tool registry instead of a startup/turn snapshot that could remain empty after background MCP connections completed. Exposure and active counts refresh on each invocation without starting a model turn. Empty results say no tools are registered, not that no servers are configured. Regression tests cover late registration, hidden exposure, and stale nonempty snapshots.

### Added

- Native background work manager: searchable command/agent list, accurate queued/running states, retained recent-work access, formatted/raw output and explicit pause/follow viewing. Command output preserves safe ANSI and formats complete JSON; agent conversations render markdown and separate tool results. Stop feedback waits for runtime settlement, and modal input does not alter the composer.
- Progressive Tern work inspection: inline All / Active / Failed views, persistent fold/filter choices, truthful completion/cancellation badges, a collapsed current-action preview, and a searchable native step inspector with bounded output and original-step reveal. Composer text remains untouched while inspecting. Repository-local design guidance lives at `skills/tern-native-experience/`, linked from AGENTS.md and requiring current Tern documentation.
- Native Tern MCP control center: `/mcp` or the startup connection line opens a floating GUI with server/tool tables, schema inspection, diagnostics, guided Add, confirmed Remove, and Pi-backed reconnect/sign-in/out. Configured servers and model exposure are separate from observed registrations; no duplicate MCP clients or health probes. Forms isolate keyboard/paste from chat, redact review diagnostics, and require explicit reload for configuration changes. Native fixture screenshots cover wide/narrow panes and configuration flows; real OAuth completion remains unverified.
- Hoja publication now resolves its destination from declarations rather than a model guess, so an ordinary delegated task registers without knowing a project name: `metadata.hojaProject`, then the chat's target (a `hoja_project` selection or the host option), then the repository's `.pi/config/hoja.json`, then `HOJA_PROJECT` — and never the workspace directory name. Reproduced live from a real delegated run: the agent named the checkout `trebol`, which is not a project, and publication failed `project_unresolved`. A named project that does not exist now falls back to the resolved project and the model-facing note says so (`substitutedFrom`), while an assignee error still fails instead of being hidden by filing elsewhere. `.pi/config/hoja.json` is what makes the default path work: this repository declares `{"project":"Hoja"}`, so a headless chat files its coarse task with no metadata at all. The unresolved-filing block also applies only to still-open tasks, so a completed task's old skip cannot block a chat forever (`extensions/hoja-mode/{extension,publish,project}.ts`, `.pi/config/hoja.json`, `docs/reference/hoja-task-publication.md`).
- Hoja missing-project recovery now discovers projects/teams with `hoja_project`, asks where to file work, and can create the chosen project after native confirmation. It persists the session destination, journals uncertain project creates, refreshes catalog caches, and prevents silent implementation/completion after unresolved filing. Reproduced using a real Pi session in Tern; live creation awaits the user's destination choice.
- Hoja mode now publishes coarse work by default. While the mode is on (its default), a successful TaskManage batch publishes one Hoja issue per top-level task — steps and child tasks stay local unless marked `metadata: {"hoja":"publish"}` — and links an existing issue named with `metadata: {"hojaIssue":"TREBOL-123"}` instead of creating another. The project comes from `metadata.hojaProject`, the chat's target, the repository's `.pi/config/hoja.json`, or `HOJA_PROJECT`; without one nothing is written and the task is recorded as skipped. Each association is journaled as a `hoja-task-link` session entry and replayed per chat, so reload/resume never republishes. The pre-write intent is journaled before the create request and an unconfirmed write stays reconciling with a description marker: `findIssueByMarker` plus a read-back that proves marker, project and parent is the only way it is adopted, so a timed-out create is never duplicated and a marker miss is never retried as a create. A promoted child is deferred rather than filed as a root when its parent has no issue, a `no_project` skip is retried once corrected metadata names a project, and batches are serialized with a generation guard that stops an in-flight batch on `/hoja off`, chat switch or shutdown. The outcome is appended to the TaskManage result so the model, not just the UI, learns why nothing was published. Publication only creates or links: it never moves, closes, assigns or comments on an issue, including a reused or shared one. `/hoja off` disables publication and the Hoja-first guidance while leaving `hoja_list`/`hoja_get` read-only and available. `HojaClient.createIssue` accepts an optional `parentId` (schema-verified) and `findIssueByIdentifier`/`Issue.parent` support reuse and hierarchy read-back (`extensions/hoja-mode/publish.ts`, `docs/reference/hoja-task-publication.md`).
- Tern's transcript now carries the tasks: a muted `Tasks · 3 open · 2 done · 1 blocked` head followed by one inline `tool` row per task — `Task  Add a Tern work/tasks view  Q 1/3`, `Blocked  E2E verify in a live pane  Q 0/1  [blocked]  waits on #3` — with each acceptance question as a row underneath (`? …` while open, `✓ …` once answered) and its evidence refs indented below an answered one. It is the same row language the transcript already gives a step (`Bash Check lockfile header, …`): `frame: "inline"` keeps a row a row, with no ring, tint or status bar. The block is keyed (`tasks-block`) and appended to the main region, so it updates in place and is omitted entirely when the session has no tasks; the hover popover keeps its flat list (default) and Hoja-style board, and the rows layout it briefly had is gone. The model stays pure (`.pi/lib/tern/task-rows.ts`): active work first, rows and questions bounded, target clipped, a dependency as a row note rather than an edge (`.pi/lib/tern/task-rows.ts`, `.pi/lib/tern/bridge.ts`, `.pi/lib/tern/composer-style.ts`, `tools/e2e/tern-task-rows-demo.mjs`).
- `/upgradegoal PROMPT`: the `/upgrade` wrapper becomes the goal condition *and* the submitted turn, so the work runs inside `/goal`'s evidence loop and ends only when a judge reading the transcript finds it done. It refuses without sending anything on empty input, a condition over the 4000-character goal limit, an already-active goal, or a session with no `swarm-goal` host — a silent plain upgrade would leave the user believing a goal is running (`extensions/upgrade-prompt/extension.ts`).
- Tern git panel rebuilt to follow OMP's native git app (v18.12.6): one full sheet with the path/`+a −d`/scope bar,
  Unified/Split diff tabs, previous/next change, Stage/Unstage file, Discard with a second-click confirm, a changes
  sheet (Unstaged/Staged, Path/Tree, Stage all/Unstage all) and the commit composer (summary, description, Amend,
  Commit). A path with staged and unstaged edits appears in both areas; a clean tree shows the HEAD commit, author and
  file list. Writes go through git (stage/unstage/discard/commit) and the panel refreshes from its watcher. Tern can
  only draw unified and split diffs, so OMP's File/Inline/Hunks views, hunk/line staging, media compare and AI staging
  are deliberately absent. Keys work through `applyGitKey` because a Tern overlay never takes the keyboard. Verified
  by node-shape, bridge-action and real-git tests (git status/log as the oracle) and by staging, typing a commit and
  committing in a live Tern pane (`tools/e2e/tern-git-panel-demo.mjs`).
- Claw workers start on the `/upgrade` prompt by default: the first turn is the upgrade template wrapped around the
  task-file instruction, byte-identical to what `/upgrade` sends. `upgrade: false` on `claw_spawn`/`Agent` opts out, and a
  resume sends no prompt. The template moved to `.pi/lib/claw/upgrade-prompt.ts` so the daemon's import closure and code
  fingerprint cover it; the `/upgrade` command imports it from there.
- Tern: click one of your messages to **Edit** or **Resend** it (right-click works too). Both branch through Pi's own `navigateTree`, so the original turn and everything after it stay in `/tree` and nothing is deleted. Edit puts the text and the message's images in the composer under an "Editing message" banner and changes nothing until you send; Esc puts back what you were typing. Resend sends the same text and images again from that point. Both are refused, with the reason shown, while a turn is running (`.pi/lib/tern/message-actions.ts`). Verified on a real file-backed Pi `SessionManager` (`.pi/test/tern/message-actions.test.ts`; 5 of 7 tests fail with the wiring removed) and by clicking in a live Tern pane.
- Tern composer attachments: paste (Ctrl+V) or drop several images and other files at once; they show as chips above the input with image previews and a remove ×, and go with the next message — images as model image input, other files as paths (`.pi/lib/tern/attachments.ts`). The runner now turns on bracketed paste, so a multi-line paste or a drop no longer arrives as typed keys.
- Tern composer native editing: click-to-caret, drag/double-click/⌘A selection and ⌘Z through Tern's `edit`/`undo`/`send` events, PC-keyboard chords, Windows OSC 877 input and Linux/WSL clipboard fallbacks.
- Tern background work card: click a row to open its output in a sheet (live bash output, or a subagent's recent conversation steps, refreshed every 500 ms while running), and click × on a row (or ■ Stop in the sheet) to stop work that is still running. Stop goes through the existing kill paths (background Bash process-group SIGTERM→SIGKILL, subagent `handle.cancel()`), exposed to the bridge as `RunningWorkItem.stop`. Covered by `.pi/test/tern/dock.test.ts` and `tools/e2e/tern-background-work-stop.mjs`, which uses `pgrep` to confirm the process is gone.
- Tern composer Background button: while a foreground Bash call or agent wait can be released, the composer bar draws `Background` with the ⌃B keycaps and takes a click on it (`omp.composer.background`, action `bg.background`). It is a projection of state — shown only while a foreground running-work item is live and a writer published its detach — and it calls the same `PiTernBridge.backgroundForegroundWork()` as the key, so the two cannot drift. Covered by `.pi/test/tern/background-button.test.ts`, which also runs a real `sleep 3; printf button-proof` through `SwarmBackgroundProcessManager`: the call returns `backgrounded: true`, the work item keeps running with `foreground: false`, and its output is still readable afterwards.

### Changed

- Every tool now advertises a `description` call label, so a step reads as what the call is *for* instead of quoting its argument: the Tern step head, the Bash call and result cards, and the background-process row prefer the label and fall back to the command when a call has none. It is injected once for the whole surface by `withDescriptionField` (`.pi/lib/runtime/tool-contract.ts`), and `required` is opt-in per tool because Pi validates a registered schema before any hook runs, and a hook can only deny a call, never rewrite its arguments — marking the label required on a schema-validated tool turns a cosmetic omission into an uncorrectable tool failure. TaskManage, which enforces its own arguments in prose, requires it and accepts it as a batch field.
- Tern `/tree` session picker redesigned from real session data (`.pi/lib/tern/session-tree.ts`). Measured over 50 real sessions: ~90% of entries are hook `custom` state, the leaf is a hook entry in 49 of 50, and forks occur in 4. The picker now follows Pi's own tree selector: the active branch comes first, indentation grows only at a fork (a 20k-entry chain stays flat), and bookkeeping, tool-only replies, `display:false` hook context and empty system messages are hidden. It opens on the "Conversation" view (Pi's no-tools filter), with Prompts / With tools / All tabs and their counts (Labeled appears when labels exist). Typing searches; Tab and ←/→ switch views. Prompts are set strong and notices dim italic, Markdown is reduced to prose, times show as a clock with day headers for multi-day sessions, a side preview shows the full entry, and the primary action names what Enter will do ("Edit this prompt" for a prompt, which Pi reopens in the composer; "Continue from here" otherwise). Linear sessions use the timeline layout; forked ones use the tree layout with guides and fork badges. `/tree` now opens it as a Tern builtin (before, only a double Escape did). The build dropped from 2.2 s to 55 ms on the largest session because hook payloads are stringified only when previewed. Visual harness: `tools/e2e/tern-tree-demo.mjs`.
- Tern Markdown callouts no longer take the theme's accent as a fill: they draw as a hairline rule with a quiet icon, and warnings keep the warning color on the rule and icon only (`.pi/lib/tern/markdown-style.ts`). Measured in headless Tern under three strongly colored themes: callout fill now equals the page background.
- The Mermaid prompt directive asks for system diagrams on architecture answers (flowchart with labelled boundary subgraphs, role shapes, protocol-labelled and dotted async edges) and steers away from Mermaid kinds Tern shows as source or paints with fixed colors.

### Fixed

- The Tern git panel states the size of the pending work: distinct files plus total `+`/`−` next to the change count. A
  file staged and then edited again is one file, not two, and binary or untracked rows add no line count. Porcelain v1
  spells a conflicted path as a two-column pair (`UU`, `AU`, `DU`, …); those were counted once per column, so the
  composer bar showed `*1 +1` and a green staged `+1` that could not be committed until the conflict was resolved.
  Unmerged pairs now count once, on the worktree side (`.pi/lib/tern/git-panel.ts`, `.pi/lib/tern/git-facts.ts`,
  `.pi/test/tern/git-panel-totals.test.ts`, `.pi/test/tern/composer-view.test.ts`).
- Claw liveness survives a host reboot. `claw_list` and `claw_resume` used to answer "is this worker running?" with `process.kill(pid, 0)` — PID existence alone — and with different facts, so after a reboot the rows said `resumable: true` while `claw_resume` refused the same runs as "still running (pid 2915896)", and the intact session files became unreachable. The worker now records its own kernel start token and argv hash with its `started` event, the daemon stores them on the run, and one `runLiveness` verdict decides for the listing, `/claw status`, the daemon's resume handler and the cancellation path: a live number whose start token or argv differs is a different process, and a worker that reported before the current host boot is provably gone. A run with no pid is judged by the same Tern snapshot on both paths, and "cannot tell" stays `unknown`, never dead. The spawn request's expiry now bounds only the hand-off, so daemon downtime cannot spend a started run's relaunch budget; a loss discovered after a reboot is reported once with `claw_resume <id>` and left resumable instead of relaunching the original prompt over the recorded session. The near miss is unchanged: a live worker with matching identity is still refused, and a reused pid can no longer receive the worker's `SIGTERM` (`.pi/lib/claw/process.ts`, `.pi/lib/claw/resume.ts`, `.pi/lib/claw/daemon.ts`, `.pi/lib/claw/supervisor.ts`, `.pi/test/claw/liveness-reboot.test.ts`, `docs/claw/README.md`).

- `/mcp` works in Tern, and MCP servers with `exposure: "deferred"` are reachable by the agent again. Two independent faults, both measured on Pi 1.3.0 with a live probe rather than inferred. First, Pi's built-in `/mcp` with no arguments opens a TUI component (`ctx.ui.custom`) that this frontend cannot render, so `ext-ui` disposed it and printed "needs Pi's terminal UI" — the command looked broken and pointed at `pi -nt`. The bridge now answers bare `/mcp` from a published snapshot (`servers · exposure · active/total, and how to reach them`) and leaves `login`/`logout`/`reconnect` on Pi's own handler, which only needs select/notify (`.pi/lib/tern/mcp-view.ts`, `.pi/lib/tools/mcp-inventory.ts`, `.pi/lib/tern/bridge.ts`). Second, the agent genuinely could not see four configured servers: their tools registered with `exposure: "deferred"` (declared only after `tool_search` loads them) while `tool_search` was never active — `codemode` was whitelisted in the Swarm tool surface and `tool_search` was not, so the discovery gate dropped it, and servers that connect in the background registered their tools after the last alignment pass. `tool_search` is now part of the surface, activated whenever a registered `mcp__*` definition is `deferred`, and alignment re-runs at each `turn_start` (`.pi/lib/runtime/swarm-tool-gating.ts`, `extensions/swarm-transport-parity/extension.ts`). The harness also carries forward sections other Pi extensions publish on `systemPromptOptions.sections` (the MCP extension's `mcp_servers`) instead of dropping them when it replaces the base prompt (`extensions/swarm-prompt/extension.ts`). Verified live: turn 2 of a real session now reports `tool_search` active with 71 deferred tools registered, and the model resolved `mcp__hoja__list_issues` through `tool_search`; 1173 tests pass.
- The startup card's shamrock is the same size at every terminal scale and is never clipped or dimmed. It carried `max: { h: "7lines" }` and no width, so Tern chose a wider box than the artwork and cropped it (measured live: 248.84 x 175 with class `sf-clipped`, artwork cut off) while the dark brand green `#006837` sat invisibly on the near-black surface. The node now pins `w: 36, h: 39` — the asset's own 1172:1268 ratio, in the base pixels Tern scales by `font-size/13`, so it stays ~2.75 text lines tall instead of growing with the terminal font (measured after the change: 55.39 x 60, no `sf-clipped`) — and the asset path carries a translucent white rim that reads on a dark theme and disappears on a light one. The card's `opacity: 0` fade-in (`STARTUP_CSS`) is gone with its stylesheet: a re-render could replay it and leave the mark half-drawn, which the user saw as the logo fading out (`.pi/lib/tern/startup-card.ts`, `.pi/lib/tern/assets/trebol-shamrock.svg`, `.pi/lib/tern/bridge.ts`).
- Ctrl+B now backgrounds the work blocking a turn in Tern too, and for every agent shape. Tern owns its keys, so the chord never reached the Pi-side running-work panel and was dropped; `.pi/lib/tern/keys.ts` maps `ctrl+b` (legacy `0x02` and kitty CSI-u) to a `detach` effect that `run.ts` hands to `PiTernBridge.backgroundForegroundWork()`. Both input surfaces now share one order in `.pi/lib/ui/running-work.ts` (`detachRunningWork`): the running Bash call first, then an agent call — `wait_for_agent`, `multi_agent_wait`, and a foreground `Subagent`, which previously could not be released at all and held the turn until the worker finished. Each detach releases only the wait: the agent keeps running, its running-work item loses `foreground: true` so the background card shows it, and the tool result carries the agent id to poll. Covered by `.pi/test/tern/keys.test.ts`, `.pi/test/tern/bridge.test.ts`, `.pi/test/ui/running-work.test.ts`, and `.pi/test/tools/swarm-agent-tools.test.ts`.
- A hook block no longer stops the agent. From the third blocked call in one prompt, `correctionBlock` (`.pi/lib/runtime/hook-correction.ts`) returned `terminate: true`, and Pi's agent loop ends the run when every result in a tool batch carries it, so the task gate (and any other hook) silently halted the session until a human typed "continue". Block results now never set `terminate`; repeated blocks only change the guidance, which now tells the agent to satisfy the precondition and continue the same run. `.pi/test/tools/hook-block-never-stops.test.ts` drives Pi's real `runAgentLoop` through 10 consecutive blocked turns and a fully blocked parallel batch, checks that focusing a task after 3 blocks lets the same run proceed, and adds a source tripwire against `terminate` in hook code. All 6 tests fail against the previous `hook-correction.ts`.
- `/trebol-update install` now really updates Trebol. Before, it launched `pi update --extensions` detached with output discarded and always said "update started"; Pi only refreshes npm and git sources, so a Trebol installed as a local path (the usual setup) never moved, even though `pi update` printed "Updated packages". The command now detects the install kind: a Pi-managed git clone goes through an awaited `pi update --extensions`, and a local checkout is fetched and fast-forwarded to its upstream, with `npm ci` when `package.json`/`package-lock.json` changed. It refuses, and names the reason, on uncommitted changes, local commits, or a missing upstream. It reports the real commits (`abc1234 → def5678`) and reloads on success. `/trebol-update` also reports a local checkout that is behind its upstream while still at the release version. When a newer release is found, the hourly check installs it automatically whenever that is safe, and asks you to `/reload`. Set `PI_SWARM_AUTO_UPDATE=0` to keep notify-only. Verified against real git repositories (`.pi/test/runtime/swarm-update.test.ts`) and against the real `pi` binary, which left a local-path fixture at its old commit while the new path fast-forwarded it.
- Claw: several orchestrator sessions on one workspace no longer merge. Each run records the session that started it and
  that session's Tern pane, so its completions, notices and digest reach only that session and its worker tabs open in
  that session's Tern window. Previously `/claw on` or any `claw_*` call made the last session the inbox owner for
  every run and moved every new worker tab into its window. Inbox cursors are per session
  (`.swarm/claw/sessions/<session>.json`); the old single cursor is migrated once.

## [0.8.0] - 2026-10-27

### Highlights

- Recoverable tool-output spillover: no bound silently destroys output. The general `tool_result` boundary and the Bash formatter write the complete text to a private temporary file before clipping and name it in what the model reads, the boundary is a plain Pi event handler so it survives `--no-hooks`, and the budgets are configurable estimated tokens.
- Tern pane durability on the terms a user would ask for: a pane reopens its own conversation only when the machine went down, `/new` works in the pane through Pi's runtime, and a reopened pane draws its history on the first frame.
- `/btw` takes over the input slot instead of floating, in both the TUI and Tern, where it previously died with "This panel needs Pi's terminal UI".
- Tern's turn card is a data projection: one tool head per call in call order, `diff` nodes for `apply_patch`, subagent rows, a TaskManage checklist, and Tern drawing and clocking only what changes every second.
- Claw runs can outlive their own completion (`keepOpen`) and be resumed into their recorded session, and every worker run carries an always-on completion goal the supervisor reconciles.
- Hoja read tools answer date questions: `createdAt`/`updatedAt`, server-side state/assignee/project/date filters on `hoja_list`, and `hoja_get` looked up by identifier instead of scanning the 250 most recent issues.
- `Build and test` is green on `main` again after being red since 2026-10-16, with the warm-up-gated session hooks, the poll-boundary line split, the symlink guards on macOS, the quadratic `diffNode`, and the host-dependent tests all fixed rather than retried.
- New measured Tern check: `npm run lint:tern` replays recorded fixtures through the real bridge into a headless Tern at four widths; it is how the fold-reset chip defect was found.

### Fixed

- Oversized tool text now spills to recoverable temporary files rather than
  silently losing its middle. Configurable estimated-token budgets cover all
  text blocks, including results with images, independently of task-hook gates.
  Bash reports spill-write failures honestly instead of publishing empty paths.

- `/btw` now takes over the input slot instead of floating: the command calls Pi's `custom()` with no overlay
  options, so the host clears the editor container, mounts `BtwView` in the input slot and restores the editor plus
  the saved draft on close — the same surface ask-user already uses. `BtwView` delegates `focused` to its inner
  `Input` so the caret, hardware cursor and IME behave like the editor it replaced. In Tern, `/btw` previously died
  at `TernExtensionUI.custom()` with "This panel needs Pi's terminal UI"; the extension now publishes `BtwState`
  snapshots on `@pi-swarm/btw:state` and `TernBtwCard` (`.pi/lib/tern/btw-card.ts`) draws the same flow inline in
  the dock, replacing the composer exactly as the ask dialog does (`#dock`, `remoteFlowActive`). Typing, Enter
  (submit), Escape (abort while running, close when idle) and pointer actions are routed to the card, and abort or
  close come back on `@pi-swarm/btw:abort`/`@pi-swarm/btw:close`, the same ask/close split BtwView uses. Snapshots
  are whole-state, so a missed event cannot desync the card; malformed ones are ignored rather than drawn.
  Covered by `.pi/test/ui/swarm-btw.test.ts` (mount has no overlay options) and `.pi/test/tern/btw-card.test.ts`
  (dock replacement, input ownership, abort/close, malformed snapshots).

### Added

- Pi in a Tern pane reopens its conversation **only after the machine went down**. `.pi/lib/tern/startup-session.ts`
  records which session each `TERN_PANE` owns in `~/.pi/agent/tern-panes.json`, together with the owner pid and
  the boot generation; a start reopens it only when the record came from an earlier boot, the file still exists
  and no live runner owns it. A pane that outlived its program in the same boot (ctrl-c, pane closed, `/new`, a
  Tern-only restart) starts a new conversation, so the old "most recent session" fallback is gone. `/new` now
  works in the pane: it goes through Pi's runtime via a new `newSession` bridge option, and the rebound session is
  recorded, leaving the old conversation behind at once. `PI_TERN_FRESH=1` (or `PI_TERN_RESUME=0`) still forces a
  new conversation. `bridge.start()` seeds the transcript from the session's branch, so a reopened pane renders
  its history on the first frame instead of opening empty. omp's equivalent is its `autoResume` setting (default
  off) plus `--restore` for the interrupted turn, which this does not re-drive. Covered by
  `.pi/test/tern/startup-session.test.ts`, the `/new` cases in `.pi/test/tern/commands.test.ts`, the
  resumed-session cases in `.pi/test/tern/dock.test.ts`, and `tools/e2e/tern-durable-resume.mjs`; verified live
  in a Tern pane: a same-boot restart opened a new session file, `/new` moved the record to a fresh session, and
  a record marked as pre-boot reopened its session with `LIVE_PREBOOT_MARKER` in the first rendered frame.

- Hoja read tools that can answer date questions (#352): `hoja_list` and `hoja_get` still send only two fixed GraphQL
  `query` documents and never a mutation, so both stay read-only. `hoja_list` now returns `createdAt` and `updatedAt`
  for every issue and takes server-side filters — `state` (`open` by default, `closed` for Done and Canceled, `all`, a
  workflow state type or an exact state name), `assignee`, `project`, `team`, `updatedSince`/`updatedBefore` and
  `createdSince`/`createdBefore` (ISO dates, a bare `YYYY-MM-DD` meaning UTC midnight) and `limit` (default 100, max
  200) — plus the `appliedFilter` it used, so a surprising result is visible instead of guessed. One extra sentinel row
  is still read to report `truncated` honestly. `hoja_get` no longer scans the 250 most recent issues, which made older
  issues unreachable once the team passed 250 closed ones: it looks the issue up server-side by `identifier`
  (`filter: { identifier: { eq } }`, verified by introspection) and returns the description, `createdAt`, `updatedAt`,
  priority, URL, state name and type, team, assignee, project and the most recent comments with author, date and body
  (long bodies truncated, count selectable 1–50). Filters travel only as typed `IssueFilter` variables, so no caller
  text can ever become GraphQL; `hoja-mode.test.ts` proves it for every document, parameter and a mutation-shaped
  input. Descriptions moved into `.pi/lib/tools/swarm-hoja.contract.ts`, which the extension now imports so the
  model-facing text cannot drift. See `extensions/hoja-mode/extension.ts`.
- Claw keep-open and resume (#346): a run can now outlive its own completion, so a human and the agent can keep working
  in the same conversation. `claw_spawn` and the routed `Agent` tool take an explicit per-run `keepOpen` (default off),
  recorded on the run before any side effect, so the supervisor's single close point skips that tab across daemon
  restarts and every tick while events, the goal and the Hoja outbox keep being reconciled; a kept tab is not
  supervision work, so it cannot hold the daemon alive. `claw_set_keep {run_id, keep}` releases it and `claw_close
  {run_id}` closes it now (both clear a spent `tab-close` budget so the release always takes effect). `claw_resume
  {run_id}` relaunches a worker into the run's **recorded session file** — `pi --name <label> --session <path>`, the flag
  the installed CLI documents as "use specific session file" and resolves through `SessionManager.open`, appending to
  that file — with no positional prompt, so the task is never re-executed: same run, same Hoja issue, no second issue or
  duplicate run, and it works for a dead worker, a closed tab, a completed run and after a daemon restart (the stale pid
  is cleared first). Resume refuses clearly when the worker is alive, when an active run's worker cannot be *proven*
  gone, when a resume is already in flight, when the session file is missing or gone, when the Hoja issue was deleted,
  and when its retry budget is spent (3 attempts in the shared remedy ledger, one `run_budget_spent` with the reason).
  Status and listing expose `keepOpen`, `resumable` and the reason when not, and a resume emits a normal `resumed` run
  event. With the always-on goal: keep-open never re-arms, extends or pauses a goal (a terminal run's goal ends exactly
  once and its spec is withdrawn), while a resume arms the next *generation* of the same goal — same condition, one run
  record, the ended generation kept in `goal.history`, exactly one spec written before the tab opens, and a new
  generation source so the goal extension's per-source tombstone (which stops a restart from resurrecting a finished
  loop) does not silently block a deliberate resume; a failed resume rolls the re-arm back. See
  `docs/claw/README.md` and `tools/claw/mutation-check.mjs` (14 mutations, all killed).
- Tern turn card as a data projection: one native `tool` head per tool call, nested in the card in call order, carrying
  the verb, a typed target (`command`/`path`/`pattern`), status, live `age` while running and `took` once settled,
  `exit`, `note` and `intent`; the card head is the turn itself with its own clock and a `warning` badge for a
  recovered failure; a running step is open over a bounded live window and a settled one folds to its head;
  `apply_patch` draws per-file `diff` nodes instead of a status word; subagents are `agent` rows and a TaskManage batch
  is one `checklist`. Tern draws and clocks the parts that change every second, so the bridge never re-renders on a
  timer. `diffChildren` now matches children by id and reorders with `move` ops, so a settling step no longer deletes
  and re-adds its siblings (which discarded Tern's per-node fold, scroll and highlight state), and the spacing rules
  moved into `.pi/lib/tern/work-style.ts`. See `AGENTS.md` §Live work rendering contract and
  `node tools/e2e/tern-live-work-demo.mjs` (renders one scripted turn in its own pane).

### Fixed

- `Build and test` is green on `main` again. The job had been red since 2026-10-16, so every merge ignored a check
  that hid real regressions:
  - A session boundary is never warm-up gated. `registerHook` kept every hook dormant until a session had more than
    `HOOK_WARMUP_TURNS` turns, and `session_start` fires while the count is still 0, so `SessionStart` disk hooks,
    `session_shutdown` and `session_before_compact` handlers were permanently dead rather than dormant
    (`.pi/lib/runtime/hook-state.ts`).
  - Background Bash no longer invents a blank line when a 50 ms poll splits a line from its newline: `echo hi` stored
    `hi\n\n` or `hi\n` depending on where the kernel split the pipe, which is why the suite failed under the full run
    and passed alone (`.pi/lib/tools/swarm-bgprocess.ts`, `takeLines`).
  - The knowledge store and supervisor settings refuse a symlink between the managed path and the *configured* root,
    not between it and `/`. On macOS `/var` and `/tmp` are symlinks, so every temporary workspace was rejected
    (`Unsafe knowledge directory`, `unsafe configuration path rejected`), and `memoryIdentity` now canonicalises the
    repository path so a worktree sees the notes its main checkout wrote (`.pi/lib/state/shared-memory.ts`).
  - The configure wizard compares a workspace file with the workspace's real path, so ordinary files are no longer
    rejected on macOS, and `paseo-service.mjs` compares canonical script paths so `render` runs from any directory.
  - `diffNode` compared `JSON.stringify(prev) === JSON.stringify(next)`, and a node's JSON
    includes its children, so every render re-serialised each descendant at every level:
    quadratic in transcript size for the live TUI and the dominant cost of the
    `live-card-identity` property. It now compares a node's own kind and props and recurses
    into children, which emits the same ops in linear time (`.pi/lib/tern/tsp.ts`).
  - The four `turn-work` properties check 300 generated sessions at every intermediate state. They
    collected one `expect()` per state, so a single test posted tens of thousands of task updates to
    the vitest worker channel — the reason they took 150-370 ms locally and tens of seconds on a
    shared runner. They now collect violations and assert them once: same scenarios, same checks.
  - Tern and Claw tests no longer read the host checkout: bridges in `turn-work` and `mcp-bridge`
    start on a throwaway workspace (a `git status` plus a recursive watcher over a tree with seven
    submodules ran inside a 5 s test), the MCP test waits for the startup card to settle instead of
    sleeping 250 ms, `daemon-reload` waits for the daemon's banner instead of reading its log the
    instant the lock appears, and `launch-resilience` warms the TypeScript compiler in a `beforeAll`.
    CI installs `zsh`, because the shell-setup suite executes the generated dispatch in every shell
    the product supports and the runner image ships bash only.
  - Tests that predated an intentional change now assert the new contract: hook tests model a session past warm-up
    (`establishedHookContext`), `TaskBrowserView` takes the real `pi-tui` layout, the artifact-preview test waits for
    its own blob instead of the startup card's image, the Mermaid follow-up names its sources only for questions about
    that hook, memory search asserts the any-term BM25 ranking, and the Tern command tests read the accumulated surface
    instead of the last frame, which the asynchronous startup refresh could overwrite.
  - The new spill test no longer shells out to `rg`, which a bare runner does not install: the retrieval assertion
    uses POSIX `grep` plus a direct read of the spilled file, so the suite keeps passing on a host with no
    developer tools beyond the shell.
- Crash and portability fixes around the edges of a session: an MCP server that dies or closes its pipes now surfaces
  as a transport failure instead of an uncaught `EPIPE` (its last stderr line, control codes stripped and credentials
  redacted, becomes the error), a skill watcher that hits inotify's `ENOSPC` is dropped instead of aborting the
  process, the startup card no longer watches the whole worktree and git directory recursively, `/claw` launches
  workers in a login shell it probed (`PI_CLAW_SHELL`, `$SHELL`, then the usual zsh/bash paths) instead of a
  hardcoded `/bin/zsh`, and `.pi/mcp.json` resolves the GitHub MCP binary from `PATH`, `$GITHUB_MCP_SERVER` or
  `~/.local/bin` with the token taken from the active `gh` login (never stored).
- The same change is merged in `cloverinternational/plataforma` (#468) with both repositories' variables flipped: live dispatches now show `messages → claude-oauth` runs of 154 and 135 requests with **358** and **330** uncached tokens against 4.0M and 2.0M cache reads.
- OCR workflow: the resolved Plexus endpoint is exported into the preflight step itself, not only through `GITHUB_ENV` (which reaches later steps). Without it `ocr llm test` ran with no `OCR_LLM_URL`/`OCR_LLM_MODEL`, failed with "no valid LLM endpoint configured" and every review bailed at preflight.
- `node_modules` is no longer a tracked symlink. Commit 3746215 (PR #338) committed it as a link to the absolute path `/Users/swarm/Work/Clover/trebol/node_modules`; git stores a symlink as its target string, so every clone and every `git worktree add` materialized a link into one machine's directory — dangling elsewhere, and in its own checkout replacing the real dependency tree with a self-referential link (the Claw daemon died with `Cannot find package 'croner'`; after `npm ci` the missing directory read as `D node_modules`, which the launch gate refused as a modified source checkout). `git rm --cached node_modules` plus a `.gitignore` `node_modules` entry (no trailing slash — `node_modules/` matches directories only, which is how the symlink slipped through) removes and blocks it. Sharing dependencies between worktrees stays possible as an explicit, per-worktree, RELATIVE link via `node tools/repo/link-node-modules.mjs <source-checkout>`; nothing in the tooling or CI depended on the tracked link. `tools/repo/check-tracked-symlinks.mjs` (`npm run check:symlinks`, wired into CI as its own job that needs no install) reads the index and fails on any tracked symlink whose target is absolute or resolves outside the checkout, so the regression cannot recur.
- OpenCodeReview now speaks the Anthropic protocol to Plexus (`OCR_LLM_PROTOCOL=anthropic`, base URL normalised by `.github/scripts/ocr-llm-endpoint.cjs`), because its OpenAI protocol cannot emit `cache_control` and Plexus drops the field from `system[]` blocks anyway. Every `chat → claude-oauth` review request had re-billed its whole prompt — 3,400 requests and 98.7M uncached tokens in five days — and now caches: 23,188 uncached input tokens became 8,869 cache reads + 14,479 cache writes on the same review. See `docs/audits/plexus-chat-claude-cache-trace.md`.


## [0.7.1] - 2026-10-22

### Highlights

- Claw run lifecycle (#328, #329): a settled idle notice fires once per `launching`/`running` to `idle` transition instead of on every poll, `send` re-activates an idle or `awaiting_user` run whose next settled turn is then announced, a `launching` run fails after five minutes with a named reason, `claw list`/`status` report `ageSeconds`, remaining time and `since`, and the daemon closes its own tabs when a run completes, is cancelled or fails.
- Claw finish gate (#331): `claw_finish` reports the outcome once the worker's own TaskManage task is completed; unrelated tools and unfinished work stay blocked.
- Claw worker-local clarification (#333): a worker asks the user in its own tab through the native `ask_user_question` modal and continues the same run with the answer, reported as `awaiting_decision`.
- Claw launch resilience (#335): a preflight gate parses the registered entry points before a tab opens, transient load/parse/tool-conflict failures retry with bounded backoff while preserving the real error, deterministic configuration errors never retry, a source checkout that moved or gained tracked edits refuses the launch, and a worker that dies before `session_start` is `failed` with its captured reason instead of `lost`.
- Claw loads a repository's extensions once per worktree (#334): the launch plan identifies a repository by its git common dir and launches with an explicit extension plan, so a checkout registered twice no longer exits on a tool conflict.
- Claw `/reload` refreshes the detached daemon (#339): the daemon stamps a code fingerprint in `daemon.lock`, and a daemon whose code changed on disk is stopped (SIGTERM, bounded wait, SIGKILL only if ignored). Workers are never signalled.
- Runtime auto-continue after a task-gate stop (#337): a turn that ends because the gate blocked a tool receives one bounded instruction naming the remedy, at most twice per episode, and never after an abort, provider error, queued input, completed report or non-gate block.
- Task enforcement read-only exemption (#336): read-only domain lookups no longer fail with "YOU CANNOT EXECUTE ANY TOOL WITHOUT A TASK"; mutating siblings stay blocked.
- Tern ask dialog touch targets (#332): question tabs and option rows are tappable in single- and multi-choice, including the narrow (<60 column) layout.
- Tern runner startup (#307): `prepare` now builds `packages/tools/taskmanage/dist`, which `.pi/lib/tern/task-view.ts` imports, and `doctor` checks for it, so fresh checkouts no longer crash at startup.

### Added

- Claw: every worker run now carries an **always-on** completion goal. The condition is derived from the task the run
  was spawned for (its objective plus the acceptance criteria it states) and recorded on the run
  (`run.goal`, `claw_read`/`claw_list`/`/claw status`), in the task file the worker reads, and in
  `runs/<run>.goal.json`. The worker establishes it after launch in its own process — never as the positional launch
  prompt, which Pi would dispatch as a `/goal` command — and `claw_goal` lets a task widen it (widening only; nothing
  in the worker can remove it). There is **no turn cap, no deadline and no expiry**: while the judge answers NOT_MET the
  loop continues. Only semantic brakes end it, each exactly once: MET, IMPOSSIBLE, `claw_finish` (cleared *before* the
  report, so the settle that follows pays for zero judge calls), cancellation, the worker's own question, and any
  terminal run state. Status exposes condition, turns used, judge calls, last verdict and elapsed time; a goal that runs
  unusually long raises ONE warning notice and is never stopped by it. The judge's per-settle bound (8 tool turns, 8 MiB
  transcript) is unchanged. See `docs/claw/README.md`.
- Claw: worker-local clarification. A worker asks the user in its own tab through its native `ask_user_question` modal and continues the same run with the answer; the daemon reports the wait as `awaiting_decision` (distinct from the terminal `needs_user`/`awaiting_user`), refuses `claw_send` while a modal is open, never fabricates a question from a summary, and falls back to a truthful `needs_user` report when the modal is cancelled or unavailable. See `docs/claw/worker-clarification-2026-10-22.md`.
- Claw supervises itself: written SLOs the daemon enforces, so check-ups no longer need a human prompt. Every run is bounded to a terminal state (launch 300 s, idle stall report 600 s, supervisor fail 3600 s), every terminal run's worker tab is closed with jittered retries and one `run_tab_orphan` report when it cannot be, each act happens at most once per run per state inside a budget, low-severity notices collapse into one `claw_digest` per 5 minutes plus a heartbeat while workers run, a `needs_user` decision flags its own tab and repeats in bounded digests, and a run that provably produced nothing (a launch failure with no tab, or a worker that died before its first settled turn) is relaunched once on the same Hoja issue, while a run stuck past its own deadline is never restarted and records `run_budget_spent` with the reason. See `docs/claw/slo-2026-10-22.md` and `tools/claw/metrics.mjs`.

### Fixed

- Claw: a terminal run's worker tab is no longer left open when the Tern snapshot fails. `reconcileRun` gated the close on `live !== undefined`, so an unresponsive Tern skipped it with no retry, no report and no inbox kind; the close now runs regardless, retries with backoff, and reports an orphan once. `lost` runs are closed too.
- Claw: worker-local clarification. A worker asks the user in its own tab through its native `ask_user_question` modal and continues the same run with the answer; the daemon reports the wait as `awaiting_decision` (distinct from the terminal `needs_user`/`awaiting_user`), refuses `claw_send` while a modal is open, never fabricates a question from a summary, and falls back to a truthful `needs_user` report when the modal is cancelled or unavailable. See `docs/claw/worker-clarification-2026-10-22.md`.
- Prompt cache: the assembled system prompt no longer changes under a running session when the repository's tracked-file census changes. `<workspace_extensions files="N">` sits at byte ~467 of the system prompt (section 2, before the Forge, reporting, delegation and response-check sections), and `resolveWorkspace` re-ran `git ls-files` on every assembly, so one added or committed file rewrote the prompt at byte 543 and invalidated 97.2% of it. On fireworks/DeepSeek a single changed digit there drops the cached prefix from 5,692 tokens to 0 (measured on the live route; restoring the bytes restores the hit). The snapshot is now memoised per `<session>|<cwd>`, which matches Swarm (`sdk_integration_config.go LoadAndInjectContext` renders the workspace context once at startup), lets a new session still read a fresh census, and removes one `git ls-files` subprocess per assembly. Measurements in `docs/audits/prompt-cache-prefix-audit.md`.
- Claw worker launches survive an extension source that is being edited: a launch gate (`.pi/lib/claw/preflight.ts`) parses the registered entry points and their local imports before a tab opens, retries transient load/parse/tool-conflict failures with bounded backoff and jitter while preserving the real error, never retries deterministic configuration errors, and refuses a launch when the source checkout moved or gained tracked edits since the run was created. The gate's refusals and the startup-failure report both name the source checkout.
- Task enforcement: read-only domain lookups (`hoja_list`, `hoja_get`, `vault` `list`/`get`, `context_search`/`context_outline`/`context_read`/`context_inspect`, `HistorySearch`, `HistoryGet`) no longer fail with "YOU CANNOT EXECUTE ANY TOOL WITHOUT A TASK" when no task is focused. Mutating siblings (`vault` `add`/`remove`, `context_index`/`remember`/`reindex`/`delete`, spawning and sending tools) stay blocked.
- Claw: `/reload` now refreshes the detached daemon instead of leaving a supervisor running older code. The daemon stamps a code fingerprint (checkout HEAD plus a sha256 of `.pi/lib/claw` sources) in `daemon.lock`, exits when the code on disk changes, and `session_shutdown` with reason `reload` (plus `/claw on` and the next request) stops a daemon whose stamp differs — SIGTERM, bounded wait, SIGKILL only if ignored, and a reported failure instead of silence. Workers are never signalled and their runs reconcile from persisted state. See `docs/claw/daemon-reload-2026-10-22.md`.
- Runtime: a turn that ends because the task-enforcement gate blocked a tool no longer idles until a human types `continue`. When the run is about to settle after the gate's own block message with no further tool call, the runtime injects one bounded instruction that names the remedy (create or focus a TaskManage task, or use an already-exempt path such as read-only tools, or `claw_finish` once a task is completed). At most two auto-continues per episode, deduped per stop, reset by real progress or a real user turn; aborted runs, provider errors, queued input, completed reports and non-gate blocks are never resumed, and a spent budget surfaces a visible notice instead of looping.
- Claw: the idle notice is transition-only, `send` re-activates an `awaiting_user` run with a live tab and otherwise names the relaunch step, a `launching` run fails after five minutes with a reason, `claw list` reports `ageSeconds` and time left, and the daemon closes its own tabs for runs that complete, are cancelled or fail. Tern `close` answering "no block" counts as already closed.
- Claw: sending input to an idle worker re-arms the idle notice for its next settled turn, and `status` reports `since` for runs awaiting the user.
- Tern runner no longer crashes at startup on fresh checkouts: `prepare` now builds `packages/tools/taskmanage/dist` (imported by `.pi/lib/tern/task-view.ts`), and `doctor` checks for it.
- Tern ask dialog: question tabs and option rows are tappable. A tap on a single-choice row answers and advances like a digit key, multi-choice rows toggle, double-tap still activates, and the narrow (<60 column) layout keeps the same tappable rows.
- Claw: a worker can report its outcome with `claw_finish` after its own TaskManage task is completed; unrelated tools and unfinished work stay blocked by task enforcement.
- Claw workers start in a worktree of this repository again. Pi compares package sources by lexical path, so a checkout registered in `~/.pi/agent/settings.json` plus the same repository's own `.pi/settings.json` `packages: [".."]` loaded every extension twice and pi exited on `Tool "X" conflicts with ...`. New `.pi/lib/claw/launch-plan.ts` identifies a repository by its git common dir (realpath outside git), keeps the checkout the worker runs in, and launches the worker with an explicit `-ne -e ...` extension plan; distinct repositories are untouched and the decision is recorded in `launchNote`. A worker that dies before `session_start` is now `failed` with the reason from its captured stderr (`.swarm/claw/runs/<run>.worker.log`) instead of `lost`.

### Compatibility

- No extension entry point was added, removed or renamed in this release: `package.json` `pi.extensions` is unchanged from 0.7.0, and no tool was renamed.
- The task-enforcement gate is narrower, not removed. `claw_finish` (after the worker's own task is completed) and the read-only domain tools (`hoja_list`, `hoja_get`, `vault` `list`/`get`, `context_search`/`context_outline`/`context_read`/`context_inspect`, `HistorySearch`, `HistoryGet`) are exempt; mutating siblings (`vault` `add`/`remove`, `context_index`/`remember`/`reindex`/`delete`, agent-spawning and sending tools) remain blocked.
- `/reload` and `/claw on` can now stop a detached daemon that runs older code. In-flight workers are not signalled and their runs reconcile from persisted state.
- A turn stopped by the task gate may now resume on its own with a bounded remedy instruction, at most twice per episode. Aborted turns, provider errors, queued input, completed reports and non-gate blocks are never resumed, and a spent budget surfaces a notice instead of looping.
- `update-manifest.json` is at 0.7.1, so an installed 0.7.0 is told "Trebol 0.7.1 is available" and `/trebol-update install` performs the upgrade. `npm ci` runs `prepare`, which now also builds `packages/tools/taskmanage`.

## [0.7.0] - 2026-10-21

### Added

- Claw: orchestrator and worker runs routed through `/claw`, with worker tabs named after their task and per-launch `provider` and `model` options (default: unset, so Pi's configured provider and model are used; a provider requires a model).
- Hoja mode: read-only Hoja tools (`hoja_list`, `hoja_get`) registered through the `hoja-mode` extension.
- Ask-user: multi-select questions render as checkboxes.
- Upgrade prompt extension (`extensions/upgrade-prompt/`).

- OSC 7501 program-status reporting: Trebol now tells the terminal what it is doing (`idle`/`working`/`blocked`/`done`/`error`/`clear`) via terminal-native escape sequences, so terminals, multiplexers, and agentic inboxes can show session state without screen scraping. New `swarm-program-status` extension with a TTY gate and `TREBOL_PROGRAM_STATUS=0|1` override.

### Fixed

- Tern browser: `click` navigates and waits for the resulting load, `goto` waits for load, and a dead pane returns an actionable hint instead of a raw `no such pane` error.
- Tern groups consecutive tool steps into a turn summary (live view shows active steps; finished runs collapse to done/failed/interrupted) and restores persisted tool calls on reload.
- Ctrl+B moves the running foreground Bash command to the background.
- `/goal` verdict judging uses an answer-only prompt (MET / NOT_MET / IMPOSSIBLE).

- Preserve `--append-system-prompt` when the Forge prompt extension replaces Pi's default system prompt.

- TaskManage reuses saved answers with evidence revalidation, supports trusted evidence roots and explicit aliases, reports actionable citation errors, rebinds on session switches, and rolls back atomic cancellation. Add regression coverage and isolate hook-test environment state.

- `autogenskills` hook group starts disabled by default; enable it explicitly with `/hooks autogenskills on`.

- `apply_patch` and Bash `cwd` no longer reject paths outside the workspace. The workspace-only `checkAllowedPath` check is removed from both.
- Headless sub-agents no longer send `temperature`; `claude-haiku-5-5` rejects it with a 400. Model-default temperature is removed in headless mode too.
- Restore the bounded, centered overlay options for the `/btw` side-question view.
- Running-work detail view: PageUp/PageDown only scroll in detail mode.

## [0.6.0] - 2026-10-07

### Highlights

- Replace the previous ask-user implementation with the MIT-licensed
  `eko24ive/pi-ask` implementation in `extensions/ask-user`. Add structured
  questionnaires, single/multi-select answers, custom answers, notes, review,
  replay and settings. Run its 205 focused tests in CI.
- Port local compaction and context changes to the independent extension layout.
  Start estimated-context compaction at 325,000 tokens to leave headroom below
  the 330,000-token organization target; retain native compaction as a fallback
  for smaller models and unknown usage.
- Simplify footer reporting: remove the redundant context-model fallback label
  and duplicate autogenskills context gauge; show the active skill only when set.

### Compatibility

- The public tool name remains `ask_user_question`, but it now accepts the new
  questionnaire schema rather than the previous single-question schema.
- The former ask tool's autonomous-answer consultation and legacy timeout
  argument are not retained. Questions use the new explicit submit/cancel flow.
- Extensions are selected through `extensions/<name>/index.ts`. Existing custom
  resource filters using the old layer paths need migration; personal settings
  are not automatically rewritten.

### Other changes

- Flatten Pi extensions into individually selectable entries, preserve the tool surface, adopt native settlement/continuation, scope compatibility handlers, and repair macOS PTY execution and installation diagnostics.

- Add an open issue triage script under `tools/experiments` for batching repository issue review.
- Accept live tool results as TaskManage evidence, so in-session tool output can back completion answers.
- Rely on Pi's native CodeMode tool instead of the custom codemode registration.
- Improve the conversation footer: workspace/branch and model/state reporting plus schedule status countdowns.
- Add cited answers to scoped memory lookup: `memory_history ask`/`recall` return validated source cards alongside bounded answers.
- Correct blocked tool choices within the same session through the shared hook correction coordinator, with escalation after repeated attempts.
- Compact sessions at a fixed token threshold with mandatory compaction instead of waiting for pressure.
- Add a runtime switch (`/trebol-toggle`, Ctrl+N) for the Trebol extension pack with shape-checked reload and no per-press config writes.
- Reconcile TaskManage #38 review evidence and guard validation error decoration.
- Add `tools/repo/list-env-keys.py` to print environment variable names from a
  JSON array without exposing values, with optional prefix filtering.

- Accept canonical numeric task references in TaskManage: integer `taskId`,
  `parentTaskId`, `addBlocks`/`addBlockedBy` entries and `{ref}` targets are
  coerced to the decimal-string IDs returned by `op:list`/`op:create`, and
  `{"ref":"<task id>"}` now resolves a literal task ID when no key binding
  matches (cloverinternational/trebol#33, #35, #36).
- Match TaskManage evidence headings with punctuation (?, parentheses, commas)
  punctuation-insensitively on both sides, while exact and dash-slug matches
  keep working (cloverinternational/trebol#36).
- Repair bootstrap planner replies automatically: fenced JSON with trailing
  prose, unwrapped JSON followed by commentary, and payloads with trailing
  text no longer degrade bootstrap; truncated JSON still fails with a clear
  error.
- Split TaskManage evidence reference lists on `;` and `,` even when no
  whitespace follows the separator, so `a.md#X;b.md#Y` resolves both files
  like `a.md#X; b.md#Y` already did; separators inside headings that do not
  start a path-like reference remain unsplit.
- Resolve string task references in `addBlocks`/`addBlockedBy` against the
  persistent key ledger as well as the current batch, matching the
  `{"ref":…}` form so dependency arrays no longer fail with not-found when
  they name a task created in an earlier batch.
- Redesign the interactive Bash tool card to the Oh My Pi-style framed layout: framed call card, status header with success/error/timeout icons, labeled Output section with the same tail-window collapse, and a dim Wall/Timeout/Exit stats line.
- Add the reusable framed-card drawing helper for tool cards and let `renderShell: "self"` tools own their own collapse in the default renderer wrapper.
- Add a dedicated Read tool renderer (image-aware result summary and call card) and register it with the Read tool.
- Correct stale validation and parity documentation in AGENTS.md (removed `test:parity`/`parity:probe` references, fixed global-install import notes).
- Document global `pi install` usage in the README.

## [0.5.0] - 2026-09-28

- Require Mermaid diagrams in substantial explanations through all system-prompt paths, repair eligible Mermaid syntax errors, and add a one-shot follow-up hook.
- Improve history search resource handling and matching; refine tool gating and lifecycle behavior.
- Add renderer audit and capture tooling, documentation, and cleanup of accidentally tracked build/debug artifacts.
- Update task-management contracts and validation guidance.
- Check out submodules in the CI build-and-test job so the import-resolution check sees pinned vendor sources.

## [0.4.0] - 2026-09-23

- Add evidence-backed memory candidate capture, explicit offer handoff, bounded
  review, PageIndex source discovery, cited retrieval, and read-only memory-agent
  lookup. Keep unverified candidates distinct from verified knowledge; expose
  `/memory-capture`, `/memory-review`, and interactive `/memory-promote` controls.
- Capture TaskManage questions and evidence-backed answers; tighten task
  execution and bootstrap guidance, restore task state, and add the read-only
  `/tasks` browser.
- Add `/init` project interviews and inspect → plan → approved apply scaffolding,
  with workspace structure and Bash/path safeguards; improve tool argument
  contracts and diagnostics across history, MCP, vault, and CodeMode.
- Add `/supervisor` controls for optional Jev knowledge and operational audits,
  bounded memory maintenance, and reviewer status; include staged backfill and
  skill-curation tooling for manual review rather than automatic promotion.
- Add Clover startup notices and improve TUI tool renderers, hook lifecycle,
  agent settling, and prompt reassembly across workspaces and settings.
- Surface Paseo auto-start failures in startup notices without changing the
  explicit `/paseo setup apply` authorization introduced in v0.3.0. Retire the obsolete
  Swarm parity probes and fixtures; document retrieval and review limitations.
- Read the installed package version for update checks instead of a stale
  hard-coded value; keep release metadata, tests, and import checks consistent.

## [0.3.0] - 2026-09-17

- Add a provider-neutral long-running monitor agent with bounded retries,
  persisted observations, and pause/resume/cancel controls.

- Use Tailscale LocalAPI ETag/If-Match conditional writes to reject concurrent
  Serve changes, preserve JSON responses up to an explicit 8 MiB bound, and
  revalidate process start-time identity immediately before stopping a daemon.
- Require explicit `/paseo setup apply` or tool `apply: true` before modifying hostname
  configuration or Tailscale Serve; ordinary session startup does not expose the daemon.
- Retain daemon records on failed stops, clean up failed launches, support legacy
  stop records, and serialize update/build with lifecycle operations. Reject
  non-target Serve routes and anchor Linux atomic writes to directory descriptors.

- Automate per-machine Paseo Tailscale setup: preserve nested hostname config,
  hot-reload without restarting agents, configure nonconflicting persistent
  tailnet-only HTTPS routes, and verify HTTP plus WebSocket readiness.
- Use installation-relative Paseo paths, per-user daemon state, loopback defaults,
  bounded asynchronous subprocesses, and shared setup/start locking. Add focused
  regression tests and document installation prerequisites and limitations.

- Harden tool reliability, history argument normalization, and TaskManage validation.

- Add optional `/mem on|off|status` bootstrap memory enforcement with prompt and tool-call safeguards.

- Align HistorySearch field normalization and segment filtering with case, runtime, sorting, and ordering options.

- Add the paseo tool extension and register it in the 30-tools layer.
- Auto-start Paseo sessions with Tailscale-aware listening and add mobile relay pairing.
- Add a bootstrap-settings adapter that augments the native /settings panel.
- Mark the paseo vendor submodule as shallow.

- Add a repository-backed update checker with hourly checks (exposed as
  `/trebol-update` in v0.4.0).
- Allow overriding the update manifest URL with `PI_SWARM_UPDATE_URL` for testing.
- Add CI: mandatory changelog gate, release-metadata consistency, build and test.
- Add the Plexus OpenCodeReview (luna) advisory PR review workflow.
- Refine bootstrap selector evidence, shared-memory namespaces, and renderer output.
- Register the agent-mcp and oh-my-pi vendor submodules in `.gitmodules` so CI checkout succeeds.
- Sync `package-lock.json` with the `@pi-swarm/bootstrap` workspace so `npm ci` succeeds.
- Make tests CI-safe: honor explicit `headless: false` in InteractionBroker and derive the project name from the checkout path.

## [0.2.1] - 2026-09-15

- Accept the Kitty keyboard protocol CSI-u encoding of Enter in the running-work
  footer so inspection opens when Pi enables enhanced key reporting.
- Strip ANSI/OSC escapes and hard-wrap inspection text so a wide child transcript
  line cannot trip the editor's width validation and terminate the TUI.
- Treat a missing child transcript as an expected cleanup race: fall back to
  buffered output instead of surfacing a raw filesystem path, and catch rejected
  editor promises so a closing child view cannot raise an uncaught rejection.
- Add an optional per-user systemd unit installer for reboot-safe Paseo startup
  on Linux.
- Write goal-evaluation transcripts with 0600 permissions and a bounded size, and
  reject model-supplied regexes that can backtrack catastrophically.
- Treat combining marks and ZWJ sequences as zero-width in the metrics footer so
  accented text and emoji are no longer truncated early.

## [0.2.0] - 2026-09-11

- Harden bootstrap task handoff so generated guidance is attached through valid TaskManage operations.
- Make Forge prompt transparency explicit for debugging and testing.
- Clarify vault tool and command descriptions for stored connection entries.

## [0.1.0] - 2026-01-01

- Initial Pi-Swarm extension pack release.

To publish a release, update the root package version, this changelog, and
`update-manifest.json` in one commit, then tag the commit. The checker only
notifies; `/trebol-update install` delegates installation to Pi with
`pi update --extensions`.

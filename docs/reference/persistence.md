# Persistence slice

Task state uses Pi session entries as an append-only journal. Each new
`pi-swarm-task-state` entry carries `schemaVersion`, a monotonic `revision`,
and `savedAt`; replay selects the highest revision rather than relying on
entry ordering. Legacy unversioned entries are accepted as schema v1 and
future versions are ignored (fail closed). `TaskManager.metrics()` exposes
mutation/read/failure counters and the last durable revision for lightweight
telemetry.

The payload contains task state only: the complete task list, with the
`created`/`updated` lifecycle events of each task. A snapshot is appended
synchronously for every successful create/update, so a mutation is in the
journal before its result is returned.

Tool observations (one per audited tool result on the focused task) are not
task mutations and are not part of the snapshot. They used to be: every tool
result appended a full snapshot whose audit list was one event longer than the
last, 0.76 GB over 196 real sessions. They are now buffered in memory and
appended as `pi-swarm-task-audit` deltas:

```json
{ "schemaVersion": 1, "events": [{ "taskId": "1", "seq": 4, "at": "...", "tool": "bash", "toolCallId": "...", "outcome": "success", "summary": "bash: npm test", "actor": "main" }] }
```

`seq` is the event's position in the task's audit list when it was made, which
restores the original order (timestamps have millisecond resolution). A delta
is written right before the next snapshot, at `agent_end`,
`session_before_compact` and `session_shutdown`, and whenever
`TASK_AUDIT_FLUSH_EVENTS` (50) observations are waiting. A crash can therefore
lose the unwritten tail of observations, never a task mutation.

Replay selects the highest-revision snapshot and merges every audit delta on
the branch into its tasks; deltas for tasks that no longer exist, malformed
records and future `schemaVersion`s are ignored. Compatibility:

- **Old session, this build.** A snapshot written before the deltas existed
  carries its tool observations inline. They are restored as they are, and
  opening the session writes nothing. The first time this build writes a
  snapshot (which no longer carries them) it first copies them to one delta, so
  they are not lost. Existing entries are never rewritten.
- **New session, older build.** The older build reads the latest snapshot and
  restores the same task list (ids, status, focus, questions, answers, notes,
  dependencies, keys, `nextId`). It does not see the tool observations, which
  only `get` with `include_audit` exposes. Snapshots it then writes carry its
  own observations inline; this build reads both sources and keeps each
  observation once. After such a round trip the relative order of the two
  builds' observations is approximate.

Audit events remain opt-in in the `get` DTO (`include_audit`) so routine RPC
output stays compact and does not leak internal history.

`pi-swarm-task-hooks` (the task-hooks coordinator in `task-hooks.ts`) holds
cadence counters only and is written on a nudge decision or at a checkpoint
(`agent_end`, compaction, shutdown, every `HOOK_CHECKPOINT_EVENTS` unsaved
events), and only when it changed. See the hook table in `AGENTS.md` for what
is and is not restored.

Measure with `npx vite-node tools/perf/taskmanage-session-bytes.ts [toolCalls]`. Secrets and provider payloads are not persisted by
this slice; provider/cache telemetry remains hash/header-only in the Pi
extension.

Validation and replay are offline-testable and do not require credentials or
network access. Run `npx vitest run packages/tools/taskmanage/test` and
`npm run build -w @pi-swarm/taskmanage`.

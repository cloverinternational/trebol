# Durable memory history

The `memory_history` Pi tool provides versioned durable recall. Records are stored as
Pi session entries (`pi-swarm-memory`) and are isolated by namespace, workspace,
and session. `remember` redacts common API keys, bearer tokens, and password/token
assignments before appending. `search` matches text and tags; `replay` returns the
scope's records chronologically. The `migrate` operation converts legacy `memory`
entries offline into schema version 1 records. Unknown future versions are ignored
to avoid unsafe interpretation.

## Model used by recall, ask, offer and candidate review

`recall`/`ask` (retrieval) and `offer`/candidate review (review) run a separate
`pi` child that needs a concrete `provider/id` model. Resolution order, in
`.pi/lib/state/memory-model.ts`:

1. `PI_SWARM_MEMORY_RETRIEVAL_MODEL` / `PI_SWARM_MEMORY_REVIEW_MODEL`
2. `memory.retrievalModel` / `memory.reviewModel`, then the shared `memory.model`
3. the session's active model (`ctx.model`, converted to `provider/id`)

There is no built-in provider alias. With none of these set, `recall`/`ask`
fail with a message naming the settings key rather than silently calling an
unrelated model.

```json
{
  "memory": {
    "model": "clover-plexus/glm-5p3-flash",
    "reviewModel": "clover-plexus/glm-5p3-flash"
  }
}
```

Either `settings.json` (user or project) is read through `pi.getSettings()`,
which merges both and preserves unknown keys.

## When the child writes no selection receipt

The child prompt tells the agent to submit its outcome only by calling
`memory_select`; it never asks for a JSON blob in prose, because that competes
with the tool call and silently produces no receipt on larger card sets.

The child's tool budget scales with the snapshot: one `memory_browse`, a read
per offered card and the final `memory_select` all fit (`cards + 3` calls,
bounded by the 12-card cap). A flat eight-call budget was exhausted on
eight-or-more-card snapshots — the model read every card and then could not
submit — so the parent reported "ended without submitting a selection" for an
answer it had already worked out. The regression is pinned by
`.pi/test/state/memory-retrieval-budget.test.ts`.

As defence in depth, the parent also scans the child's bounded stdout (64 KB,
at most eight candidate objects, 8 KB per object) for a selection object the
child printed instead. A printed object is accepted only when it passes exactly
the receipt rules: `supported === selected.length > 0`, every key was offered
in the snapshot, no duplicate keys, `why` and `note` bounded, and an `ask`
answer that is non-empty iff `supported` and cites `[mN]` only for selected
keys. A fabricated key is never accepted. A printed object that fails those
rules is reported as `invalid-selection` with the failing rule; no selection at
all is `unavailable`, because the child may have failed before it could select
or simply declined. `invalid-selection` therefore covers a committed receipt or
a printed selection that exists but cannot be used. The `unavailable` reason is
bounded and redacted and distinguishes:

| Child outcome | Reported reason |
|---|---|
| provider/gateway error in output | `Memory model request failed: …` |
| killed at the timeout | `… timed out without a selection receipt` |
| nonzero exit | `… exited N without a selection receipt` |
| clean exit, no submission | `… ended without submitting a selection` |

## Query and task size limits

A `query` is at most 500 characters for every reading operation — `search`,
`recall` and `ask` — and the limit is advertised as `maxLength` in the tool
schema, so a caller can see it before calling. An over-long query is **refused**
with its actual length (`Query is 612 characters; the limit is 500. Shorten it,
or split it into focused lookups.`) rather than truncated: shortening a question
silently changes what was asked, the same reason `/upgradegoal` refuses an
over-long goal instead of degrading it.

`recall` and `ask` also paste the focused task into the child prompt as context.
That text is environment, not the question, so it is truncated to 1600
characters — but not silently: the result carries a `warnings` entry naming the
truncation, and the rendered text shows it as `Note: …`.

## Scope routing

Repository, worktree and global records live in the scoped knowledge store
under `~/.swarm/memory`. Session scope is the legacy record store kept in the
session's Pi entries (`pi-swarm-memory`): `remember`, `search`, `replay` and
`migrate` with `scope=session` all use it. `search`/`replay` with `scope=all`
merge the session records into `legacy[]` (labelled `legacy-session-memory`)
alongside the repository/worktree/global legacy scan, so a record just written
with `scope=session` is visible to the same search. Session scope still does not
support `get`, `correct` or `delete`; those require a scoped knowledge record.

Live check through real Pi, with the retrieval child on a real model and synthetic records:
`node tools/e2e/memory-ask-live.mjs <provider/model>`.

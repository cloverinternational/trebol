/** Run lifecycle on the daemon side. A run is persisted before each side effect and moves through phases
 *  intent -> create_dispatched -> issue_created -> tab_opening -> tab_open.
 *  - intent: nothing has left the process. A Hoja create that is refused is a definitive failure; an expired deadline
 *    refuses the launch before any side effect.
 *  - create_dispatched: the Hoja create may have been applied (its answer may have been lost or late). This phase is
 *    reconciled only by the run marker and never re-sends the create, because absence of the marker is not proof that
 *    the create was not applied. Launch is blocked until the issue is found and verified.
 *  - tab_opening: the tab call may have created a tab, so it is never retried; it is reported instead.
 *  Liveness tradeoff: if a create never commits, the run stays unresolved until a human decides (see docs/claw). */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { HojaRequestError, type HojaClient, type IssueRef, type IssueView, type Resolved } from "./hoja.ts";
import { clawSession, findRunBlock, launchTab, tabLabel, type TernExec } from "./launcher.ts";
import { describePlan, type LaunchPlan } from "./launch-plan.ts";
import { goalSpecOf, startGoal } from "./goal.ts";
import { describeSource, preflightLaunch, snapshotSource, type Preflight } from "./preflight.ts";
import { recordAttempt, remedyKey } from "./remedy.ts";
import { TERMINAL, type ClawStore, type Run, type SpawnInput, type OutboxOp } from "./store.ts";
import { buildUpgradePrompt } from "./upgrade-prompt.ts";

export const MAX_INTENT_ATTEMPTS = 5;
export const RECONCILE_MS = 15_000;
export const HOJA_START_STATE = "In Progress";
export type ClawHoja = Pick<HojaClient, "resolve" | "createIssue" | "readIssue" | "findIssueByMarker" | "findIssueByIdentifier" | "comment" | "setState">;
/** `planLaunch` decides how the worker loads extensions; absent means Pi's own package discovery.
 *  `hoja` absent means this daemon has no board configured: runs started without a project are local, and a request
 *  that names a project or a parent is refused before anything is written (see `startRun`). */
export type LaunchDeps = {
	store: ClawStore; hoja?: ClawHoja; tern: TernExec; workspace: string; now?: () => Date;
	planLaunch?: (cwd: string) => LaunchPlan;
	/** The launch gate. Defaults to the real extension-source check; tests inject a scripted one. */
	preflight?: Preflight;
	/** Waits between launch-gate attempts. Defaults to a real timer; tests record the delays instead of waiting. */
	sleep?: (ms: number) => Promise<void>;
	/** Jitter source for the retry backoff. Defaults to Math.random. */
	random?: () => number;
	/** Mandatory executables, checked before any Hoja write. A worker tab is opened with the Tern CLI, so a machine
	 *  without it must fail the run before its issue exists instead of after. Absent means no check (the launcher's own
	 *  error still reports it), which keeps every caller that predates this gate unchanged. */
	prereqs?: () => Promise<{ ok: boolean; error?: string }>;
};

/** The worker's model choice. Both unset means pi's configured default. pi's --provider only searches for --model, so a provider needs one. */
export function workerModel(input: { provider?: string; model?: string }): { provider?: string; model?: string } {
	const provider = input.provider?.trim() || undefined;
	const model = input.model?.trim() || undefined;
	if (provider && !model) throw new Error("provider needs model: pass model too, for example provider anthropic with model claude-opus-5-5");
	for (const value of [provider, model]) {
		if (value !== undefined && !/^[\w./:-]+$/.test(value)) throw new Error(`provider and model must be plain identifiers: ${value}`);
	}
	return { provider, model };
}

export const runMarker = (runId: string) => `<!-- claw-run:${runId} -->`;
export const opMarker = (opId: string) => `<!-- claw-op:${opId} -->`;

/** A run's id derives from its request id, so the caller holds a stable handle before the daemon has acted. */
export const runIdFor = (requestId: string) => `run-${createHash("sha256").update(requestId).digest("hex").slice(0, 20)}`;

/** The worker tab name: the Hoja identifier first, so the tab says which issue it works on. Known once the issue exists. */
export const tabNameFor = (run: Pick<Run, "label" | "hoja">): string => tabLabel(`${run.hoja?.identifier ?? ""} ${run.label}`.trim());

export function defaultLabel(task: string, cwd: string, workspace: string): string {
	if (resolve(cwd) !== resolve(workspace)) return tabLabel(basename(cwd));
	const words = task.replace(/[^\p{L}\p{N}\s-]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 5).join(" ");
	return tabLabel(words);
}

export function taskFile(run: Run): string {
	const h = run.hoja;
	// The always-on goal is stated here so the worker can read the exact condition it is judged against. It is never
	// part of the launch prompt (a positional prompt beginning with "/" is dispatched as a command, not as a turn).
	const goal = run.goal && run.goal.status !== "unavailable" ? `
## Completion goal (always on)

This run is judged against this condition until it is met:

${run.goal.condition}

The loop continues while the judge answers NOT_MET; it ends on MET, on IMPOSSIBLE, or when you call \`claw_finish\`
(which clears the goal first, so no further judge call happens). You cannot remove the goal. If the task needs more than
the criteria above, widen it with the \`claw_goal\` tool — widening only adds criteria.
` : "";
	// A board-backed run names its issue and forbids moving it to Done. A local run says the opposite of both, because
	// there is no issue to name: its record is the store, and inventing an identifier here would send a worker looking
	// for an issue that does not exist.
	const identity = h
		? `Your Hoja issue is **${h.identifier}** (team ${h.teamKey}, project "${h.project}", assignee ${h.assignee}).
Do not start other workers, triggers or schedules. You are a depth-1 worker: Agent, Delegate, BackgroundTask and claw_spawn are blocked. You may use Subagent for in-session sub-agents.
Never move ${h.identifier} to Done; a human decides that.`
		: `This run has no Hoja issue: its record is the Claw store and this task file. Nobody will move an issue for it,
so your \`claw_finish\` report is the only result anyone reads.
Do not start other workers, triggers or schedules. You are a depth-1 worker: Agent, Delegate, BackgroundTask and claw_spawn are blocked. You may use Subagent for in-session sub-agents.`;
	return `# Claw worker — run ${run.id}

You are a worker started by the Claw orchestrator. ${identity}

## Task

${run.task}
${goal}
## When you need a decision

You have your own \`ask_user_question\` tool and your own tab, and the user answers in this tab. Do not route a decision
through the orchestrator.

1. Before ending a turn that needs a decision, call \`ask_user_question\` with one short question set: the concrete
   options and why each one matters.
2. This turn is suspended until the user answers or cancels the modal in this tab. An answer returns to you as the tool
   result; continue the same run with it. Do not start another run and do not ask the orchestrator to relay the answer.
3. If the modal is cancelled, unavailable (no interactive terminal), or \`ask_user_question\` is missing: do not ask
   again in a loop and do not invent a question. Call \`claw_finish\` with outcome "needs_user" and a summary that states
   the exact question, the options, and what you will do with each answer. The user can answer in this tab and this same
   run continues here.

## Finish (required)

When the work is finished, call the \`claw_finish\` tool exactly once:
- \`outcome\`: "completed" only when the task is done and verified; "failed" when it cannot be done; "needs_user" when you need a decision.
- \`summary\`: what you did and what remains.
- \`evidence\`: concrete references (commands run and their results, files changed, URLs, identifiers). Required for "completed".
- Call it on its own: \`claw_finish\` must be the only tool call in its turn. A finish sent in the same message as
  another tool is refused and records nothing, because the report would race the work it describes.

Ending a turn without calling \`claw_finish\` is reported to the orchestrator as idle, not as done.
`;
}

/** The worker-facing instruction that says HOW to open its task file.
 *
 *  It names the shell, not `Read`: in this harness `Read` is the artifact viewer (`readArtifact` in
 *  `.pi/lib/tools/swarm-read-image.ts`, registered by `extensions/swarm-fs-tools`), which accepts only images, SVG and
 *  PDF and answers a Markdown path with an ERROR telling the caller to use `sed`/`rg`. Instruction and tool had drifted
 *  apart, so a worker's first action failed and cost a turn. Exported so the launch prompt, the tests and the e2e
 *  harness all read the same line and cannot drift again. */
export function taskInstruction(taskPath: string): string {
	return `Your Claw task file is plain Markdown at ${taskPath}. Read it with the shell (for example \`sed -n '1,400p' ${taskPath}\`) and execute it in full.`;
}

/** A worker's first user turn. By default it is byte-identical to what `/upgrade <instruction>` sends, built from the
 *  same template rather than the slash command: a positional prompt starting with "/" is dispatched as a command, which
 *  only works when the worker happened to load the upgrade extension. `upgrade: false` on the run sends the plain line. */
export function launchPrompt(run: Pick<Run, "upgrade">, taskPath: string): string {
	const instruction = taskInstruction(taskPath);
	return run.upgrade === false ? instruction : buildUpgradePrompt(instruction)!;
}

export function issueDescription(run: Run, mark: string): string {
	return `Created by Claw run \`${run.id}\`${run.trigger ? ` (trigger \`${run.trigger}\`)` : ""}.\n\n**Working directory:** \`${run.cwd}\`\n\n## Task\n\n${run.task}\n\n${mark}`;
}

/** Verifies the issue as the server stored it, not as the request described it. */
export function verifyIssue(view: IssueView, resolved: Resolved, mark: string, parentId?: string): void {
	const problems: string[] = [];
	if (view.teamId !== resolved.teamId) problems.push("team");
	if (parentId && view.parentId !== parentId) problems.push(`parent (expected ${parentId}, found ${view.parentId ?? "none"})`);
	if (view.projectId !== resolved.projectId) problems.push("project");
	if (view.assigneeId !== resolved.assigneeId) problems.push("assignee");
	if (!view.description.includes(mark)) problems.push("run marker");
	if (view.state.toLowerCase() !== HOJA_START_STATE.toLowerCase()) problems.push(`state "${view.state}"`);
	if (problems.length) throw new Error(`Hoja read-back mismatch on ${view.identifier}: ${problems.join(", ")}`);
}

export function queueComment(run: Run, text: string): void {
	const id = `${run.id}:c${run.outbox.length + 1}`;
	run.outbox.push({ id, kind: "comment", body: `${text}\n\n${opMarker(id)}`, done: false } as OutboxOp);
}

export function queueState(run: Run, state: string): void {
	run.outbox.push({ id: `${run.id}:s:${state.toLowerCase().replace(/\s+/g, "-")}`, kind: "state", state, done: false });
}

export function findByKey(store: ClawStore, key: { requestId?: string; fireKey?: string }): Run | undefined {
	return store.listRuns().find((r) => (key.requestId && r.requestId === key.requestId) || (key.fireKey && r.fireKey === key.fireKey));
}

/** Only a definitive server answer (GraphQL rejection, or a local check) proves nothing was committed. */
export const isAmbiguous = (error: unknown): boolean => error instanceof HojaRequestError && error.ambiguous;

const now = (deps: LaunchDeps) => (deps.now ? deps.now() : new Date());
const pastDeadline = (run: Run, deps: LaunchDeps) => run.deadline !== undefined && now(deps).getTime() > Date.parse(run.deadline);

export function failRun(run: Run, deps: LaunchDeps, error: string): Run {
	const { store } = deps;
	run.status = "failed";
	// Every failRun caller is a launch step: the supervisor may retry it when it provably created no tab.
	run.failureClass = "launch";
	run.error = error.slice(0, 500);
	run.reconcileAt = undefined;
	queueComment(run, `Claw: ${run.error}`);
	store.saveRun(run);
	store.appendInbox({ kind: "run_failed", runId: run.id, text: `${run.id} failed: ${run.error}`, key: `fail:${run.id}` });
	return run;
}

/** Paces a retryable launch step: counts the attempt in the run's remedy ledger and schedules the next try with jitter,
 *  instead of burning the budget one attempt per one-second tick. */
function pace(run: Run, deps: LaunchDeps, key: string, budget: number, baseMs: number, capMs: number): { attempts: number; exhausted: boolean } {
	const step = recordAttempt(run, remedyKey(key, "launch"), now(deps).getTime(), { budget, baseMs, capMs });
	run.reconcileAt = run.remedies?.[remedyKey(key, "launch")]?.nextAt;
	return step;
}

/** Validates, persists the intent, then drives the run forward. Returns the run as it stands after this attempt. */
export async function startRun(input: SpawnInput, deps: LaunchDeps, key: { requestId?: string; fireKey?: string; trigger?: string; deadline?: string } = {}): Promise<Run> {
	const prior = findByKey(deps.store, key);
	if (prior) return prior;
	const task = input.task?.trim();
	if (!task) throw new Error("task is required");
	// A project names a Hoja board and decides the team. Omitting it is not a missing argument: it is the explicit way
	// to say "this run has no issue", so a machine with no Hoja at all can still run Claw. The converse is refused at
	// the same point: naming a project (or a parent, which is a sub-issue) on a daemon with no board is a request we
	// cannot honour, and it fails before a run record exists rather than after.
	const project = input.project?.trim();
	const parentRef = input.parent?.trim();
	if (parentRef && !project) throw new Error("a parent needs a project: a sub-issue is filed on a Hoja board, so pass the project too");
	if ((project || parentRef) && !deps.hoja) {
		throw new Error(`Hoja is not configured (set HOJA_API_URL and HOJA_TOKEN, e.g. https://workspace.hoja.work/graphql), so project "${project ?? parentRef}" cannot be resolved. Omit project to start a local run, whose record is the Claw store; nothing was created.`);
	}
	const cwd = input.cwd ? (isAbsolute(input.cwd) ? input.cwd : resolve(deps.workspace, input.cwd)) : deps.workspace;
	const label = tabLabel(input.label ?? defaultLabel(task, cwd, deps.workspace));
	const { provider, model } = workerModel(input);
	// Validation only: no run and no side effect exists yet if this throws.
	const target = project && deps.hoja ? await deps.hoja.resolve(project, input.assignee) : undefined;
	// The parent is looked up before any write: a missing or foreign-team parent refuses the spawn with nothing created.
	let parent: Run["parent"];
	if (parentRef && deps.hoja && target) {
		const found = await deps.hoja.findIssueByIdentifier(parentRef);
		if (!found) throw new Error(`parent issue ${parentRef} not found; nothing was created`);
		if (found.teamId !== target.teamId) throw new Error(`parent issue ${found.identifier} is in another team than project "${target.project}"; nothing was created`);
		parent = { id: found.id, identifier: found.identifier };
	}
	// Explicitly asked to stay open: such a run's worker tab is never auto-closed on a terminal state (see supervisor.ts),
	// so a human can keep working in it. Recorded on the run, so it survives a daemon restart; absent means close as before.
	const keepOpen = input.keepOpen === true;
	// Record the checkout this run is planned against, before anything leaves the process. The launch gate compares the
	// checkout with this snapshot, so a branch switch or an in-place edit between create and tab is refused, not executed.
	const source = await snapshotSource(cwd);
	const at = now(deps).toISOString();
	const id = key.requestId ? runIdFor(key.requestId) : deps.store.newId("run");
	const run: Run = {
		id, label, task, cwd, status: "launching", phase: "intent", createdAt: at, updatedAt: at,
		project: project ?? "", requestedAssignee: input.assignee ?? "me", provider, model,
		requestId: key.requestId, fireKey: key.fireKey, trigger: key.trigger, deadline: key.deadline,
		parent,
		eventsOffset: 0, settles: 0, attempts: 0, outbox: [], seen: [], source,
	};
	if (!project) run.noIssue = true;
	// Always on: the goal is derived and recorded before any side effect, so it is auditable even if the launch fails.
	run.goal = startGoal(id, task, at);
	if (keepOpen) run.keepOpen = true;
	if (input.upgrade === false) run.upgrade = false;
	// The orchestrator session that asked for this run: its inbox items and worker tabs stay with that session.
	if (typeof input.owner === "string" && input.owner) run.owner = input.owner;
	if (Number.isInteger(input.pane)) run.pane = input.pane;
	run.launchStartedAt = at;
	deps.store.saveRun(run);
	return continueRun(run, deps);
}

/** Where a possibly-created worker tab is, by run id. Never retries: it only reports, so an operator can decide. */
async function locateTab(run: Run, tern: TernExec): Promise<string> {
	try {
		const found = await findRunBlock(tern, run.id);
		if (!found) return "No Tern block carries this run id, so no worker tab was created.";
		run.tab = found.tab;
		run.block = found.block;
		return `Tern tab ${found.tab} (block ${found.block}) carries this run id and may be live; check it before relaunching.`;
	} catch {
		return "Tern could not be queried to locate a tab for this run id.";
	}
}

/** intent: the only way to reach the Hoja create. The phase is persisted before the request leaves. */
async function dispatchCreate(run: Run, deps: LaunchDeps): Promise<Run> {
	const { store, hoja } = deps;
	const created = hoja ? "no Hoja issue was created" : "nothing was created";
	if (pastDeadline(run, deps)) return failRun(run, deps, `request expired before dispatch; not started (${created})`);
	// Before the read-only marker lookup and the create: a missing mandatory executable is deterministic, so retrying or
	// committing an issue cannot help. Failing here is what keeps a run from leaving an issue nobody can work.
	const tools: { ok: boolean; error?: string } = await (deps.prereqs?.() ?? Promise.resolve({ ok: true })).catch(() => ({ ok: true }));
	if (!tools.ok) {
		return failRun(run, deps, `launch prerequisites are not met, so ${created}: ${tools.error ?? "unknown"}. Install the missing tool, then spawn again`);
	}
	// No issue to create: either this run was started without a project (`noIssue`), or it predates that flag and has no
	// project at all. Nothing to create, adopt or verify, so the run's own record and task file are the launch
	// checkpoint, written here so a crash between this point and the tab recovers exactly like an issue-backed run.
	if (run.noIssue || !run.project) return prepareLocalRun(run, deps);
	// A board-backed run whose daemon lost its board (a restart without the credentials, or a config that was removed).
	// It is NOT converted into a local run: the issue may already exist, and silently changing where this run reports
	// would be worse than waiting. It stays in intent, says why, and is retried once the board is back.
	if (!hoja) {
		run.error = "Hoja is not configured in this daemon, so this run's issue cannot be created; set HOJA_API_URL/HOJA_TOKEN, or cancel the run";
		run.reconcileAt = new Date(now(deps).getTime() + RECONCILE_MS).toISOString();
		store.saveRun(run);
		return run;
	}
	let resolved: Resolved;
	try {
		resolved = await hoja.resolve(run.project, run.requestedAssignee);
	} catch (error) {
		run.attempts++;
		run.error = `Hoja: ${(error as Error).message}`.slice(0, 500);
		// Backoff with jitter: five transient 5xx must not be spent inside five seconds of ticks.
		const step = pace(run, deps, "hoja-resolve", MAX_INTENT_ATTEMPTS, 2_000, 30_000);
		if (step.exhausted) return failRun(run, deps, `${run.error}; gave up after ${step.attempts} attempts; not started`);
		store.saveRun(run);
		return run;
	}
	const mark = runMarker(run.id);
	// Read-only guard before any write: an issue may already carry this run's marker (for example one persisted by an older daemon).
	let existing: IssueRef | undefined;
	try {
		existing = await hoja.findIssueByMarker(mark);
	} catch (error) {
		// Nothing was sent: the run stays in intent and the lookup is retried later.
		run.error = `Hoja lookup pending: ${(error as Error).message}`.slice(0, 500);
		run.reconcileAt = new Date(now(deps).getTime() + RECONCILE_MS).toISOString();
		store.saveRun(run);
		return run;
	}
	run.target = resolved;
	run.error = undefined;
	run.reconcileAt = undefined;
	if (existing) {
		run.phase = "create_dispatched";
		run.hoja = { issueId: existing.id, identifier: existing.identifier, teamKey: resolved.teamKey, project: resolved.project, assignee: resolved.assignee };
		store.saveRun(run);
		return reconcileCreate(run, deps);
	}
	// Persist the create intent BEFORE the request leaves: from here on the outcome may be unknown.
	run.phase = "create_dispatched";
	store.saveRun(run);
	let ref: IssueRef;
	try {
		ref = await hoja.createIssue(resolved, `[claw] ${run.label}: ${run.task.split("\n")[0].slice(0, 140)}`, issueDescription(run, mark), HOJA_START_STATE, run.parent ? { parentId: run.parent.id } : {});
	} catch (error) {
		if (!isAmbiguous(error)) return failRun(run, deps, `Hoja rejected the create; nothing was committed: ${(error as Error).message}`);
		run.reconcileAt = now(deps).toISOString();
		run.error = `Hoja create outcome unknown (${(error as Error).message}). Not re-sent; reconciling by run marker.`.slice(0, 500);
		store.saveRun(run);
		return run;
	}
	run.hoja = { issueId: ref.id, identifier: ref.identifier, teamKey: resolved.teamKey, project: resolved.project, assignee: resolved.assignee };
	store.saveRun(run);
	return reconcileCreate(run, deps);
}

/** intent → issue_created without a board. `issue_created` is the "ready to launch" checkpoint: for an issue-backed
 *  run the issue has been verified on read-back; for a local run the only things that must exist are its own record,
 *  its task file and its goal spec, and all three are written before the tab. `noIssue` says which kind this is, so
 *  nothing downstream mistakes an absent `hoja` for a create whose outcome is unknown. */
function prepareLocalRun(run: Run, deps: LaunchDeps): Run {
	const { store } = deps;
	run.noIssue = true;
	run.hoja = undefined;
	run.target = undefined;
	run.phase = "issue_created";
	run.error = undefined;
	run.reconcileAt = undefined;
	store.saveRun(run);
	writeFileSync(store.taskPath(run.id), taskFile(run));
	const spec = run.goal ? goalSpecOf(run.id, run.goal) : undefined;
	if (spec) store.writeGoalSpec(spec);
	return run;
}

/** create_dispatched: find the issue by id (if known) or by marker, verify it, and only then move on. Never creates. */
async function reconcileCreate(run: Run, deps: LaunchDeps): Promise<Run> {
	const { store, hoja } = deps;
	// A board-backed create whose board is no longer configured: keep the run and its intent rather than failing it.
	// A late commit may exist, and the configuration may come back; failing would turn "unknown" into "nothing there".
	if (!hoja) {
		run.error = "Hoja is not configured in this daemon, so this run's issue cannot be reconciled; set HOJA_API_URL/HOJA_TOKEN";
		run.reconcileAt = new Date(now(deps).getTime() + RECONCILE_MS).toISOString();
		store.saveRun(run);
		return run;
	}
	if (!run.target) return failRun(run, deps, "internal: create dispatched without a resolved target");
	const mark = runMarker(run.id);
	const retryLater = () => {
		run.reconcileAt = new Date(now(deps).getTime() + RECONCILE_MS).toISOString();
		store.saveRun(run);
		return run;
	};
	let ref: IssueRef | undefined;
	try {
		ref = run.hoja ? { id: run.hoja.issueId, identifier: run.hoja.identifier } : await hoja.findIssueByMarker(mark);
	} catch (error) {
		run.error = `Hoja reconcile pending: ${(error as Error).message}`.slice(0, 500);
		return retryLater();
	}
	if (!ref) {
		run.error = "Hoja create outcome unknown: no issue carries this run's marker yet. Not re-created, because a late commit may still appear. Still reconciling; a human must resolve it if it never appears.";
		return retryLater();
	}
	let view: IssueView;
	try {
		view = await hoja.readIssue(ref.id);
	} catch (error) {
		run.error = `Hoja reconcile pending: ${(error as Error).message}`.slice(0, 500);
		return retryLater();
	}
	try {
		verifyIssue(view, run.target, mark, run.parent?.id);
	} catch (error) {
		return failRun(run, deps, `${(error as Error).message}; issue ${ref.identifier} exists and was not launched`);
	}
	run.hoja = { issueId: ref.id, identifier: ref.identifier, teamKey: run.target.teamKey, project: run.target.project, assignee: run.target.assignee };
	run.phase = "issue_created";
	run.error = undefined;
	run.reconcileAt = undefined;
	store.saveRun(run);
	writeFileSync(store.taskPath(run.id), taskFile(run));
	// The worker establishes this exact condition after launch, through its own process (never through the prompt).
	const spec = run.goal ? goalSpecOf(run.id, run.goal) : undefined;
	if (spec) store.writeGoalSpec(spec);
	return run;
}

/** Redo only what is safe. Idempotent: callable again after any crash. */
export async function continueRun(run: Run, deps: LaunchDeps): Promise<Run> {
	const { store, tern } = deps;
	if (TERMINAL.includes(run.status)) return run;
	if (run.phase === "intent") return dispatchCreate(run, deps);
	if (run.phase === "create_dispatched") return reconcileCreate(run, deps);
	if (run.phase === "tab_opening") {
		// The tab call was in flight when the process stopped; it may have created a tab. Never retry blindly.
		run.status = "failed";
		run.error = `tab open was interrupted; not retried automatically. ${await locateTab(run, tern)}`;
		queueComment(run, `Claw: ${run.error}`);
		store.saveRun(run);
		store.appendInbox({ kind: "run_failed", runId: run.id, text: `${run.id} failed: ${run.error}`, key: `fail:${run.id}` });
		return run;
	}
	if (run.phase === "issue_created") {
		// Once the Hoja issue exists, the launch is still refused if its deadline passed: no worker starts after expiry.
		// The same rule holds for a local run: nothing starts after expiry, and there is no issue to leave behind.
		const leftover = run.hoja ? `Hoja ${run.hoja.identifier} remains In Progress and needs a human decision` : "the run has no issue to update";
		if (pastDeadline(run, deps)) return failRun(run, deps, `deadline passed before the worker tab; not launched. ${leftover}`);
		// Launch gate. A worker's first act is loading the extension source under its cwd, so a source caught mid-write
		// kills the tab before any run event exists. Retrying here — before a tab is opened — keeps the failure actionable
		// instead of leaving a dead tab and a silent `lost` run. See .pi/lib/claw/preflight.ts.
		const gate = await preflightLaunch(
			{ cwd: run.cwd, workspace: deps.workspace, recorded: run.source },
			{ check: deps.preflight, sleep: deps.sleep, random: deps.random },
		);
		run.launchAttempts = gate.attempts;
		if (!gate.ok) {
			const tried = gate.attempts > 1 ? ` after ${gate.attempts} attempts` : "";
			const where = run.source ? ` The run was created from ${describeSource(run.source)}.` : "";
				return failRun(run, deps, `launch gate refused the worker tab${tried}: ${gate.error}.${where} No tab was opened; fix the source, then spawn a new run. ${leftover}`);
		}
		run.sourceAtLaunch = gate.source;
		run.launchWarning = gate.warnings.length ? gate.warnings.join("; ").slice(0, 400) : undefined;
		store.saveRun(run);
		let session: number;
		try {
			session = await clawSession(tern, run.pane ?? store.readControl().pane);
		} catch (error) {
			// No tab call was made, so the attempt is safe to repeat.
			run.attempts++;
			run.error = `Tern: ${(error as Error).message}`.slice(0, 500);
			pace(run, deps, "tern-session", MAX_INTENT_ATTEMPTS, 2_000, 30_000);
			store.saveRun(run);
			return run;
		}
		run.phase = "tab_opening";
		store.saveRun(run);
		try {
			// A configured package and a cwd-local package that name the same repository load every extension twice
			// and pi exits on the tool conflicts. The plan keeps one copy, preferring this worker's own checkout.
			const plan = deps.planLaunch?.(run.cwd) ?? { mode: "discovery" as const };
			const prompt = launchPrompt(run, store.taskPath(run.id));
			const { tab, block, named } = await launchTab(tern, {
				session, cwd: run.cwd, label: tabNameFor(run), runId: run.id, clawDir: store.dir, prompt, provider: run.provider, model: run.model,
				plan, logPath: store.workerLogPath(run.id),
			});
			run.tab = tab;
			run.block = block;
			run.phase = "tab_open";
			run.error = undefined;
			run.launchNote = describePlan(plan);
			run.tabWarning = named ? undefined : `worker tab is open but could not be renamed to "${tabNameFor(run)}"`;
			store.saveRun(run);
		} catch (error) {
			run.status = "failed";
			run.failureClass = "launch";
			run.error = `tab open failed: ${(error as Error).message}. ${await locateTab(run, tern)} The supervisor retries once, and only if no Tern block carries this run id.`.slice(0, 500);
			queueComment(run, `Claw could not open the worker tab: ${run.error}`);
			store.saveRun(run);
			store.appendInbox({ kind: "run_failed", runId: run.id, text: `${run.id} failed: ${run.error}`, key: `fail:${run.id}` });
		}
	}
	return run;
}

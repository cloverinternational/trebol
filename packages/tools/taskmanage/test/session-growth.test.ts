import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { TaskHooksCoordinator, HOOK_CHECKPOINT_EVENTS } from "../src/task-hooks.js";
import { TaskManager, TASK_AUDIT_FLUSH_EVENTS, registerTaskManage, type JournalEntry, type State } from "../src/task-manage.js";
import { replayLatest, snapshot } from "../src/persistence.js";
import { projectTaskView } from "../../../../.pi/lib/tern/task-view.ts";
import { buildTreeModel, filterRows } from "../../../../.pi/lib/tern/session-tree.ts";
import { entryBytes, fakeSessionPi, runScriptedSession } from "./fixtures/session-bytes.js";

// Measured on the build before this change (3da1f5e) with
// `npx vite-node tools/perf/taskmanage-session-bytes.ts 100`.
const BEFORE_STATE_BYTES_PER_RESULT = 13_296;
const BEFORE_HOOKS_BYTES_PER_RESULT = 10_678;

let savedSubagentEnv: string | undefined;
beforeEach(() => { savedSubagentEnv = process.env.PI_SWARM_SUBAGENT; delete process.env.PI_SWARM_SUBAGENT; });
afterEach(() => { if (savedSubagentEnv === undefined) delete process.env.PI_SWARM_SUBAGENT; else process.env.PI_SWARM_SUBAGENT = savedSubagentEnv; });

const questions = [{ id: "accept", text: "Is this verified?" }];
const custom = (customType: string, data: unknown) => ({ type: "custom", customType, data });
const piShaped = (entries: readonly JournalEntry[]) => entries.map(entry => custom(entry.type, JSON.parse(JSON.stringify(entry.data))));
const toolEvents = (manager: TaskManager, id = "1") => (manager.snapshot().tasks.find(task => task.id === id)?.audit_events ?? []).filter(event => event.action === "tool");
const observe = (manager: TaskManager, n: number, at = `2026-01-01T00:00:${String(n % 60).padStart(2, "0")}.000Z`) =>
  manager.appendActiveAuditEvent({ tool: "bash", toolCallId: `call-${n}`, actor: "main", summary: `bash: step ${n}`, outcome: "success", at });

/** The task-state restore as it was before `pi-swarm-task-audit` existed: latest snapshot, nothing else. */
function previousBuildRehydrate(entries: readonly unknown[]): State {
  const manager = new TaskManager();
  const replayed = replayLatest<State>(entries, "pi-swarm-task-state", value => value as State);
  if (replayed) manager.restore(replayed.state);
  return manager.snapshot();
}
/** What the previous build appended for a mutation: the whole state, tool observations inline. */
const previousBuildSnapshot = (manager: TaskManager, revision: number) => custom("pi-swarm-task-state", snapshot(manager.snapshot(), revision));

/** Verbatim reader from task-hooks.ts before this change. */
function previousBuildHookState(entries: readonly unknown[]) {
  const found = [...entries].reverse().find((e: any) => e?.type === "pi-swarm-task-hooks");
  const d = (found as any)?.data;
  return d ? { turns: d.turns ?? 0, toolCalls: d.toolCalls ?? 0, lastNudgeTurn: d.lastNudgeTurn ?? 0, nudgeBudget: typeof d.nudgeBudget === "number" ? Math.max(0, d.nudgeBudget) : 1,
    audit: Array.isArray(d.audit) ? d.audit.slice(-200) : [], completedCalls: Array.isArray(d.completedCalls) ? d.completedCalls.slice(-500) : [] } : undefined;
}

const taskFacts = (state: State) => ({ nextId: state.nextId, keys: state.keys, tasks: state.tasks.map(({ audit_events: _audit, updatedAt: _updatedAt, ...task }) => task) });

describe("task-state journal", () => {
  it("appends no snapshot for a tool observation and bounds the unwritten tail", () => {
    const entries: JournalEntry[] = [];
    const manager = new TaskManager(entry => entries.push(entry));
    manager.execute({ operations: [{ key: "a", op: "create", subject: "work", questions, status: "in_progress" }] });
    const afterCreate = entries.length;
    for (let n = 1; n < TASK_AUDIT_FLUSH_EVENTS; n++) observe(manager, n);
    expect(entries).toHaveLength(afterCreate);
    observe(manager, TASK_AUDIT_FLUSH_EVENTS);
    expect(entries).toHaveLength(afterCreate + 1);
    expect(entries.at(-1)).toMatchObject({ type: "pi-swarm-task-audit", data: { schemaVersion: 1 } });
    expect((entries.at(-1) as any).data.events).toHaveLength(TASK_AUDIT_FLUSH_EVENTS);
    expect(manager.flushAudit()).toBe(0);
    // The observations stay readable in memory regardless of what was flushed.
    expect(toolEvents(manager)).toHaveLength(TASK_AUDIT_FLUSH_EVENTS);
  });

  it("makes a mutation durable before execute returns, after the observations that preceded it", () => {
    const entries: JournalEntry[] = [];
    const manager = new TaskManager(entry => entries.push(entry));
    manager.execute({ operations: [{ key: "a", op: "create", subject: "work", questions, status: "in_progress" }] });
    observe(manager, 1); observe(manager, 2);
    const result = manager.execute({ operations: [{ key: "done", op: "update", taskId: "1", status: "completed", answers: [{ question: "accept", answer: "yes", evidence: "proof" }] }] });
    // No workspace is configured, so the evidence cannot resolve and nothing may be journaled for it.
    expect(result.status).toBe("failed");
    expect(entries.map(entry => entry.type)).toEqual(["pi-swarm-task-state"]);
    const noted = manager.execute({ operations: [{ key: "n", op: "update", taskId: "1", addNote: "kept", noteType: "decision" }, { key: "b", op: "create", subject: "next", questions }] });
    expect(noted.status).toBe("succeeded");
    // One snapshot per successful mutation, synchronously, with the buffered observations written first.
    expect(entries.map(entry => entry.type)).toEqual(["pi-swarm-task-state", "pi-swarm-task-audit", "pi-swarm-task-state", "pi-swarm-task-state"]);
    const restored = new TaskManager();
    restored.rehydrate(piShaped(entries) as any);
    expect(restored.snapshot()).toEqual(manager.snapshot());
    expect(restored.snapshot().tasks.map(task => [task.subject, task.status, task.active, task.notes])).toEqual([["work", "in_progress", true, ["kept"]], ["next", "pending", false, []]]);
    // The snapshot itself carries the lifecycle events only.
    const last = entries.at(-1) as any;
    expect(last.data.tasks[0].audit_events.map((event: any) => event.action)).toEqual(["created", "updated"]);
  });

  it("restores a session written by the previous build, and moves its inline observations once", () => {
    const source = new TaskManager();
    source.execute({ operations: [{ key: "a", op: "create", subject: "legacy work", questions, status: "in_progress" }] });
    observe(source, 1); observe(source, 2); observe(source, 3);
    const legacy = [previousBuildSnapshot(source, 4)];
    expect((legacy[0].data as any).tasks[0].audit_events.filter((event: any) => event.action === "tool")).toHaveLength(3);

    const appended: JournalEntry[] = [];
    const manager = new TaskManager(entry => appended.push(entry));
    manager.rehydrate(legacy as any);
    expect(manager.snapshot()).toEqual(source.snapshot());
    // Opening an old session writes nothing; so does a checkpoint with nothing new.
    expect(manager.flushAudit()).toBe(0);
    expect(appended).toHaveLength(0);

    observe(manager, 4);
    manager.execute({ operations: [{ key: "n", op: "update", taskId: "1", addNote: "after upgrade" }] });
    expect(appended.map(entry => entry.type)).toEqual(["pi-swarm-task-audit", "pi-swarm-task-state"]);
    expect((appended[0] as any).data.events.map((event: any) => event.toolCallId)).toEqual(["call-1", "call-2", "call-3", "call-4"]);
    expect((appended[1] as any).data.revision).toBe(5);

    const reopened = new TaskManager(entry => appended.push(entry));
    reopened.rehydrate([...legacy, ...piShaped(appended)] as any);
    expect(reopened.snapshot()).toEqual(manager.snapshot());
    expect(toolEvents(reopened).map(event => event.toolCallId)).toEqual(["call-1", "call-2", "call-3", "call-4"]);
    // Already journaled: a later mutation does not copy them again.
    reopened.execute({ operations: [{ key: "n2", op: "update", taskId: "1", addNote: "again" }] });
    expect(appended.map(entry => entry.type)).toEqual(["pi-swarm-task-audit", "pi-swarm-task-state", "pi-swarm-task-state"]);
  });

  it("restores the new layout exactly, including observations made after the last snapshot", async () => {
    const run = await runScriptedSession(100);
    const restored = new TaskManager();
    restored.rehydrate(run.entries as any);
    expect(restored.snapshot()).toEqual(run.manager.snapshot());
    expect(toolEvents(restored)).toHaveLength(100);
    expect(run.entries.filter(entry => entry.customType === "pi-swarm-task-state").every(entry => (entry.data as any).tasks.every((task: any) => (task.audit_events ?? []).every((event: any) => event.action !== "tool")))).toBe(true);
    // Readers that project the journal keep working on it.
    const view = projectTaskView({ getEntries: () => run.entries, getBranch: () => run.entries });
    expect(view).toMatchObject({ status: "ready", focus: { id: "1", subject: "Cut TaskManage session growth" }, summary: { open: 3, completed: 0 } });
    // Bookkeeping entries stay out of the default /tree view.
    const nodes = run.entries.slice(0, 12).reduceRight<any[]>((children, entry) => [{ entry, children }], []);
    const model = buildTreeModel(nodes, run.entries[11].id);
    expect(model.rows.every(row => row.settings)).toBe(true);
    expect(filterRows(model, "default")).toHaveLength(0);
  });

  it("downgrade: the previous build restores the correct task list from the new layout, and its writes are read back", async () => {
    const run = await runScriptedSession(60);
    const current = run.manager.snapshot();
    const downgraded = previousBuildRehydrate(run.entries);
    expect(taskFacts(downgraded)).toEqual(taskFacts(current));
    expect(downgraded.tasks.find(task => task.active)?.id).toBe("1");
    // What it cannot see is the tool observations, which were never part of the task list.
    expect(downgraded.tasks.flatMap(task => task.audit_events ?? []).some(event => event.action === "tool")).toBe(false);

    // The previous build keeps working in that session: it observes a tool call and commits its own full snapshot.
    const old = new TaskManager();
    old.restore(downgraded);
    old.appendActiveAuditEvent({ tool: "bash", toolCallId: "old-build-call", summary: "bash: pwd", outcome: "success", at: "2030-01-01T00:00:00.000Z" });
    const revision = Math.max(...run.entries.filter(entry => entry.customType === "pi-swarm-task-state").map(entry => (entry.data as any).revision)) + 1;
    const mixed = [...run.entries, previousBuildSnapshot(old, revision)];

    const appended: JournalEntry[] = [];
    const upgraded = new TaskManager(entry => appended.push(entry));
    upgraded.rehydrate(mixed as any);
    expect(taskFacts(upgraded.snapshot())).toEqual(taskFacts(current));
    const ids = toolEvents(upgraded).map(event => event.toolCallId);
    expect(ids).toHaveLength(61);
    expect(new Set(ids).size).toBe(61);
    expect(ids.at(-1)).toBe("old-build-call");
    upgraded.execute({ operations: [{ key: "n", op: "update", taskId: "1", addNote: "back on the new build" }] });
    expect((appended[0] as any).data.events.map((event: any) => event.toolCallId)).toEqual(["old-build-call"]);
  });

  it("ignores malformed and future audit entries without losing the task list", () => {
    const source = new TaskManager();
    source.execute({ operations: [{ key: "a", op: "create", subject: "work", questions, status: "in_progress" }] });
    const entries = [
      custom("pi-swarm-task-state", snapshot({ ...source.snapshot() }, 1)),
      custom("pi-swarm-task-audit", "not-an-object"),
      custom("pi-swarm-task-audit", { schemaVersion: 99, events: [{ taskId: "1", at: "2026-01-01T00:00:00.000Z", tool: "future" }] }),
      custom("pi-swarm-task-audit", { schemaVersion: 1, events: [null, { taskId: 1, at: "x" }, { taskId: "404", at: "2026-01-01T00:00:00.000Z", tool: "orphan" }, { taskId: "1", at: "2026-01-01T00:00:00.000Z", tool: "bash", outcome: "success" }] }),
    ];
    const manager = new TaskManager();
    manager.rehydrate(entries as any);
    expect(manager.snapshot().tasks).toHaveLength(1);
    expect(toolEvents(manager).map(event => event.tool)).toEqual(["bash"]);
  });

  it("flushes buffered observations at agent_end, compaction and shutdown, and drops them on session replacement", async () => {
    const host = fakeSessionPi();
    const manager = registerTaskManage(host.pi);
    await host.emit("session_start");
    manager.execute({ operations: [{ key: "a", op: "create", subject: "work", questions, status: "in_progress" }] });
    for (const [n, checkpoint] of ["agent_end", "session_before_compact", "session_shutdown"].entries()) {
      observe(manager, n + 1);
      const before = host.appended.length;
      await host.emit(checkpoint);
      expect(host.appended.slice(before).map(entry => entry.customType)).toEqual(["pi-swarm-task-audit"]);
      await host.emit(checkpoint);
      expect(host.appended).toHaveLength(before + 1);
    }
    observe(manager, 9);
    const before = host.appended.length;
    await host.emit("session_switch");
    await host.emit("agent_end");
    expect(host.appended).toHaveLength(before);
    expect(toolEvents(manager)).toHaveLength(3);
  });
});

describe("task-hooks journal", () => {
  const fullLegacyState = { turns: 7, toolCalls: 40, lastNudgeTurn: 6, maintenanceAt: 32, maintenanceAtByTask: { "1": 32 }, maintenanceMessageCount: 3, maintenanceMessageTaskId: "1",
    hadError: true, skillCalls: 1, lastSkillReview: 35, audit: Array.from({ length: 200 }, (_, n) => ({ tool: "bash", outcome: "success", summary: `bash: ${n}`, at: "2026-01-01T00:00:00.000Z" })),
    focusTaskId: "1", completedCalls: Array.from({ length: 500 }, (_, n) => `call_${n}`), nudgeBudget: 0 };

  it("was never read back in a real Pi session: Pi stores extension entries as type custom", () => {
    const session = SessionManager.inMemory(process.cwd());
    session.appendCustomEntry("pi-swarm-task-hooks", fullLegacyState);
    const branch = session.getBranch();
    expect(branch.at(-1)).toMatchObject({ type: "custom", customType: "pi-swarm-task-hooks" });
    expect(previousBuildHookState(branch)).toBeUndefined();
    expect(previousBuildHookState(session.getEntries())).toBeUndefined();

    // The fixed reader restores cadence and budget from that same entry.
    const pi = fakeSessionPi();
    const hooks = new TaskHooksCoordinator(new TaskManager(), pi.pi, { nudgeInterval: 1, nudgeToolThreshold: 1 });
    hooks.on({ type: "session_start" }, { sessionManager: session });
    hooks.on({ type: "turn_start" });
    hooks.on({ type: "agent_end" });
    expect(pi.appended.at(-1)?.data).toMatchObject({ turns: 8, toolCalls: 40, lastNudgeTurn: 6, skillCalls: 1, lastSkillReview: 35, nudgeBudget: 0 });
  });

  it("restores cadence and budget from an old entry, but not call ids, the audit ring, the error flag or the prompt-reminder count", () => {
    const pi = fakeSessionPi();
    const manager = new TaskManager();
    manager.execute({ operations: [{ key: "a", op: "create", subject: "work", questions, status: "in_progress" }] });
    const hooks = new TaskHooksCoordinator(manager, pi.pi);
    hooks.on({ type: "session_start" }, { sessionManager: { getEntries: () => [custom("pi-swarm-task-hooks", fullLegacyState)] } });
    expect(hooks.auditSnapshot()).toHaveLength(0);
    // `call_3` is in the old completedCalls list; a provider that restarts ids per message reuses it for a new call.
    const result = hooks.on({ type: "tool_result", toolCallId: "call_3", toolName: "bash", input: { command: "pwd" }, result: {} });
    expect(hooks.auditSnapshot()).toHaveLength(1);
    // hadError was true in the old entry: this success is not reported as a resolution.
    expect(result).toBeUndefined();
    // The first prompt of a resumed session still gets the open-task reminder.
    hooks.on({ type: "input", text: "resume" });
    expect(hooks.on({ type: "before_agent_start", prompt: "resume" })).toMatchObject({ message: expect.stringContaining("active task") });
    hooks.on({ type: "agent_end" });
    expect(pi.appended.at(-1)?.data).toEqual({ v: 2, turns: 7, toolCalls: 41, lastNudgeTurn: 6, maintenanceAt: 32, maintenanceAtByTask: { "1": 32 }, skillCalls: 1, lastSkillReview: 35, focusTaskId: "1", nudgeBudget: 0 });
  });

  it("keeps an exhausted nudge budget across a resume", () => {
    const pi = fakeSessionPi();
    const options = { nudgeInterval: 1, nudgeToolThreshold: 1 };
    const first = new TaskHooksCoordinator(new TaskManager(), pi.pi, options);
    first.on({ type: "session_start" }, pi.ctx);
    first.on({ type: "turn_start" }); first.on({ type: "tool_result", toolName: "bash", input: {}, result: {} }); first.on({ type: "turn_end" });
    first.on({ type: "turn_start" });
    expect(first.on({ type: "turn_end" })?.message).toContain("no tasks");
    // The decision is journaled at once, not at the next checkpoint.
    expect(pi.appended.map(entry => entry.customType)).toEqual(["pi-swarm-task-hooks"]);
    const resumed = new TaskHooksCoordinator(new TaskManager(), fakeSessionPi().pi, options);
    resumed.on({ type: "session_start" }, { sessionManager: { getBranch: () => pi.entries, getEntries: () => pi.entries } });
    for (let turn = 0; turn < 4; turn++) { resumed.on({ type: "turn_start" }); expect(resumed.on({ type: "turn_end" })).toBeUndefined(); }
  });

  it("writes on a checkpoint or after a bounded number of events, never per tool result, and nothing when unchanged", () => {
    const pi = fakeSessionPi();
    const hooks = new TaskHooksCoordinator(new TaskManager(), pi.pi, { enforcementMode: "off", silent: true });
    hooks.on({ type: "session_start" }, pi.ctx);
    for (let n = 1; n < HOOK_CHECKPOINT_EVENTS; n++) hooks.on({ type: "tool_result", toolCallId: `c${n}`, toolName: "bash", input: {}, result: {} });
    expect(pi.appended).toHaveLength(0);
    hooks.on({ type: "tool_result", toolCallId: "last", toolName: "bash", input: {}, result: {} });
    expect(pi.appended).toHaveLength(1);
    expect(pi.appended[0].data).toMatchObject({ toolCalls: HOOK_CHECKPOINT_EVENTS });
    for (const checkpoint of ["agent_end", "session_before_compact", "session_shutdown", "shutdown"]) hooks.on({ type: checkpoint });
    expect(pi.appended).toHaveLength(1);
    hooks.on({ type: "turn_start" });
    hooks.on({ type: "agent_end" });
    expect(pi.appended).toHaveLength(2);
    expect(Buffer.byteLength(JSON.stringify(pi.appended[1]))).toBeLessThan(400);
  });

  it("downgrade: the previous reader takes the counters from a new entry in the shape it matched", () => {
    const pi = fakeSessionPi();
    const hooks = new TaskHooksCoordinator(new TaskManager(), pi.pi);
    hooks.on({ type: "session_start" }, pi.ctx);
    hooks.on({ type: "turn_start" });
    hooks.on({ type: "tool_result", toolCallId: "c1", toolName: "bash", input: {}, result: {} });
    hooks.on({ type: "session_shutdown" });
    const bare = pi.appended.map(entry => ({ type: entry.customType, data: entry.data }));
    expect(previousBuildHookState(bare)).toEqual({ turns: 1, toolCalls: 1, lastNudgeTurn: 0, nudgeBudget: 1, audit: [], completedCalls: [] });
    // In Pi's own shape it reads nothing, exactly as it did for its own entries.
    expect(previousBuildHookState(pi.appended)).toBeUndefined();
  });
});

describe("bytes appended to the session", () => {
  it("is at least an order of magnitude below the previous build for both entry types and does not grow per call", async () => {
    const run = await runScriptedSession(100);
    const state = (run.bytes["pi-swarm-task-state"] + run.bytes["pi-swarm-task-audit"]) / run.toolResults;
    const hooks = run.bytes["pi-swarm-task-hooks"] / run.toolResults;
    expect(state).toBeLessThan(BEFORE_STATE_BYTES_PER_RESULT / 10);
    expect(hooks).toBeLessThan(BEFORE_HOOKS_BYTES_PER_RESULT / 10);
    // Snapshots follow task mutations (3 creates + 4 notes), not tool results.
    expect(run.counts["pi-swarm-task-state"]).toBe(7);
    expect(run.counts["pi-swarm-task-audit"]).toBeLessThanOrEqual(7);

    // The previous build's per-call cost grew with the session; this one stays flat.
    const longer = await runScriptedSession(400);
    const firstHundred = entryBytes(longer.entries.slice(0, run.entries.length));
    const perResult = (bytes: Record<string, number>, type: string) => (bytes[type] ?? 0) / longer.toolResults;
    expect(perResult(longer.bytes, "pi-swarm-task-audit")).toBeLessThan(run.bytes["pi-swarm-task-audit"] / run.toolResults * 1.2);
    expect(perResult(longer.bytes, "pi-swarm-task-hooks")).toBeLessThan(hooks * 1.2);
    expect(firstHundred.counts["pi-swarm-task-state"]).toBeGreaterThan(0);
    expect((longer.bytes["pi-swarm-task-state"] + longer.bytes["pi-swarm-task-audit"]) / longer.toolResults).toBeLessThan(BEFORE_STATE_BYTES_PER_RESULT / 10);
  });
});

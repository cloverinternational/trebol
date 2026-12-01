/** Claw must not depend on Hoja. A run started without a `project` has no issue at all: its record is the Claw
 *  store, its task file, and its own worker events. These tests pin that contract, and each has a negative control:
 *  naming a project with no board configured refuses before anything is written, and a board-backed run never
 *  silently degrades to a local one. The last two tests cover the two places that previously dereferenced Hoja
 *  unconditionally on a run that has no issue: resume, and the outbox. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flushOutbox, tick, type DaemonDeps } from "../../lib/claw/daemon.ts";
import { resumeRun } from "../../lib/claw/resume.ts";
import { continueRun, runIdFor, startRun, taskFile, type ClawHoja, type LaunchDeps } from "../../lib/claw/spawn.ts";
import { ClawStore, type Request, type Run } from "../../lib/claw/store.ts";

function fakeTern() {
	const live = new Set<number>([1]);
	const calls: string[][] = [];
	const state = { nextBlock: 100 };
	const exec = async (args: string[]) => {
		calls.push(args);
		if (args[0] === "inspect") return JSON.stringify({ sessions: [{ id: 1, tabs: [{ id: 1, name: "Claw", blocks: [...live].map((id) => ({ id, exited: null, live: true })) }] }] });
		if (args[0] === "new") {
			const block = ++state.nextBlock;
			live.add(block);
			return JSON.stringify({ tab: block + 1000, block });
		}
		if (args[0] === "close") { live.delete(Number(args[1])); return "{}"; }
		return "{}";
	};
	return { exec, live, calls, opened: () => calls.filter((c) => c[0] === "new").length };
}

describe("claw without Hoja", () => {
	let workspace: string;
	let store: ClawStore;
	let tern: ReturnType<typeof fakeTern>;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "claw-local-"));
		execFileSync("git", ["init", "-q", "-b", "main", workspace]);
		writeFileSync(join(workspace, "README.md"), "x\n");
		execFileSync("git", ["-C", workspace, "add", "."]);
		execFileSync("git", ["-C", workspace, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
		mkdirSync(join(workspace, ".swarm"), { recursive: true });
		store = ClawStore.forWorkspace(workspace);
		tern = fakeTern();
	});
	afterEach(() => rmSync(workspace, { recursive: true, force: true }));

	const deps = (): LaunchDeps => ({ store, tern: tern.exec, workspace, sleep: async () => {}, random: () => 0.5 } as unknown as LaunchDeps);

	it("starts and launches a run with no project and no Hoja client", async () => {
		const created = await startRun({ task: "fix the parser", cwd: workspace }, deps());
		expect(created.noIssue).toBe(true);
		expect(created.hoja).toBeUndefined();
		expect(created.phase).toBe("issue_created");
		expect(store.getRun(created.id)!.noIssue).toBe(true);

		const launched = await continueRun(created, deps());
		expect(launched.tab).toBeDefined();
		expect(launched.phase).toBe("tab_open");
		expect(tern.opened()).toBe(1);
	});

	it("tells the worker there is no issue instead of naming a pending one", async () => {
		const run = await startRun({ task: "fix the parser", cwd: workspace }, deps());
		const file = readFileSync(store.taskPath(run.id), "utf8");
		expect(file).toContain("no Hoja issue");
		expect(file).not.toContain("(pending)");
		expect(file).not.toContain("Never move");
		// The same text the file path renders, so the test cannot pass on a file the launcher would not write.
		expect(file).toBe(taskFile(store.getRun(run.id)!));
	});

	it("refuses a spawn that names a project with no board configured, writing nothing", async () => {
		await expect(startRun({ task: "fix the parser", project: "CRM Clover File", cwd: workspace }, deps()))
			.rejects.toThrow(/HOJA_API_URL/);
		expect(store.listRuns()).toHaveLength(0);
	});

	it("refuses a parent without a project: a sub-issue needs a board", async () => {
		await expect(startRun({ task: "fix the parser", parent: "HOJA-97", cwd: workspace }, deps()))
			.rejects.toThrow(/parent needs a project/);
		expect(store.listRuns()).toHaveLength(0);
	});

	it("resumes a local run without asking a board about it", async () => {
		const created = await startRun({ task: "fix the parser", cwd: workspace }, deps());
		const launched = await continueRun(created, deps());
		// A resume refuses a run whose worker may still be alive; this one is being resumed after its tab is gone.
		const dead: Run = { ...store.getRun(launched.id)!, status: "lost", pid: undefined, block: undefined, sessionFile: join(workspace, "session.jsonl") };
		writeFileSync(dead.sessionFile!, "{}\n");
		store.saveRun(dead);
		const resumed = await resumeRun(dead, {
			...deps(), now: () => new Date(), alive: () => false, live: new Set<number>(), sessionExists: () => true,
		} as unknown as Parameters<typeof resumeRun>[1]);
		expect(resumed.id).toBe(dead.id);
	});

	it("keeps a board-backed run's pending writes when the board is not configured in this process", async () => {
		const run: Run = {
			id: "run-board", label: "Board", task: "t", cwd: workspace, status: "running", phase: "tab_open",
			createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), project: "CRM Clover File",
			eventsOffset: 0, settles: 0, attempts: 0, seen: [],
			hoja: { issueId: "iss-1", identifier: "TREBOL-1", teamKey: "TREBOL", project: "CRM Clover File", assignee: "Luis" },
			outbox: [{ id: "run-board:c1", kind: "comment", body: "done", done: false }],
		};
		store.saveRun(run);
		await flushOutbox(run, { store, tern: tern.exec, workspace, now: () => new Date(), alive: () => true, signal: () => {} } as unknown as DaemonDeps);
		expect(run.outbox[0].done).toBe(false);
		expect(run.syncError).toMatch(/not configured/);
	});

	it("drops a local run's outbox instead of pretending it reports anywhere", async () => {
		const run: Run = {
			id: "run-local", label: "Local", task: "t", cwd: workspace, status: "running", phase: "tab_open", noIssue: true,
			createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), project: "",
			eventsOffset: 0, settles: 0, attempts: 0, seen: [],
			outbox: [{ id: "run-local:c1", kind: "comment", body: "done", done: false }],
		};
		await flushOutbox(run, { store, tern: tern.exec, workspace, now: () => new Date(), alive: () => true, signal: () => {} } as unknown as DaemonDeps);
		expect(run.outbox[0].done).toBe(true);
		expect(run.syncError).toBeUndefined();
	});

	/** Restart cases: the phase decides, never the mere presence of a client. A local run is not upgraded into an issue
	 *  because Hoja appeared, and a board-backed run is not silently downgraded because Hoja went away. */
	const intent = (over: Partial<Run>): Run => ({
		id: "run-intent", label: "Intent", task: "t", cwd: workspace, status: "launching", phase: "intent",
		createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), eventsOffset: 0, settles: 0, attempts: 0, outbox: [], seen: [],
		...over,
	} as Run);
	const countingHoja = () => {
		const calls = { resolve: 0, createIssue: 0 };
		const hoja = {
			async resolve() { calls.resolve++; return { teamId: "t", teamKey: "T", projectId: "p", project: "P", assigneeId: "a", assignee: "A", states: {} }; },
			async createIssue() { calls.createIssue++; return { id: "i", identifier: "T-1" }; },
		} as unknown as ClawHoja;
		return { hoja, calls };
	};

	it("keeps a local run local when the daemon later has a board", async () => {
		const { hoja, calls } = countingHoja();
		const run = intent({ noIssue: true, project: "" });
		store.saveRun(run);
		const after = await continueRun(run, { ...deps(), hoja } as LaunchDeps);
		expect(calls).toEqual({ resolve: 0, createIssue: 0 });
		expect(after.noIssue).toBe(true);
		expect(after.hoja).toBeUndefined();
	});

	it("keeps a board-backed run pending, not converted, when the daemon has no board", async () => {
		const run = intent({ project: "CRM Clover File" });
		store.saveRun(run);
		const after = await continueRun(run, deps());
		expect(after.phase).toBe("intent");
		expect(after.noIssue).toBeUndefined();
		expect(after.error).toMatch(/not configured/);
		expect(tern.opened()).toBe(0);
	});
});

/** The request path is what `claw_spawn` actually uses: the orchestrator writes a request file and the daemon serves it.
 *  These two cases run that path end to end with a daemon that has no Hoja client at all. */
describe("claw daemon without Hoja", () => {
	let workspace: string;
	let store: ClawStore;
	let tern: ReturnType<typeof fakeTern>;
	let clock: Date;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "claw-daemon-local-"));
		execFileSync("git", ["init", "-q", "-b", "main", workspace]);
		writeFileSync(join(workspace, "README.md"), "x\n");
		execFileSync("git", ["-C", workspace, "add", "."]);
		execFileSync("git", ["-C", workspace, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
		mkdirSync(join(workspace, ".swarm"), { recursive: true });
		store = ClawStore.forWorkspace(workspace);
		tern = fakeTern();
		clock = new Date("2026-12-01T10:00:00.000Z");
	});
	afterEach(() => rmSync(workspace, { recursive: true, force: true }));

	const deps = (): DaemonDeps => ({ store, tern: tern.exec, workspace, now: () => clock, alive: () => false, signal: () => undefined, sleep: async () => {}, random: () => 0.5 } as unknown as DaemonDeps);
	const spawn = (id: string, input: Record<string, unknown>) => store.writeRequest({ id, kind: "spawn", createdAt: clock.toISOString(), expiresAt: new Date(clock.getTime() + 3_600_000).toISOString(), input } as Request);

	it("serves a spawn with no project into a launched local run", async () => {
		spawn("req-local-1", { task: "fix the parser", cwd: workspace });
		await tick(deps());
		await tick(deps());
		const run = store.getRun(runIdFor("req-local-1"))!;
		expect(store.readResponse("req-local-1")?.ok).toBe(true);
		expect(run.noIssue).toBe(true);
		expect(run.phase).toBe("tab_open");
		expect(tern.opened()).toBe(1);
	});

	it("refuses a spawn that names a project, and leaves no run behind", async () => {
		spawn("req-local-2", { task: "fix the parser", project: "CRM Clover File", cwd: workspace });
		await tick(deps());
		const response = store.readResponse("req-local-2")!;
		expect(response.ok).toBe(false);
		expect(response.error).toMatch(/HOJA_API_URL/);
		expect(store.listRuns()).toHaveLength(0);
		expect(tern.opened()).toBe(0);
	});
});

/** `claw_spawn` `parent`: the worker's Hoja issue is filed as a sub-issue of an existing issue. Each claim has a negative
 *  control in the same file: a missing or foreign-team parent refuses before any write, and a read-back whose parent does
 *  not match is refused. A spawn without `parent` keeps the top-level create with no parent id. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IssueView } from "../../lib/claw/hoja.ts";
import { continueRun, startRun, verifyIssue, type ClawHoja, type LaunchDeps } from "../../lib/claw/spawn.ts";
import { ClawStore } from "../../lib/claw/store.ts";

const TEAM = { teamId: "team-trebol", teamKey: "TREBOL", projectId: "proj-crm", project: "CRM Clover File", assigneeId: "user-luis", assignee: "Luis" };
const STATES = { "in progress": "s-ip", "in review": "s-ir", done: "s-done", canceled: "s-canceled" };

function fakeHoja(parents: Record<string, { id: string; identifier: string; teamId: string }>) {
	const calls = { create: [] as { parentId?: string }[] };
	const hoja = {
		async resolve(project: string) {
			if (project !== TEAM.project) throw new Error(`Hoja project "${project}" not found`);
			return { ...TEAM, states: STATES };
		},
		async findIssueByMarker() {
			return undefined;
		},
		async findIssueByIdentifier(identifier: string) {
			return parents[identifier.toUpperCase()];
		},
		async createIssue(_r: unknown, _title: string, _description: string, _state: string, options: { parentId?: string } = {}) {
			calls.create.push(options);
			return { id: "iss-child", identifier: "TREBOL-901" };
		},
	} as unknown as ClawHoja;
	return { hoja, calls };
}

describe("claw_spawn parent issue", () => {
	let workspace: string;
	let store: ClawStore;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "claw-parent-"));
		execFileSync("git", ["init", "-q", "-b", "main", workspace]);
		writeFileSync(join(workspace, "README.md"), "x\n");
		execFileSync("git", ["-C", workspace, "add", "."]);
		execFileSync("git", ["-C", workspace, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
		mkdirSync(join(workspace, ".swarm"), { recursive: true });
		store = ClawStore.forWorkspace(workspace);
	});
	afterEach(() => rmSync(workspace, { recursive: true, force: true }));

	const deps = (hoja: ClawHoja): LaunchDeps => ({ store, hoja, tern: async () => "{}", workspace, sleep: async () => {}, random: () => 0.5 } as unknown as LaunchDeps);

	it("files the worker's issue under the named parent, in the same team", async () => {
		const { hoja, calls } = fakeHoja({ "HOJA-97": { id: "iss-97", identifier: "HOJA-97", teamId: TEAM.teamId } });
		const created = await startRun({ task: "audit mobile", project: TEAM.project, cwd: workspace, parent: "hoja-97" }, deps(hoja));
		expect(created.parent).toEqual({ id: "iss-97", identifier: "HOJA-97" });
		await continueRun(created, deps(hoja));
		expect(calls.create).toEqual([{ parentId: "iss-97" }]);
	});

	it("near miss: a spawn without a parent is still a top-level create with no parent id", async () => {
		const { hoja, calls } = fakeHoja({});
		const created = await startRun({ task: "audit mobile", project: TEAM.project, cwd: workspace }, deps(hoja));
		expect(created.parent).toBeUndefined();
		await continueRun(created, deps(hoja));
		expect(calls.create).toEqual([{}]);
	});

	it("refuses an unknown parent before any write, leaving no run behind", async () => {
		const { hoja, calls } = fakeHoja({});
		await expect(startRun({ task: "t", project: TEAM.project, cwd: workspace, parent: "HOJA-404" }, deps(hoja))).rejects.toThrow("parent issue HOJA-404 not found; nothing was created");
		expect(calls.create).toEqual([]);
		expect(store.listRuns()).toEqual([]);
	});

	it("refuses a parent in another team before any write", async () => {
		const { hoja, calls } = fakeHoja({ "OTHER-1": { id: "iss-o", identifier: "OTHER-1", teamId: "team-other" } });
		await expect(startRun({ task: "t", project: TEAM.project, cwd: workspace, parent: "OTHER-1" }, deps(hoja))).rejects.toThrow("another team");
		expect(calls.create).toEqual([]);
		expect(store.listRuns()).toEqual([]);
	});
});

describe("verifyIssue parent read-back", () => {
	const resolved = { ...TEAM, states: STATES };
	const view = (parentId?: string): IssueView => ({
		id: "iss-child", identifier: "TREBOL-901", title: "t", description: "marker-x", state: "In Progress",
		teamId: TEAM.teamId, projectId: TEAM.projectId, assigneeId: TEAM.assigneeId, comments: [],
		...(parentId ? { parentId, parentIdentifier: "HOJA-97" } : {}),
	});

	it("accepts a read-back whose parent is the expected one", () => {
		expect(() => verifyIssue(view("iss-97"), resolved as any, "marker-x", "iss-97")).not.toThrow();
	});
	it("refuses a read-back with no parent when one was requested", () => {
		expect(() => verifyIssue(view(), resolved as any, "marker-x", "iss-97")).toThrow("parent (expected iss-97, found none)");
	});
	it("near miss: no parent requested and none on the issue is accepted", () => {
		expect(() => verifyIssue(view(), resolved as any, "marker-x")).not.toThrow();
	});
});

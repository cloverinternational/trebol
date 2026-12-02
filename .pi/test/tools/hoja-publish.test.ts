import { describe as group, expect, it } from "vitest";
import {
	buildCompletionArtifact, buildTaskArtifact, HojaArtifactRefusal, HojaClient, HojaProjectError, HojaRequestError,
	stripArtifactLine, type IssueView,
} from "../../lib/claw/hoja.ts";
import {
	HOJA_TASK_ENTRY, publicationNote, publishBatch, readbackMismatch, replayHojaRecords, taskMarker,
	type HojaRecords, type HojaTaskRecord, type HojaWriter,
} from "../../../extensions/hoja-mode/publish.ts";
import { commentDigest, syncTask, taskFacts } from "../../../extensions/hoja-mode/lifecycle.ts";
import { HOJA_RULE, registerHojaMode } from "../../../extensions/hoja-mode/extension.ts";

const SESSION = "session-abc";

type Created = IssueView & { parentId?: string };

/** In-memory Hoja: the same five calls the real client exposes, recording every write. */
function fakeHoja(options: { issues?: Created[]; ambiguousCreate?: "commit" | "lose"; projects?: string[] } = {}) {
	const issues = new Map<string, Created>();
	for (const issue of options.issues ?? []) issues.set(issue.id, issue);
	const calls = { resolve: [] as unknown[], create: [] as { title: string; description: string; state: string; parentId?: string }[], lookup: [] as string[], markers: [] as string[], titles: [] as string[], stateWrites: 0 };
	let next = 1;
	let ambiguous = options.ambiguousCreate;
	const writer: HojaWriter = {
		async resolve(project: string) {
			calls.resolve.push(project);
			// A writer whose board only has the named projects, so a guessed name fails exactly like the real client.
			if (options.projects && !options.projects.some(name => name.toLowerCase() === project.trim().toLowerCase()))
				throw new HojaProjectError(`Hoja project "${project}" not found.`);
			return {
				teamId: "team", teamKey: "TREBOL", projectId: "proj", project, assigneeId: "me", assignee: "Luis",
				states: { todo: "state-todo", "in progress": "state-active" },
			};
		},
		async createIssue(_r, title, description, state, createOptions = {}) {
			calls.create.push({ title, description, state, parentId: createOptions.parentId });
			if (ambiguous === "lose") { ambiguous = undefined; throw new HojaRequestError("timed out", true); }
			const id = `issue-${next}`;
			const issue: Created = {
				id, identifier: `TREBOL-${next++}`, title, description, state,
				teamId: "team", projectId: "proj", assigneeId: "me", comments: [], ...(createOptions.parentId ? { parentId: createOptions.parentId } : {}),
			};
			issues.set(id, issue);
			if (ambiguous === "commit") { ambiguous = undefined; throw new HojaRequestError("timed out", true); }
			return { id, identifier: issue.identifier };
		},
		async readIssue(id: string) {
			const issue = issues.get(id);
			if (!issue) throw new Error("missing");
			return { ...issue };
		},
		async findIssueByMarker(marker: string) {
			calls.markers.push(marker);
			const hit = [...issues.values()].find(i => i.description.includes(marker));
			return hit && { id: hit.id, identifier: hit.identifier };
		},
		async findIssuesByTitle(title: string, projectId: string, since: string) {
			calls.titles.push(title);
			expect(Number.isNaN(Date.parse(since))).toBe(false);
			return [...issues.values()].filter(i => i.title === title && i.projectId === projectId)
				.map(i => ({ id: i.id, identifier: i.identifier, description: i.description }));
		},
		async findIssueByIdentifier(identifier: string) {
			calls.lookup.push(identifier);
			const hit = [...issues.values()].find(i => i.identifier === identifier);
			return hit && { id: hit.id, identifier: hit.identifier };
		},
	};
	return { writer, issues, calls };
}

type Harness = ReturnType<typeof fakeHoja>;

const task = (id: string, extra: Record<string, unknown> = {}) =>
	({ id, subject: `Task ${id}`, status: "pending", active: false, parent_id: "", ...extra });
const batch = (...results: unknown[]) => ({ status: "succeeded", results });
const created = (key: string, value: Record<string, unknown>) => ({ key, op: "create", status: "succeeded", data: { task: value } });
const updated = (key: string, value: Record<string, unknown>) => ({ key, op: "update", status: "succeeded", data: { task: value } });
const params = (...operations: unknown[]) => ({ operations });
const run = (hoja: Harness, operations: unknown, results: unknown, records: HojaRecords = {}, extra: Record<string, unknown> = {}) =>
	publishBatch(operations, results, { enabled: true, sessionKey: SESSION, project: "Trebol", writer: hoja.writer, records, ...extra });
const publish = (hoja: Harness, operations: unknown, results: unknown, extra: Record<string, unknown> = {}) =>
	run(hoja, operations, results, {}, extra);
const entry = (data: HojaTaskRecord) => ({ type: "custom", customType: HOJA_TASK_ENTRY, data });
const statesOf = (records: readonly HojaTaskRecord[]) => records.map(r => [r.state, r.reason]);

group("coarse publication is on by default", () => {
	it("journals the pre-write intent before the create, then the link, and never moves the issue", async () => {
		const hoja = fakeHoja();
		const journaled: HojaTaskRecord[] = [];
		const operations = params({ key: "a", op: "create", subject: "Ship board", description: "Do the work.", questions: [{ id: "q", text: "done?" }] });
		const outcome = await publish(hoja, operations, batch(created("a", task("1"))), { journal: (r: HojaTaskRecord) => journaled.push(r) });

		expect(statesOf(journaled)).toEqual([["reconciling", "write_in_flight"], ["linked", undefined]]);
		expect(journaled[0]).toMatchObject({ marker: taskMarker(SESSION, "1"), title: "Task 1", project: "Trebol", projectId: "proj" });
		expect(journaled[0].bodyDigest).toMatch(/^[0-9a-f]{8}:\d+$/);
		expect(journaled[0].expectedParentIssueId).toBeUndefined();
		expect(outcome.records).toEqual(journaled);
		expect(hoja.calls.create).toHaveLength(1);
		expect(hoja.calls.create[0]).toMatchObject({ title: "Task 1", state: "Todo", parentId: undefined });
		expect(hoja.calls.create[0].description).toContain("Do the work.");
		// The issue is only the task's Markdown and its checklist: no marker, no tracking line, no HTML comment.
		expect(hoja.calls.create[0].description).toBe("Do the work.");
		expect(outcome.applied["1"].origin).toBe("created");
		expect(outcome.applied["1"]).toMatchObject({ state: "linked", issueId: "issue-1", identifier: "TREBOL-1", project: "Trebol" });
		expect(hoja.calls.stateWrites).toBe(0);
	});

	it("files a child of a filed task as its sub-issue, and keeps local steps and children of unfiled parents out (HOJA-757)", async () => {
		const hoja = fakeHoja();
		const root = await run(hoja, params({ key: "r", op: "create", subject: "Root", questions: [] }),
			batch(created("r", task("1"))));
		expect(root.applied["1"].identifier).toBe("TREBOL-1");

		// A child of a linked, owned parent is filed as a sub-issue without any metadata.
		const plain = await run(hoja, params({ key: "c", op: "create", subject: "Step", questions: [] }),
			batch(created("c", task("2", { parent_id: "1" }))), root.applied);
		expect(hoja.calls.create).toHaveLength(2);
		expect(hoja.calls.create[1]).toMatchObject({ parentId: "issue-1" });
		expect(plain.applied["2"]).toMatchObject({ state: "linked", parentIdentifier: "TREBOL-1" });

		// A child marked local stays out of Hoja.
		const localChild = await run(hoja, params({ key: "m", op: "create", subject: "Run tests", metadata: { hoja: "local" }, questions: [] }),
			batch(created("m", task("4", { parent_id: "1" }))), plain.applied);
		expect(localChild.records).toEqual([]);
		expect(hoja.calls.create).toHaveLength(2);

		// A root marked local is equally silent, and so is a plain child of that unfiled root.
		const local = await run(hoja, params({ key: "l", op: "create", subject: "Root 2", metadata: { hoja: "local" }, questions: [] }),
			batch(created("l", task("3"))), localChild.applied);
		expect(local.records).toEqual([]);
		const orphan = await run(hoja, params({ key: "o", op: "create", subject: "Step of local", questions: [] }),
			batch(created("o", task("5", { parent_id: "3" }))), local.applied);
		expect(orphan.records).toEqual([]);
		expect(hoja.calls.create).toHaveLength(2);
	});

	it("files a root and its children from one batch as an issue with sub-issues (HOJA-757)", async () => {
		const hoja = fakeHoja();
		const ops = params(
			{ key: "r", op: "create", subject: "Request", questions: [] },
			{ key: "a", op: "create", subject: "Part A", parentTaskId: { ref: "r" }, questions: [] },
			{ key: "b", op: "create", subject: "Part B", parentTaskId: { ref: "r" }, questions: [] },
		);
		const out = await run(hoja, ops, batch(created("r", task("1")), created("a", task("2", { parent_id: "1" })), created("b", task("3", { parent_id: "1" }))));
		expect(hoja.calls.create).toHaveLength(3);
		expect(hoja.calls.create[1]).toMatchObject({ parentId: "issue-1" });
		expect(hoja.calls.create[2]).toMatchObject({ parentId: "issue-1" });
		expect(out.applied["3"]).toMatchObject({ state: "linked", parentIdentifier: "TREBOL-1" });
	});

	it("creates a promoted child as a sub-issue of its linked parent and reads the hierarchy back", async () => {
		const hoja = fakeHoja();
		const root = await run(hoja, params({ key: "r", op: "create", subject: "Root", questions: [] }),
			batch(created("r", task("1"))));
		const child = await run(hoja, params({ key: "c", op: "create", subject: "Child", metadata: { hoja: "publish" }, questions: [] }),
			batch(created("c", task("2", { parent_id: "1" }))), root.applied);

		expect(hoja.calls.create[1]).toMatchObject({ title: "Task 2", parentId: "issue-1" });
		expect(child.applied["2"]).toMatchObject({ state: "linked", identifier: "TREBOL-2", parentIdentifier: "TREBOL-1" });
	});

	it("defers a promoted child instead of filing it as a root when its parent has no issue", async () => {
		const hoja = fakeHoja();
		const childOps = params({ key: "c", op: "create", subject: "Child", metadata: { hoja: "publish" }, questions: [] });
		const deferred = await run(hoja, childOps, batch(created("c", task("2", { parent_id: "9" }))));

		expect(hoja.calls.create).toHaveLength(0);
		expect(deferred.applied["2"]).toMatchObject({ state: "skipped", reason: "parent_unpublished" });
		expect(publicationNote(deferred)).toContain("parent_unpublished".replace("parent_unpublished", "NOT filed as a root issue"));

		// Once the parent is published, the same step becomes a sub-issue.
		const root = await run(hoja, params({ key: "r", op: "create", subject: "Root", questions: [] }),
			batch(created("r", task("9"))), deferred.applied);
		const published = await run(hoja, childOps, batch(created("c", task("2", { parent_id: "9" }))), root.applied);
		expect(hoja.calls.create.at(-1)).toMatchObject({ parentId: "issue-1" });
		expect(published.applied["2"]).toMatchObject({ state: "linked", parentIdentifier: "TREBOL-1" });
	});
});

group("checking the project and existing issues", () => {
	it("reuses a named issue without writing to it, even when it is closed", async () => {
		const shared: Created = {
			id: "issue-9", identifier: "TREBOL-9", title: "Shared", description: "someone else's", state: "Done",
			teamId: "team", projectId: "proj", assigneeId: "me", comments: ["keep me"], parentId: undefined,
		};
		const hoja = fakeHoja({ issues: [shared] });
		const outcome = await run(hoja, params({ key: "a", op: "create", subject: "Related", metadata: { hojaIssue: "trebol-9" }, questions: [] }),
			batch(created("a", task("1"))));

		expect(hoja.calls.lookup).toEqual(["TREBOL-9"]);
		expect(hoja.calls.create).toHaveLength(0);
		expect(outcome.applied["1"]).toMatchObject({ state: "linked", issueId: "issue-9", identifier: "TREBOL-9" });
		expect(hoja.issues.get("issue-9")).toEqual(shared);
	});

	it("fails a named issue that does not exist instead of creating a different one", async () => {
		const hoja = fakeHoja();
		const outcome = await run(hoja, params({ key: "a", op: "create", subject: "Related", metadata: { hojaIssue: "TREBOL-404" }, questions: [] }),
			batch(created("a", task("1"))));
		expect(hoja.calls.create).toHaveLength(0);
		expect(outcome.applied["1"]).toMatchObject({ state: "failed", reason: "issue_not_found", identifier: "TREBOL-404" });
	});

	it("refuses an identifier the lookup did not actually return", async () => {
		const hoja = fakeHoja();
		const writer: HojaWriter = {
			...hoja.writer,
			async findIssueByIdentifier() { return { id: "issue-x", identifier: "TREBOL-999" }; },
		};
		const outcome = await publish(hoja, params({ key: "a", op: "create", subject: "A", metadata: { hojaIssue: "TREBOL-9" }, questions: [] }),
			batch(created("a", task("1"))), { writer });
		expect(outcome.applied["1"]).toMatchObject({ state: "failed", reason: "identifier_mismatch" });
		expect(hoja.calls.create).toHaveLength(0);
	});

	it("skips without a project and retries once corrected metadata names one", async () => {
		const hoja = fakeHoja();
		const noProject = await publishBatch(params({ key: "a", op: "create", subject: "A", questions: [] }), batch(created("a", task("1"))),
			{ enabled: true, sessionKey: SESSION, writer: hoja.writer, records: {} });
		expect(noProject.applied["1"]).toMatchObject({ state: "skipped", reason: "no_project" });
		expect(hoja.calls.create).toHaveLength(0);

		const retried = await run(hoja, params({ key: "a", op: "update", metadata: { hojaProject: "Trebol" }, questions: [] }),
			batch(updated("a", task("1"))), noProject.applied);
		expect(hoja.calls.create).toHaveLength(1);
		expect(retried.applied["1"]).toMatchObject({ state: "linked", project: "Trebol" });
	});

	it("rejects unknown metadata values and keeps a local task local even when it names an issue", async () => {
		const hoja = fakeHoja();
		const invalid = await run(hoja, params({ key: "b", op: "create", subject: "B", metadata: { hoja: "sometimes" }, questions: [] }),
			batch(created("b", task("2"))));
		expect(invalid.applied["2"]).toMatchObject({ state: "skipped", reason: "invalid_hoja_metadata" });

		const local = await run(hoja, params({ key: "c", op: "create", subject: "C", metadata: { hoja: "local", hojaIssue: "TREBOL-9" }, questions: [] }),
			batch(created("c", task("3"))), invalid.applied);
		expect(local.records).toEqual([]);
		expect(hoja.calls.lookup).toEqual([]);
		expect(hoja.calls.create).toHaveLength(0);
	});

	it("never publishes from a read result", async () => {
		const hoja = fakeHoja();
		const outcome = await run(hoja, params({ key: "g", op: "get", taskId: "1" }, { key: "l", op: "list" }),
			{ status: "succeeded", results: [
				{ key: "g", op: "get", status: "succeeded", data: { task: task("1") } },
				{ key: "l", op: "list", status: "succeeded", data: { tasks: [task("1")] } },
			] });
		expect(hoja.calls.create).toHaveLength(0);
		expect(hoja.calls.resolve).toHaveLength(0);
		expect(outcome.records).toEqual([]);
	});
});

group("disabled behavior", () => {
	it("performs no Hoja call and records nothing when the mode is off", async () => {
		const hoja = fakeHoja();
		const outcome = await publishBatch(params({ key: "a", op: "create", subject: "A", questions: [] }), batch(created("a", task("1"))),
			{ enabled: false, sessionKey: SESSION, project: "Trebol", writer: hoja.writer, records: {} });
		expect(outcome.records).toEqual([]);
		expect(outcome.applied).toEqual({});
		expect(hoja.calls).toMatchObject({ resolve: [], create: [], lookup: [], markers: [] });
	});
});

group("retry and resume safety", () => {
	it("adopts a committed write whose response was lost instead of creating a second issue", async () => {
		const hoja = fakeHoja({ ambiguousCreate: "commit" });
		const operations = params({ key: "a", op: "create", subject: "A", questions: [] });
		const first = await run(hoja, operations, batch(created("a", task("1"))));
		expect(first.applied["1"]).toMatchObject({ state: "reconciling", reason: "ambiguous_write", title: "Task 1" });

		const second = await run(hoja, operations, batch(updated("a", task("1", { status: "in_progress" }))), first.applied);
		expect(hoja.calls.create).toHaveLength(1);
		expect(hoja.calls.titles).toEqual(["Task 1"]);
		expect(hoja.calls.markers).toEqual([]);
		expect(second.applied["1"]).toMatchObject({ state: "linked", identifier: "TREBOL-1" });
		expect(hoja.issues.size).toBe(1);
	});

	it("never creates a second issue when an ambiguous write leaves no marker to find", async () => {
		const hoja = fakeHoja({ ambiguousCreate: "lose" });
		const operations = params({ key: "a", op: "create", subject: "A", questions: [] });
		const first = await run(hoja, operations, batch(created("a", task("1"))));
		expect(first.applied["1"].state).toBe("reconciling");

		const second = await run(hoja, operations, batch(updated("a", task("1", { status: "in_progress" }))), first.applied);
		expect(hoja.calls.create).toHaveLength(1);
		expect(hoja.issues.size).toBe(0);
		expect(second.applied["1"].state).toBe("reconciling");
		expect(second.blocked.map(r => r.taskId)).toEqual(["1"]);
		const note = publicationNote(second)!;
		expect(note).toContain("unconfirmed");
		expect(note).toContain("hojaIssue");

		// The only way out is explicit: link the issue the agent found, never an automatic second create.
		const linked: Created = {
			id: "issue-7", identifier: "TREBOL-7", title: "Found", description: "manual", state: "Todo",
			teamId: "team", projectId: "proj", assigneeId: "me", comments: [],
		};
		const resolved = fakeHoja({ issues: [linked] });
		const third = await publishBatch(params({ key: "a", op: "update", metadata: { hojaIssue: "TREBOL-7" } }),
			batch(updated("a", task("1"))), { enabled: true, sessionKey: SESSION, writer: resolved.writer, records: second.applied });
		expect(third.applied["1"]).toMatchObject({ state: "linked", identifier: "TREBOL-7" });
		expect(resolved.calls.create).toHaveLength(0);
	});

	it("does not adopt a marker hit that fails the project or parent read-back", async () => {
		const marker = taskMarker(SESSION, "1");
		const foreign: Created = {
			id: "issue-9", identifier: "TREBOL-9", title: "Other", description: `someone else's\n${marker}`, state: "Todo",
			teamId: "team", projectId: "another-project", assigneeId: "me", comments: [],
		};
		const hoja = fakeHoja({ issues: [foreign] });
		const records: HojaRecords = { "1": { taskId: "1", state: "reconciling", at: "t", marker, project: "Trebol", projectId: "proj", reason: "ambiguous_write" } };
		const outcome = await run(hoja, params({ key: "a", op: "update", questions: [] }), batch(updated("a", task("1"))), records);
		expect(outcome.applied["1"].state).toBe("reconciling");
		expect(outcome.blocked).toHaveLength(1);

		// A root intent never adopts an issue that was created under a parent.
		const parented: Created = { ...foreign, id: "issue-10", identifier: "TREBOL-10", projectId: "proj", parentId: "issue-1" };
		const withParent = fakeHoja({ issues: [parented] });
		const mismatch = await run(withParent, params({ key: "a", op: "update", questions: [] }), batch(updated("a", task("1"))), records);
		expect(mismatch.applied["1"].state).toBe("reconciling");
		expect(withParent.calls.create).toHaveLength(0);
	});

	it("adopts by fingerprint only when exactly one unlinked issue has exactly the sent body", async () => {
		const operations = params({ key: "a", op: "create", subject: "A", description: "Body.", questions: [] });
		const intent = async (hoja: ReturnType<typeof fakeHoja>) => (await run(hoja, operations, batch(created("a", task("1"))))).applied;

		// A human edited the body before reconciliation: not provably ours.
		const edited = fakeHoja({ ambiguousCreate: "commit" });
		const editedRecords = await intent(edited);
		edited.issues.get("issue-1")!.description = "Body, edited.";
		const a = await run(edited, operations, batch(updated("a", task("1"))), editedRecords);
		expect(a.applied["1"].state).toBe("reconciling");

		// Two identical issues: ambiguous, so neither is adopted and nothing is re-created.
		const twins = fakeHoja({ ambiguousCreate: "commit" });
		const twinRecords = await intent(twins);
		twins.issues.set("issue-9", { ...twins.issues.get("issue-1")!, id: "issue-9", identifier: "TREBOL-9" });
		const b = await run(twins, operations, batch(updated("a", task("1"))), twinRecords);
		expect(b.applied["1"].state).toBe("reconciling");
		expect(twins.calls.create).toHaveLength(1);

		// The match already belongs to another task: not this one's.
		const taken = fakeHoja({ ambiguousCreate: "commit" });
		const takenRecords: HojaRecords = { ...(await intent(taken)), "2": { taskId: "2", state: "linked", at: "t", issueId: "issue-1", identifier: "TREBOL-1" } };
		const c = await run(taken, operations, batch(updated("a", task("1"))), takenRecords);
		expect(c.applied["1"].state).toBe("reconciling");
	});

	it("survives a crash between the create and its outcome, then adopts the issue by its fingerprint", async () => {
		const hoja = fakeHoja();
		const journaled: HojaTaskRecord[] = [];
		let alive = true;
		const writer: HojaWriter = {
			...hoja.writer,
			async createIssue(...args: Parameters<HojaWriter["createIssue"]>) {
				const result = await hoja.writer.createIssue(...args);
				// The chat goes away the instant the server commits, before any outcome can be journaled.
				alive = false;
				return result;
			},
		};
		const operations = params({ key: "a", op: "create", subject: "A", questions: [] });
		const first = await run(hoja, operations, batch(created("a", task("1"))), {}, {
			writer, isActive: () => alive, journal: (r: HojaTaskRecord) => journaled.push(r),
		});
		expect(first.stopped).toBe(true);
		expect(hoja.issues.size).toBe(1);
		expect(statesOf(journaled)).toEqual([["reconciling", "write_in_flight"]]);

		const replayed = replayHojaRecords(journaled.map(entry));
		const second = await run(hoja, operations, batch(updated("a", task("1", { status: "in_progress" }))), replayed);
		expect(hoja.calls.create).toHaveLength(1);
		expect(hoja.issues.size).toBe(1);
		expect(second.applied["1"]).toMatchObject({ state: "linked", identifier: "TREBOL-1" });
	});

	it("reports a definitive rejection once, not the pre-write intent as well", async () => {
		const hoja = fakeHoja();
		const writer: HojaWriter = {
			...hoja.writer,
			async createIssue() { throw new HojaRequestError("rejected"); },
		};
		const outcome = await publish(hoja, params({ key: "a", op: "create", subject: "A", questions: [] }),
			batch(created("a", task("1"))), { writer });
		expect(statesOf(outcome.records)).toEqual([["reconciling", "write_in_flight"], ["failed", "create_failed"]]);
		const note = publicationNote(outcome)!;
		expect(note).toContain("Hoja rejected the create");
		expect(note).not.toContain("unconfirmed");
	});

	it("replays the association from the journal so a resumed chat never republishes", async () => {
		const hoja = fakeHoja();
		const operations = params({ key: "a", op: "create", subject: "A", questions: [] });
		const first = await run(hoja, operations, batch(created("a", task("1"))));
		const records = replayHojaRecords(first.records.map(entry));
		expect(records["1"]).toMatchObject({ state: "linked", identifier: "TREBOL-1" });
		const resumed = await run(hoja, operations, batch(updated("a", task("1", { status: "in_progress" }))), records);
		expect(hoja.calls.create).toHaveLength(1);
		expect(resumed.records).toEqual([]);
	});
});

group("extension wiring", () => {
	function instance(options: { fake?: Harness; client?: any; entries?: any[]; project?: string; config?: () => { project?: string; assignee?: string } } = {}) {
		const entries = options.entries ?? [];
		const handlers: Record<string, Function[]> = {};
		let command: any;
		const notices: string[] = [];
		const hoja = options.fake ?? fakeHoja();
		const client = options.client ?? hoja.writer;
		const pi = {
			registerTool: () => {},
			registerCommand: (_name: string, definition: any) => { command = definition; },
			on: (name: string, handler: Function) => { (handlers[name] ??= []).push(handler); },
			appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
		};
		// The default is an empty repository config: the checkout running these tests has its own .pi/config/hoja.json.
		registerHojaMode(pi, client as any, { project: options.project ?? "Trebol", config: options.config ?? (() => ({})) });
		const ctx = {
			sessionManager: { getSessionId: () => SESSION, getBranch: () => entries },
			ui: { notify: (message: string) => notices.push(message) },
		};
		const start = async () => { for (const fn of handlers.session_start ?? []) await fn({}, ctx); };
		const shutdown = async () => { for (const fn of handlers.session_shutdown ?? []) await fn({}, ctx); };
		const toolResultNamed = (toolName: string, input: unknown, details: unknown) => {
			let pending: Promise<any> | undefined;
			for (const fn of handlers.tool_result ?? []) pending = fn({ toolName, input, details, content: [{ type: "text", text: "{}" }] }, ctx);
			return pending;
		};
		const toolResult = (input: unknown, details: unknown) => toolResultNamed("TaskManage", input, details);
		const rule = () => handlers.before_agent_start?.[0]?.({ systemPrompt: "" }, ctx)?.systemPrompt ?? "";
		const commandRun = async (args: string) => command.handler(args, ctx);
		const journals = () => entries.filter(e => e.customType === HOJA_TASK_ENTRY).map(e => e.data);
		const textOf = (patch: any) => (patch?.content ?? []).map((block: any) => block.text).join("\n");
		const call = (toolName: string, input: unknown) => handlers.tool_call?.[0]?.({ toolName, input }, ctx);
		return { entries, notices, hoja, start, shutdown, toolResult, toolResultNamed, rule, commandRun, journals, textOf, call };
	}

	it("publishes on a TaskManage result, journals intent then link, and appends the outcome for the model", async () => {
		const inst = instance();
		await inst.start();
		const patch = await inst.toolResult(params({ key: "a", op: "create", subject: "Root", questions: [] }), { batch: batch(created("a", task("1"))) });
		expect(inst.hoja.calls.create).toHaveLength(1);
		expect(inst.journals().map((r: any) => [r.state, r.reason])).toEqual([["reconciling", "write_in_flight"], ["linked", undefined]]);
		expect(inst.notices.at(-1)).toContain("TREBOL-1");
		expect(inst.textOf(patch)).toContain("TREBOL-1");
		expect(inst.rule()).toContain(HOJA_RULE);
		// The pre-start check stays on the existing read tools; publication adds no schema scope.
		expect(HOJA_RULE).toContain("check whether an issue already exists (hoja_list)");
		expect(HOJA_RULE).toContain("read its outcome in the TaskManage result");
	});

	it("tells the model why nothing was published when no project is configured", async () => {
		const inst = instance({ project: "" });
		await inst.start();
		const patch = await inst.toolResult(params({ key: "a", op: "create", subject: "Root", questions: [] }), { batch: batch(created("a", task("1"))) });
		expect(inst.hoja.calls.create).toHaveLength(0);
		const text = inst.textOf(patch);
		expect(text).toContain("no Hoja project");
		expect(text).toContain("hojaProject");
		expect(text).toContain("hoja_project");
		expect(text).toContain("ask_user_question");
		expect(inst.notices.at(-1)).toContain("no_project");
		// Missing filing is recovery, not a gate: no tool is blocked, including read-only inspection and completion.
		expect(inst.call("apply_patch", {})).toBeUndefined();
		expect(inst.call("Bash", { command: "cat report.txt | grep launchd" })).toBeUndefined();
		expect(inst.call("hoja_project", { action: "list" })).toBeUndefined();
		expect(inst.call("ask_user_question", {})).toBeUndefined();
		expect(inst.call("TaskManage", { operations: [{ op: "update", taskId: "1", status: "completed" }] })).toBeUndefined();
		await inst.commandRun("off");
		expect(inst.call("apply_patch", {})).toBeUndefined();
	});

	it("publishes an ordinary task that names no project, because the repository declares one", async () => {
		// The reproduced failure: a delegated agent starts a root task and never mentions a project.
		const hoja = fakeHoja({ projects: ["Hoja"] });
		const inst = instance({ fake: hoja, project: "", config: () => ({ project: "Hoja" }) });
		await inst.start();
		const patch = await inst.toolResult(params({ key: "a", op: "create", subject: "Tern Git UI", questions: [] }), { batch: batch(created("a", task("1"))) });

		expect(hoja.calls.resolve).toEqual(["Hoja"]);
		expect(hoja.calls.create).toHaveLength(1);
		expect(inst.journals().map((r: any) => [r.state, r.reason])).toEqual([["reconciling", "write_in_flight"], ["linked", undefined]]);
		expect(inst.journals().at(-1)).toMatchObject({ project: "Hoja" });
		expect(inst.textOf(patch)).toContain("TREBOL-1");
		expect(inst.call("apply_patch", {})).toBeUndefined();
	});

	it("serializes batches so a concurrent call cannot publish the same task twice", async () => {
		const inst = instance();
		await inst.start();
		const first = inst.toolResult(params({ key: "a", op: "create", subject: "Root", questions: [] }), { batch: batch(created("a", task("1"))) });
		const second = inst.toolResult(params({ key: "b", op: "update", metadata: { hoja: "publish" } }), { batch: batch(updated("b", task("1", { status: "in_progress" }))) });
		await Promise.all([first, second]);
		expect(inst.hoja.calls.create).toHaveLength(1);
	});

	it("stops an in-flight batch when the mode is turned off", async () => {
		const hoja = fakeHoja();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const client = {
			...hoja.writer,
			async resolve(...args: Parameters<HojaWriter["resolve"]>) {
				await gate;
				return hoja.writer.resolve(...args);
			},
		};
		const inst = instance({ fake: hoja, client });
		await inst.start();
		const pending = inst.toolResult(params({ key: "a", op: "create", subject: "Root", questions: [] }), { batch: batch(created("a", task("1"))) });
		await new Promise(resolve => setTimeout(resolve, 0));
		await inst.commandRun("off");
		release();
		expect(await pending).toBeUndefined();
		expect(hoja.calls.create).toHaveLength(0);
		expect(inst.journals()).toEqual([]);
	});

	it("stops an in-flight batch when the chat shuts down", async () => {
		const hoja = fakeHoja();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const client = {
			...hoja.writer,
			async resolve(...args: Parameters<HojaWriter["resolve"]>) {
				await gate;
				return hoja.writer.resolve(...args);
			},
		};
		const inst = instance({ fake: hoja, client });
		await inst.start();
		const pending = inst.toolResult(params({ key: "a", op: "create", subject: "Root", questions: [] }), { batch: batch(created("a", task("1"))) });
		await new Promise(resolve => setTimeout(resolve, 0));
		await inst.shutdown();
		release();
		expect(await pending).toBeUndefined();
		expect(hoja.calls.create).toHaveLength(0);
		expect(inst.journals()).toEqual([]);
	});

	it("stops publishing and drops the guidance after /hoja off, and resumes after /hoja on", async () => {
		const inst = instance();
		await inst.start();
		await inst.commandRun("off");
		expect(inst.rule()).toBe("");
		await inst.toolResult(params({ key: "a", op: "create", subject: "Root", questions: [] }), { batch: batch(created("a", task("1"))) });
		expect(inst.hoja.calls.create).toHaveLength(0);
		expect(inst.journals()).toEqual([]);

		await inst.commandRun("on");
		await inst.toolResult(params({ key: "b", op: "create", subject: "Root 2", questions: [] }), { batch: batch(created("b", task("2"))) });
		expect(inst.hoja.calls.create).toHaveLength(1);
	});

	it("ignores every other tool", async () => {
		const inst = instance();
		await inst.start();
		await inst.toolResultNamed("Bash", params({ key: "a", op: "create", subject: "Root", questions: [] }), { batch: batch(created("a", task("1"))) });
		await inst.toolResult(params({ key: "a", op: "create", subject: "Root", questions: [] }), { batch: batch(created("a", task("1"))) });
		expect(inst.hoja.calls.create).toHaveLength(1);
	});
});

group("HojaClient write surface", () => {
	const respond = (payload: unknown) => {
		const calls: { query: string; variables: any }[] = [];
		const client = new HojaClient({
			url: "https://hoja.test/graphql", token: "t",
			fetch: async (_url, init) => {
				calls.push(JSON.parse(init.body));
				return { status: 200, text: async () => JSON.stringify({ data: payload }) };
			},
		});
		return { client, calls };
	};

	it("sends parentId only when a caller supplies an existing issue id", async () => {
		const withParent = respond({ taskCreate: { success: true, task: { id: "i2", identifier: "TREBOL-2" } } });
		await withParent.client.createIssue({ teamId: "t", projectId: "p", assigneeId: "a", states: { "in progress": "s1" }, teamKey: "TREBOL", project: "Trebol", assignee: "Luis" } as any,
			"Child", "body", "In Progress", { parentId: "i1" });
		expect(withParent.calls[0].variables.input).toMatchObject({ parentId: "i1", stateId: "s1" });
		expect(withParent.calls[0].query).toContain("taskCreate");

		const noParent = respond({ taskCreate: { success: true, task: { id: "i1", identifier: "TREBOL-1" } } });
		await noParent.client.createIssue({ teamId: "t", projectId: "p", assigneeId: "a", states: { "in progress": "s1" }, teamKey: "TREBOL", project: "Trebol", assignee: "Luis" } as any,
			"Root", "body");
		expect(noParent.calls[0].variables.input).not.toHaveProperty("parentId");
	});

	it("looks a reused issue up by identifier with variables and reads the hierarchy back", async () => {
		const lookup = respond({ tasks: { nodes: [{ id: "i9", identifier: "TREBOL-9", team: { id: "t-9" } }] } });
		expect(await lookup.client.findIssueByIdentifier("TREBOL-9")).toEqual({ id: "i9", identifier: "TREBOL-9", teamId: "t-9" });
		expect(lookup.calls[0].variables).toEqual({ first: 2, filter: { identifier: { eq: "TREBOL-9" } } });
		expect(lookup.calls[0].query).not.toContain("TREBOL-9");

		const read = respond({ task: { id: "i2", identifier: "TREBOL-2", title: "Child", description: "d", state: { name: "Todo" },
			team: { id: "t" }, project: { id: "p" }, assignee: { id: "a" }, parent: { id: "i1", identifier: "TREBOL-1" }, comments: { nodes: [] } } });
		expect(await read.client.readIssue("i2")).toMatchObject({ parentId: "i1", parentIdentifier: "TREBOL-1" });
		expect(read.calls[0].query).toContain("parent { id identifier }");
	});
});

group("project resolution", () => {
	const create = (metadata?: Record<string, unknown>) =>
		params({ key: "a", op: "create", subject: "Ship board", ...(metadata ? { metadata } : {}) });

	it("uses the repository project when the task names none", async () => {
		const hoja = fakeHoja({ projects: ["Hoja"] });
		const outcome = await publishBatch(create(), batch(created("a", task("1"))), {
			enabled: true, sessionKey: SESSION, fallbackProject: "Hoja", writer: hoja.writer, records: {},
		});

		expect(hoja.calls.resolve).toEqual(["Hoja"]);
		expect(outcome.applied["1"]).toMatchObject({ state: "linked", project: "Hoja" });
		expect(outcome.applied["1"].substitutedFrom).toBeUndefined();
		expect(publicationNote(outcome)).toContain("TREBOL-1");
	});

	it("falls back to the repository project when the agent guesses a workspace name", async () => {
		// Reproduced live: a delegated agent named the checkout directory "trebol", which is not a project.
		const hoja = fakeHoja({ projects: ["Hoja"] });
		const outcome = await publishBatch(create({ hoja: "publish", hojaProject: "trebol" }), batch(created("a", task("1"))), {
			enabled: true, sessionKey: SESSION, fallbackProject: "Hoja", writer: hoja.writer, records: {},
		});

		expect(hoja.calls.resolve).toEqual(["trebol", "Hoja"]);
		expect(outcome.applied["1"]).toMatchObject({ state: "linked", project: "Hoja", substitutedFrom: "trebol" });
		expect(publicationNote(outcome)).toContain('"trebol" does not exist');
	});

	it("honours an explicit project that exists without touching the repository default", async () => {
		const hoja = fakeHoja({ projects: ["Hoja", "Clover Infrastructure"] });
		const outcome = await publishBatch(create({ hojaProject: "Clover Infrastructure" }), batch(created("a", task("1"))), {
			enabled: true, sessionKey: SESSION, fallbackProject: "Hoja", writer: hoja.writer, records: {},
		});

		expect(hoja.calls.resolve).toEqual(["Clover Infrastructure"]);
		expect(outcome.applied["1"]).toMatchObject({ state: "linked", project: "Clover Infrastructure" });
		expect(outcome.applied["1"].substitutedFrom).toBeUndefined();
	});

	it("does not reach for another project when the failure is not about the project", async () => {
		const hoja = fakeHoja();
		const rejecting: HojaWriter = {
			...hoja.writer,
			async resolve() { throw new Error('assignee "me" is not a member of team TREBOL'); },
		};
		const outcome = await publishBatch(create({ hojaProject: "Hoja" }), batch(created("a", task("1"))), {
			enabled: true, sessionKey: SESSION, fallbackProject: "Hoja", writer: rejecting, records: {},
		});

		expect(statesOf(outcome.records)).toEqual([["failed", "project_unresolved"]]);
		expect(hoja.calls.create).toHaveLength(0);
	});

	it("still skips honestly, and tells the model how to configure a project, when nothing declares one", async () => {
		const hoja = fakeHoja();
		const outcome = await publishBatch(create(), batch(created("a", task("1"))), {
			enabled: true, sessionKey: SESSION, writer: hoja.writer, records: {},
		});

		expect(statesOf(outcome.records)).toEqual([["skipped", "no_project"]]);
		expect(hoja.calls.resolve).toEqual([]);
		const note = publicationNote(outcome) ?? "";
		expect(note).toContain("no Hoja project is configured");
		expect(note).toContain(".pi/config/hoja.json");
	});
});

group("task artifacts (HOJ-1038)", () => {
	const SERVER_LINE = "[Ship it](/workspace/artifacts/art_1-abc?v=1)";
	const RESOLVED = {
		teamId: "t", teamKey: "TREBOL", projectId: "p", project: "Trebol", assigneeId: "a", assignee: "Luis",
		states: { "in progress": "s1", todo: "s2", done: "s3" },
	} as any;
	/** Scripted GraphQL replies; every request body is recorded so a test can read exactly what was sent. */
	const scripted = (...replies: unknown[]) => {
		const requests: { query: string; variables: any }[] = [];
		const client = new HojaClient({
			url: "https://hoja.test/graphql", token: "t",
			fetch: async (_url, init) => {
				requests.push(JSON.parse(init.body));
				const reply = replies.shift();
				if (reply === undefined) throw new Error("unexpected extra request");
				return { status: 200, text: async () => JSON.stringify(reply) };
			},
		});
		return { client, requests };
	};
	const created = { data: { taskCreate: { success: true, task: { id: "i1", identifier: "TREBOL-1" } } } };
	const artifactRefused = { errors: [{ message: 'Variable "$input" got invalid value', extensions: { code: "BAD_USER_INPUT", field: "artifact" } }] };
	const oldServer = { errors: [{ message: 'Variable "$input" got invalid value; Field "artifact" is not defined by type "TaskCreateInput".' }] };
	const bytes = (text: string) => new TextEncoder().encode(text).length;

	it("sends an html artifact with the task and leaves the description exactly as before", async () => {
		const { client, requests } = scripted(created);
		await client.createIssue(RESOLVED, "Ship board", "Body text", "In Progress", {
			brief: { description: "Body text", questions: [{ text: "Tests pass" }], parentIdentifier: "TREBOL-0" },
		});
		const input = requests[0].variables.input;
		expect(input.description).toBe("Body text");
		expect(input.artifact).toMatchObject({ title: "Ship board", kind: "html" });
		expect(input.artifact.content).toContain("Tests pass");
		expect(input.artifact.content).toContain("Sub-task of TREBOL-0");
		expect(input.artifact).not.toHaveProperty("height");
	});

	it("escapes hostile task text and never emits a script, a remote resource or a URL attribute", () => {
		const hostile = buildTaskArtifact({
			title: '<script>alert("x")</script>',
			description: '<img src="https://evil.example/a.png" onerror="alert(1)"> & "quotes" \'single\'',
			questions: [{ text: '"><script>steal()</script>' }, { text: "<a href='//x.example'>link</a>" }],
			parentIdentifier: '<b>TREBOL-9</b>',
		});
		const html = hostile.content;
		expect(hostile.title).toBe('<script>alert("x")</script>');
		expect(html).not.toMatch(/<script/i);
		expect(html).not.toMatch(/<img|<a\b/i);
		expect(html).not.toMatch(/(src|href)\s*=\s*["']?(https?:|\/\/)/i);
		expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
		expect(html).toContain("&lt;img src=&quot;https://evil.example/a.png&quot; onerror=&quot;alert(1)&quot;&gt; &amp; &quot;quotes&quot; &#39;single&#39;");
		expect(html).toContain("&lt;b&gt;TREBOL-9&lt;/b&gt;");
		expect(html).toContain("<style>");
	});

	it("renders the acceptance checklist with ticks for answered questions and an 'and N more' line when long", () => {
		const questions = Array.from({ length: 45 }, (_, i) => ({ text: `Criterion ${i + 1}`, ...(i === 0 ? { answer: "yes" } : {}) }));
		const html = buildTaskArtifact({ title: "Long", questions }).content;
		expect(html).toContain("Criterion 1<");
		expect(html).toContain("&#10003;");
		expect(html).toContain("and 5 more");
		expect(html).not.toContain("Criterion 41<");
		expect(html).toContain("1 of 45 answered");
	});

	it("keeps every page under the server byte limit even with maximal hostile input", () => {
		const questions = Array.from({ length: 200 }, () => ({ text: "<&>\"'".repeat(120), answer: "x", evidence: "<".repeat(900) }));
		const brief = buildTaskArtifact({ title: "\"<".repeat(200), description: "&<>\"'\n\n".repeat(2000), questions });
		const completion = buildCompletionArtifact({ title: "<".repeat(300), questions });
		expect(bytes(brief.content)).toBeLessThan(200_000);
		expect(bytes(completion.content)).toBeLessThan(200_000);
		expect(brief.title.length).toBeLessThanOrEqual(120);
		expect(completion.title.length).toBeLessThanOrEqual(120);
	});

	it("builds a completion evidence page with each answer and its evidence, and no script", () => {
		const page = buildCompletionArtifact({ title: "Ship", questions: [
			{ text: "Tests pass", answer: "Yes <all>", evidence: "npm test; .pi/test/x.test.ts#L3" },
			{ text: "Docs", answer: "" },
		] });
		expect(page.content).toContain("1 of 2 acceptance criteria answered.");
		expect(page.content).toContain("Yes &lt;all&gt;");
		expect(page.content).toContain("<code>npm test</code> <code>.pi/test/x.test.ts#L3</code>");
		expect(page.content).toContain("(unanswered)");
		expect(page.content).not.toMatch(/<script/i);
	});

	it("retries once without the artifact when the server refuses it, and returns the retry's result", async () => {
		const { client, requests } = scripted(artifactRefused, created);
		const issue = await client.createIssue(RESOLVED, "Ship", "Body");
		expect(issue).toEqual({ id: "i1", identifier: "TREBOL-1" });
		expect(requests).toHaveLength(2);
		expect(requests[0].variables.input.artifact).toBeDefined();
		expect(requests[1].variables.input).not.toHaveProperty("artifact");
		expect(requests[1].variables.input.description).toBe("Body");
	});

	it("retries without the artifact on an older server and stops sending artifacts for later calls", async () => {
		const { client, requests } = scripted(oldServer, created, created);
		await client.createIssue(RESOLVED, "First", "Body");
		await client.createIssue(RESOLVED, "Second", "Body");
		expect(requests).toHaveLength(3);
		expect(requests[0].variables.input.artifact).toBeDefined();
		expect(requests[1].variables.input).not.toHaveProperty("artifact");
		expect(requests[2].variables.input).not.toHaveProperty("artifact");
	});

	it("does not retry an unrelated error, and surfaces it as before", async () => {
		const { client, requests } = scripted({ errors: [{ message: "Name must be unique", extensions: { code: "BAD_USER_INPUT", field: "title" } }] });
		const failure = await client.createIssue(RESOLVED, "Ship", "Body").catch((error) => error);
		expect(failure).toBeInstanceOf(HojaRequestError);
		expect(failure).not.toBeInstanceOf(HojaArtifactRefusal);
		expect(failure.message).toBe("Hoja GraphQL request failed; no result accepted.");
		expect(requests).toHaveLength(1);
	});

	it("reports the retry's own error when the retry fails too, and never retries a third time", async () => {
		const { client, requests } = scripted(artifactRefused, { errors: [{ message: "boom" }] });
		const failure = await client.createIssue(RESOLVED, "Ship", "Body").catch((error) => error);
		expect(failure).toBeInstanceOf(HojaRequestError);
		expect(failure).not.toBeInstanceOf(HojaArtifactRefusal);
		expect(failure.message).toBe("Hoja GraphQL request failed; no result accepted.");
		expect(requests).toHaveLength(2);
		expect(requests[1].variables.input).not.toHaveProperty("artifact");
	});

	it("re-sends the artifact on every description rewrite, and retries without it on a refusal", async () => {
		const { client, requests } = scripted({ data: { taskUpdate: { success: true } } }, artifactRefused, { data: { taskUpdate: { success: true } } });
		await client.setDescription("i1", "Rewritten", buildTaskArtifact({ title: "Ship", questions: [{ text: "Q" }] }));
		expect(requests[0].variables.input).toMatchObject({ description: "Rewritten", artifact: { kind: "html" } });
		expect(requests[0].variables.input.artifact.content).toContain("Q");
		await client.setDescription("i1", "Again", buildTaskArtifact({ title: "Ship" }));
		expect(requests[2].variables.input).toEqual({ description: "Again" });
	});

	it("sends the completion artifact with a comment and retries the comment without it on refusal", async () => {
		const ok = { data: { commentCreate: { success: true } } };
		const { client, requests } = scripted(artifactRefused, ok, ok);
		await client.comment("i1", "**Done.**", buildCompletionArtifact({ title: "Ship", questions: [] }));
		expect(requests).toHaveLength(2);
		expect(requests[0].variables.input).toMatchObject({ taskId: "i1", body: "**Done.**", artifact: { kind: "html" } });
		expect(requests[1].variables.input).toEqual({ taskId: "i1", body: "**Done.**" });
		await client.comment("i1", "**Done.** again");
		expect(requests[2].variables.input).toEqual({ taskId: "i1", body: "**Done.** again" });
	});

	it("strips the server's artifact line from a leading description and a trailing comment, and nothing else", () => {
		expect(stripArtifactLine(`${SERVER_LINE}\n\nHuman text`)).toBe("Human text");
		expect(stripArtifactLine(`Human text\n\n${SERVER_LINE}`)).toBe("Human text");
		expect(stripArtifactLine(SERVER_LINE)).toBe("");
		expect(stripArtifactLine("[docs](https://example.test/a)\n\nHuman text")).toBe("[docs](https://example.test/a)\n\nHuman text");
		expect(stripArtifactLine("Text that quotes [x](/workspace/artifacts/a) inline")).toBe("Text that quotes [x](/workspace/artifacts/a) inline");
	});

	it("reads a description back as equal when the server prepends its artifact line", () => {
		const sent = "Human text\n\n## Acceptance criteria\n\n- [ ] Tests pass";
		expect(commentDigest(`${SERVER_LINE}\n\n${sent}`)).toBe(commentDigest(sent));
		const view: IssueView = { id: "i1", identifier: "TREBOL-1", title: "", description: `${SERVER_LINE}\n\n${sent}`, state: "Todo",
			teamId: "t", projectId: "proj", assigneeId: "a", comments: [] };
		expect(readbackMismatch(view, { bodyDigest: commentDigest(sent), projectId: "proj" })).toBeUndefined();
		expect(readbackMismatch({ ...view, description: `${SERVER_LINE}\n\nother` }, { bodyDigest: commentDigest(sent) })).toBe("body_mismatch");
	});

	it("keeps the marker lookup working: the marker line is still in the description after the server line", () => {
		const marker = taskMarker(SESSION, "1");
		const description = `${SERVER_LINE}\n\nBody\n\n<!-- ${marker} -->`;
		const view: IssueView = { id: "i1", identifier: "TREBOL-1", title: "", description, state: "Todo", teamId: "t", projectId: "p", assigneeId: "a", comments: [] };
		expect(readbackMismatch(view, { marker })).toBeUndefined();
		expect(description.includes(marker)).toBe(true);
	});
});

group("lifecycle writes with a simulated server line (HOJ-1038)", () => {
	const SERVER_LINE = "[Evidence](/workspace/artifacts/ev_2?v=3)";
	/** A board that behaves like the server: a description write stores the artifact line first, a comment stores it last. */
	function serverFake(issue: Record<string, any>) {
		const calls = { descriptions: [] as { description: string; artifact: any }[], comments: [] as { body: string; artifact: any }[] };
		const resolved = { teamId: "team", teamKey: "TREBOL", projectId: "proj", project: "Trebol", assigneeId: "me", assignee: "Luis",
			states: { todo: "state-todo", "in progress": "state-active", done: "state-done" } };
		const writer = {
			async resolve() { return resolved as any; },
			async readIssue() { return { ...issue, comments: [...issue.comments] } as IssueView; },
			async createIssue() { throw new Error("not used"); },
			async comment(_id: string, body: string, artifact?: any) {
				calls.comments.push({ body, artifact });
				issue.comments.push(`${body}\n\n${SERVER_LINE}`);
			},
			async setState(_r: unknown, _id: string, state: string) { issue.state = state; },
			async setDescription(_id: string, description: string, artifact: any) {
				calls.descriptions.push({ description, artifact });
				issue.description = `${SERVER_LINE}\n\n${description}`;
			},
		};
		return { writer, calls, issue };
	}
	const record = { taskId: "1", state: "linked", at: "t", issueId: "i1", identifier: "TREBOL-1", project: "Trebol", origin: "created", lifecycle: { scope: "owned" } } as any;
	const sync = (writer: any, facts: any, rec = record) => syncTask({
		writer, record: rec, facts, marker: taskMarker(SESSION, "1"), sessionKey: SESSION, project: "Trebol",
		active: () => true, journal: () => {}, at: () => "t",
	});

	it("rewrites the checklist once with the artifact, then proves the read-back through the server line", async () => {
		const server = serverFake({ id: "i1", identifier: "TREBOL-1", title: "Ship", description: "Human text", state: "Todo",
			teamId: "team", projectId: "proj", assigneeId: "me", comments: [] });
		const facts = taskFacts({ id: "1", subject: "Ship", status: "pending", description: "Human text", questions: [{ id: "q1", text: "Tests pass" }] });
		const first = await sync(server.writer, facts);
		expect(first.error).toBeUndefined();
		expect(server.calls.descriptions).toHaveLength(1);
		expect(server.calls.descriptions[0].description).toBe("Human text\n\n## Acceptance criteria\n\n- [ ] Tests pass");
		expect(server.calls.descriptions[0].artifact).toMatchObject({ title: "Ship", kind: "html" });
		expect(server.calls.descriptions[0].artifact.content).toContain("Tests pass");

		// The stored text now starts with the server line. A second pass must see the same checklist and write nothing.
		const second = await sync(server.writer, facts, first.record);
		expect(second.error).toBeUndefined();
		expect(second.writes).toBe(0);
		expect(server.calls.descriptions).toHaveLength(1);
	});

	it("posts the completion once with its evidence artifact, and never again when the server line trails the body", async () => {
		const server = serverFake({ id: "i1", identifier: "TREBOL-1", title: "Ship", description: "Human text\n\n## Acceptance criteria\n\n- [x] Tests pass", state: "Todo",
			teamId: "team", projectId: "proj", assigneeId: "me", comments: [] });
		const facts = taskFacts({ id: "1", subject: "Ship", status: "completed", description: "Human text",
			questions: [{ id: "q1", text: "Tests pass", answer: "yes", evidence: "npm test" }] });
		const first = await sync(server.writer, facts);
		expect(first.error).toBeUndefined();
		expect(server.calls.comments).toHaveLength(1);
		expect(server.calls.comments[0].artifact).toMatchObject({ title: "Evidence: Ship", kind: "html" });
		expect(server.calls.comments[0].artifact.content).toContain("<code>npm test</code>");
		expect(server.issue.state).toBe("Done");

		const again = await sync(server.writer, facts, first.record);
		expect(again.error).toBeUndefined();
		expect(server.calls.comments).toHaveLength(1);
		expect(commentDigest(server.issue.comments[0])).toBe(commentDigest(server.calls.comments[0].body));
	});
});

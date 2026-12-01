/**
 * The worker's ENDING call is never batched.
 *
 * Pi's default tool execution mode is "parallel": sibling calls from one assistant message are preflighted
 * sequentially and then executed CONCURRENTLY (pi-agent-core `executeToolCalls`/`executeToolCallsParallel`).
 * `claw_finish` records the run's outcome and, for a run that is not keepOpen, the supervisor closes this tab — so a
 * report issued in a batch either races the work it is describing or survives only because the sibling happened to be
 * fast. Two guarantees are checked here against Pi's REAL agent loop, not a mock of it:
 *
 *  1. the registered `claw_finish` declares executionMode "sequential", so the runtime serializes the whole batch;
 *  2. the `tool_call` preflight REFUSES a `claw_finish` that shares its assistant message with any other tool call
 *     (or that a tool issued on the model's behalf): nothing is recorded, and the model is told to call it alone.
 *
 * The "control" cases deliberately remove one guarantee at a time and measure the hazard they prevent, so a reader can
 * see that the real loop (not the test) is what makes the guarded cases pass. Mutation the tests are built to catch:
 * delete the guard in `extensions/claw/extension.ts` and case 3 records a finish while its sibling is still running.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it } from "vitest";
import { ClawStore, type Run } from "../../lib/claw/store.ts";
import { recordFinish } from "../../lib/claw/child.ts";
import clawExtension from "../../../extensions/claw/extension.ts";

type Step = { calls: { name: string; args?: any }[] } | { text: string };
type Ledger = string[];

/** The scripted model Pi's loop sees: one assistant message per step, sibling calls in one message when a step has many. */
function scriptedModel(steps: Step[]) {
	let turn = 0;
	const streamFn = () => {
		const step = steps[Math.min(turn, steps.length - 1)];
		const index = turn++;
		const content = "text" in step
			? [{ type: "text", text: step.text }]
			: step.calls.map((c, j) => ({ type: "toolCall", id: `t${index}-${j}`, name: c.name, arguments: c.args ?? {} }));
		const message = {
			role: "assistant", content, api: "test", provider: "test", model: "scripted",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "text" in step ? "stop" : "toolUse", timestamp: Date.now(),
		};
		return { async *[Symbol.asyncIterator]() {}, result: async () => message };
	};
	return { streamFn, turns: () => turn };
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** The REAL worker extension loaded into a Pi-shaped host, with a REAL ClawStore behind it. Nothing is stubbed except
 *  Pi itself, and the transcript is fed exactly where Pi feeds it (message_end). */
function worker() {
	const dir = mkdtempSync(join(tmpdir(), "claw-finish-batch-"));
	dirs.push(dir);
	const store = ClawStore.forWorkspace(dir);
	const run: Run = {
		id: "run-batch1", label: "batch", task: "t", cwd: dir, status: "running", phase: "tab_open",
		createdAt: "", updatedAt: "", project: "Hoja", eventsOffset: 0, settles: 0, attempts: 0, outbox: [], seen: [],
	};
	store.saveRun(run);
	const tools = new Map<string, any>();
	const handlers = new Map<string, ((...a: any[]) => any)[]>();
	const branch: any[] = [];
	const pi = {
		on: (name: string, handler: any) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		events: { on: () => undefined },
		registerTool: (tool: any) => { tools.set(tool.name, tool); },
		registerCommand: () => undefined,
		appendEntry: () => undefined,
		sendMessage: () => undefined,
	};
	// Pi's ExtensionContext: the session is the transcript the tool_call hook reads.
	const ctx = {
		sessionId: "worker-session",
		sessionManager: { getSessionId: () => "worker-session", getEntries: () => branch, getBranch: () => branch },
		ui: { notify: () => undefined },
	};
	const prev = { run: process.env.PI_CLAW_RUN, dir: process.env.PI_CLAW_DIR };
	process.env.PI_CLAW_RUN = run.id; process.env.PI_CLAW_DIR = store.dir;
	try { clawExtension(pi as any); } finally { process.env.PI_CLAW_RUN = prev.run; process.env.PI_CLAW_DIR = prev.dir; }
	// Same contract as Pi's ExtensionRunner: handlers in order, the first block wins.
	const emitToolCall = async (event: any) => {
		let result: any;
		for (const handler of handlers.get("tool_call") ?? []) {
			const r = await handler({ type: "tool_call", ...event }, ctx);
			if (r?.block) return r;
			if (r) result = r;
		}
		return result;
	};
	return { store, run, tools, handlers, branch, ctx, emitToolCall };
}

/** A stand-in for the worker's own tool work: slow enough that concurrency is observable in the ledger. */
const slowWork = (ledger: Ledger, ms = 40) => ({
	name: "bash", label: "bash", description: "stand-in for the worker's own tool work",
	parameters: { type: "object", properties: { command: { type: "string" } }, additionalProperties: true },
	execute: async () => {
		ledger.push("bash:start");
		await new Promise((resolve) => setTimeout(resolve, ms));
		ledger.push("bash:end");
		return { content: [{ type: "text", text: "bash ran" }], details: {} };
	},
});

/** CONTROL ONLY: the pre-guard finishing tool. It records exactly what claw_finish records, with neither guarantee. */
const unguardedFinish = (store: ClawStore, runId: string, ledger: Ledger, executionMode?: "sequential" | "parallel") => ({
	name: "claw_finish", label: "Claw finish", description: "control: the finishing tool without the guard",
	parameters: { type: "object", required: ["outcome", "summary"], properties: { outcome: { type: "string" }, summary: { type: "string" }, evidence: { type: "array" } } },
	...(executionMode ? { executionMode } : {}),
	execute: async (_id: string, params: any) => {
		ledger.push("finish:record");
		recordFinish(store, runId, params);
		return { content: [{ type: "text", text: "control recorded the finish" }], details: {} };
	},
});

async function drive(options: {
	steps: Step[];
	extraTools: any[];
	finish: any;
	emitToolCall: (event: any) => Promise<any>;
	branch: any[];
}) {
	const model = scriptedModel(options.steps);
	const messages = await runAgentLoop(
		[{ role: "user", content: [{ type: "text", text: "go" }], timestamp: Date.now() }] as any,
		{ systemPrompt: "", messages: [], tools: [...options.extraTools, options.finish] } as any,
		{
			model: { id: "scripted", provider: "test", api: "test" },
			convertToLlm: (m: any[]) => m,
			beforeToolCall: ({ toolCall, args }: any) => options.emitToolCall({ toolName: toolCall.name, toolCallId: toolCall.id, input: args }),
		} as any,
		// Pi persists the assistant message on message_end, before any tool preflight runs.
		async (event: any) => { if (event?.type === "message_end" && event.message) options.branch.push({ type: "message", message: event.message }); },
		undefined,
		model.streamFn as any,
	);
	return messages as any[];
}

const FINISH = { outcome: "completed", summary: "the report the worker wanted to make", evidence: ["npm test"] };
const finishes = (store: ClawStore, runId: string) => store.readEvents(runId, 0).items.filter((e) => e.type === "finish");
const toolText = (messages: any[], name: string) =>
	messages.filter((m) => m.role === "toolResult" && m.toolName === name).map((m) => m.content.map((c: any) => c.text ?? "").join(" ")).join("\n");

describe("the claw ending call is never batched", () => {
	it("control: the unguarded finishing call really is executed concurrently with its sibling", async () => {
		const ledger: Ledger = [];
		const h = worker();
		const messages = await drive({
			steps: [{ calls: [{ name: "bash" }, { name: "claw_finish", args: FINISH }] }, { text: "done" }],
			extraTools: [slowWork(ledger)],
			finish: unguardedFinish(h.store, h.run.id, ledger),
			// No preflight at all: this case isolates Pi's runtime, so only the runtime can make it pass or fail.
			emitToolCall: async () => undefined,
			branch: h.branch,
		});
		// Pi's real parallel batch: the report is recorded while the sibling tool is still running.
		expect(ledger).toEqual(["bash:start", "finish:record", "bash:end"]);
		expect(finishes(h.store, h.run.id)).toHaveLength(1);
		expect(toolText(messages, "claw_finish")).toContain("control recorded the finish");
	});

	it("control: executionMode sequential alone serializes the batch (the runtime guarantee, measured)", async () => {
		const ledger: Ledger = [];
		const h = worker();
		await drive({
			steps: [{ calls: [{ name: "bash" }, { name: "claw_finish", args: FINISH }] }, { text: "done" }],
			extraTools: [slowWork(ledger)],
			finish: unguardedFinish(h.store, h.run.id, ledger, "sequential"),
			emitToolCall: async () => undefined,
			branch: h.branch,
		});
		expect(ledger).toEqual(["bash:start", "bash:end", "finish:record"]);
	});

	it("the registered claw_finish declares executionMode sequential", () => {
		const h = worker();
		expect(h.tools.get("claw_finish").executionMode).toBe("sequential");
	});

	it("a batched finish records NOTHING and tells the model to call it alone; the sibling still runs", async () => {
		const ledger: Ledger = [];
		const h = worker();
		const messages = await drive({
			steps: [
				{ calls: [{ name: "bash" }, { name: "claw_finish", args: FINISH }] },
				{ calls: [{ name: "claw_finish", args: FINISH }] },
				{ text: "done" },
			],
			extraTools: [slowWork(ledger)],
			finish: h.tools.get("claw_finish"),
			emitToolCall: h.emitToolCall,
			branch: h.branch,
		});
		// The sibling ran; the ending call was refused, so the report cannot be from a batch.
		expect(ledger).toEqual(["bash:start", "bash:end"]);
		const refused = messages.find((m) => m.role === "toolResult" && m.toolName === "claw_finish");
		expect(refused.isError).toBe(true);
		expect(String(refused.content[0]?.text)).toMatch(/claw_finish was not run/);
		expect(String(refused.content[0]?.text)).toMatch(/ALONE/);
		// The very next turn called it by itself, and that one was recorded exactly once.
		expect(finishes(h.store, h.run.id)).toHaveLength(1);
		expect(finishes(h.store, h.run.id)[0]).toMatchObject({ outcome: "completed", evidence: ["npm test"] });
	});

	it("a finish called on the model's behalf by another tool (nested executeTool) is refused too", async () => {
		const h = worker();
		const refusal = await h.emitToolCall({ toolName: "claw_finish", toolCallId: "t0-0/1", parentToolCallId: "t0-0", input: FINISH });
		expect(refusal.block).toBe(true);
		expect(refusal.reason).toMatch(/never from inside another tool/);
		expect(finishes(h.store, h.run.id)).toHaveLength(0);
	});

	it("a finish that cannot be proved alone in its turn is refused rather than recorded", async () => {
		const h = worker();
		h.branch.length = 0;
		const refusal = await h.emitToolCall({ toolName: "claw_finish", toolCallId: "t0-0", input: FINISH });
		expect(refusal.block).toBe(true);
		expect(refusal.reason).toMatch(/could not confirm/);
		expect(finishes(h.store, h.run.id)).toHaveLength(0);
	});

	it("an unanswered batch leaves the run without a report, not with a fabricated one", async () => {
		const ledger: Ledger = [];
		const h = worker();
		await drive({
			steps: [{ calls: [{ name: "bash" }, { name: "claw_finish", args: FINISH }] }, { text: "I will report later." }],
			extraTools: [slowWork(ledger)],
			finish: h.tools.get("claw_finish"),
			emitToolCall: h.emitToolCall,
			branch: h.branch,
		});
		expect(finishes(h.store, h.run.id)).toHaveLength(0);
	});
});

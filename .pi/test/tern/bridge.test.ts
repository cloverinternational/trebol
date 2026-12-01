import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiTernBridge, TranscriptProjector, type PiEventLike, type PiSessionLike } from "../../lib/tern/bridge.ts";
import { ESC, ST, parseTspMessages, type TspMessage, type TspNode } from "../../lib/tern/tsp.ts";

// The step's own native `tool` head inside its summary (tern.work) or live (tern.work-live) group.
const detail = (p: TranscriptProjector, toolCallId: string): TspNode => {
	const group = p.nodes().filter((n) => n.p?.role === "tern.work" || n.p?.role === "tern.work-live").find((g) => stepsIn(g).some((n) => n.id === `t-${toolCallId}`));
	if (!group) throw new Error(`no work group holds t-${toolCallId}`);
	return stepsIn(group).find((n) => n.id === `t-${toolCallId}`)!;
};
const stepsIn = (group: TspNode) => ((group.c ?? []).find((n) => n.p?.role === "tern.work-body")?.c ?? []).filter((n) => n.k === "tool");
const rowsOf = (p: TranscriptProjector) => p.nodes().flatMap((n) => stepsIn(n).filter((c) => String(c.id).startsWith("t-")));

function fakeSession() {
	const listeners = new Set<(e: PiEventLike) => void>();
	const calls: string[] = [];
	const pendingPrompts: Array<() => void> = [];
	const session: PiSessionLike & { emit(e: PiEventLike): void; disposed: boolean } = {
		disposed: false,
		subscribe(l) {
			listeners.add(l);
			return () => listeners.delete(l);
		},
		prompt(text) {
			calls.push(`prompt:${text}`);
			return new Promise<void>((r) => {
				pendingPrompts.push(r);
			});
		},
		async abort() {
			calls.push("abort");
		},
		dispose() {
			this.disposed = true;
			calls.push("dispose");
		},
		emit(e) {
			for (const l of listeners) l(e);
		},
	};
	return { session, calls, finish: () => { for (const resolve of pendingPrompts.splice(0)) resolve(); }, listenerCount: () => listeners.size };
}

function capture() {
	const writes: string[] = [];
	return { writes, write: (d: string) => writes.push(d) };
}

// Credits are high so content assertions see the latest frame without acks.
const CREDITS = 1000;

function action(body: Record<string, unknown>): TspMessage {
	return { verb: "e", body: { ev: "action", sf: "pi", ...body } };
}

function lastFrame(writes: string[]): unknown {
	const frames = writes.filter((w) => w.startsWith(`${ESC}_tsp;f;`));
	const last = frames.at(-1);
	if (!last) throw new Error("no frame written");
	return parseTspMessages(last)[0]?.body;
}

describe("TranscriptProjector", () => {
	it("streams assistant text deltas into one stable node", () => {
		const p = new TranscriptProjector();
		p.apply({ type: "message_start", message: { role: "assistant", content: [] } });
		p.apply({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "Hel" } });
		p.apply({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "lo" } });
		p.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Hello" }] } });
		expect(p.items).toHaveLength(1);
		expect(p.items[0]).toMatchObject({ role: "assistant", text: "Hello" });
		expect(p.nodes()[0]).toEqual({ id: `msg-${p.items[0].id}`, k: "col", p: { role: "omp.assistant" }, c: [{ id: `msg-${p.items[0].id}.body`, k: "md", p: { text: "Hello", stream: false } }] });
	});

	it("streams reasoning into a folded native thought, live while it streams and timed once the answer starts", () => {
		const p = new TranscriptProjector();
		p.apply({ type: "message_start", message: { role: "assistant", content: [] } });
		p.apply({ type: "message_update", message: {}, assistantMessageEvent: { type: "thinking_start" } });
		expect(p.apply({ type: "message_update", message: {}, assistantMessageEvent: { type: "thinking_delta", delta: "Check the cache" } })).toBe(true);
		// A reply that is only reasoning so far still shows: the thought alone, live, with omp's Spindle head.
		const [live] = p.nodes();
		expect(live).toMatchObject({ k: "col", p: { role: "omp.assistant" } });
		const thought = live.c![0]!;
		expect(live.c).toHaveLength(1);
		expect(thought).toMatchObject({ k: "section", p: { role: "omp.thinking.live", chatPart: "thought", live: true, collapsible: true, collapsed: true } });
		expect(thought.c![0]!.c![0]).toMatchObject({ k: "spinner", p: { style: "starburst" } });
		expect(thought.c![1]).toMatchObject({ k: "md", p: { text: "Check the cache", stream: true } });
		// The first answer token ends the thought; the final message is authoritative for both parts.
		p.apply({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "Done" } });
		p.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "Check the cache" }, { type: "text", text: "Done" }] } });
		const [settled] = p.nodes();
		expect(settled.c!.map((n) => n.k)).toEqual(["section", "md"]);
		expect(settled.c![0]!.p).toMatchObject({ role: "omp.thinking", chatPart: "thought", collapsed: true });
		expect(settled.c![0]!.p).not.toHaveProperty("live");
		expect(settled.c![0]!.c![0]!.p?.spans).toEqual([{ t: "Thought for 1s", s: "muted" }]);
	});

	it("skips redacted reasoning and points a reply's shell Run at the session folder", () => {
		const p = new TranscriptProjector();
		p.apply({ type: "message_start", message: { role: "assistant", content: [] } });
		p.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "", redacted: true, thinkingSignature: "x" }, { type: "text", text: "```sh\nls\n```" }] } });
		const [reply] = p.nodes(false, { cwd: "/work/repo" });
		expect(reply.c!.map((n) => n.k)).toEqual(["md"]);
		expect(reply.c![0]!.p).toMatchObject({ cwd: "/work/repo" });
	});

	it("tracks tool execution start and end by toolCallId", () => {
		const p = new TranscriptProjector();
		p.apply({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: {} });
		expect(p.items[0]).toMatchObject({ id: "t-c1", status: "running" });
		expect(p.apply({ type: "tool_execution_update", toolCallId: "c1", partialResult: { content: [{ type: "text", text: "partial" }] } })).toBe(true);
		expect(p.items[0]).toMatchObject({ output: "partial" });
		expect(p.apply({ type: "tool_execution_update", toolCallId: "missing", partialResult: "ignored" })).toBe(false);
		p.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: {}, isError: true });
		expect(p.items[0]).toMatchObject({ status: "error", text: "tool read error" });
	});

	it("does not duplicate toolResult messages as system transcript rows", () => {
		const p = new TranscriptProjector();
		expect(p.apply({ type: "message_start", message: { role: "toolResult", content: [{ type: "text", text: "done" }] } })).toBe(false);
		expect(p.apply({ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "done" }] } })).toBe(false);
		expect(p.items).toHaveLength(0);
	});

	it("does not duplicate a user prompt echoed by Pi after a local submit", () => {
		const p = new TranscriptProjector();
		p.add("user", "hi");
		p.apply({ type: "message_start", message: { role: "user", content: "hi" } });
		expect(p.items.filter((i) => i.role === "user")).toHaveLength(1);
	});

	it("ignores unrelated events", () => {
		expect(new TranscriptProjector().apply({ type: "compaction_start", reason: "manual" })).toBe(false);
	});

	// Auto-graph sends its validated plan twice: ASCII text in `content` (Pi's non-Tern renderer) and a native
	// chart under `details.tsp`. Tern must draw the chart, not the ASCII block and not the one-line notice that
	// every other visible custom message becomes.
	it("draws a validated custom-message chart instead of its text", () => {
		const p = new TranscriptProjector();
		const message = {
			role: "custom",
			customType: "pi-swarm-auto-graph",
			display: true,
			content: "Pass rate (2 rows)\nalpha ███ 91\nbeta  ██ 78",
			details: { plan: { kind: "bars" }, tsp: { id: "auto-graph-0", k: "chart", p: { kind: "bars", size: "sm", summary: "Pass rate", series: [{ value: 91, label: "alpha", title: "alpha: 91" }, { value: 78, label: "beta" }] } } },
		};
		expect(p.apply({ type: "message_start", message })).toBe(true);
		p.apply({ type: "message_end", message });
		expect(p.nodes()).toEqual([
			{ id: `chart-${p.items[0]!.id}`, k: "chart", p: { kind: "bars", size: "sm", summary: "Pass rate", series: [{ value: 91, label: "alpha", title: "alpha: 91" }, { value: 78, label: "beta" }] } },
		]);
	});

	it("restores the chart from a persisted custom_message entry", () => {
		const p = new TranscriptProjector();
		p.replaceFromSessionBranch([
			{ id: "e1", type: "message", message: { role: "user", content: "chart it" } },
			{ id: "e2", type: "custom_message", customType: "pi-swarm-auto-graph", display: true, content: "Pass rate", details: { tsp: { k: "chart", p: { kind: "bars", series: [{ value: 1, label: "a" }] } } } },
		]);
		expect(p.nodes().filter((n) => n.k === "chart")).toEqual([{ id: "chart-e2", k: "chart", p: { kind: "bars", series: [{ value: 1, label: "a" }] } }]);
	});

	// `details` is arbitrary extension data, not a trusted node tree: only the documented bars/spark shape passes.
	it("refuses a custom message's unvalidated node payload", () => {
		const p = new TranscriptProjector();
		const payload = (tsp: unknown) => ({ role: "custom", customType: "pi-swarm-auto-graph", display: true, content: "not a chart", details: { tsp } });
		const cases = [
			{ id: "x", k: "tool", p: { role: "tern.work" } },
			{ id: "x", k: "chart", p: { kind: "heatmap", cells: [[1]] } },
			{ id: "x", k: "chart", p: { kind: "bars", series: [{ value: -1, label: "a" }] } },
			{ id: "x", k: "chart", p: { kind: "bars", series: [{ value: 1, label: "a", title: { nested: true } }] } },
			{ id: "x", k: "chart", p: { kind: "bars", series: [] } },
		];
		for (const tsp of cases) {
			const q = new TranscriptProjector();
			q.apply({ type: "message_start", message: payload(tsp) });
			q.apply({ type: "message_end", message: payload(tsp) });
			expect(q.nodes().some((n) => n.k === "chart" || n.k === "tool"), JSON.stringify(tsp)).toBe(false);
			expect(q.nodes()[0], JSON.stringify(tsp)).toEqual({ id: `msg-${q.items[0]!.id}`, k: "text", p: { role: "tern.notice", tone: "muted", wrap: "none", truncate: "end", text: "not a chart" } });
		}
	});

	it("keeps a plain notice for a visible custom message with no chart payload", () => {
		const p = new TranscriptProjector();
		const message = { role: "custom", customType: "pi-swarm-goal", display: true, content: "Goal: ship the fixture" };
		p.apply({ type: "message_start", message });
		p.apply({ type: "message_end", message });
		expect(p.nodes()).toEqual([{ id: `msg-${p.items[0]!.id}`, k: "text", p: { role: "tern.notice", tone: "muted", wrap: "none", truncate: "end", text: "Goal: ship the fixture" } }]);
	});
});

describe("PiTernBridge", () => {
	it("attaches clipboard files before an image or text, in Pi's priority order", async () => {
		const fake = fakeSession();
		const out = capture();
		const dir = mkdtempSync(join(tmpdir(), "pi-tern-clip-"));
		const file = join(dir, "a file.txt");
		writeFileSync(file, "x");
		const bridge = new PiTernBridge(fake.session, {
			write: out.write, surfaceId: "pi", credits: CREDITS,
			clipboard: {
				filePaths: async () => [file],
				image: async () => new Uint8Array([1]),
				text: async () => "unused",
			},
		});
		bridge.start();
		await bridge.pasteClipboard();
		expect(bridge.draft).toBe("");
		expect(bridge.attachments.map((a) => [a.kind, a.path])).toEqual([["file", file]]);
		bridge.close();
	});

	it("attaches the copied image (saved to a file) when no file paths are copied", async () => {
		const fake = fakeSession();
		const dir = mkdtempSync(join(tmpdir(), "pi-tern-clip-"));
		const saved = join(dir, "pi-clipboard-test.png");
		const bridge = new PiTernBridge(fake.session, {
			write: capture().write, surfaceId: "pi",
			clipboard: {
				filePaths: async () => null,
				image: async () => new Uint8Array([1]),
				text: async () => "fallback",
				saveImage: (bytes) => { writeFileSync(saved, bytes); return saved; },
			},
		});
		bridge.start();
		await bridge.pasteClipboard();
		expect(bridge.draft).toBe("");
		expect(bridge.attachments.map((a) => a.path)).toEqual([saved]);
		bridge.close();
	});

	it("falls back to clipboard text when there are no files or image", async () => {
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, {
			write: capture().write, surfaceId: "pi",
			clipboard: { filePaths: async () => null, image: async () => null, text: async () => "first\nsecond" },
		});
		bridge.start();
		await bridge.pasteClipboard();
		expect(bridge.draft).toBe("first second");
		bridge.close();
	});

	it("opens one inline surface and renders the projected transcript", () => {
		const out = capture();
		const { session } = fakeSession();
		const bridge = new PiTernBridge(session, { write: out.write, surfaceId: "pi", credits: CREDITS });
		bridge.start("pi");
		expect(out.writes[0]).toContain('"mode":"inline"');
		expect(out.writes.some((w) => w.startsWith(`${ESC}_tsp;f;`))).toBe(true);
	});

	it("sends Ctrl+B to the shared detach, which the running-work writers publish", () => {
		const out = capture();
		const { session } = fakeSession();
		const bridge = new PiTernBridge(session, { write: out.write, surfaceId: "pi", credits: CREDITS });
		bridge.start("pi");
		const globals = globalThis as any;
		const wait = Symbol.for("pi-swarm-wait-for-agent-background");
		let detached = 0;
		globals[wait] = () => { detached++; return true; };
		try {
			expect(bridge.backgroundForegroundWork()).toBe(true);
			expect(detached).toBe(1);
		} finally {
			delete globals[wait];
		}
		// With no writer registered the chord is inert instead of throwing.
		expect(bridge.backgroundForegroundWork()).toBe(false);
		expect(detached).toBe(1);
		bridge.close();
	});

	it("plain Enter steers while busy; Alt+Enter remains a follow-up", async () => {
		const out = capture();
		const fake = fakeSession();
		const modes: Array<string | undefined> = [];
		const prompt = fake.session.prompt;
		fake.session.prompt = (text, options) => {
			modes.push(options?.streamingBehavior);
			return prompt(text, options);
		};
		const bridge = new PiTernBridge(fake.session, { write: out.write, surfaceId: "pi", credits: CREDITS });
		bridge.start();
		const first = bridge.submit("  what is 2+2?  ");
		expect(fake.calls).toEqual(["prompt:what is 2+2?"]);
		fake.session.emit({ type: "agent_start" });
		expect(bridge.busy).toBe(true);
		const followUp = bridge.submit("second");
		expect(fake.calls).toEqual(["prompt:what is 2+2?", "prompt:second"]);
		const frame = JSON.stringify(lastFrame(out.writes));
		expect(frame).not.toContain("Follow-up queued");
		expect(frame).toContain('"role":"omp.queue.item"');
		expect(frame).toContain('"text":"second"');
		expect(frame).toContain('"title":"Steering"');
		const deferred = bridge.submitFollowUp("after yield");
		expect(modes).toEqual([undefined, "steer", "followUp"]);
		fake.finish();
		await Promise.all([first, followUp, deferred]);
		bridge.close();
	});

	it("keeps input queued between attempt end and native settlement", async () => {
		const fake = fakeSession();
		let streaming = true;
		Object.defineProperty(fake.session, "isStreaming", { get: () => streaming });
		const modes: Array<string | undefined> = [];
		fake.session.prompt = async (_text, options) => { modes.push(options?.streamingBehavior); };
		const bridge = new PiTernBridge(fake.session, { write: capture().write, credits: CREDITS });
		bridge.start();
		fake.session.emit({ type: "agent_start" });
		fake.session.emit({ type: "agent_end" });
		expect(bridge.busy).toBe(true);
		await bridge.submit("during settlement");
		await bridge.submitFollowUp("after settlement");
		expect(modes).toEqual(["steer", "followUp"]);
		streaming = false;
		fake.session.emit({ type: "agent_settled" });
		expect(bridge.busy).toBe(false);
		bridge.close();
	});

	it("removes rejected steering from the optimistic queue", async () => {
		const fake = fakeSession();
		const out = capture();
		fake.session.prompt = async () => { throw new Error("submission refused"); };
		const bridge = new PiTernBridge(fake.session, { write: out.write, credits: CREDITS });
		bridge.start();
		fake.session.emit({ type: "agent_start" });
		await bridge.submit("not accepted");
		expect(JSON.stringify(lastFrame(out.writes))).toContain("submission refused");
		bridge.restoreQueuedMessages();
		expect(bridge.draft).toBe("");
		bridge.close();
	});

	it("draws Pi's queue from queue_update, drops it when empty, and Edit restores it", () => {
		const out = capture();
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: out.write, surfaceId: "pi", credits: CREDITS });
		bridge.start();
		fake.session.emit({ type: "agent_start" });
		fake.session.emit({ type: "queue_update", steering: ["steer now"], followUp: ["later"] } as PiEventLike);
		let frame = JSON.stringify(lastFrame(out.writes));
		expect(frame).toContain('"text":"steer now"');
		expect(frame).toContain('"title":"Steering"');
		expect(frame).toContain('"title":"After yield"');
		expect(frame).toContain('"role":"omp.queue.count"');
		void bridge.handle(action({ act: "queue.edit" }));
		expect(bridge.draft).toBe("steer now\n\nlater");
		frame = JSON.stringify(lastFrame(out.writes));
		expect(frame).not.toContain("omp.queue.item");
		fake.session.emit({ type: "queue_update", steering: [], followUp: [] } as PiEventLike);
		expect(JSON.stringify(lastFrame(out.writes))).not.toContain("omp.queue");
		bridge.close();
	});

	it("ignores blank submissions", async () => {
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: capture().write, surfaceId: "pi" });
		bridge.start();
		await bridge.submit("   ");
		expect(fake.calls).toEqual([]);
	});

	it("routes a submit action from Tern through values.text", () => {
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: capture().write, surfaceId: "pi" });
		bridge.start();
		void bridge.handle(action({ act: "submit", values: { text: "ping" } }));
		expect(fake.calls).toEqual(["prompt:ping"]);
	});

	it("cancels a running turn through abort and reports it", async () => {
		const out = capture();
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: out.write, surfaceId: "pi", credits: CREDITS });
		bridge.start();
		void bridge.submit("long");
		fake.session.emit({ type: "agent_start" });
		await bridge.cancel();
		expect(fake.calls).toContain("abort");
		expect(bridge.busy).toBe(false);
		expect(JSON.stringify(lastFrame(out.writes))).toContain("cancelled");
	});

	it("cancel is a no-op when idle", async () => {
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: capture().write, surfaceId: "pi" });
		bridge.start();
		await bridge.cancel();
		expect(fake.calls).toEqual([]);
	});

	it("close unsubscribes, closes the surface, disposes the session, and ignores later events", () => {
		const out = capture();
		const fake = fakeSession();
		let closed = 0;
		const bridge = new PiTernBridge(fake.session, { write: out.write, surfaceId: "pi", onClose: () => closed++ });
		bridge.start();
		expect(fake.listenerCount()).toBe(1);
		bridge.handle(action({ act: "close" }));
		expect(bridge.closed).toBe(true);
		expect(fake.listenerCount()).toBe(0);
		expect(fake.session.disposed).toBe(true);
		expect(closed).toBe(1);
		expect(out.writes.at(-1)?.startsWith(`${ESC}_tsp;x;`)).toBe(true);
		const before = out.writes.length;
		fake.session.emit({ type: "message_start", message: { role: "assistant", content: "late" } });
		expect(out.writes.length).toBe(before);
		bridge.close();
		expect(closed).toBe(1);
	});

	it("ignores submit and cancel after close", async () => {
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: capture().write, surfaceId: "pi" });
		bridge.start();
		bridge.close();
		await bridge.submit("nope");
		await bridge.cancel();
		expect(fake.calls).toEqual(["dispose"]);
	});

	it("surfaces prompt rejection as a system item and clears busy", async () => {
		const out = capture();
		const session: PiSessionLike = {
			subscribe: () => () => {},
			prompt: () => Promise.reject(new Error("no model configured")),
			abort: async () => {},
			dispose: () => {},
		};
		const bridge = new PiTernBridge(session, { write: out.write, surfaceId: "pi", credits: CREDITS });
		bridge.start();
		await bridge.submit("hi");
		expect(bridge.busy).toBe(false);
		expect(JSON.stringify(lastFrame(out.writes))).toContain("no model configured");
	});

	it("does not auto-approve: unbound UI prompts never reach the bridge as grants", () => {
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: capture().write, surfaceId: "pi" });
		bridge.start();
		bridge.handle({ verb: "e", body: { ev: "action", sf: "pi", act: "approve" } } as TspMessage);
		expect(fake.calls).toEqual([]);
	});

	it("ignores acks for other surfaces and non-action events", () => {
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: capture().write, surfaceId: "pi" });
		bridge.start();
		expect(bridge.handle({ verb: "e", body: { ev: "focus", id: "x" } })).toBeUndefined();
		expect(fake.calls).toEqual([]);
	});
});

describe("bridge rendering and draft ownership", () => {
	it("renders bash with the command as its head target, its output as the only body and a timer", () => {
		const out = capture();
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: out.write, surfaceId: "pi", credits: CREDITS });
		bridge.start();
		fake.session.emit({ type: "tool_execution_start", toolCallId: "c9", toolName: "bash", args: { command: "ls -la" } });
		fake.session.emit({ type: "tool_execution_update", toolCallId: "c9", partialResult: { content: [{ type: "text", text: "total 0" }] } });
		fake.session.emit({ type: "tool_execution_end", toolCallId: "c9", toolName: "bash", result: "ok", isError: false });
		const all = out.writes.join("");
		expect(all).toContain('"k":"tool"');
		// The head carries the command as a `command` target (syntax classed, copyable); there is no run box or foot.
		expect(all).toContain('"targetKind":"command"');
		expect(all).toContain('"command":"ls -la"');
		expect(all).not.toContain('"role":"omp.run"');
		expect(all).toContain('"frame":"inline"');
		expect(all).toContain('"role":"omp.tool.bash"');
		expect(all).toContain('"role":"omp.tool.bash.output"');
		expect(all).toContain('"status":"done"');
	});

	it("uses the description as the row label and puts the command in the opened body", () => {
		const p = new TranscriptProjector();
		p.apply({ type: "tool_execution_start", toolCallId: "named", toolName: "bash", args: { name: "Tests", description: "Run focused checks", command: "npm test" } });
		p.apply({ type: "tool_execution_end", toolCallId: "named", toolName: "bash", result: { content: [{ type: "text", text: "ok" }], details: { exit_code: 0 } }, isError: false });
		// The row is the model's intent; the command is what opening it reveals.
		const named = detail(p, "named");
		expect(named.p).toMatchObject({ title: "", target: "Run focused checks", targetKind: "text" });
		expect(named.p?.intent).toBeUndefined();
		expect(named.c?.[0]).toMatchObject({ k: "code", p: { role: "omp.tool.bash.command", text: "npm test" } });
	});

	it("renders live bash output before completion and replaces it with human-readable final output", () => {
		const out = capture();
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: out.write, surfaceId: "pi", credits: CREDITS });
		bridge.start();
		fake.session.emit({ type: "tool_execution_start", toolCallId: "live", toolName: "bash", args: { command: "printf first; sleep 1; printf second" } });
		fake.session.emit({ type: "tool_execution_update", toolCallId: "live", partialResult: { content: [{ type: "text", text: "first" }] } });
		const during = out.writes.join("");
		expect(during).toContain("1 running");
		// The running step keeps a clamped tail of its live output, with no interaction at all.
		expect(during).toContain('"collapsed":false');
		expect(during).toContain('"k":"ansi"');
		expect(during).toContain("printf first");
		fake.session.emit({ type: "tool_execution_update", toolCallId: "live", partialResult: { content: [{ type: "text", text: "firstsecond" }] } });
		fake.session.emit({ type: "tool_execution_end", toolCallId: "live", toolName: "bash", result: { content: [{ type: "text", text: '<result exit_code="0"><stdout><![CDATA[firstsecond]]></stdout><stderr><![CDATA[]]></stderr></result>' }], details: { duration_ms: 1000 } }, isError: false });
		expect(bridge.items[0]).toMatchObject({ output: "firstsecond", status: "ok", took: 1000 });
		expect(bridge.items[0]?.output).not.toContain("<result");
	});

	it("shows failure and cancellation with OMP run states and preserves output", () => {
		const p = new TranscriptProjector();
		p.apply({ type: "tool_execution_start", toolCallId: "failed", toolName: "bash", args: { command: "exit 7", description: "Check status" } });
		p.apply({ type: "tool_execution_update", toolCallId: "failed", partialResult: { content: [{ type: "text", text: "before failure" }] } });
		p.apply({ type: "tool_execution_end", toolCallId: "failed", toolName: "bash", result: { content: [{ type: "text", text: "Error executing bash: Command exited with code 7" }], details: { exit_code: 7, duration_ms: 50 } }, isError: true });
		const failed = detail(p, "failed");
		expect(failed.p).toMatchObject({ status: "error", exit: 7, title: "", target: "Check status", targetKind: "text" });
		expect(failed.c?.[0]).toMatchObject({ k: "code", p: { text: "exit 7" } });
		expect(failed.c?.[1]).toMatchObject({ k: "ansi", p: { text: "before failure", follow: true } });
		p.apply({ type: "tool_execution_start", toolCallId: "cancelled", toolName: "bash", args: { command: "sleep 10" } });
		p.apply({ type: "agent_end" });
		// The status and its slashed glyph already say cancelled; a note repeating it is noise.
		expect(detail(p, "cancelled").p).toMatchObject({ status: "cancelled" });
		expect(detail(p, "cancelled").p?.note).toBeUndefined();
		expect(p.apply({ type: "tool_execution_update", toolCallId: "cancelled", partialResult: "late" })).toBe(false);
		expect(p.apply({ type: "tool_execution_end", toolCallId: "cancelled", result: "late", isError: true })).toBe(false);
		expect(detail(p, "cancelled").p).toMatchObject({ status: "cancelled" });
		expect(p.apply({ type: "tool_execution_start", toolCallId: "cancelled", toolName: "bash", args: {} })).toBe(false);
		expect(rowsOf(p)).toHaveLength(2);
	});

	it("recognizes thrown Bash failures without details and distinguishes timeout", () => {
		const p = new TranscriptProjector();
		p.apply({ type: "tool_execution_start", toolCallId: "err", toolName: "bash", args: { command: "exit 9" } });
		p.apply({ type: "tool_execution_end", toolCallId: "err", toolName: "bash", result: { content: [{ type: "text", text: "Error executing bash: Command exited with code 9: exit status 9" }] }, isError: true });
		expect(detail(p, "err").p).toMatchObject({ status: "error", exit: 9 });
		p.apply({ type: "tool_execution_start", toolCallId: "timeout", toolName: "bash", args: { command: "wait" } });
		p.apply({ type: "tool_execution_end", toolCallId: "timeout", toolName: "bash", result: { content: [{ type: "text", text: "Error executing bash: command timed out after 60s (exit_code=-1)" }] }, isError: true });
		expect(detail(p, "timeout").p).toMatchObject({ status: "error", note: "timed out" });
	});

	it("retains streamed ANSI colors when the final model envelope strips them", () => {
		const p = new TranscriptProjector();
		p.apply({ type: "tool_execution_start", toolCallId: "color", toolName: "bash", args: { command: "printf red" } });
		p.apply({ type: "tool_execution_update", toolCallId: "color", partialResult: { content: [{ type: "text", text: "\x1b[31mred\x1b[0m" }] } });
		p.apply({ type: "tool_execution_end", toolCallId: "color", result: { content: [{ type: "text", text: '<result exit_code="0"><stdout><![CDATA[red]]></stdout><stderr><![CDATA[]]></stderr></result>' }] }, isError: false });
		expect(detail(p, "color").c?.[0]?.p?.text).toBe("\x1b[31mred\x1b[0m");
	});

	it("keeps the observed interleaving instead of replacing it with channel-grouped XML", () => {
		const p = new TranscriptProjector();
		p.apply({ type: "tool_execution_start", toolCallId: "interleaved", toolName: "bash", args: { command: "print" } });
		p.apply({ type: "tool_execution_update", toolCallId: "interleaved", partialResult: { content: [{ type: "text", text: "out-1 err-2 out-3" }] } });
		p.apply({ type: "tool_execution_end", toolCallId: "interleaved", result: { content: [{ type: "text", text: '<result exit_code="0"><stdout><![CDATA[out-1 out-3]]></stdout><stderr><![CDATA[err-2]]></stderr></result>' }] }, isError: false });
		expect(detail(p, "interleaved").c?.[0]?.p?.text).toBe("out-1 err-2 out-3");
	});

	it("keeps the draft in the bridge and clears it on submit", async () => {
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: capture().write, surfaceId: "pi", credits: CREDITS });
		bridge.start();
		bridge.appendDraft("hi");
		bridge.backspaceDraft();
		bridge.appendDraft("ey");
		expect(bridge.draft).toBe("hey");
		void bridge.submitDraft();
		expect(fake.calls).toEqual(["prompt:hey"]);
		expect(bridge.draft).toBe("");
	});

	it("Ctrl+C draft clearing leaves an active turn alone", async () => {
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: capture().write, surfaceId: "pi", credits: CREDITS });
		bridge.start();
		const submitted = bridge.submit("running");
		bridge.appendDraft("clear me");
		bridge.clearDraft();
		expect(bridge.draft).toBe("");
		expect(bridge.busy).toBe(true);
		expect(fake.calls).not.toContain("abort");
		fake.finish();
		await submitted;
	});

	it("escape clears a non-empty draft first, then closes with the configured none action", () => {
		const fake = fakeSession();
		fake.session.settingsManager = { getDoubleEscapeAction: () => "none" };
		const bridge = new PiTernBridge(fake.session, { write: capture().write, surfaceId: "pi", credits: CREDITS });
		bridge.start();
		bridge.appendDraft("stray");
		expect(bridge.escape()).toBe(false);
		expect(bridge.draft).toBe("");
		expect(bridge.closed).toBe(false);
		expect(bridge.escape()).toBe(true);
		expect(bridge.closed).toBe(true);
	});

	it("escape while running cancels and does not close", async () => {
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: capture().write, surfaceId: "pi", credits: CREDITS });
		bridge.start();
		void bridge.submit("long");
		fake.session.emit({ type: "agent_start" });
		expect(bridge.escape()).toBe(false);
		await Promise.resolve();
		expect(fake.calls).toContain("abort");
		expect(bridge.closed).toBe(false);
	});

	it("never renders a grant action in the dock", () => {
		const out = capture();
		const bridge = new PiTernBridge(fakeSession().session, { write: out.write, surfaceId: "pi", credits: CREDITS });
		bridge.start();
		const frame = JSON.stringify(lastFrame(out.writes));
		expect(frame).not.toContain('"approve"');
	});
});

describe("bridge wire compatibility", () => {
	it("produces frames parseable by the TSP reader", () => {
		const out = capture();
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake.session, { write: out.write, surfaceId: "pi", credits: CREDITS });
		bridge.start();
		for (const w of out.writes) expect(w.startsWith(`${ESC}_tsp;`)).toBe(true);
		expect(out.writes.every((w) => w.endsWith(ST))).toBe(true);
	});
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiTernBridge, type PiEventLike, type PiSessionLike } from "../../lib/tern/bridge.ts";
import { ESC, parseTspMessages } from "../../lib/tern/tsp.ts";
import { PI_COMPOSER_CSS } from "../../lib/tern/composer-style.ts";
import { TERN_WORK_CSS } from "../../lib/tern/work-style.ts";
import { TERN_MARKDOWN_CSS } from "../../lib/tern/markdown-style.ts";
import { PI_ASK_CSS } from "../../lib/tern/ask-style.ts";
import { PI_ASK_STARTED_EVENT } from "../../../extensions/ask-user/src/remote-ask.ts";
import { removeRunningWork, setRunningWork } from "../../lib/ui/running-work-store.ts";

interface FakeOptions {
	sessionId?: unknown;
	entries?: unknown;
	branch?: unknown;
	usage?: unknown;
	model?: unknown;
	throwUsage?: boolean;
}

function fakeSession(opts: FakeOptions = {}) {
	const listeners = new Set<(e: PiEventLike) => void>();
	const state = {
		sessionId: opts.sessionId ?? "s1",
		entries: opts.entries ?? [],
		branch: opts.branch ?? [],
		usage: opts.usage,
		model: opts.model,
	};
	const session = {
		disposed: false,
		state,
		subscribe(l: (e: PiEventLike) => void) {
			listeners.add(l);
			return () => listeners.delete(l);
		},
		prompt: () => new Promise<void>(() => {}),
		abort: async () => {},
		dispose() {
			this.disposed = true;
		},
		get model() {
			return state.model;
		},
		sessionManager: {
			getSessionId: () => state.sessionId,
			getEntries: () => state.entries,
			// Only a session that reports a persisted branch gets one: Pi's task view prefers
			// getBranch over getEntries, so an unconditional empty branch would hide journal entries.
			...(opts.branch !== undefined ? { getBranch: () => state.branch } : {}),
		},
		getContextUsage: () => {
			if (opts.throwUsage) throw new Error("stale ctx");
			return state.usage;
		},
		emit(e: PiEventLike) {
			for (const l of listeners) l(e);
		},
		listenerCount: () => listeners.size,
	};
	return session as typeof session & PiSessionLike;
}

type Writes = string[];
interface TreeNode {
	id: string;
	k: string;
	p?: Record<string, unknown>;
	c?: TreeNode[];
}

// Replays the frame ops into a node tree, as Tern does. Frames carry only changed nodes, so
// assertions read the accumulated state rather than the last raw frame.
function replay(writes: Writes): Map<string, TreeNode & { parent: string }> {
	const nodes = new Map<string, TreeNode & { parent: string }>();
	const add = (node: TreeNode, parent: string) => {
		nodes.set(node.id, { ...node, c: undefined, parent });
		for (const child of node.c ?? []) add(child, node.id);
	};
	const remove = (id: string) => {
		for (const [childId, n] of [...nodes]) if (n.parent === id) remove(childId);
		nodes.delete(id);
	};
	for (const w of writes) {
		if (!w.startsWith(`${ESC}_tsp;f;`)) continue;
		const body = parseTspMessages(w)[0]?.body as { ops: unknown[][] };
		for (const op of body.ops) {
			if (op[0] === "add") add(op[4] as TreeNode, String(op[2]));
			else if (op[0] === "del") remove(String(op[1]));
			else if (op[0] === "set") {
				const n = nodes.get(String(op[1]));
				if (n) n.p = { ...n.p, ...(op[2] as Record<string, unknown>) };
			} else if (op[0] === "text") {
				const n = nodes.get(String(op[1]));
				if (n) n.p = { ...n.p, text: `${String(n.p?.text ?? "")}${String(op[3])}` };
			}
		}
	}
	return nodes;
}

// Ordered ids of the dock's direct children, as currently applied.
function dockOrder(writes: Writes): string[] {
	return [...replay(writes).values()].filter((n) => n.parent === "dock").map((n) => n.id);
}

// Every text string currently applied under the given node id.
function textsUnder(writes: Writes, rootId: string): string[] {
	const nodes = replay(writes);
	const out: string[] = [];
	const visit = (id: string) => {
		for (const n of nodes.values()) {
			if (n.parent !== id) continue;
			if (typeof n.p?.text === "string" && n.p.text) out.push(n.p.text);
			visit(n.id);
		}
	};
	visit(rootId);
	return out;
}

const dockTexts = (writes: Writes) => textsUnder(writes, "dock");
const modelText = (writes: Writes) => {
	const spans = replay(writes).get("model-name")?.p?.spans as { t: string }[] | undefined;
	return spans?.map((s) => s.t).join("");
};

function make(session: ReturnType<typeof fakeSession>, extra: { workspace?: string; onClose?: () => void; events?: ReturnType<typeof askBus> } = {}) {
	const writes: Writes = [];
	const bridge = new PiTernBridge(session, { write: (d) => writes.push(d), surfaceId: "pi", credits: 1000, ...extra });
	bridge.start("pi");
	return { bridge, writes };
}

// The id the last `focus` op named: what Tern anchors its caret, IME and on-screen keyboard to.
function lastFocus(writes: Writes): string | undefined {
	let focus: string | undefined;
	for (const w of writes) {
		if (!w.startsWith(`${ESC}_tsp;f;`)) continue;
		const body = parseTspMessages(w)[0]?.body as { ops: unknown[][] };
		for (const op of body.ops) if (op[0] === "focus") focus = op[1] === null ? undefined : String(op[1]);
	}
	return focus;
}

function askBus() {
	const handlers = new Map<string, Array<(d: unknown) => void>>();
	return {
		emit(channel: string, data: unknown) {
			for (const h of handlers.get(channel) ?? []) h(data);
		},
		on(channel: string, handler: (d: unknown) => void) {
			handlers.set(channel, [...(handlers.get(channel) ?? []), handler]);
			return () => handlers.set(channel, (handlers.get(channel) ?? []).filter((h) => h !== handler));
		},
	};
}

describe("resumed session", () => {
	it("renders the persisted branch on the first frame instead of coming back empty", () => {
		const branch = [
			{
				id: "e1",
				type: "message",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				message: { role: "user", content: "RESTORED_QUESTION", timestamp: 0 },
			},
			{
				id: "e2",
				type: "message",
				parentId: "e1",
				timestamp: new Date(1).toISOString(),
				message: { role: "assistant", content: [{ type: "text", text: "RESTORED_ANSWER" }], timestamp: 1, stopReason: "stop" },
			},
		];
		const { writes } = make(fakeSession({ branch }));
		const text = textsUnder(writes, "main").join(" ");
		expect(text).toContain("RESTORED_QUESTION");
		expect(text).toContain("RESTORED_ANSWER");
	});

	it("starts a fresh session on an empty transcript", () => {
		const { writes } = make(fakeSession());
		expect(textsUnder(writes, "main").join(" ")).not.toMatch(/RESTORED_/);
	});
});

describe("dock header", () => {
	beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
	afterEach(() => vi.useRealTimers());

	it("shows only the model in the bar, with no status chip", () => {
		const { writes } = make(fakeSession({ model: { provider: "anthropic", id: "claude-x" } }));
		const texts = dockTexts(writes);
		expect(modelText(writes)).toBe("claude-x");
		expect(texts.join(" ")).not.toMatch(/↓ .*out| active|autogen|skill|auto:on|branch/i);
		expect(texts).not.toContain("Context —");
	});

	it("omits every optional value when Pi provides none (missing data)", () => {
		const { writes } = make(fakeSession());
		expect(dockTexts(writes)).toEqual([]);
	});

	it("omits context when usage is unknown (null after compaction) or malformed", () => {
		const cases = [
			{ tokens: null, contextWindow: 100, percent: null },
			{ percent: "80" },
			{ percent: Number.NaN },
			null,
		];
		for (const usage of cases) {
			const { writes } = make(fakeSession({ usage }));
			expect(dockTexts(writes).join(" ")).not.toContain("context");
		}
	});

	it("shows context percent when Pi reports a valid value", () => {
		const { writes } = make(fakeSession({ usage: { tokens: 420, contextWindow: 1000, percent: 42 } }));
		const ctx = replay(writes).get("ctx");
		expect(ctx?.k).toBe("meter");
		expect(ctx?.parent).toBe("composer-col");
		expect(ctx?.p?.role).toBe("omp.composer.context");
		expect(ctx?.p?.label).toBe("42%");
		expect(ctx?.p?.total).toBe("1K");
		expect(ctx?.p?.value).toBeCloseTo(0.42);
	});








	it("treats a throwing getContextUsage (stale ctx) as unknown instead of crashing", () => {
		const fake = fakeSession({ throwUsage: true });
		const { writes } = make(fake);
		expect(dockTexts(writes).join(" ")).not.toContain("context");
	});

	it("shows the current model after a model change without a model_select event", () => {
		const fake = fakeSession({ model: { provider: "openai", id: "a" } });
		const { writes } = make(fake);
		fake.state.model = { provider: "anthropic", id: "b" };
		fake.emit({ type: "agent_end" });
		expect(modelText(writes)).toBe("b");
	});

	it("stops the ticker and unsubscribes on close (teardown)", () => {
		const fake = fakeSession();
		const { bridge, writes } = make(fake);
		fake.emit({ type: "agent_start" });
		bridge.close();
		expect(fake.listenerCount()).toBe(0);
		expect(fake.disposed).toBe(true);
		const after = writes.length;
		vi.advanceTimersByTime(10_000);
		expect(writes.length).toBe(after);
	});

});

// Direct children of a node, in applied order.
function childrenOf(writes: Writes, parentId: string): string[] {
	return [...replay(writes).values()].filter((n) => n.parent === parentId).map((n) => n.id);
}

describe("Tern regions and dock structure", () => {
	it("keeps the task list out of the composer, leaving the transcript block as the only one", () => {
		const entry = { type: "custom", customType: "pi-swarm-task-state", data: {
			schemaVersion: 2, revision: 1, savedAt: "2026-01-01T00:00:00Z", nextId: 2, keys: {}, tasks: [{
				id: "1", subject: "Inspect renderer", status: "in_progress", active: true, priority: "medium", dependsOn: [], notes: [],
				createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", questions: [{ id: "q1", text: "Full width?" }],
			}],
		} };
		const { writes } = make(fakeSession({ entries: [entry] }));
		const nodes = replay(writes);
		// The composer column is the input box: no task card, header, focus line, question rows or hover popover.
		expect(childrenOf(writes, "dock")).toEqual(["composer-col"]);
		for (const id of ["task-top", "task-pop", "task-pop-head", "task-head", "task-focus", "task-next", "task-question-0"]) {
			expect(nodes.has(id), `${id} must not be in the composer`).toBe(false);
		}
		expect(textsUnder(writes, "composer-col").join(" ")).not.toContain("Tasks");
		// The rows stay where they belong: the transcript block above the composer.
		expect(nodes.get("tasks-block")?.parent).toBe("main");
		expect(textsUnder(writes, "tasks-block").join(" ")).toContain("Tasks · 1 active");
		// No stylesheet rule is left behind for a card the composer no longer draws.
		expect(PI_COMPOSER_CSS).not.toMatch(/\[data-role='pi\.tasks'\]/);
		expect(PI_COMPOSER_CSS).not.toContain("pi.tasks.pop");
	});

	it("keeps both task surfaces absent for a fresh Pi session with no task journal", () => {
		const { writes } = make(fakeSession({ entries: [] }));
		expect(childrenOf(writes, "dock")).toEqual(["composer-col"]);
		expect(replay(writes).has("task-top")).toBe(false);
		expect(replay(writes).has("tasks-block")).toBe(false);
	});

	const taskEntry = () => {
		const base = { priority: "medium", dependsOn: [] as string[], notes: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
		return { type: "custom", customType: "pi-swarm-task-state", data: {
			schemaVersion: 2, revision: 1, savedAt: "2026-01-01T00:00:00Z", nextId: 4, keys: {}, tasks: [
				{ ...base, id: "1", subject: "Inspect renderer", status: "in_progress", active: true,
					questions: [{ id: "q1", text: "Full width?" }, { id: "q2", text: "Hover works?" }],
					answers: [{ question: "q1", answer: "yes", evidence: "tool:Bash#1" }] },
				{ ...base, id: "2", subject: "Write tests", status: "pending", questions: [{ id: "q1", text: "Green?" }] },
				{ ...base, id: "3", subject: "Old work", status: "completed" },
			],
		} };
	};

	it("renders only live work in the transcript, with open questions as plain small lines", () => {
		const { writes } = make(fakeSession({ entries: [taskEntry()] }));
		const nodes = replay(writes);
		// The block belongs to the main region and is keyed, so a render updates it instead of re-adding it.
		expect(nodes.get("tasks-block")?.k).toBe("col");
		expect(nodes.get("tasks-block")?.parent).toBe("main");
		// One small head accounts for everything; only the active task earns a row.
		expect(nodes.get("tasks-block-head")?.p?.text).toBe("Tasks · 1 active · 1 pending · 1 done");
		expect(childrenOf(writes, "tasks-block")).toEqual(["tasks-block-head", "task-row-1"]);
		expect(nodes.get("task-row-2"), "a pending task is a count, not a row").toBeUndefined();
		expect(nodes.get("task-row-3"), "a done task is a count, not a row").toBeUndefined();
		// The live row keeps Tern's own drawing: verb + target + counter, no frame.
		expect(nodes.get("task-row-1")?.k).toBe("tool");
		expect(nodes.get("task-row-1")?.p).toMatchObject({
			role: "pi.tasks.line", title: "Task", status: "running",
			target: "Inspect renderer", targetKind: "text", meta: ["Q 1/2"], frame: "inline", collapsed: false,
		});
		// Only the open question is a line; the answered one is already in the counter, and evidence is
		// not re-stated in the transcript. A question is text, not a tool row with an icon and a chevron.
		expect(childrenOf(writes, "task-row-1")).toEqual(["task-row-1-q-q2"]);
		expect(nodes.get("task-row-1-q-q2")?.k).toBe("text");
		expect(nodes.get("task-row-1-q-q2")?.p).toMatchObject({
			role: "pi.tasks.line-q", tone: "warning", text: "  ? q2: Hover works?",
		});
		expect(nodes.get("task-row-1-q-q1"), "an answered question is not a line").toBeUndefined();
		expect(nodes.get("task-row-1-q-q1-e"), "evidence is not re-stated").toBeUndefined();
		// The type is one step down the scale from a work step, and the questions are smaller still.
		expect(PI_COMPOSER_CSS).toContain("[data-role='pi.tasks.block'] .sf-tool-target");
		expect(PI_COMPOSER_CSS).toMatch(/\[data-role='pi\.tasks\.block'\] \.sf-tool-target[^}]*font-size: calc\(var\(--sf-fs, 13px\) \* 11 \/ 13\)/);
		expect(PI_COMPOSER_CSS).toMatch(/\[data-role='pi\.tasks\.line-q'\] \{[^}]*font-size: calc\(var\(--sf-fs, 13px\) \* 10 \/ 13\)/);
		// The block is the only task list in the pane: the composer no longer carries a second copy.
		expect(nodes.get("task-pop-1")).toBeUndefined();
	});

	it("shows a finished task list as one count line, with no rows left behind", () => {
		const base = { priority: "medium", dependsOn: [] as string[], notes: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
		const entry = { type: "custom", customType: "pi-swarm-task-state", data: {
			schemaVersion: 2, revision: 1, savedAt: "2026-01-01T00:00:00Z", nextId: 3, keys: {}, tasks: [
				{ ...base, id: "1", subject: "First", status: "completed" },
				{ ...base, id: "2", subject: "Second", status: "completed" },
			],
		} };
		const { writes } = make(fakeSession({ entries: [entry] }));
		const nodes = replay(writes);
		expect(nodes.get("tasks-block-head")?.p?.text).toBe("Tasks · 2 done");
		expect(childrenOf(writes, "tasks-block")).toEqual(["tasks-block-head"]);
	});

	it("omits the transcript task block when the session has no tasks", () => {
		const { writes } = make(fakeSession());
		expect(replay(writes).get("tasks-block")).toBeUndefined();
	});

	it("marks a blocked row, with what it waits on in the note", () => {
		const base = { priority: "medium", notes: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
		const entry = { type: "custom", customType: "pi-swarm-task-state", data: {
			schemaVersion: 2, revision: 1, savedAt: "2026-01-01T00:00:00Z", nextId: 3, keys: {}, tasks: [
				{ ...base, id: "1", subject: "First job", status: "in_progress", active: true, dependsOn: [], questions: [{ id: "q1", text: "ok?" }] },
				{ ...base, id: "2", subject: "Second job", status: "pending", dependsOn: ["1"], questions: [{ id: "q1", text: "ok?" }] },
			],
		} };
		const { writes } = make(fakeSession({ entries: [entry] }));
		expect(replay(writes).get("task-row-2")?.p).toMatchObject({
			title: "Blocked", status: "pending", note: "waits on #1", badges: [{ text: "blocked", tone: "warning" }],
		});
	});

	// Tern rejects the whole rule (and reports {"ev":"error","sheet":"composer"}) for selectors it does not
	// support: no :has(), no ~ combinator, and no leading region element, since a program sheet is prefixed
	// with [data-scope] and "can't restyle .sf-main" (docs/reference/tern-site/styles/css.md).
	it("every work-card selector stays inside the subset Tern supports", () => {
		const selectors = TERN_WORK_CSS.replace(/\/\*[\s\S]*?\*\//g, "")
			.split("}")
			.map((block) => block.split("{")[0] ?? "")
			.join("\n")
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line && !line.startsWith("@"));
		expect(selectors.length).toBeGreaterThan(0);
		for (const selector of selectors) {
			expect(selector).not.toContain(":has(");
			expect(selector.replace(/~=/g, "")).not.toContain("~");
			expect(selector).not.toMatch(/^\.sf-(main|dock|layer)\b/);
			for (const argument of selector.matchAll(/:(?:not|is|where)\(([^)]*)\)/g)) {
				expect(argument[1]).not.toMatch(/[\s>+~]/);
			}
		}
	});

	it("keeps the live work card off the theme's orange running tint", () => {
		// Imported palettes resolve --live to orange; the turn's own card must read as neutral work instead.
		expect(TERN_WORK_CSS).toMatch(/\[data-role='tern\.work-live'\]\.sf-tool\.card\.st-running,[\s\S]*\[data-role='tern\.work-live'\]\.sf-tool\.card\.st-pending \{[^}]*--live: var\(--t2\)[^}]*--sf-tint-pending: transparent[^}]*background: transparent/);
	});

	it("sends the theme-neutral Markdown sheet, inside the selector subset and free of fills", () => {
		const { writes } = make(fakeSession());
		const sheets = writes.filter((w) => w.startsWith(`${ESC}_tsp;s;`)).map((w) => parseTspMessages(w)[0]?.body as { name: string; css: string });
		expect(sheets.find((s) => s.name === "markdown")?.css).toBe(TERN_MARKDOWN_CSS);
		const selectors = TERN_MARKDOWN_CSS.split("}").map((block) => block.split("{")[0] ?? "").join("\n").split("\n").map((l) => l.trim().replace(/,$/, "")).filter(Boolean);
		expect(selectors.length).toBeGreaterThan(0);
		for (const selector of selectors) {
			expect(selector).toMatch(/^\.sf-md \.callout\b/);
			expect(selector).not.toContain(":has(");
		}
		// The point of the sheet: no callout paints a theme hue as its background.
		expect(TERN_MARKDOWN_CSS).not.toMatch(/background:(?!\s*transparent)/);
		expect(TERN_MARKDOWN_CSS).not.toContain("--accent");
	});

	it("registers the ask sheet at start, so the dialog is solid on the frame it first draws", () => {
		const { writes } = make(fakeSession());
		const sheets = writes.filter((w) => w.startsWith(`${ESC}_tsp;s;`)).map((w) => parseTspMessages(w)[0]?.body as { name: string; css: string });
		// An ask flow can be the first thing the pane shows; waiting for a panel to open would leave the card
		// glass until then.
		expect(sheets.find((s) => s.name === "ask")?.css).toBe(PI_ASK_CSS);
	});

	it("every composer selector stays inside the subset Tern supports", () => {
		const selectors = PI_COMPOSER_CSS.replace(/\/\*[\s\S]*?\*\//g, "")
			.split("}")
			.map((block) => block.split("{")[0] ?? "")
			.join("\n")
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line && !line.startsWith("@"));
		expect(selectors.length).toBeGreaterThan(0);
		for (const selector of selectors) {
			expect(selector).not.toContain(":has(");
			expect(selector.replace(/~=/g, "")).not.toContain("~");
			expect(selector).not.toMatch(/^\.sf-(main|dock|layer)\b/);
			for (const argument of selector.matchAll(/:(?:not|is|where)\(([^)]*)\)/g)) {
				expect(argument[1]).not.toMatch(/[\s>+~]/);
			}
		}
	});

	it("sizes text from the terminal font, so it follows Tern's font setting with or without region zoom", () => {
		// Tern 0.9.5's Linux desktop view sets --sf-fs to the terminal font without the documented font/13 zoom,
		// so a plain px size never changes there; calc(var(--sf-fs, 13px) * N / 13) is N px under the zoom.
		for (const css of [PI_COMPOSER_CSS, TERN_WORK_CSS, TERN_MARKDOWN_CSS]) {
			const sizes = css.replaceAll("var(--sf-fs, 13px)", "var(--sf-fs)");
			expect(sizes).not.toMatch(/font(-size)?\s*:[^;}]*\d(\.\d+)?px/);
			expect(sizes).not.toMatch(/line-height\s*:\s*\d(\.\d+)?px/);
		}
		// The pane is omp's chat surface, so Tern's chat skin sizes and faces the composer and the messages;
		// the sheet must not restate them (on 0.9.40 a restatement only drew them smaller than native).
		expect(PI_COMPOSER_CSS).not.toMatch(/omp\.editor|omp\.composer\.line|\.sf-md \.md \{|data-role='pi\.(user|assistant)'\]/);
		expect(PI_COMPOSER_CSS).not.toContain("${");
	});

	it("draws live work as one composer pulse instead of a card in the dock", async () => {
		const writes: Writes = [];
		const fake = fakeSession();
		const bridge = new PiTernBridge(fake, { write: (d) => writes.push(d), surfaceId: "pi", credits: 1000 });
		bridge.start();
		try {
			setRunningWork({ id: "bg-1", kind: "bash", label: "make", status: "running", startedAt: Date.now(), detail: "make -j8", foreground: false });
			setRunningWork({ id: "agent-1", kind: "subagent", label: "Agent agent-1", status: "running", startedAt: Date.now() - 9000, detail: "Review the parser", tokens: 18400, foreground: false });
			fake.emit({ type: "agent_start" } as never);
			const nodes = replay(writes);
			// Nothing is prepended to the dock any more: the bar itself carries the state.
			expect(nodes.has("background-work")).toBe(false);
			expect(nodes.has("bg-work-agent-1")).toBe(false);
			expect(nodes.get("work")?.p).toMatchObject({ role: "pi.composer.work", actions: { click: "bg.open=all" } });
			expect(nodes.get("work")?.parent).toBe("extras");
			// One spinner, drawn and clocked by Tern in the info (blue) tone.
			expect(nodes.get("work-pulse")?.k).toBe("spinner");
			expect(nodes.get("work-pulse")?.p).toMatchObject({ role: "pi.composer.work.pulse", style: "orbit", tone: "info" });
			expect(nodes.get("work-count")?.p?.text).toBe("2");
			// The newest job's name is the only extra fact the bar carries, and the stylesheet reveals it on hover.
			// Newest by start time, which is the store's order: bg-1 started last.
			expect(nodes.get("work-now")?.p?.text).toBe(" · make -j8");
			// No floating card: the status band clips its children, so the list lives in the work sheet.
			expect(nodes.has("work-card")).toBe(false);
			// The turn's one live indicator is omp's Spindle working row, and it leaves once the turn settles.
			expect(nodes.has("composer-turn")).toBe(false);
			expect(nodes.get("working")?.p?.role).toBe("omp.working");
			expect(nodes.get("working-spin")?.p).toMatchObject({ style: "starburst" });
			fake.emit({ type: "agent_end" } as never);
			expect(replay(writes).has("working")).toBe(false);
		} finally {
			removeRunningWork("bg-1");
			removeRunningWork("agent-1");
			bridge.close();
		}
	});

	it("opens a job from the pulse, stops only running work from its x, and leaves nothing behind", () => {
		const writes: Writes = [];
		const bridge = new PiTernBridge(fakeSession(), { write: (d) => writes.push(d), surfaceId: "pi", credits: 1000 });
		bridge.start();
		let output = "line 1";
		const stopped: string[] = [];
		try {
			setRunningWork({ id: "bg-1", kind: "bash", label: "Tail", status: "running", startedAt: Date.now(), detail: "tail -f log", readOutput: () => output, stop: () => stopped.push("bg-1"), foreground: false });
			setRunningWork({ id: "agent-1", kind: "subagent", label: "Agent agent-1", status: "running", startedAt: Date.now(), detail: "Review", stop: () => stopped.push("agent-1"), foreground: false });
			let nodes = replay(writes);
			// One pulse, one action: it opens the sheet, where per-job rows and stops live.
			expect(nodes.get("work")?.p?.actions).toEqual({ click: "bg.open=all" });
			expect([...nodes.values()].filter((n) => String(n.p?.role ?? "").startsWith("pi.composer.work.open"))).toHaveLength(0);

			bridge.handle({ verb: "e", body: { ev: "action", id: "work", act: "bg.open", value: "all" } });
			bridge.setDraft("preserve draft");
			bridge.applyWorkKey({ kind: "text", text: "Tail" });
			bridge.pasteText(" search");
			expect(bridge.draft).toBe("preserve draft");
			bridge.applyWorkKey({ kind: "selectAll" });
			bridge.applyWorkKey({ kind: "backspace" });
			nodes = replay(writes);
			expect(nodes.get("bg-output")?.p).toMatchObject({ head: "Tail · running", role: "pi.background.output" });
			expect(nodes.get("bg-output-text")?.p?.text).toBe("line 1");
			expect(nodes.get("bg-output-stop")?.p?.actions).toEqual({ click: "bg.stop=bg-1" });

			// Output growth does not touch the store; the open sheet re-reads it on its own clock.
			output = "line 1\nline 2";
			vi.useFakeTimers();
			try { bridge.handle({ verb: "e", body: { ev: "action", id: "work", act: "bg.open", value: "all" } }); output = "line 1\nline 2\nline 3"; vi.advanceTimersByTime(600); } finally { vi.useRealTimers(); }
			expect(replay(writes).get("bg-output-text")?.p?.text).toBe("line 1\nline 2\nline 3");

			bridge.handle({ verb: "e", body: { ev: "action", id: "bg-output-stop", act: "bg.stop", value: "bg-1" } });
			bridge.handle({ verb: "e", body: { ev: "action", id: "bg-output-stop", act: "bg.stop", value: "bg-1" } });
			expect(stopped).toEqual(["bg-1"]);
			expect(replay(writes).get("bg-stop-pending")?.p?.text).toContain("awaiting runtime settlement");

			// The pulse counts only what is still live.
			setRunningWork({ id: "bg-1", kind: "bash", label: "Tail", status: "cancelled", startedAt: Date.now(), endedAt: Date.now(), detail: "tail -f log", output: "line 1\nline 2\nline 3" });
			nodes = replay(writes);
			expect(nodes.get("work-count")?.p?.text).toBe("1");
			expect(nodes.get("bg-output")?.p?.head).toBe("Tail · cancelled");
			expect(nodes.has("bg-output-stop")).toBe(false);
			bridge.handle({ verb: "e", body: { ev: "action", id: "x", act: "bg.stop", value: "bg-1" } });
			expect(stopped).toEqual(["bg-1"]);

			bridge.handle({ verb: "e", body: { ev: "action", id: "bg-output-close", act: "bg.close" } });
			expect(replay(writes).has("bg-output")).toBe(false);
			// /work and the pulse both open the sheet with "all"; the sheet's own rows carry per-job opens.
			bridge.handle({ verb: "e", body: { ev: "action", id: "work", act: "bg.open", value: "all" } });
			expect(replay(writes).get("bg-output")?.p?.head).toBe("Agent agent-1 · running");
			expect(bridge.escape()).toBe(false);
			expect(replay(writes).has("bg-output")).toBe(false);

			// Once nothing is live the bar carries no work chrome at all — not even a "recent" button.
			removeRunningWork("agent-1");
			nodes = replay(writes);
			expect(nodes.has("work")).toBe(false);
			expect(nodes.has("background-recent")).toBe(false);
		} finally {
			removeRunningWork("bg-1");
			removeRunningWork("agent-1");
			bridge.close();
		}
	});

	it("reloads the live named Tern stylesheet without sending a model prompt", async () => {
		const writes: Writes = [];
		let called = 0;
		const bridge = new PiTernBridge(fakeSession(), { write: d => writes.push(d), surfaceId: "pi", credits: 1000,
			reload: async () => { called++; return { css: ".sf-card[data-role='pi.tasks'] { color: red; }", pluginStatus: "Tern plugins reloaded." }; },
		});
		bridge.start();
		await bridge.submit("/reload");
		expect(called).toBe(1);
		expect(writes.filter(w => w.startsWith(`${ESC}_tsp;s;`))).toHaveLength(5); // composer, work, markdown, ask, reloaded named sheet
		expect(textsUnder(writes, "main").join(" ")).toContain("Reloaded Pi resources");
		bridge.close();
	});

	it("refuses reload during a running turn and reports reload failure", async () => {
		const fake = fakeSession();
		const writes: Writes = [];
		let called = 0;
		const bridge = new PiTernBridge(fake, { write: d => writes.push(d), surfaceId: "pi", credits: 1000,
			reload: async () => { called++; throw new Error("invalid resource"); },
		});
		bridge.start();
		void bridge.submit("hello");
		await bridge.submit("/reload");
		expect(called).toBe(0);
		fake.emit({ type: "agent_end" });
		await bridge.submit("/reload");
		expect(called).toBe(1);
		expect(writes.filter(w => w.startsWith(`${ESC}_tsp;s;`))).toHaveLength(4); // composer, work, markdown, ask
		expect(textsUnder(writes, "main").join(" ")).toContain("reload failed: invalid resource");
		bridge.close();
	});

	beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
	afterEach(() => vi.useRealTimers());

	it("adds main, dock and layer roots in that order under the surface", () => {
		const { writes } = make(fakeSession());
		expect(childrenOf(writes, "pi")).toEqual(["main", "dock", "layer"]);
	});

	it("builds OMP's composer column (role omp.editor) with editor row and bar, in order", () => {
		const { writes } = make(fakeSession());
		expect(childrenOf(writes, "dock")).toEqual(["composer-col"]);
		expect(replay(writes).get("composer-col")?.p?.role).toBe("omp.editor");
		expect(childrenOf(writes, "composer-col")).toEqual(["composer-line", "composer-bar"]);
		expect(childrenOf(writes, "composer-line")).toEqual(["composer-add", "composer"]);
		expect(replay(writes).get("composer")?.p?.placeholder).toBe("What are we cooking?");
		expect(childrenOf(writes, "composer-bar")).toEqual(["extras", "usage", "send"]);
	});

	it("places the meter first in the dock column when context is valid", () => {
		const { writes } = make(fakeSession({ usage: { tokens: 10, contextWindow: 100, percent: 10 } }));
		expect(childrenOf(writes, "composer-col")).toEqual(["ctx", "composer-line", "composer-bar"]);
	});

	it("shows an unfilled meter (OMP: Context usage unknown) when tokens are unknown but the window is", () => {
		const { writes } = make(fakeSession({ usage: { tokens: null, contextWindow: 100, percent: null } }));
		const ctx = replay(writes).get("ctx");
		expect(ctx?.p?.value).toBeNull();
		expect(ctx?.p?.label).toBeUndefined();
		expect(String(ctx?.p?.title)).toContain("Context usage unknown");
	});

	it("orders the bar as OMP does: model, extras, usage, send", () => {
		const { writes } = make(fakeSession({ model: { provider: "anthropic", id: "claude-x" } }));
		expect(childrenOf(writes, "composer-bar")).toEqual(["model", "extras", "usage", "send"]);
		expect(childrenOf(writes, "model")).toEqual(["model-icon", "model-name", "model-chev"]);
	});

	it("opens the slash autocomplete in the layer root only, leaving dock unchanged", async () => {
		const { bridge, writes } = make(fakeSession());
		const dockBefore = childrenOf(writes, "dock");
		bridge.appendDraft("/");
		await vi.advanceTimersByTimeAsync(0);
		expect(childrenOf(writes, "layer")).toEqual(["complete"]);
		expect(childrenOf(writes, "complete")).toEqual(["complete.1"]);
		expect(childrenOf(writes, "complete.1")).toEqual(["complete.1.list"]);
		expect(childrenOf(writes, "dock")).toEqual(dockBefore);
		expect(replay(writes).get("complete")?.p).toEqual({ anchor: { caret: "composer" }, role: "omp.autocomplete" });
		expect(replay(writes).get("complete.1")?.p).toEqual({ role: "omp.select" });
	});

	it("removes the autocomplete from layer when it closes via Escape, keeping the draft", async () => {
		const { bridge, writes } = make(fakeSession());
		bridge.appendDraft("/");
		await vi.advanceTimersByTimeAsync(0);
		const mainBefore = childrenOf(writes, "main");
		bridge.escape();
		expect(childrenOf(writes, "layer")).toEqual([]);
		expect(childrenOf(writes, "main")).toEqual(mainBefore);
		expect(replay(writes).get("composer")?.p?.text).toBe("/");
	});

	it("Tab inserts the selected template into the composer and closes the layer", async () => {
		const commands = {
			extensionCommands: () => [],
			promptTemplates: () => [{ name: "review", description: "review code" }],
			skills: () => [],
		};
		const writes: Writes = [];
		const bridge = new PiTernBridge(fakeSession(), { write: (d) => writes.push(d), surfaceId: "pi", credits: 1000, commands });
		bridge.start("pi");
		for (const ch of "/rev") bridge.appendDraft(ch);
		await vi.advanceTimersByTimeAsync(0);
		expect(replay(writes).get("complete.1.list")?.p?.selected).toBe("complete.1.list/review");
		await bridge.tab();
		expect(bridge.draft).toBe("/review ");
		expect(childrenOf(writes, "layer")).toEqual([]);
		expect(replay(writes).get("composer")?.p?.text).toBe(bridge.draft);
	});

	it("closes the surface with a final frame and an x, leaving no further writes", () => {
		const { bridge, writes } = make(fakeSession());
		bridge.appendDraft("/");
		bridge.close();
		const last = writes.at(-1) ?? "";
		expect(last).toContain(`${ESC}_tsp;x;`);
		const count = writes.length;
		bridge.escape();
		expect(writes.length).toBe(count);
	});
});

describe("ask dialog freeform focus", () => {
	const FREE = {
		version: 1, flowId: "f", toolCallId: "f", source: "tool", title: "Why", createdAt: 0,
		questions: [{ id: "reason", label: "Reason", prompt: "Why?", type: "single", required: true, options: [{ value: "freeform", label: "Type answer", freeform: true }] }],
	};

	// The bug this covers: the ask card replaces the composer in the dock, so the only field left is the
	// freeform editor. If it is a text row and `focus` still names the absent composer, a phone has no field
	// to focus and never raises its keyboard, however physically typed text reaches the pty.
	it("draws the freeform editor as a field and names it in the same frame's focus op", () => {
		const events = askBus();
		const { bridge, writes } = make(fakeSession(), { events });
		events.emit(PI_ASK_STARTED_EVENT, FREE);
		// The card is up, the composer is gone, and nothing in the dock is a field yet.
		expect(replay(writes).has("composer")).toBe(false);
		expect(replay(writes).has("ask-editor")).toBe(false);
		// The digit opens the freeform row, as a keyboard or a tap on that row does.
		bridge.appendDraft("1");
		const nodes = replay(writes);
		expect(nodes.get("ask-editor")).toMatchObject({ k: "editor", p: { text: "", cursor: 0 } });
		// Tern only anchors the IME to a field that exists in the view the focus op ships with.
		const focus = lastFocus(writes);
		expect(focus).toBe("ask-editor");
		expect(nodes.has(focus!)).toBe(true);
		// A native edit (a tap placing the caret, or typing over a selection) reaches that field, not the composer.
		bridge.handle({ verb: "e", body: { ev: "edit", id: "ask-editor", from: 0, to: 0, text: "because", cursor: 7, len: 0 } });
		expect(replay(writes).get("ask-editor")?.p?.text).toBe("because");
	});

	it("leaves the composer as the focus when no freeform editor is open", () => {
		const events = askBus();
		const { bridge, writes } = make(fakeSession(), { events });
		events.emit(PI_ASK_STARTED_EVENT, FREE);
		expect(replay(writes).has("ask-editor")).toBe(false);
		expect(lastFocus(writes)).toBe("composer");
	});
});

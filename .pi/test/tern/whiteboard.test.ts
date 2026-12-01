import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Deps, MAX_EDITS, inspectBoard, PLUGIN_ID, REQUEST_SUFFIX, WHITEBOARD_TOOL, looksLikeSvg, normalizeEdits, rasterizeSvg, resolveBlock, runWhiteboard, withBoardLock } from "../../lib/tern/whiteboard.ts";
import { pngSize } from "../../lib/tern/png-crop.ts";
import { expandComposites, layers, niceTicks, placeIn } from "../../lib/tern/whiteboard-compose.ts";

type Handler = (request: any) => { ok: boolean; value?: unknown; error?: string } | undefined;

let dir: string;
let calls: string[][];

/** A fake `tern` that plays the plugin's window half against real files, as `tern open` would. */
function makeDeps(opts: { plugin?: { status: string } | null; handle?: Handler; state?: any; tick?: number; raster?: Deps["rasterizeSvg"] } = {}): Deps {
	let clock = 1_000;
	const plugin = opts.plugin === undefined ? { status: "ready" } : opts.plugin;
	const canvasState = opts.state ?? { canvas_blocks: [{ id: 7, focused: true, shapes: 2, canUndo: true, canRedo: false }] };
	return {
		tern: async (args) => {
			calls.push(args);
			if (args[0] === "plugin" && args[1] === "list") {
				return JSON.stringify({ plugins: plugin ? [{ id: PLUGIN_ID, window: true, ...plugin }] : [{ id: "mcp", status: "ready" }] });
			}
			if (args[0] === "open") {
				const path = args[1]!;
				expect(path.endsWith(REQUEST_SUFFIX)).toBe(true);
				const request = JSON.parse(readFileSync(path, "utf8"));
				rmSync(path);
				const answer = (opts.handle ?? (() => ({ ok: true, value: { echoed: request } })))(request);
				if (answer) {
					const base = path.slice(0, -REQUEST_SUFFIX.length);
					writeFileSync(`${base}.answer.json`, JSON.stringify(answer));
					writeFileSync(`${base}.done`, "1");
				}
				return "";
			}
			return "";
		},
		ctl: async (args) => {
			calls.push(["ctl", ...args]);
			if (args[0] === "state") return canvasState;
			return { ok: true };
		},
		paneId: 1,
		requestDir: join(dir, "requests"),
		cwd: dir,
		capture: async (pane, opts) => {
			calls.push(["capture", String(pane), opts?.passive ? "passive" : "active"]);
			const path = join(dir, `shot-${pane}.png`);
			writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
			return { path, width: 10, height: 5, source: "screen" };
		},
		readFile: async (path) => readFileSync(path),
		fileExists: (path) => {
			try {
				return statSync(path).isFile();
			} catch {
				return false;
			}
		},
		rasterizeSvg: opts.raster ?? (async () => ({ png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]), width: 240, height: 80 })),
		writeFile: async (path, bytes, opts) => writeFileSync(path, bytes, opts?.flag ? { flag: opts.flag } : undefined),
		removeFile: async (path) => rmSync(path, { force: true }),
		delay: async () => {
			// Yield to the real event loop so a holder's pending bridge work can finish while a waiter
			// retries; the fake clock still advances, so timeout paths are exercised deterministically.
			await new Promise((done) => setTimeout(done, 0));
			clock += opts.tick ?? 40;
		},
		now: () => clock,
		state: {},
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "wb-test-"));
	calls = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("whiteboard bridge", () => {
	it("round-trips a read through the request file and cleans up", async () => {
		const deps = makeDeps({ handle: (req) => ({ ok: true, value: { block: 7, shapes: [], view: { x: 0, y: 0, w: 100, h: 50, zoom: 1 }, got: req } }) });
		const result = await runWhiteboard({ op: "read", pane: 7, query: { max_shapes: 5 } }, deps);
		expect((result.details as any).got).toEqual({ op: "read", pane: 7, query: { max_shapes: 5 } });
		expect(readdirSync(join(dir, "requests"))).toEqual([]);
	});

	it("refuses to send anything when the plugin is missing, naming setup", async () => {
		const deps = makeDeps({ plugin: null });
		await expect(runWhiteboard({ op: "list" }, deps)).rejects.toThrow(/op "setup"/);
		// Without the plugin `tern open` would show the request in a file block: it must never run.
		expect(calls.some((c) => c[0] === "open")).toBe(false);
	});

	it("refuses when the plugin is not ready", async () => {
		const deps = makeDeps({ plugin: { status: "failed" } });
		await expect(runWhiteboard({ op: "list" }, deps)).rejects.toThrow(/failed/);
	});

	it("reports Tern's error and leaves nothing behind", async () => {
		const deps = makeDeps({ handle: () => ({ ok: false, error: "Nothing changed: edit 1 (add): bad type" }) });
		await expect(runWhiteboard({ op: "edit", edits: [{ op: "add", type: "blob" }] }, deps)).rejects.toThrow(/Nothing changed/);
		expect(readdirSync(join(dir, "requests"))).toEqual([]);
	});

	it("times out when the window never answers", async () => {
		const deps = makeDeps({ handle: () => undefined, tick: 1_000 });
		await expect(runWhiteboard({ op: "list" }, deps)).rejects.toThrow(/did not answer/);
		expect(readdirSync(join(dir, "requests"))).toEqual([]);
	});

	it("open remembers the pane as the default for later ops", async () => {
		const deps = makeDeps({ handle: (req) => (req.op === "open" ? { ok: true, value: { pane: 42 } } : { ok: true, value: req }) });
		await runWhiteboard({ op: "open" }, deps);
		expect(deps.state.lastPane).toBe(42);
		const read = await runWhiteboard({ op: "read" }, deps);
		expect((read.details as any).pane).toBe(42);
	});

	it("open defaults to beside without stealing focus", async () => {
		let seen: any;
		const deps = makeDeps({ handle: (req) => ((seen = req), { ok: true, value: { pane: 3 } }) });
		await runWhiteboard({ op: "open" }, deps);
		expect(seen).toEqual({ op: "open", how: "beside", focus: false });
	});

	it("checks the plugin once per burst", async () => {
		const deps = makeDeps();
		await runWhiteboard({ op: "list" }, deps);
		await runWhiteboard({ op: "list" }, deps);
		expect(calls.filter((c) => c[0] === "plugin").length).toBe(1);
	});
});

describe("edits", () => {
	it("resolves image paths against the workspace and requires the file", () => {
		writeFileSync(join(dir, "pic.png"), "x");
		const deps = { cwd: dir, fileExists: (p: string) => p === join(dir, "pic.png") };
		expect(normalizeEdits([{ op: "add", type: "image", path: "pic.png", x: 0, y: 0 }], deps)[0]!.path).toBe(join(dir, "pic.png"));
		expect(() => normalizeEdits([{ op: "add", type: "image", path: "missing.png" }], deps)).toThrow(/does not exist/);
		expect(() => normalizeEdits([{ op: "add", type: "image" }], deps)).toThrow(/needs a path/);
	});

	it("rejects empty, oversized and malformed lists", () => {
		const deps = { cwd: dir, fileExists: () => true };
		expect(() => normalizeEdits([], deps)).toThrow(/non-empty/);
		expect(() => normalizeEdits(Array.from({ length: MAX_EDITS + 1 }, () => ({ op: "move" })), deps)).toThrow(/at most/);
		expect(() => normalizeEdits([{ type: "rect" }], deps)).toThrow(/edit 1 must be an object with an op/);
	});

	it("names what arrived when an add was stripped to its op", () => {
		const deps = { cwd: dir, fileExists: () => true };
		// The shape a schema-validating client produced: only `op` survived.
		expect(() => normalizeEdits([{ op: "add" }], deps)).toThrow(/received \[op\]/);
		expect(() => normalizeEdits([{ op: "add" }], deps)).toThrow(/add needs `type` first/);
		expect(() => normalizeEdits([{ op: "add" }], deps)).toThrow(/only `op` arrived/);
		// A complete edit passes the preflight untouched.
		expect(normalizeEdits([{ op: "add", type: "rect", x: 1, y: 2, w: 3, h: 4 }], deps)).toHaveLength(1);
	});

	it("frames Tern's edit failure with the board, the count and the edit as written", async () => {
		const deps = makeDeps({ handle: () => ({ ok: false, error: "Nothing changed: edit 1 (add): add toma un `type`" }) });
		const error = (await runWhiteboard({ op: "edit", verify: false, pane: 7, edits: [{ op: "add", type: "blob" }] }, deps).catch((e) => e)) as Error;
		expect(error.message).toMatch(/whiteboard edit failed on block 7 \(1 edit in this call, nothing was applied\)/);
		// Tern's own wording is kept: it is the evidence the caller is tracing.
		expect(error.message).toMatch(/Nothing changed/);
		expect(error.message).toMatch(/edit 1 \(add\): received \[op, type\]/);
	});

	it("declares every edit field so a validating client cannot strip one", () => {
		const items = (WHITEBOARD_TOOL.parameters.properties.edits as any).items;
		for (const key of ["type", "ref", "x", "y", "w", "h", "text", "ids", "rows", "nodes", "edges"]) expect(items.properties[key]).toBeDefined();
		expect(items.additionalProperties).toBe(true);
		expect(items.required).toEqual(["op"]);
	});

	it("passes other edits through untouched", () => {
		const edits = [{ op: "layout", ids: ["a", "b"], axis: "horizontal", gap: 60 }];
		expect(normalizeEdits(edits, { cwd: dir, fileExists: () => true })).toEqual(edits);
	});
});

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="teal"/></svg>';

describe("SVG images", () => {
	it("rasterizes an SVG file to a PNG at the SVG's own size and removes it after the edit", async () => {
		writeFileSync(join(dir, "logo.svg"), SVG);
		let sent: any;
		let pngExisted = false;
		const deps = makeDeps({
			handle: (req) => {
				if (req.op !== "edit") return { ok: true, value: { shapes: [] } };
				sent = req;
				pngExisted = statSync(req.edits[0].path).isFile();
				return { ok: true, value: { refs: {}, shapes: [] } };
			},
		});
		await runWhiteboard({ op: "edit", edits: [{ op: "add", type: "image", path: "logo.svg", x: 10, y: 20 }] }, deps);
		const edit = sent.edits[0];
		expect(edit.path.endsWith(".png")).toBe(true);
		expect(edit.w).toBe(120);
		expect(edit).toMatchObject({ op: "add", type: "image", x: 10, y: 20 });
		expect(pngExisted).toBe(true);
		expect(statSync(edit.path, { throwIfNoEntry: false })).toBeUndefined();
	});

	it("accepts inline svg markup and keeps an explicit w", async () => {
		let sent: any;
		const deps = makeDeps({ handle: (req) => ((req.op === "edit" ? (sent = req) : undefined), { ok: true, value: {} }) });
		await runWhiteboard({ op: "edit", edits: [{ op: "add", type: "image", svg: SVG, x: 0, y: 0, w: 300 }] }, deps);
		expect(sent.edits[0].svg).toBeUndefined();
		expect(sent.edits[0].w).toBe(300);
		expect(sent.edits[0].path.endsWith(".png")).toBe(true);
	});

	it("leaves raster images alone", async () => {
		writeFileSync(join(dir, "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]));
		let sent: any;
		const deps = makeDeps({ handle: (req) => ((req.op === "edit" ? (sent = req) : undefined), { ok: true, value: {} }) });
		await runWhiteboard({ op: "edit", edits: [{ op: "add", type: "image", path: "pic.png", x: 0, y: 0 }] }, deps);
		expect(sent.edits[0].path).toBe(join(dir, "pic.png"));
		expect(sent.edits[0].w).toBeUndefined();
	});

	it("a failing render sends nothing and leaves no temporary file", async () => {
		const deps = makeDeps({ raster: async () => { throw new Error("parse error"); } });
		await expect(runWhiteboard({ op: "edit", edits: [{ op: "add", type: "image", svg: SVG }] }, deps)).rejects.toThrow(/did not render: parse error/);
		expect(calls.some((c) => c[0] === "open")).toBe(false);
	});

	it("validates inline markup", () => {
		const deps = { cwd: dir, fileExists: () => true };
		expect(() => normalizeEdits([{ op: "add", type: "image", svg: "hello" }], deps)).toThrow(/<svg> markup/);
		expect(() => normalizeEdits([{ op: "add", type: "image", svg: SVG, path: "a.png" }], deps)).toThrow(/not both/);
	});

	it("sniffs SVG by content, not extension", () => {
		expect(looksLikeSvg(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe(true);
		expect(looksLikeSvg(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x3c, 0x73, 0x76, 0x67, 0x20]))).toBe(false);
		expect(looksLikeSvg(Buffer.from("plain text"))).toBe(false);
	});

	it("renders with the real resvg, text included, at 2x", async () => {
		const out = await rasterizeSvg('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><text x="4" y="28" font-size="20">Hola</text></svg>', { scale: 2, maxSide: 4096 });
		expect(pngSize(out.png)).toEqual({ width: 240, height: 80 });
		expect(out.width).toBe(240);
	});

	it("caps huge SVGs but still reports their own size", async () => {
		const out = await rasterizeSvg('<svg xmlns="http://www.w3.org/2000/svg" width="5000" height="100"/>', { scale: 2, maxSide: 4096 });
		expect(pngSize(out.png).width).toBe(4096);
		expect(out.width / 2).toBe(5000);
	});
});

describe("verification after every edit", () => {
	const view = { x: 0, y: 0, w: 800, h: 600, zoom: 1 };
	it("returns issues and a picture, read back from the board", async () => {
		const board = {
			block: 7,
			view,
			shapes: [
				{ id: "a", type: "rect", x: 0, y: 0, w: 100, h: 60, text: "A" },
				{ id: "b", type: "rect", x: 50, y: 20, w: 100, h: 60, text: "B" },
			],
		};
		const deps = makeDeps({ handle: (req) => (req.op === "edit" ? { ok: true, value: { refs: { b: "b" }, shapes: [board.shapes[1]] } } : { ok: true, value: board }) });
		const result = await runWhiteboard({ op: "edit", edits: [{ op: "add", type: "rect", x: 50, y: 20, w: 100, h: 60, ref: "b" }] }, deps);
		const verify = (result.details as any).verify;
		expect(verify.ok).toBe(false);
		expect(verify.issues.map((i: any) => i.kind)).toEqual(["overlap"]);
		expect(result.text.startsWith("Verify: 1 issue")).toBe(true);
		expect(result.image?.mimeType).toBe("image/png");
		// Verification photographs the board passively; it must never focus the block.
		expect(calls.filter((c) => c[0] === "capture")).toEqual([["capture", "7", "passive"]]);
		expect(calls.some((c) => c[0] === "focus")).toBe(false);
	});

	it("verify:false skips the read and the picture", async () => {
		const deps = makeDeps({ handle: () => ({ ok: true, value: { refs: {}, shapes: [] } }) });
		const result = await runWhiteboard({ op: "edit", verify: false, edits: [{ op: "move", id: "a", dx: 1 }] }, deps);
		expect(result.image).toBeUndefined();
		expect(calls.filter((c) => c[0] === "open").length).toBe(1);
	});

	it("an edit that landed is still reported when the picture fails", async () => {
		const deps = makeDeps({ handle: (req) => ({ ok: true, value: req.op === "edit" ? { refs: {}, shapes: [] } : { block: 7, view, shapes: [] } }) });
		deps.capture = async () => {
			throw new Error("shot failed");
		};
		const result = await runWhiteboard({ op: "edit", edits: [{ op: "move", id: "a", dx: 1 }] }, deps);
		expect((result.details as any).verify.picture_error).toBe("shot failed");
		expect((result.details as any).verify.ok).toBe(true);
	});

	it("inspectBoard: framing, groups and connectors are not overlaps", () => {
		const shapes = [
			{ id: "frame", type: "rect", x: 0, y: 0, w: 300, h: 300 },
			{ id: "inner", type: "text", x: 10, y: 10, w: 50, h: 20, text: "hi" },
			{ id: "g1", type: "rect", x: 400, y: 0, w: 50, h: 50, group: "G" },
			{ id: "g2", type: "rect", x: 420, y: 0, w: 50, h: 50, group: "G" },
			{ id: "arr", type: "arrow", x: 0, y: 0, w: 500, h: 10 },
		];
		expect(inspectBoard({ view, shapes }, new Set(["inner", "g1", "arr"]))).toEqual([]);
	});

	it("inspectBoard: elbow and curve routes are still judged, never silently clean", () => {
		const shapes = [
			{ id: "top", type: "rect", x: 0, y: 0, w: 100, h: 50 },
			{ id: "bottom", type: "rect", x: 0, y: 400, w: 100, h: 50 },
			{ id: "chart", type: "rect", x: -50, y: 150, w: 300, h: 100 },
			// Vertically aligned ends: both elbow paths are the straight line through the chart.
			{ id: "e", type: "arrow", x: 50, y: 50, w: 0, h: 350, from_shape: "top", to_shape: "bottom", route: "elbow" },
			{ id: "c", type: "arrow", x: 50, y: 50, w: 0, h: 350, from_shape: "top", to_shape: "bottom", route: "curve" },
		];
		const messages = inspectBoard({ view, shapes }, new Set(["e", "c"])).map((i) => i.message);
		expect(messages[0]).toMatch(/arrow e runs through rect chart/);
		expect(messages[1]).toMatch(/arrow c may run through rect chart/);
	});

	it("inspectBoard: a straight arrow through a third shape is flagged; its own ends are not", () => {
		const shapes = [
			{ id: "a", type: "rect", x: 0, y: 0, w: 100, h: 50 },
			{ id: "b", type: "rect", x: 400, y: 0, w: 100, h: 50 },
			{ id: "mid", type: "ellipse", x: 200, y: 0, w: 60, h: 50 },
			{ id: "x1", type: "arrow", x: 100, y: 25, w: 300, h: 0, from_shape: "a", to_shape: "b" },
			{ id: "x2", type: "arrow", x: 100, y: 25, w: 300, h: 0, from_shape: "a", to_shape: "b", route: "curve" },
			{ id: "label", type: "text", x: 10, y: 10, w: 60, h: 20, text: "inside a" },
		];
		const issues = inspectBoard({ view, shapes }, new Set(["x1"]));
		expect(issues.length).toBe(1);
		expect(issues[0]!.ids).toEqual(["x1", "mid"]);
		expect(issues[0]!.message).toMatch(/runs through ellipse mid/);
	});

	it("inspectBoard: flags long labels, off-view shapes and passes Tern's notes", () => {
		const shapes = [
			{ id: "d", type: "diamond", x: 0, y: 0, w: 80, h: 40, text: "A very long decision label", font_size: 18 },
			{ id: "far", type: "rect", x: 2000, y: 2000, w: 50, h: 50 },
		];
		const kinds = inspectBoard({ view, shapes }, new Set(["d", "far"]), ["arrow 1 draws short"]).map((i) => i.kind);
		expect(kinds).toEqual(["tern_note", "label_overflow", "outside_view"]);
	});
});

describe("composites", () => {
	const view = { x: 0, y: 0, w: 1200, h: 800 };
	const adds = (edits: any[]) => edits.filter((e) => e.op === "add");

	it("table: one rect per cell, header filled, grouped under the ref, auto-placed", () => {
		const { edits, placed } = expandComposites([{ op: "table", ref: "t", rows: [["a", "b"], ["1", "2"], ["3", "4"]] }], { view, taken: [] });
		expect(adds(edits).length).toBe(6);
		expect(adds(edits)[0]).toMatchObject({ type: "rect", text: "a", fill: "pale slate", bold: true });
		expect(edits.at(-1)).toMatchObject({ op: "group", ref: "t" });
		expect((edits.at(-1) as any).ids.length).toBe(6);
		expect(placed[0]!.box.x).toBeGreaterThanOrEqual(40);
	});

	it("never places a composite on existing shapes", () => {
		const taken = [{ x: 0, y: 0, w: 1200, h: 300 }];
		const { placed } = expandComposites([{ op: "sticky", text: "x" }], { view, taken });
		expect(placed[0]!.box.y).toBeGreaterThanOrEqual(340);
	});

	it("two composites in one call do not land on each other", () => {
		const { placed } = expandComposites([{ op: "sticky", text: "one" }, { op: "sticky", text: "two" }], { view, taken: [] });
		const [a, b] = placed.map((p) => p.box);
		expect(a!.x + a!.w <= b!.x || b!.x + b!.w <= a!.x || a!.y + a!.h <= b!.y || b!.y + b!.h <= a!.y).toBe(true);
	});

	it("shows items placed outside the view", () => {
		const taken = [{ x: 0, y: 0, w: 1200, h: 800 }];
		const { edits } = expandComposites([{ op: "sticky", ref: "s", text: "late idea" }], { view, taken });
		const show = edits.at(-1) as any;
		expect(show.op).toBe("show");
		const box = expandComposites([{ op: "sticky", ref: "s", text: "late idea" }], { view, taken }).placed[0]!.box;
		expect(show.x).toBeLessThan(box.x);
		expect(show.y + show.h).toBeGreaterThan(box.y + box.h + 100);
	});

	it("sticky: solid fill (outline = fill) and dark text in its own shape", () => {
		const { edits } = expandComposites([{ op: "sticky", ref: "s", text: "idea", x: 0, y: 0 }], { view, taken: [] });
		expect(edits[0]).toMatchObject({ type: "rect", fill: "yellow", color: "yellow" });
		expect(edits[1]).toMatchObject({ type: "text", text: "idea" });
		expect((edits[1] as any).color).toMatch(/^#/);
	});

	it("bar chart: one bar per value, round ticks, all inside its box", () => {
		const { edits, placed } = expandComposites([{ op: "chart", kind: "bar", ref: "c", labels: ["a", "b", "c"], values: [1, 13, 24], x: 0, y: 0 }], { view, taken: [] });
		const bars = adds(edits).filter((e) => e.type === "rect" && String(e.ref).includes(".s0b"));
		expect(bars.length).toBe(3);
		const ticks = adds(edits).filter((e) => String(e.ref).includes(".tick")).map((e) => e.text);
		expect(ticks).toEqual(["5", "10", "15", "20", "25"]);
		const box = placed[0]!.box;
		for (const bar of bars) expect((bar.y as number) + (bar.h as number)).toBeLessThanOrEqual(box.y + box.h);
	});

	it("line chart: segments between points per series, a legend for two series", () => {
		const { edits } = expandComposites([{ op: "chart", kind: "line", labels: ["a", "b", "c"], series: [{ name: "x", values: [1, 2, 3] }, { name: "y", values: [3, 2, 1] }], x: 0, y: 0 }], { view, taken: [] });
		expect(adds(edits).filter((e) => e.type === "line" && /\.s\dl/.test(String(e.ref))).length).toBe(4);
		expect(adds(edits).filter((e) => String(e.ref).includes(".keyl")).map((e) => e.text)).toEqual(["x", "y"]);
	});

	it("pie: wedges whose outline matches their fill, with percentages", () => {
		const { edits } = expandComposites([{ op: "chart", kind: "pie", labels: ["a", "b"], values: [1, 3], x: 0, y: 0 }], { view, taken: [] });
		const wedges = adds(edits).filter((e) => e.type === "polygon");
		expect(wedges.length).toBe(2);
		for (const w of wedges) expect(w.color).toBe(w.fill);
		expect(adds(edits).filter((e) => String(e.ref).includes(".keyl")).map((e) => e.text)).toEqual(["a 25%", "b 75%"]);
	});

	it("diagram: layered nodes, arrows by ref, back edges curved", () => {
		const { edits } = expandComposites(
			[{ op: "diagram", ref: "f", nodes: ["a", "b", "c"], edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "c", to: "b", label: "retry" }], x: 0, y: 0 }],
			{ view, taken: [] },
		);
		const nodes = adds(edits).filter((e) => e.type === "rect");
		expect(nodes.map((n) => n.x as number)).toEqual([...nodes.map((n) => n.x as number)].sort((x, y) => x - y));
		const arrows = adds(edits).filter((e) => e.type === "arrow");
		expect(arrows[0]).toMatchObject({ from_shape: "f.a", to_shape: "f.b" });
		expect(arrows[2]).toMatchObject({ route: "curve", text: "retry" });
		expect(arrows[0]!.route).toBeUndefined();
	});

	it("rejects malformed composites with the edit number", () => {
		expect(() => expandComposites([{ op: "move" }, { op: "table", rows: "nope" }], { view, taken: [] })).toThrow(/edit 2 \(table\)/);
		expect(() => expandComposites([{ op: "chart", kind: "radar", values: [1] }], { view, taken: [] })).toThrow(/bar, line or pie/);
		expect(() => expandComposites([{ op: "diagram", nodes: ["a"], edges: [{ from: "a", to: "zz" }] }], { view, taken: [] })).toThrow(/two node ids/);
	});

	it("niceTicks and layers", () => {
		expect(niceTicks(24).ticks).toEqual([5, 10, 15, 20, 25]);
		expect(niceTicks(14).ticks).toEqual([5, 10, 15]);
		expect(niceTicks(0.8).max).toBeCloseTo(0.8);
		const rank = layers(["a", "b", "c"], [["a", "b"], ["b", "c"], ["c", "a"]]);
		expect([rank.get("a"), rank.get("b"), rank.get("c")]).toEqual([0, 1, 2]);
		expect(placeIn({ x: 0, y: 0, w: 400, h: 400 }, [], 100, 100)).toEqual({ x: 40, y: 40 });
	});
});

describe("look, undo and redo", () => {
	it("look returns the PNG to the model without moving focus", async () => {
		const deps = makeDeps();
		const result = await runWhiteboard({ op: "look" }, deps);
		expect(result.image?.mimeType).toBe("image/png");
		expect((result.details as any).pane).toBe(7);
		// Passive capture is the whole point: no `tern focus` of the block (7) or anything else.
		expect(calls.some((c) => c[0] === "focus")).toBe(false);
		expect(calls.filter((c) => c[0] === "capture")).toEqual([["capture", "7", "passive"]]);
	});

	it("undo focuses the block, presses the chord and gives focus back", async () => {
		const deps = makeDeps();
		const result = await runWhiteboard({ op: "undo", pane: 7 }, deps);
		expect((result.details as any).changed).toBe(true);
		const order = calls.filter((c) => c[0] === "focus" || c[1] === "canvas").map((c) => c.join(" "));
		expect(order).toEqual(["focus 7", "ctl canvas key undo", "focus 1"]);
	});

	it("redo with nothing to redo does not touch the window", async () => {
		const deps = makeDeps();
		const result = await runWhiteboard({ op: "redo", pane: 7 }, deps);
		expect((result.details as any).changed).toBe(false);
		expect(calls.some((c) => c[0] === "focus")).toBe(false);
	});

	it("resolveBlock never guesses between several whiteboards", () => {
		const state = { canvas_blocks: [{ id: 1 }, { id: 2 }] };
		expect(() => resolveBlock(state, undefined, undefined)).toThrow(/Several whiteboards/);
		expect(resolveBlock(state, undefined, 2).id).toBe(2);
		expect(() => resolveBlock(state, 9, undefined)).toThrow(/not an open whiteboard/);
		expect(() => resolveBlock({}, undefined, undefined)).toThrow(/desktop app/);
	});
});

describe("concurrency", () => {
	/** A fake window that actually remembers shapes, so a second read sees the first edit. */
	function boardDeps() {
		const shapes: any[] = [];
		const view = { x: 0, y: 0, w: 2000, h: 2000, zoom: 1 };
		const handle: Handler = (req) => {
			if (req.op === "read") return { ok: true, value: { block: 7, view, shapes: [...shapes] } };
			if (req.op === "edit") {
				const added = req.edits.filter((e: any) => e.op === "add" && Number.isFinite(e.x) && Number.isFinite(e.y) && Number.isFinite(e.w) && Number.isFinite(e.h));
				shapes.push(...added.map((e: any, i: number) => ({ id: `s${shapes.length + i}`, type: e.type, x: e.x, y: e.y, w: e.w, h: e.h })));
				return { ok: true, value: { refs: {}, shapes: added } };
			}
			return { ok: true, value: {} };
		};
		return { deps: makeDeps({ handle }), shapes };
	}

	it("serialises composite placement so concurrent agents do not stack", async () => {
		const { deps } = boardDeps();
		const sticky = (ref: string, text: string) => runWhiteboard({ op: "edit", verify: false, pane: 7, edits: [{ op: "sticky", ref, text }] }, deps);
		const results = await Promise.all([sticky("a", "one"), sticky("b", "two"), sticky("c", "three")]);
		const boxes = results.map((r) => (r.details as any).placed?.[0]?.box);
		expect(boxes).toHaveLength(3);
		const overlaps = (p: any, q: any) => p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h;
		for (let i = 0; i < boxes.length; i++) {
			for (let j = i + 1; j < boxes.length; j++) expect(overlaps(boxes[i], boxes[j])).toBe(false);
		}
		// The lock is released after each call: no stray lock file blocks the next edit.
		expect(readdirSync(join(dir, "requests")).filter((f) => f.endsWith(".lock"))).toEqual([]);
	});

	it("releases the board lock when the edit fails", async () => {
		const deps = makeDeps({ handle: () => ({ ok: false, error: "Nothing changed: edit 1 (sticky): bad" }) });
		await expect(runWhiteboard({ op: "edit", verify: false, edits: [{ op: "sticky", ref: "a", text: "x" }] }, deps)).rejects.toThrow(/Nothing changed/);
		expect(readdirSync(join(dir, "requests")).filter((f) => f.endsWith(".lock"))).toEqual([]);
	});

	it("breaks a stale lock and fails cleanly when a live holder never yields", async () => {
		const stale = makeDeps();
		mkdirSync(join(dir, "requests"), { recursive: true });
		// A lock whose expiry is already in the past is broken, not waited on.
		const lock = join(dir, "requests", "board-7.lock");
		writeFileSync(lock, String(stale.now() - 1));
		await expect(withBoardLock(stale, "7", async () => "ok")).resolves.toBe("ok");

		// A fresh lock is respected until the waiter's deadline.
		const busy = makeDeps({ tick: 6_000 });
		writeFileSync(lock, String(busy.now() + 20_000));
		await expect(withBoardLock(busy, "7", async () => "never")).rejects.toThrow(/still placing shapes/);
	});
});

describe("schema", () => {
	it("offers every op the dispatcher handles", () => {
		expect(WHITEBOARD_TOOL.parameters.properties.op.enum).toEqual(["list", "open", "read", "edit", "look", "undo", "redo", "setup"]);
	});
});

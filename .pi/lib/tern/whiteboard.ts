// Agent-facing Tern whiteboards (canvas blocks).
//
// Tern 0.9.40 exposes whiteboards to Lua as `cx.whiteboard` (open / read / edit, the same API Carly's
// canvas_read and canvas_edit tools use), but only in a window plugin: a TSP program has no such call,
// and `tern ctl canvas …` only drives the focused block's UI with simulated drags. The bridge plugin in
// `tern-plugins/whiteboard` claims `tern open <id>.trebol-wb.json` (origin `cli`, routes first), runs the
// request on the window thread and writes `<id>.answer.json` then `<id>.done`. This module is the
// program half: it writes the request, runs `tern open`, polls for the marker and returns the answer.
//
// The plugin must be Ready before a request is sent: without it `tern open` would show the request in a
// file block. `status` is checked with `tern plugin list --json` and never inferred.
//
// SVG: Tern's own Insert image / paste rasterizes SVG with resvg ("SVG files and markup paste as
// pictures"), but `cx.whiteboard`'s `add image` decodes only PNG/JPEG/GIF/WebP and answers
// "not an image the canvas reads". `prepareImages` closes that gap the same way the UI does: an SVG file,
// or inline `svg` markup, is rasterized with resvg to a private PNG at 2x, inserted at the SVG's own
// size unless `w` is given, and the PNG is removed once Tern has copied it into the canvas's assets.
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { captureCanvas, capturePreview, type DrawingDeps } from "./drawing.ts";
import { type Box, type Edit, expandComposites, hasComposites, originalEditError, textHeight, textWidth } from "./whiteboard-compose.ts";

const run = promisify(execFile);

export const PLUGIN_ID = "trebol-whiteboard";
export const REQUEST_SUFFIX = ".trebol-wb.json";
/** The plugin directory shipped in this repository, linked by `op: "setup"`. */
export const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../tern-plugins/whiteboard");

export const OPS = ["list", "open", "read", "edit", "look", "undo", "redo", "setup"] as const;
export type Op = (typeof OPS)[number];
export const PLACEMENTS = ["beside", "below", "tab"] as const;

/** At most this many edits per call: one call is one undo step, and a runaway list should fail fast. */
export const MAX_EDITS = 300;
const ANSWER_TIMEOUT_MS = 15_000;
const POLL_MS = 40;
/** A composite placement holds this board's lock across read→expand→edit; waiters give up after this. */
const LOCK_TIMEOUT_MS = 10_000;
/** A lock older than this is treated as a dead holder and broken, so a crash cannot wedge the board. */
const LOCK_STALE_MS = 20_000;
const LOCK_RETRY_MS = 25;
/** A passive capture reads the persisted document, which lags an edit by a few seconds: poll, don't focus. */
const PASSIVE_CAPTURE_WAIT_MS = 5_000;
const PASSIVE_CAPTURE_POLL_MS = 150;

/**
 * Every field an edit can carry, declared here so a schema-validating client keeps them. With only `op`
 * declared, a client that validates the call against this schema sent every `add` back as `{"op":"add"}`
 * (trebol#482) — the shape that produced Tern's "add toma un `type`". `additionalProperties: true` keeps
 * op-specific and future fields too, so this list never has to become a whitelist.
 */
const EDIT_SCHEMA_FIELDS: Record<string, unknown> = {
	op: { type: "string" },
	type: { type: "string" },
	ref: { type: "string" },
	id: {},
	ids: {},
	x: { type: "number" },
	y: { type: "number" },
	w: { type: "number" },
	h: { type: "number" },
	dx: { type: "number" },
	dy: { type: "number" },
	degrees: { type: "number" },
	text: { type: "string" },
	path: { type: "string" },
	svg: { type: "string" },
	points: {},
	closed: { type: "boolean" },
	from_shape: {},
	to_shape: {},
	from_point: {},
	to_point: {},
	color: { type: "string" },
	fill: { type: "string" },
	width: { type: "number" },
	dash: { type: "string" },
	opacity: { type: "number" },
	font_size: { type: "number" },
	align: { type: "string" },
	valign: { type: "string" },
	bold: { type: "boolean" },
	italic: { type: "boolean" },
	underline: { type: "boolean" },
	size: { type: "number" },
	start_head: {},
	end_head: {},
	route: { type: "string" },
	to: { type: "string" },
	edge: { type: "string" },
	axis: { type: "string" },
	gap: { type: "number" },
	cols: { type: "number" },
	groups: {},
	look: { type: "string" },
	paper: { type: "string" },
	// Composite ops (sticky, table, chart, diagram) — expanded program-side, never sent to Tern as-is.
	rows: {},
	header: { type: "boolean" },
	title: { type: "string" },
	col_widths: {},
	kind: { type: "string" },
	labels: {},
	values: {},
	series: {},
	direction: { type: "string" },
	nodes: {},
	edges: {},
};

export const WHITEBOARD_TOOL = {
	name: "whiteboard",
	label: "Whiteboard",
	description: [
		"Draw on and read Tern whiteboards (canvas blocks): diagrams, sketches, annotated images. Coordinates are page units (1 view px at 100%).",
		"Ops: list (whiteboards in this window); open (new empty whiteboard; how beside|below|tab, focus default false; answers its pane and makes it this tool's default); read (shapes back to front with id, type, x, y, w, h, text, style, arrow ends; plus `view` = the area the user sees now, selection, undo/redo counts; optional query {ids, area {x,y,w,h}, max_shapes ≤2000}); edit (edits applied in order as ONE undo step, nothing lands if one fails; answers refs → ids, shapes touched, removed, notes; composites place under a per-board lock so concurrent agents do not stack); look (PNG of what the block shows, so you can check your work; never moves focus — a passive screen shot when the block is on screen, else the document render); undo / redo (one step); setup (links Trebol's bridge plugin into Tern when it is missing).",
		"edit ops: add (type rect|ellipse|diamond|triangle|hexagon|parallelogram|star|cylinder|pill|bracket|brace with x,y,w,h,text; text with x,y,text,w wraps; arrow with from_shape|from_point [x,y] and to_shape|to_point, text label; line with from_point,to_point; polygon with points [[x,y]…], text; curve with points, closed; ink|highlight with points; image with path to a PNG/JPEG/GIF/WebP/SVG file or svg (inline <svg> markup you write) instead of path, x, y, w (default: the picture's own size; SVG is rasterized to a crisp PNG first)), plus ref to name it for later edits in the same call; move (id|ids, dx,dy or x,y); resize (id, w, h); rotate (id, degrees); text (id, text); style (ids + style fields); delete (ids); lock/unlock; group (ids, ref)/ungroup; duplicate; order (ids, to front|forward|backward|back); align (ids, edge left|center|right|top|middle|bottom); distribute (ids, axis, gap); layout (ids or groups [[…]], axis horizontal|vertical or cols N, gap default 40, x, y; edge) — prefer layout over computing positions; flip (ids, axis); look (look clean|mono|sketch); paper (paper dots|grid|lines|none); show (ids or x,y,w,h: moves the user's view).",
		"Style fields (add, style): color, fill (palette ink, red, orange, yellow, green, emerald, cyan, sky, blue, violet, pink, indigo, slate, light slate, pale slate, paper, or #rrggbb; fill none clears), width 0.5-32, dash solid|dashed|dotted, opacity 0-1, font_size, align, valign, bold, italic, underline, size (ink), start_head/end_head none|open|filled|bar|dot|diamond, route straight|curve|elbow.",
		"Composite edit ops (expanded into native, editable shapes, grouped under ref; omit x,y to drop them into free space in the user's view): sticky (text, color fill default yellow, w); table (rows [[…]], header default true, title, col_widths, font_size); chart (kind bar|line|pie, labels, values or series [{name, values, color}], title, w, h); diagram (nodes [{id, label, shape rect|ellipse|diamond|pill|hexagon|parallelogram|cylinder|triangle|star, fill}], edges [{from, to, label, route, dash}], direction right|down, gap). Mix them with plain edits in one call; a later edit can use their refs (e.g. an arrow from a sticky to a diagram node `flow.api`).",
		"Every edit is verified unless verify:false: the answer lists issues (overlap, label_overflow, outside_view, Tern notes) and includes a picture of the board as Tern drew it. Fix every issue with a follow-up edit (move, resize, layout, show) before you report the drawing done. The user draws on the same board and can undo your steps; read first when the board is not yours.",
	].join(" "),
	parameters: {
		type: "object",
		required: ["op"],
		additionalProperties: false,
		properties: {
			op: { type: "string", enum: [...OPS] },
			pane: { type: "integer", description: "Whiteboard block id (from list/open). Default: the one this tool opened, else the focused or only whiteboard." },
			how: { type: "string", enum: [...PLACEMENTS] },
			focus: { type: "boolean" },
			query: {
				type: "object",
				additionalProperties: false,
				properties: {
					ids: { type: "array", items: { type: "string" } },
					area: { type: "object", properties: { x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } }, required: ["x", "y", "w", "h"] },
					max_shapes: { type: "integer", minimum: 1, maximum: 2000 },
				},
			},
			edits: {
				type: "array",
				maxItems: MAX_EDITS,
				items: { type: "object", required: ["op"], additionalProperties: true, properties: EDIT_SCHEMA_FIELDS },
			},
			verify: { type: "boolean", description: "edit only: read back, check and picture the result (default true). Turn off only for a batch you verify at its end." },
		},
	},
} as const;

export type Params = {
	op: Op;
	verify?: boolean;
	pane?: number;
	how?: (typeof PLACEMENTS)[number];
	focus?: boolean;
	query?: Record<string, unknown>;
	edits?: Array<Record<string, unknown>>;
};

export interface PluginInfo {
	id: string;
	status?: string;
	window?: boolean;
	version?: string;
}

export interface Deps {
	/** `tern ARGS`, stdout. */
	tern(args: string[]): Promise<string>;
	/** `tern ctl ARGS`, parsed. */
	ctl(args: string[]): Promise<any>;
	/** This agent's own pane, given focus back after look/undo/redo. */
	paneId?: number;
	/** Where request/answer files live (private, 0700). */
	requestDir: string;
	/** Relative image paths resolve here. */
	cwd: string;
	/** Captures a canvas pane to a PNG file; passive never moves focus and fails rather than guess. */
	capture(pane: number, opts?: { passive?: boolean }): Promise<{ path: string; width: number; height: number; source: string; focused?: boolean } | { empty: true }>;
	readFile(path: string): Promise<Buffer>;
	fileExists(path: string): boolean;
	/** SVG text to PNG; `resourcesDir` resolves relative hrefs inside it. */
	rasterizeSvg(svg: string, opts: { resourcesDir?: string; scale: number; maxSide: number }): Promise<{ png: Buffer; width: number; height: number }>;
	/** `flag: "wx"` creates exclusively and rejects with code EEXIST when the file already exists. */
	writeFile(path: string, bytes: Buffer | string, opts?: { flag?: "wx" }): Promise<void>;
	removeFile(path: string): Promise<void>;
	delay(ms: number): Promise<void>;
	now(): number;
	signal?: AbortSignal;
	/** Per-process memory: the whiteboard this tool last opened. */
	state: { lastPane?: number; pluginReadyAt?: number };
}

export type ToolResult = { text: string; details: unknown; image?: { data: string; mimeType: string } };

/** The Ready check, cached briefly so a burst of edits does not spawn `tern plugin list` each time. */
export async function ensurePlugin(deps: Deps): Promise<void> {
	if (deps.state.pluginReadyAt && deps.now() - deps.state.pluginReadyAt < 30_000) return;
	const plugin = await findPlugin(deps);
	if (!plugin) {
		throw new Error(`Tern's whiteboard bridge plugin (${PLUGIN_ID}) is not installed. Run this tool with op "setup" (it runs \`tern plugin link ${PLUGIN_DIR}\`), or link it yourself.`);
	}
	if (plugin.status !== "ready" || plugin.window === false) {
		throw new Error(`Tern's whiteboard bridge plugin is ${plugin.status ?? "not ready"}; see \`tern plugin list\` for its problem.`);
	}
	deps.state.pluginReadyAt = deps.now();
}

export async function findPlugin(deps: Deps): Promise<PluginInfo | undefined> {
	const listing = JSON.parse(await deps.tern(["plugin", "list", "--json"]));
	const plugins: PluginInfo[] = Array.isArray(listing?.plugins) ? listing.plugins : [];
	return plugins.find((plugin) => plugin?.id === PLUGIN_ID);
}

/**
 * One bridge round trip. The request file is removed by the plugin as it reads it; the answer and
 * marker are removed here, and a timeout cleans up whatever is left so the directory never fills.
 */
export async function bridge(deps: Deps, request: Record<string, unknown>): Promise<unknown> {
	await ensurePlugin(deps);
	await mkdir(deps.requestDir, { recursive: true, mode: 0o700 });
	const id = `${deps.now().toString(36)}-${randomBytes(6).toString("hex")}`;
	const requestPath = join(deps.requestDir, `${id}${REQUEST_SUFFIX}`);
	const answerPath = join(deps.requestDir, `${id}.answer.json`);
	const donePath = join(deps.requestDir, `${id}.done`);
	await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 });
	try {
		await deps.tern(["open", requestPath]);
		const deadline = deps.now() + ANSWER_TIMEOUT_MS;
		while (!deps.fileExists(donePath)) {
			if (deps.signal?.aborted) throw new Error("whiteboard request cancelled");
			if (deps.now() > deadline) {
				throw new Error("Tern did not answer the whiteboard request within 15 s (is the Tern window showing this pane's session?)");
			}
			await deps.delay(POLL_MS);
		}
		const answer = JSON.parse((await deps.readFile(answerPath)).toString("utf8"));
		if (answer?.ok !== true) throw new Error(String(answer?.error ?? "the whiteboard request failed"));
		return answer.value;
	} finally {
		await Promise.all([requestPath, answerPath, donePath].map((path) => rm(path, { force: true }).catch(() => undefined)));
	}
}

/**
 * Serialises composite placement on one board. `placeIn` reads the board's free space and chooses a
 * slot; two agents doing that at once read the same snapshot and both pick the same first-free box
 * (verified: three concurrent stickies all landed at {40,40}). The lock spans read → expand → edit, so
 * the second caller's read observes the first caller's shapes. A stale lock (a crashed holder) is
 * broken after LOCK_STALE_MS; waiters fail after LOCK_TIMEOUT_MS rather than hanging a turn.
 */
export async function withBoardLock<T>(deps: Deps, key: string, fn: () => Promise<T>): Promise<T> {
	await mkdir(deps.requestDir, { recursive: true, mode: 0o700 });
	const path = join(deps.requestDir, `board-${key.replace(/[^A-Za-z0-9_.-]/g, "_")}.lock`);
	const deadline = deps.now() + LOCK_TIMEOUT_MS;
	for (;;) {
		try {
			// The expiry, not the pid: a holder that dies leaves an old timestamp the next caller breaks.
			await deps.writeFile(path, String(deps.now() + LOCK_STALE_MS), { flag: "wx" });
			break;
		} catch (error: any) {
			if (error?.code !== "EEXIST") throw error;
			let expiry = 0;
			try {
				expiry = Number((await deps.readFile(path)).toString("utf8"));
			} catch {
				expiry = 0;
			}
			if (!(expiry > deps.now())) {
				await deps.removeFile(path).catch(() => undefined);
				continue;
			}
			if (deps.now() > deadline) throw new Error(`Another whiteboard edit is still placing shapes on this board (lock ${key}); retry shortly`);
			await deps.delay(LOCK_RETRY_MS);
		}
	}
	try {
		return await fn();
	} finally {
		await deps.removeFile(path).catch(() => undefined);
	}
}

const DETAIL_JSON_LIMIT = 400;

/** Bounded single-line JSON: enough to identify a value in an error message, never a wall of text. */
export function describeValue(value: unknown, limit = DETAIL_JSON_LIMIT): string {
	let json: string;
	try {
		json = JSON.stringify(value) ?? String(value);
	} catch {
		json = String(value);
	}
	return json.length <= limit ? json : `${json.slice(0, limit)}… (${json.length} chars)`;
}

/** Field names Tern's `add` accepts; named on failure because a missing one is the commonest mistake. */
const ADD_FIELDS = ["type", "ref", "x", "y", "w", "h", "text", "color", "fill", "width", "dash", "opacity", "font_size", "align", "valign", "bold", "italic", "underline", "size", "start_head", "end_head", "route"];

/**
 * Describes one edit as this tool received it. A caller that validated its call against the tool's `edits`
 * schema can send only the properties that schema declares, so an edit the caller believes is a rect
 * arrives as `{op: "add"}` — and printing the received keys and value is the only way to see that.
 */
export function describeEdit(edit: unknown, index: number): string {
	const isObject = !!edit && typeof edit === "object" && !Array.isArray(edit);
	const op = isObject ? (edit as Record<string, unknown>).op : undefined;
	const keys = isObject ? Object.keys(edit as object) : [];
	const label = typeof op === "string" ? `edit ${index + 1} (${op})` : `edit ${index + 1}`;
	const lines = [`${label}: received [${keys.join(", ") || "no keys"}], sent ${describeValue(edit)}`];
	if (op === "add" && !keys.includes("type")) {
		lines.push(`  add needs \`type\` first; this tool's add takes ${ADD_FIELDS.join(", ")}`);
	}
	if (typeof op === "string" && keys.length <= 1) {
		lines.push("  only `op` arrived: a client that validated this call against the tool's `edits` schema drops every property the schema does not declare (trebol#482); resend the full edit objects, or build them in codemode");
	}
	return lines.join("\n");
}

/** The caller edit a rewritten Tern message points at, when it still names one. */
function pointedEdit(message: string): number | undefined {
	const matches = [...message.matchAll(/\bedit (\d+)\b/g)];
	const last = matches.at(-1);
	if (!last) return undefined;
	const index = Number(last[1]) - 1;
	return Number.isInteger(index) && index >= 0 ? index : undefined;
}

/**
 * Frames a Tern edit failure with the context the raw message lacks: which board, how many edits were in
 * the call, the edit Tern complained about as the caller wrote it (not Tern's expanded position), and how
 * to read Tern's own wording. Tern's text is kept verbatim because it is the evidence, and nothing lands,
 * so the corrected call can simply be resent.
 */
export function editFailure(message: string, details: { pane?: number; edits: readonly unknown[] }): string {
	const count = details.edits.length;
	const where = details.pane === undefined ? "the selected board" : `block ${details.pane}`;
	const lines = [`whiteboard edit failed on ${where} (${count} edit${count === 1 ? "" : "s"} in this call, nothing was applied): ${message}`];
	const index = pointedEdit(message);
	const shown = index !== undefined && index < count ? [index] : details.edits.slice(0, 5).map((_, i) => i);
	for (const i of shown) lines.push(`  ${describeEdit(details.edits[i], i)}`);
	if (shown.length < count) lines.push(`  … and ${count - shown.length} more edit${count - shown.length === 1 ? "" : "s"} in the same call`);
	return lines.join("\n");
}

/** Image edits name a file the window reads; make it absolute and prove it exists first. */
export function normalizeEdits(edits: unknown, deps: Pick<Deps, "cwd" | "fileExists">): Array<Record<string, unknown>> {
	if (!Array.isArray(edits) || edits.length === 0) throw new Error("edit needs a non-empty edits list");
	if (edits.length > MAX_EDITS) throw new Error(`edit takes at most ${MAX_EDITS} edits per call`);
	return edits.map((edit, index) => {
		if (!edit || typeof edit !== "object" || Array.isArray(edit) || typeof (edit as any).op !== "string") {
			throw new Error(`edit ${index + 1} must be an object with an op; received ${describeValue(edit)}`);
		}
		const copy = { ...(edit as Record<string, unknown>) };
		// Refuse a stripped `add` here, before a round-trip to the window, and say what actually arrived.
		if (copy.op === "add" && typeof copy.type !== "string") throw new Error(`nothing was sent: ${describeEdit(copy, index)}`);
		if (copy.op === "add" && copy.type === "image") {
			if (typeof copy.svg === "string") {
				if (copy.path !== undefined) throw new Error(`edit ${index + 1} (add image) takes path or svg, not both`);
				if (!/<svg[\s>]/i.test(copy.svg)) throw new Error(`edit ${index + 1} (add image): svg must be <svg> markup`);
				if (copy.svg.length > MAX_SVG_BYTES) throw new Error(`edit ${index + 1} (add image): svg is over ${MAX_SVG_BYTES} bytes`);
				return copy;
			}
			if (typeof copy.path !== "string" || copy.path.length === 0) throw new Error(`edit ${index + 1} (add image) needs a path or svg`);
			const absolute = isAbsolute(copy.path) ? copy.path : resolve(deps.cwd, copy.path);
			if (!deps.fileExists(absolute)) throw new Error(`edit ${index + 1} (add image): ${absolute} does not exist`);
			copy.path = absolute;
		}
		return copy;
	});
}

/** Inline SVG markup cap; a file may be larger but is read the same way. */
export const MAX_SVG_BYTES = 2 * 1024 * 1024;
/** Rasterize at 2x so the picture stays crisp at 100% and when zoomed in once. */
export const SVG_SCALE = 2;
/** Longest side of a rasterized SVG, in pixels. */
export const SVG_MAX_SIDE = 4096;

const RASTER_MAGIC: readonly number[][] = [
	[0x89, 0x50, 0x4e, 0x47], // PNG
	[0xff, 0xd8, 0xff], // JPEG
	[0x47, 0x49, 0x46, 0x38], // GIF
	[0x52, 0x49, 0x46, 0x46], // RIFF (WebP)
];

/** True for SVG text: no raster signature and an <svg element near the start (BOM/XML prolog allowed). */
export function looksLikeSvg(head: Buffer): boolean {
	if (RASTER_MAGIC.some((magic) => magic.every((byte, i) => head[i] === byte))) return false;
	return /<svg[\s>]/i.test(head.subarray(0, 4096).toString("utf8"));
}

/**
 * Turns every SVG image edit into a PNG image edit Tern's `add image` accepts. Returns the temporary
 * files to remove after the edit (Tern copies an inserted picture into the canvas's own assets).
 */
export async function prepareImages(edits: Array<Record<string, unknown>>, deps: Deps): Promise<{ edits: Array<Record<string, unknown>>; temporary: string[] }> {
	const temporary: string[] = [];
	const out: Array<Record<string, unknown>> = [];
	try {
		for (const [index, edit] of edits.entries()) {
			if (edit.op !== "add" || edit.type !== "image") {
				out.push(edit);
				continue;
			}
			let svg: string | undefined;
			let resourcesDir: string | undefined;
			if (typeof edit.svg === "string") {
				svg = edit.svg;
				resourcesDir = deps.cwd;
			} else {
				const bytes = await deps.readFile(String(edit.path));
				if (looksLikeSvg(bytes)) {
					svg = bytes.toString("utf8");
					resourcesDir = dirname(String(edit.path));
				}
			}
			if (svg === undefined) {
				out.push(edit);
				continue;
			}
			let rendered;
			try {
				rendered = await deps.rasterizeSvg(svg, { resourcesDir, scale: SVG_SCALE, maxSide: SVG_MAX_SIDE });
			} catch (error) {
				throw new Error(`edit ${index + 1} (add image): the SVG did not render: ${error instanceof Error ? error.message : String(error)}`);
			}
			await mkdir(deps.requestDir, { recursive: true, mode: 0o700 });
			const png = join(deps.requestDir, `svg-${deps.now().toString(36)}-${randomBytes(4).toString("hex")}.png`);
			await deps.writeFile(png, rendered.png);
			temporary.push(png);
			const { svg: _markup, ...rest } = edit;
			// Page units at 100% are view px, so the SVG's own size is the rendered size over the scale.
			out.push({ ...rest, path: png, ...(rest.w === undefined ? { w: Math.max(1, Math.round((rendered.width / SVG_SCALE) * 100) / 100) } : {}) });
		}
	} catch (error) {
		await Promise.all(temporary.map((path) => deps.removeFile(path).catch(() => undefined)));
		throw error;
	}
	return { edits: out, temporary };
}

// ---- verification ------------------------------------------------------------------------------

export interface Issue {
	kind: "overlap" | "label_overflow" | "outside_view" | "tern_note";
	ids: string[];
	message: string;
}

type Shape = { id: string; type: string; x: number; y: number; w: number; h: number; text?: string; font_size?: number; group?: string };

const CONNECTORS = new Set(["arrow", "line", "group", "ink", "highlight", "curve"]);
const area = (b: Box): number => Math.max(0, b.w) * Math.max(0, b.h);
function overlapArea(a: Box, b: Box): number {
	const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
	const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
	return w > 0 && h > 0 ? w * h : 0;
}
const inside = (inner: Box, outer: Box, slack = 2): boolean =>
	inner.x >= outer.x - slack && inner.y >= outer.y - slack && inner.x + inner.w <= outer.x + outer.w + slack && inner.y + inner.h <= outer.y + outer.h + slack;

/** How much of a shape's box its label may use: a diamond's inscribed box is half, an ellipse's ~70%. */
const LABEL_ROOM: Record<string, number> = { diamond: 0.5, ellipse: 0.7, triangle: 0.5, star: 0.45, hexagon: 0.8, parallelogram: 0.75, cylinder: 0.9 };

/**
 * Problems a person would see in the shapes this edit touched: two shapes overlapping without one
 * framing the other (shapes of one group, and connectors, are exempt), a label longer than its shape,
 * a shape out of the user's view, and Tern's own notes (short arrows, style fields no shape took).
 * Label widths are estimates, so that issue says "may"; overlap and view are exact page boxes.
 */
export function inspectBoard(state: any, touched: ReadonlySet<string>, notes: readonly string[] = []): Issue[] {
	const shapes: Shape[] = Array.isArray(state?.shapes) ? state.shapes : [];
	const issues: Issue[] = notes.map((note) => ({ kind: "tern_note" as const, ids: [], message: String(note) }));
	const solid = shapes.filter((s) => !CONNECTORS.has(s.type) && area(s) > 0);
	const mine = solid.filter((s) => touched.has(s.id));
	const reported = new Set<string>();
	for (const a of mine) {
		for (const b of solid) {
			if (a.id === b.id) continue;
			const key = [a.id, b.id].sort().join(":");
			if (reported.has(key)) continue;
			if (a.group && a.group === b.group) continue;
			const shared = overlapArea(a, b);
			if (shared <= 25 || inside(a, b) || inside(b, a)) continue;
			reported.add(key);
			const pct = Math.round((shared / Math.min(area(a), area(b))) * 100);
			issues.push({ kind: "overlap", ids: [a.id, b.id], message: `${describe(a)} overlaps ${describe(b)} (${pct}% of the smaller)` });
		}
		if (a.text && a.type !== "text" && a.type !== "image") {
			const font = a.font_size ?? 18;
			const room = LABEL_ROOM[a.type] ?? 1;
			const needW = textWidth(a.text, font) + 12;
			const needH = textHeight(a.text, font);
			if (needW > a.w * room * 1.15 && needH > a.h * room) {
				issues.push({ kind: "label_overflow", ids: [a.id], message: `${describe(a)} may be too small for its label (about ${Math.round(needW)}×${Math.round(needH)} needed); resize it or shorten the text` });
			}
		}
	}
	issues.push(...crossings(shapes, solid, touched));
	const view: Box | undefined = state?.view;
	if (view && view.w > 0 && view.h > 0) {
		const out = shapes.filter((s) => touched.has(s.id) && s.type !== "group" && !s.group && area(s) >= 0 && !inside(s, view, 0));
		if (out.length > 0) {
			const unseen = out.filter((s) => overlapArea(s, view) === 0 && !(s.w === 0 || s.h === 0));
			issues.push({
				kind: "outside_view",
				ids: out.map((s) => s.id),
				message: `${out.length} shape(s) ${unseen.length === out.length ? "are" : "are partly"} outside the user's view; add {op:"show", ids:[…]} if they should see them`,
			});
		}
	}
	return issues;
}

/**
 * An arrow or line drawn through a shape it does not join: the reader cannot tell where it goes. Ends
 * are the joined shapes' centres (or the free points). A straight route is one segment and is judged
 * exactly; an elbow is judged on both L-shaped paths it may take, and a curve on its chord, and when
 * only some candidate paths are blocked the issue says "may" instead of staying silent. Shapes of the
 * connector's own group (a chart's markers) and frames around an end are exempt.
 */
function crossings(shapes: Shape[], solid: Shape[], touched: ReadonlySet<string>): Issue[] {
	const byId = new Map(shapes.map((s) => [s.id, s]));
	const issues: Issue[] = [];
	for (const c of shapes as any[]) {
		if (!touched.has(c.id) || (c.type !== "arrow" && c.type !== "line")) continue;
		const end = (shape: string | undefined, point: number[] | undefined): [number, number] | undefined => {
			const s = shape ? byId.get(shape) : undefined;
			if (s) return [s.x + s.w / 2, s.y + s.h / 2];
			return Array.isArray(point) && point.length === 2 ? [point[0]!, point[1]!] : undefined;
		};
		const a = end(c.from_shape, c.from_point);
		const b = end(c.to_shape, c.to_point);
		if (!a || !b) continue;
		const paths: Array<Array<[number, number]>> =
			c.route === "elbow"
				? [
						[a, [b[0], a[1]], b],
						[a, [a[0], b[1]], b],
					]
				: [[a, b]];
		const ends = [c.from_shape, c.to_shape].filter(Boolean).map((id: string) => byId.get(id)).filter(Boolean) as Shape[];
		// Exempt: the ends, the connector's own group, a frame around an end, and what sits inside an end
		// (a sticky's text inside its note): the path necessarily starts or stops through those.
		const obstacles = solid.filter((s) => s.id !== c.from_shape && s.id !== c.to_shape && !(c.group && s.group === c.group) && !ends.some((e) => inside(e, s) || inside(s, e)));
		const hitsPer = paths.map((path) =>
			obstacles.filter((s) => {
				const box = { x: s.x + 2, y: s.y + 2, w: s.w - 4, h: s.h - 4 };
				for (let i = 1; i < path.length; i++) if (segmentHitsBox(path[i - 1]!, path[i]!, box)) return true;
				return false;
			}),
		);
		const blocked = hitsPer.filter((hits) => hits.length > 0);
		if (blocked.length === 0) continue;
		const certain = c.route !== "curve" && blocked.length === paths.length;
		const hit = [...new Map(blocked.flat().map((s) => [s.id, s])).values()];
		const verb = certain ? "runs through" : "may run through";
		const advice = c.route === "elbow" || c.route === "curve" ? "move the shapes so the path between them is clear" : 'move the shapes apart or give it route "curve" or "elbow"';
		issues.push({
			kind: "overlap",
			ids: [c.id, ...hit.map((s) => s.id)],
			message: `${c.type} ${c.id} ${verb} ${hit.slice(0, 3).map(describe).join(", ")}${hit.length > 3 ? ` and ${hit.length - 3} more` : ""}; ${advice}`,
		});
	}
	return issues;
}

/** Liang–Barsky: does the segment a→b pass through the box's interior? */
export function segmentHitsBox(a: [number, number], b: [number, number], box: Box): boolean {
	if (box.w <= 0 || box.h <= 0) return false;
	const dx = b[0] - a[0], dy = b[1] - a[1];
	let t0 = 0, t1 = 1;
	for (const [p, q] of [[-dx, a[0] - box.x], [dx, box.x + box.w - a[0]], [-dy, a[1] - box.y], [dy, box.y + box.h - a[1]]] as const) {
		if (p === 0) {
			if (q < 0) return false;
			continue;
		}
		const r = q / p;
		if (p < 0) t0 = Math.max(t0, r);
		else t1 = Math.min(t1, r);
		if (t0 > t1) return false;
	}
	return true;
}

function describe(shape: Shape): string {
	const label = shape.text ? ` "${shape.text.length > 24 ? `${shape.text.slice(0, 23)}…` : shape.text}"` : "";
	return `${shape.type} ${shape.id}${label}`;
}

/** The edit answer the model reads: refs and compact boxes, not the full style of every shape. */
function compactShapes(shapes: unknown): unknown[] {
	return (Array.isArray(shapes) ? shapes : []).map((s: any) => ({
		id: s.id,
		type: s.type,
		x: s.x,
		y: s.y,
		w: s.w,
		h: s.h,
		...(s.text ? { text: s.text } : {}),
		...(s.group ? { group: s.group } : {}),
	}));
}

type CanvasBlock = { id: number; focused?: boolean; shapes?: number; canUndo?: boolean; canRedo?: boolean; phase?: string };

/** The block a UI-driven op (look, undo, redo) acts on: explicit, else ours, else focused, else the only one. */
export function resolveBlock(state: any, wanted: number | undefined, lastPane: number | undefined): CanvasBlock {
	const blocks: CanvasBlock[] = Array.isArray(state?.canvas_blocks) ? state.canvas_blocks.filter((b: any) => Number.isInteger(b?.id)) : [];
	if (!Array.isArray(state?.canvas_blocks)) throw new Error("This Tern window reports no canvas blocks; whiteboards need the desktop app");
	if (wanted !== undefined) {
		const block = blocks.find((b) => b.id === wanted);
		if (!block) throw new Error(`Block ${wanted} is not an open whiteboard; open ones: ${blocks.map((b) => b.id).join(", ") || "none"}`);
		return block;
	}
	const ours = lastPane !== undefined ? blocks.find((b) => b.id === lastPane) : undefined;
	const chosen = ours ?? blocks.find((b) => b.focused === true) ?? (blocks.length === 1 ? blocks[0] : undefined);
	if (!chosen) {
		throw new Error(blocks.length === 0 ? "No whiteboard is open; use op open" : `Several whiteboards are open (${blocks.map((b) => b.id).join(", ")}); pass pane`);
	}
	return chosen;
}

async function refocus(deps: Deps): Promise<void> {
	if (deps.paneId === undefined) return;
	await deps.tern(["focus", String(deps.paneId)]).catch(() => undefined);
}

async function history(deps: Deps, p: Params, chord: "undo" | "redo"): Promise<ToolResult> {
	const before = resolveBlock(await deps.ctl(["state"]), p.pane, deps.state.lastPane);
	if (chord === "undo" ? before.canUndo === false : before.canRedo === false) {
		return { text: `Nothing to ${chord} on whiteboard ${before.id}.`, details: { pane: before.id, changed: false } };
	}
	// `ctl canvas key` acts on the focused canvas; cx.whiteboard has no history call.
	await deps.tern(["focus", String(before.id)]);
	try {
		const answer = await deps.ctl(["canvas", "key", chord]);
		if (answer?.ok !== true) throw new Error(`Tern could not ${chord}: ${answer?.error ?? "unknown error"}`);
	} finally {
		await refocus(deps);
	}
	const after = resolveBlock(await deps.ctl(["state"]), before.id, undefined);
	const details = { pane: before.id, changed: true, shapes: after.shapes, canUndo: after.canUndo, canRedo: after.canRedo };
	return { text: JSON.stringify(details, null, 2), details };
}

/**
 * After an edit: read the board back, inspect the touched shapes, and picture the block as Tern drew it.
 * Each part reports its own failure instead of failing the edit, which has already landed.
 */
async function verifyEdit(deps: Deps, pane: number | undefined, value: any, answer: any): Promise<ToolResult> {
	const touched = new Set<string>((value?.shapes ?? []).map((s: any) => String(s.id)));
	const verify: any = {};
	let block: number | undefined = pane;
	try {
		const state: any = await bridge(deps, { op: "read", pane, query: { max_shapes: 2000 } });
		block = Number.isInteger(state?.block) ? state.block : pane;
		const issues = inspectBoard(state, touched, value?.notes ?? []);
		verify.ok = issues.length === 0;
		verify.issues = issues;
		verify.view = state?.view;
	} catch (error) {
		verify.ok = false;
		verify.read_error = error instanceof Error ? error.message : String(error);
	}
	let image: ToolResult["image"];
	if (block !== undefined) {
		try {
			const shot = await deps.capture(block, { passive: true });
			if (!("empty" in shot)) {
				image = { data: (await deps.readFile(shot.path)).toString("base64"), mimeType: "image/png" };
				verify.picture = shot.path;
				if (shot.focused) await refocus(deps);
			}
		} catch (error) {
			verify.picture_error = error instanceof Error ? error.message : String(error);
		}
	}
	answer.verify = verify;
	const lead = verify.ok ? "Verified: no layout issues found; check the picture." : `Verify: ${verify.issues?.length ?? 0} issue(s) to fix before this drawing is done.`;
	return { text: `${lead}\n${JSON.stringify(answer, null, 2)}`, details: answer, ...(image ? { image } : {}) };
}

export async function runWhiteboard(p: Params, deps: Deps): Promise<ToolResult> {
	if (!OPS.includes(p.op)) throw new Error(`unknown op ${String(p.op)}`);
	const pane = p.pane ?? deps.state.lastPane;
	switch (p.op) {
		case "setup": {
			const existing = await findPlugin(deps);
			if (existing?.status === "ready") return { text: `${PLUGIN_ID} ${existing.version ?? ""} is already installed and ready.`.replace("  ", " "), details: existing };
			if (!existsSync(join(PLUGIN_DIR, "plugin.toml"))) throw new Error(`The bridge plugin is missing from this checkout (${PLUGIN_DIR})`);
			const out = existing ? await deps.tern(["plugin", "reload", PLUGIN_ID]) : await deps.tern(["plugin", "link", PLUGIN_DIR]);
			deps.state.pluginReadyAt = undefined;
			const after = await findPlugin(deps);
			if (after?.status !== "ready") throw new Error(`Linked, but the plugin is ${after?.status ?? "not listed"}: ${out.trim()}`);
			return { text: `Linked ${PLUGIN_ID} from ${PLUGIN_DIR}; whiteboard ops are ready.`, details: after };
		}
		case "list": {
			const value = await bridge(deps, { op: "list" });
			return { text: JSON.stringify(value, null, 2), details: value };
		}
		case "open": {
			const value: any = await bridge(deps, { op: "open", how: p.how ?? "beside", focus: p.focus ?? false });
			if (Number.isInteger(value?.pane)) deps.state.lastPane = value.pane;
			return { text: JSON.stringify(value, null, 2), details: value };
		}
		case "read": {
			const value = await bridge(deps, { op: "read", pane, query: p.query });
			return { text: JSON.stringify(value, null, 2), details: value };
		}
		case "edit": {
			const written = normalizeEdits(p.edits, deps);
			let placed: unknown[] | undefined;
			let origin: number[] | undefined;
			const apply = async (): Promise<any> => {
				let edits: Array<Record<string, unknown>> = written;
				if (hasComposites(edits)) {
					// Composites need the board to find free space; one read before, never a guess.
					const board: any = await bridge(deps, { op: "read", pane, query: { max_shapes: 2000 } });
					const taken = (board?.shapes ?? []).filter((s: any) => s.type !== "group" && Number.isFinite(s.w)).map((s: any) => ({ x: s.x, y: s.y, w: s.w, h: s.h }));
					const expanded = expandComposites(edits, { view: board?.view, taken });
					edits = expanded.edits as Array<Record<string, unknown>>;
					placed = expanded.placed;
					origin = expanded.origin;
					if (edits.length > MAX_EDITS * 4) throw new Error(`the composites expand to ${edits.length} shapes; split them over several calls`);
				}
				const prepared = await prepareImages(edits as Edit[], deps);
				try {
					return await bridge(deps, { op: "edit", pane, edits: prepared.edits });
				} catch (error) {
					if (!(error instanceof Error)) throw error;
					const message = origin ? originalEditError(error.message, origin, written) : error.message;
					throw new Error(editFailure(message, { pane, edits: written }));
				} finally {
					await Promise.all(prepared.temporary.map((path) => deps.removeFile(path).catch(() => undefined)));
				}
			};
			// Placement is a read-then-choose, so composites serialise per board; a plain edit is one
			// native call and needs no lock.
			const value: any = hasComposites(written) ? await withBoardLock(deps, String(pane ?? "auto"), apply) : await apply();
			const answer: any = { refs: value?.refs ?? {}, shapes: compactShapes(value?.shapes), ...(value?.removed?.length ? { removed: value.removed } : {}), ...(placed ? { placed } : {}) };
			if (p.verify === false) {
				if (value?.notes?.length) answer.notes = value.notes;
				return { text: JSON.stringify(answer, null, 2), details: { ...answer, raw: value } };
			}
			return verifyEdit(deps, pane, value, answer);
		}
		case "look": {
			const block = resolveBlock(await deps.ctl(["state"]), p.pane, deps.state.lastPane);
			// Passive capture never moves focus, so there is nothing to give back.
			const shot = await deps.capture(block.id, { passive: true });
			if ("empty" in shot) return { text: `Whiteboard ${block.id} is empty.`, details: { pane: block.id, empty: true } };
			const png = await deps.readFile(shot.path);
			const details = { pane: block.id, path: shot.path, width: shot.width, height: shot.height, source: shot.source };
			return { text: JSON.stringify(details, null, 2), details, image: { data: png.toString("base64"), mimeType: "image/png" } };
		}
		case "undo":
		case "redo":
			return history(deps, p, p.op);
	}
}

/** A private request directory per user, outside any worktree. */
export function requestDir(env: NodeJS.ProcessEnv = process.env): string {
	const base = env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR.length > 0 ? env.XDG_RUNTIME_DIR : tmpdir();
	let user = "user";
	try {
		user = userInfo().username || user;
	} catch {
		// Containers without a passwd entry: keep the generic name.
	}
	return join(base, `trebol-whiteboard-${user}`);
}

const processState: Deps["state"] = {};

async function execTern(bin: string, args: string[], signal?: AbortSignal): Promise<string> {
	try {
		return (await run(bin, args, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024, signal })).stdout;
	} catch (err: any) {
		if (signal?.aborted) throw new Error(`tern ${args[0]} cancelled`);
		throw new Error(`tern ${args[0]}: ${String(err?.stderr || err?.message).trim()}`);
	}
}

/**
 * resvg, the renderer Tern itself uses for SVG, loaded lazily so a missing native build fails only an
 * SVG edit (with the reason) and never the extension. System fonts are loaded so <text> renders.
 */
export async function rasterizeSvg(svg: string, opts: { resourcesDir?: string; scale: number; maxSide: number }): Promise<{ png: Buffer; width: number; height: number }> {
	let Resvg: any;
	try {
		({ Resvg } = await import("@resvg/resvg-js"));
	} catch (error) {
		throw new Error(`@resvg/resvg-js is not installed for this platform (run npm install in the Trebol checkout): ${error instanceof Error ? error.message : String(error)}`);
	}
	// resvg-js 2.6.2 ignores every fitTo mode (and dpi) once `resourcesDir` is set, which rendered at 1x
	// and halved the inserted size. Relative hrefs are made absolute here instead, so it is never needed.
	const text = opts.resourcesDir ? absolutizeHrefs(svg, opts.resourcesDir) : svg;
	const font = { loadSystemFonts: true, defaultFontFamily: "sans-serif" };
	const probe = new Resvg(text, { font });
	const side = Math.max(probe.width, probe.height);
	if (!(side > 0)) throw new Error("the SVG has no size (give the root width/height or a viewBox)");
	const zoom = Math.min(opts.scale, opts.maxSide / side);
	const image = new Resvg(text, { font, fitTo: { mode: "zoom", value: zoom } }).render();
	// The caller divides by `scale` to get the SVG's own size, whatever zoom the cap forced.
	return { png: image.asPng(), width: probe.width * opts.scale, height: probe.height * opts.scale };
}

/** `href="pic.png"` → `href="/abs/dir/pic.png"`; data:, URLs, fragments and absolute paths are kept. */
export function absolutizeHrefs(svg: string, dir: string): string {
	return svg.replace(/(\s(?:xlink:)?href\s*=\s*)(["'])([^"']*)\2/g, (whole, lead: string, quote: string, value: string) => {
		if (value === "" || value.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(value) || isAbsolute(value)) return whole;
		return `${lead}${quote}${resolve(dir, value)}${quote}`;
	});
}

/** Deps for the live window that runs this process. */
export function realDeps(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Deps {
	const bin = env.TERN_BIN?.trim() || "tern";
	const paneId = Number(env.TERN_PANE);
	const tern = (args: string[]) => execTern(bin, args, signal);
	const ctl = async (args: string[]) => JSON.parse(await tern(["ctl", ...args]));
	const cwd = process.cwd();
	const drawing: DrawingDeps = {
		ctl,
		focus: async (pane) => {
			await tern(["focus", String(pane)]);
		},
		workspace: cwd,
		roots: [cwd],
	};
	return {
		tern,
		ctl,
		paneId: env.TERN_PANE && Number.isInteger(paneId) ? paneId : undefined,
		requestDir: requestDir(env),
		cwd,
		capture: async (pane, opts) => {
			// Let the host take the edit and the window draw it before photographing.
			await ctl(["canvas", "wait"]).catch(() => undefined);
			await new Promise((done) => setTimeout(done, 150));
			const state = await ctl(["state"]);
			const block = (state?.canvas_blocks ?? []).find((b: any) => b?.id === pane);
			if (!block) throw new Error(`whiteboard ${pane} is not open`);
			if (Number(block.shapes ?? 0) < 1) return { empty: true };
			const dir = join(cwd, "artifacts", "tern-whiteboard");
			if (opts?.passive) {
				// Never `captureCanvas` here: it focuses the block (`shootCanvasPane({focus:true})`) and
				// yanks the user's viewport. `capturePreview` is the composer's non-focusing path — the
				// pixel-honest screen shot when our canvas is focused, else the hash-addressed document.
				// The document lags an edit by a few seconds, so poll it briefly rather than focus.
				const deadline = Date.now() + PASSIVE_CAPTURE_WAIT_MS;
				let preview = await capturePreview(drawing, block);
				while (!preview.ok && Date.now() < deadline) {
					await new Promise((done) => setTimeout(done, PASSIVE_CAPTURE_POLL_MS));
					preview = await capturePreview(drawing, block);
				}
				if (!preview.ok) throw new Error(preview.reason);
				await mkdir(dir, { recursive: true });
				const path = join(dir, `${pane}-${Date.now().toString(36)}.png`);
				await writeFile(path, preview.bytes);
				return { path, width: preview.width, height: preview.height, source: preview.source };
			}
			const result = await captureCanvas(drawing, block);
			if (result.status === "empty") return { empty: true };
			if (result.status !== "attached") throw new Error("Tern did not capture the whiteboard");
			return { path: result.path, width: result.width, height: result.height, source: result.source, focused: true };
		},
		readFile: (path) => readFile(path),
		fileExists: (path) => {
			try {
				return statSync(path).isFile();
			} catch {
				return false;
			}
		},
		rasterizeSvg,
		writeFile: (path, bytes, opts) => writeFile(path, bytes, { mode: 0o600, ...(opts?.flag ? { flag: opts.flag } : {}) }),
		removeFile: (path) => rm(path, { force: true }),
		delay: (ms) => new Promise((done) => setTimeout(done, ms)),
		now: () => Date.now(),
		signal,
		state: processState,
	};
}

// High-level whiteboard ops for an idea scratchboard: sticky notes, tables, charts and diagrams.
//
// Each one expands, before the request leaves Pi, into ordinary `cx.whiteboard` edits — rects, text,
// lines, polygons and arrows bound to shapes — then one `group` with the caller's ref. The result is
// native and editable: the user can move the whole table, restyle one bar or retype a cell, and one
// undo removes it. Nothing is a picture. Layout is computed here in page units (one view px at 100%),
// relative to (0, 0), and offset to the caller's x, y or to free space found by `placeIn`.
//
// Text metrics are estimates (Tern does not report glyph widths before a shape exists): measured on
// Tern 0.9.40, an 18 px label is ~0.55 em per character and 1.2 em per line. Verification after the
// edit reads the real boxes back and flags labels that do not fit, so an estimate never goes unchecked.
//
// Colour, measured on 0.9.40: a shape's `color` is its outline AND its label, and its fill is drawn as a
// tint of the outline unless the two match. A solid note therefore needs `color` = `fill` and its words in
// a separate text shape; a pie wedge needs `color` = `fill`. `ink` follows the theme (white when dark), so
// text on a light fill uses a fixed dark hex.

export type Edit = Record<string, unknown>;
export type Box = { x: number; y: number; w: number; h: number };

export const COMPOSITE_OPS = ["sticky", "table", "chart", "diagram"] as const;
export const PALETTE = ["blue", "orange", "green", "violet", "red", "cyan", "pink", "yellow", "emerald", "indigo"] as const;
const CHAR_EM = 0.56;
/** Text on a light sticky fill: fixed, because `ink` turns white in a dark theme. */
const STICKY_TEXT = "#1f2328";
const LINE_EM = 1.25;

export const textWidth = (text: string, fontSize: number): number =>
	Math.max(...String(text).split("\n").map((line) => line.length), 1) * fontSize * CHAR_EM;
export const textHeight = (text: string, fontSize: number): number => String(text).split("\n").length * fontSize * LINE_EM;

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const round = (n: number): number => Math.round(n * 100) / 100;

/** A composite laid out at the origin: its parts, their union box, and the refs a caller may reuse. */
interface Built {
	parts: Edit[];
	box: Box;
}

function shift(edit: Edit, dx: number, dy: number): Edit {
	const out: Edit = { ...edit };
	if (finite(out.x)) out.x = round((out.x as number) + dx);
	if (finite(out.y)) out.y = round((out.y as number) + dy);
	for (const key of ["from_point", "to_point"]) {
		const p = out[key];
		if (Array.isArray(p) && p.length === 2) out[key] = [round(p[0] + dx), round(p[1] + dy)];
	}
	if (Array.isArray(out.points)) out.points = (out.points as number[][]).map(([x, y]) => [round(x! + dx), round(y! + dy)]);
	return out;
}

function unionBox(boxes: Box[]): Box {
	const x = Math.min(...boxes.map((b) => b.x));
	const y = Math.min(...boxes.map((b) => b.y));
	const r = Math.max(...boxes.map((b) => b.x + b.w));
	const bottom = Math.max(...boxes.map((b) => b.y + b.h));
	return { x, y, w: r - x, h: bottom - y };
}

function partBox(edit: Edit): Box | undefined {
	if (Array.isArray(edit.points) && edit.points.length > 0) {
		const pts = edit.points as number[][];
		const xs = pts.map((p) => p[0]!), ys = pts.map((p) => p[1]!);
		return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
	}
	if (Array.isArray(edit.from_point) && Array.isArray(edit.to_point)) {
		const [x1, y1] = edit.from_point as number[], [x2, y2] = edit.to_point as number[];
		return { x: Math.min(x1!, x2!), y: Math.min(y1!, y2!), w: Math.abs(x2! - x1!), h: Math.abs(y2! - y1!) };
	}
	if (finite(edit.x) && finite(edit.y)) {
		const font = finite(edit.font_size) ? (edit.font_size as number) : 18;
		const w = finite(edit.w) ? (edit.w as number) : textWidth(String(edit.text ?? ""), font);
		const h = finite(edit.h) ? (edit.h as number) : textHeight(String(edit.text ?? ""), font);
		return { x: edit.x as number, y: edit.y as number, w, h };
	}
	return undefined;
}

function text(ref: string, x: number, y: number, value: string, opts: { font?: number; w?: number; align?: string; color?: string; bold?: boolean } = {}): Edit {
	const font = opts.font ?? 14;
	return {
		op: "add",
		type: "text",
		ref,
		x: round(x),
		y: round(y),
		text: value,
		font_size: font,
		...(opts.w !== undefined ? { w: round(opts.w), align: opts.align ?? "center" } : {}),
		...(opts.color ? { color: opts.color } : {}),
		...(opts.bold ? { bold: true } : {}),
	};
}

// ---- sticky ------------------------------------------------------------------------------------

function buildSticky(spec: Edit, ref: string): Built {
	const value = String(spec.text ?? "");
	const font = finite(spec.font_size) ? (spec.font_size as number) : 16;
	const w = finite(spec.w) ? (spec.w as number) : Math.min(260, Math.max(160, textWidth(value, font) + 32));
	// Wrapping happens inside the note's width; give it the lines it will need.
	const perLine = Math.max(1, Math.floor((w - 24) / (font * CHAR_EM)));
	const lines = value.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / perLine)), 0);
	const h = finite(spec.h) ? (spec.h as number) : Math.max(100, lines * font * LINE_EM + 36);
	const fill = typeof spec.color === "string" ? spec.color : "yellow";
	return {
		parts: [
			{ op: "add", type: "rect", ref: `${ref}.note`, x: 0, y: 0, w: round(w), h: round(h), fill, color: fill, width: 1 },
			{ op: "add", type: "text", ref: `${ref}.text`, x: 12, y: 12, w: round(w - 24), text: value, font_size: font, color: STICKY_TEXT, align: "left" },
		],
		box: { x: 0, y: 0, w, h },
	};
}

// ---- table -------------------------------------------------------------------------------------

function buildTable(spec: Edit, ref: string): Built {
	const rows = spec.rows;
	if (!Array.isArray(rows) || rows.length === 0 || !rows.every((row) => Array.isArray(row))) throw new Error("table needs rows: a list of rows, each a list of cells");
	if (rows.length > 60) throw new Error("table takes at most 60 rows; split it");
	const cols = Math.max(...rows.map((row) => (row as unknown[]).length));
	if (cols > 16) throw new Error("table takes at most 16 columns");
	const font = finite(spec.font_size) ? (spec.font_size as number) : 15;
	const header = spec.header !== false;
	const cell = (r: number, c: number): string => {
		const value = (rows[r] as unknown[])[c];
		return value === undefined || value === null ? "" : String(value);
	};
	const given = Array.isArray(spec.col_widths) ? (spec.col_widths as unknown[]) : [];
	const widths = Array.from({ length: cols }, (_, c) =>
		finite(given[c]) ? (given[c] as number) : Math.min(320, Math.max(64, ...rows.map((_, r) => textWidth(cell(r, c), font) + 28))),
	);
	const rowH = (r: number): number => Math.max(font * 2.2, ...Array.from({ length: cols }, (_, c) => textHeight(cell(r, c), font) + 16));
	const parts: Edit[] = [];
	let y = 0;
	if (typeof spec.title === "string" && spec.title) {
		parts.push(text(`${ref}.title`, 0, 0, spec.title, { font: font + 3, bold: true }));
		y = (font + 3) * LINE_EM + 10;
	}
	const top = y;
	for (let r = 0; r < rows.length; r++) {
		const h = rowH(r);
		let x = 0;
		for (let c = 0; c < cols; c++) {
			const isHeader = header && r === 0;
			parts.push({
				op: "add",
				type: "rect",
				ref: `${ref}.r${r}c${c}`,
				x: round(x),
				y: round(y),
				w: round(widths[c]!),
				h: round(h),
				text: cell(r, c),
				font_size: font,
				width: 1,
				color: "slate",
				fill: isHeader ? "pale slate" : r % 2 === 0 && header ? "paper" : "none",
				...(isHeader ? { bold: true } : {}),
			});
			x += widths[c]!;
		}
		y += h;
	}
	return { parts, box: { x: 0, y: 0, w: widths.reduce((a, b) => a + b, 0), h: y } };
}

// ---- chart -------------------------------------------------------------------------------------

/** Round a positive maximum up to 1, 2, 2.5 or 5 times a power of ten, so axis labels read cleanly. */
export function niceMax(value: number): number {
	return niceTicks(value).max;
}

/** An axis from zero in at most six steps of 1, 2 or 5 times a power of ten (24 → 5, 10, 15, 20, 25). */
export function niceTicks(value: number): { step: number; max: number; ticks: number[] } {
	if (!(value > 0)) return { step: 1, max: 1, ticks: [1] };
	// The finest 1-2-5 step that needs at most six ticks: 24 → 5s (five ticks), 14 → 5s (three).
	const power = 10 ** Math.floor(Math.log10(value / 6));
	const step = [1, 2, 5, 10, 20, 50].map((m) => m * power).find((candidate) => Math.ceil(value / candidate - 1e-9) <= 6)!;
	const max = Math.ceil(value / step - 1e-9) * step;
	const ticks: number[] = [];
	for (let t = step; t <= max + step / 2; t += step) ticks.push(round(t));
	return { step, max, ticks };
}

const label = (n: number): string => (Math.abs(n) >= 1000 ? Number(n.toPrecision(4)).toLocaleString("en-US") : String(round(n)));

type Series = { name?: string; values: number[]; color?: string };

function chartSeries(spec: Edit): Series[] {
	const raw: unknown[] = Array.isArray(spec.series) ? (spec.series as unknown[]) : Array.isArray(spec.values) ? [{ values: spec.values }] : [];
	const series = raw.map((s: any, i) => {
		if (!s || !Array.isArray(s.values) || !s.values.every(finite)) throw new Error(`chart series ${i + 1} needs numeric values`);
		return { name: typeof s.name === "string" ? s.name : undefined, values: s.values as number[], color: typeof s.color === "string" ? s.color : PALETTE[i % PALETTE.length] };
	});
	if (series.length === 0) throw new Error("chart needs values (one series) or series [{name, values}]");
	return series;
}

function buildChart(spec: Edit, ref: string): Built {
	const kind = spec.kind ?? "bar";
	if (kind !== "bar" && kind !== "line" && kind !== "pie") throw new Error("chart kind is bar, line or pie");
	const series = chartSeries(spec);
	const n = Math.max(...series.map((s) => s.values.length));
	const labels: string[] = Array.from({ length: n }, (_, i) => (Array.isArray(spec.labels) && spec.labels[i] !== undefined ? String(spec.labels[i]) : String(i + 1)));
	const W = finite(spec.w) ? (spec.w as number) : 520;
	const H = finite(spec.h) ? (spec.h as number) : 320;
	const parts: Edit[] = [];
	let top = 0;
	if (typeof spec.title === "string" && spec.title) {
		parts.push(text(`${ref}.title`, 0, 0, spec.title, { font: 18, bold: true, w: W }));
		top = 18 * LINE_EM + 12;
	}
	if (kind === "pie") return buildPie(spec, ref, series[0]!, labels, W, H, top, parts);

	const values = series.flatMap((s) => s.values);
	if (values.some((v) => v < 0)) throw new Error("bar and line charts here start at zero; negative values are not supported");
	const { max, ticks } = niceTicks(Math.max(...values, 0));
	const tickW = Math.max(...ticks.map((t) => textWidth(label(t), 12))) + 18;
	const axisW = tickW + 8;
	const legendH = series.length > 1 || series[0]!.name ? 26 : 0;
	const plot = { x: axisW, y: top + 8, w: W - axisW, h: H - top - 8 - 26 - legendH };
	if (plot.h < 60 || plot.w < 60) throw new Error("chart is too small for its labels; give a larger w and h");
	const yOf = (v: number): number => plot.y + plot.h - (v / max) * plot.h;

	// Grid and value axis: four quiet lines with their values, then the base line.
	for (const [i, t] of ticks.entries()) {
		const y = yOf(t);
		parts.push({ op: "add", type: "line", ref: `${ref}.grid${i}`, from_point: [plot.x, round(y)], to_point: [plot.x + plot.w, round(y)], color: "light slate", width: 1, dash: "dotted" });
		parts.push(text(`${ref}.tick${i}`, 0, y - 9, label(t), { font: 12, w: tickW, align: "right", color: "slate" }));
	}
	parts.push({ op: "add", type: "line", ref: `${ref}.base`, from_point: [plot.x, round(plot.y + plot.h)], to_point: [plot.x + plot.w, round(plot.y + plot.h)], color: "slate", width: 1.5 });

	const slot = plot.w / n;
	labels.forEach((name, i) => parts.push(text(`${ref}.label${i}`, plot.x + slot * i, plot.y + plot.h + 6, name, { font: 12, w: slot, color: "slate" })));

	if (kind === "bar") {
		const groupW = slot * 0.7;
		const barW = groupW / series.length;
		series.forEach((s, k) =>
			s.values.forEach((v, i) => {
				const x = plot.x + slot * i + (slot - groupW) / 2 + barW * k;
				const h = Math.max(1, (v / max) * plot.h);
				parts.push({ op: "add", type: "rect", ref: `${ref}.s${k}b${i}`, x: round(x), y: round(plot.y + plot.h - h), w: round(Math.max(2, barW - 2)), h: round(h), fill: s.color, color: s.color, width: 1 });
				if (series.length === 1 || barW >= 28) parts.push(text(`${ref}.s${k}v${i}`, x - 10, plot.y + plot.h - h - 18, label(v), { font: 11, w: barW + 20 }));
			}),
		);
	} else {
		series.forEach((s, k) => {
			const pts = s.values.map((v, i) => [round(plot.x + slot * i + slot / 2), round(yOf(v))] as [number, number]);
			for (let i = 1; i < pts.length; i++) {
				parts.push({ op: "add", type: "line", ref: `${ref}.s${k}l${i}`, from_point: pts[i - 1], to_point: pts[i], color: s.color, width: 3 });
			}
			pts.forEach(([x, y], i) => {
				parts.push({ op: "add", type: "ellipse", ref: `${ref}.s${k}p${i}`, x: x - 5, y: y - 5, w: 10, h: 10, fill: s.color, color: s.color, width: 1 });
				if (series.length === 1) parts.push(text(`${ref}.s${k}v${i}`, x - 30, y - 24, label(s.values[i]!), { font: 11, w: 60 }));
			});
		});
	}
	if (legendH) legend(parts, ref, series, 0, H - legendH + 6);
	return { parts, box: { x: 0, y: 0, w: W, h: H } };
}

function legend(parts: Edit[], ref: string, series: Series[], x0: number, y: number): void {
	let x = x0;
	series.forEach((s, k) => {
		const name = s.name ?? `Series ${k + 1}`;
		parts.push({ op: "add", type: "rect", ref: `${ref}.key${k}`, x: round(x), y: round(y + 3), w: 12, h: 12, fill: s.color, color: s.color, width: 1 });
		parts.push(text(`${ref}.keyl${k}`, x + 18, y, name, { font: 12 }));
		x += 18 + textWidth(name, 12) + 22;
	});
}

function buildPie(spec: Edit, ref: string, s: Series, labels: string[], W: number, H: number, top: number, parts: Edit[]): Built {
	if (s.values.some((v) => v < 0)) throw new Error("pie values must not be negative");
	const total = s.values.reduce((a, b) => a + b, 0);
	if (!(total > 0)) throw new Error("pie needs a positive total");
	const legendW = Math.max(...labels.map((l, i) => textWidth(`${l} ${Math.round((s.values[i]! / total) * 100)}%`, 13))) + 34;
	const r = Math.max(40, Math.min((W - legendW - 24) / 2, (H - top - 8) / 2));
	const cx = r, cy = top + 8 + r;
	let angle = -Math.PI / 2;
	s.values.forEach((v, i) => {
		const sweep = (v / total) * Math.PI * 2;
		if (sweep <= 0) return;
		const color = PALETTE[i % PALETTE.length]!;
		if (sweep >= Math.PI * 2 - 1e-9) {
			parts.push({ op: "add", type: "ellipse", ref: `${ref}.w${i}`, x: 0, y: round(cy - r), w: round(r * 2), h: round(r * 2), fill: color, color, width: 1 });
		} else {
			const steps = Math.max(2, Math.ceil(sweep / (Math.PI / 36)));
			const points: number[][] = [[round(cx), round(cy)]];
			for (let k = 0; k <= steps; k++) {
				const a = angle + (sweep * k) / steps;
				points.push([round(cx + Math.cos(a) * r), round(cy + Math.sin(a) * r)]);
			}
			parts.push({ op: "add", type: "polygon", ref: `${ref}.w${i}`, points, fill: color, color, width: 1 });
		}
		angle += sweep;
	});
	const lx = r * 2 + 24;
	labels.forEach((name, i) => {
		const y = top + 8 + i * 22;
		const color = PALETTE[i % PALETTE.length]!;
		parts.push({ op: "add", type: "rect", ref: `${ref}.key${i}`, x: lx, y: round(y + 3), w: 12, h: 12, fill: color, color, width: 1 });
		parts.push(text(`${ref}.keyl${i}`, lx + 18, y, `${name} ${Math.round(((s.values[i] ?? 0) / total) * 100)}%`, { font: 13 }));
	});
	return { parts, box: { x: 0, y: 0, w: Math.max(W, lx + legendW), h: Math.max(H, top + 8 + labels.length * 22) } };
}

// ---- diagram -----------------------------------------------------------------------------------

type Node = { id: string; label: string; shape: string; fill?: string };

/** Longest-path layers over the edges, with back edges (cycles) ignored so every node gets a layer. */
export function layers(nodes: string[], edges: Array<[string, string]>): Map<string, number> {
	const out = new Map<string, string[]>();
	for (const id of nodes) out.set(id, []);
	for (const [a, b] of edges) if (out.has(a) && out.has(b) && a !== b) out.get(a)!.push(b);
	// Drop back edges found by DFS, so the rest is a DAG.
	const state = new Map<string, 0 | 1 | 2>();
	const forward = new Map<string, string[]>(nodes.map((id) => [id, []]));
	const visit = (id: string): void => {
		state.set(id, 1);
		for (const next of out.get(id)!) {
			if (state.get(next) === 1) continue;
			forward.get(id)!.push(next);
			if (!state.get(next)) visit(next);
		}
		state.set(id, 2);
	};
	for (const id of nodes) if (!state.get(id)) visit(id);
	const rank = new Map<string, number>(nodes.map((id) => [id, 0]));
	// Relax in topological order: at most |nodes| passes over a DAG.
	for (let pass = 0; pass < nodes.length; pass++) {
		let changed = false;
		for (const id of nodes) for (const next of forward.get(id)!) {
			if (rank.get(next)! < rank.get(id)! + 1) {
				rank.set(next, rank.get(id)! + 1);
				changed = true;
			}
		}
		if (!changed) break;
	}
	return rank;
}

const NODE_SHAPES = new Set(["rect", "ellipse", "diamond", "pill", "hexagon", "parallelogram", "cylinder", "triangle", "star"]);

function buildDiagram(spec: Edit, ref: string): { built: Built; arrows: Edit[] } {
	const rawNodes = spec.nodes;
	if (!Array.isArray(rawNodes) || rawNodes.length === 0) throw new Error("diagram needs nodes [{id, label?, shape?, fill?}]");
	if (rawNodes.length > 80) throw new Error("diagram takes at most 80 nodes");
	const nodes: Node[] = rawNodes.map((n: any, i) => {
		const id = typeof n === "string" ? n : String(n?.id ?? "");
		if (!id) throw new Error(`diagram node ${i + 1} needs an id`);
		const shape = typeof n?.shape === "string" ? n.shape : "rect";
		if (!NODE_SHAPES.has(shape)) throw new Error(`diagram node ${id}: shape is one of ${[...NODE_SHAPES].join(", ")}`);
		return { id, label: typeof n?.label === "string" ? n.label : id, shape, ...(typeof n?.fill === "string" ? { fill: n.fill } : {}) };
	});
	const ids = new Set(nodes.map((n) => n.id));
	if (ids.size !== nodes.length) throw new Error("diagram node ids must be unique");
	const rawEdges: any[] = Array.isArray(spec.edges) ? (spec.edges as any[]) : [];
	for (const [i, e] of rawEdges.entries()) {
		if (!ids.has(String(e?.from)) || !ids.has(String(e?.to))) throw new Error(`diagram edge ${i + 1} must join two node ids (from, to)`);
	}
	const rank = layers(nodes.map((n) => n.id), rawEdges.map((e) => [String(e.from), String(e.to)]));
	const font = 16;
	const size = new Map(nodes.map((n) => {
		const grow = n.shape === "diamond" ? 1.6 : n.shape === "ellipse" ? 1.3 : 1;
		return [n.id, { w: round(Math.max(120, (textWidth(n.label, font) + 36) * grow)), h: round(Math.max(56, (textHeight(n.label, font) + 24) * (n.shape === "diamond" ? 1.5 : 1))) }];
	}));
	const across = spec.direction === "down";
	const byRank = new Map<number, Node[]>();
	for (const n of nodes) byRank.set(rank.get(n.id)!, [...(byRank.get(rank.get(n.id)!) ?? []), n]);
	const ranks = [...byRank.keys()].sort((a, b) => a - b);
	// Room for the longest edge label between ranks, so a label never sits on a node.
	const longestLabel = Math.max(0, ...rawEdges.map((e) => (typeof e?.label === "string" ? textWidth(e.label, 14) : 0)));
	const gapMain = finite(spec.gap) ? (spec.gap as number) : Math.max(110, (across ? 0 : longestLabel) + 70);
	const gapCross = 48;
	// Each rank is a column (direction right) or a row (down); ranks are centred on the widest one.
	const extent = (group: Node[]): number => group.reduce((sum, n) => sum + (across ? size.get(n.id)!.w : size.get(n.id)!.h), 0) + gapCross * (group.length - 1);
	const widest = Math.max(...ranks.map((r) => extent(byRank.get(r)!)));
	const parts: Edit[] = [];
	let main = 0;
	for (const r of ranks) {
		const group = byRank.get(r)!;
		const thick = Math.max(...group.map((n) => (across ? size.get(n.id)!.h : size.get(n.id)!.w)));
		let cross = (widest - extent(group)) / 2;
		for (const n of group) {
			const { w, h } = size.get(n.id)!;
			const x = across ? cross : main + (thick - w) / 2;
			const y = across ? main + (thick - h) / 2 : cross;
			parts.push({ op: "add", type: n.shape, ref: `${ref}.${n.id}`, x: round(x), y: round(y), w, h, text: n.label, font_size: font, ...(n.fill ? { fill: n.fill } : {}) });
			cross += (across ? w : h) + gapCross;
		}
		main += thick + gapMain;
	}
	const arrows: Edit[] = rawEdges.map((e, i) => ({
		op: "add",
		type: "arrow",
		ref: `${ref}.e${i}`,
		from_shape: `${ref}.${e.from}`,
		to_shape: `${ref}.${e.to}`,
		...(typeof e.label === "string" && e.label ? { text: e.label } : {}),
		// An edge back to the same or an earlier rank would run over the forward arrow: curve it.
		...(typeof e.route === "string" ? { route: e.route } : rank.get(String(e.to))! <= rank.get(String(e.from))! ? { route: "curve" } : {}),
		...(typeof e.dash === "string" ? { dash: e.dash } : {}),
	}));
	const boxes = parts.map(partBox).filter((b): b is Box => b !== undefined);
	return { built: { parts, box: unionBox(boxes) }, arrows };
}

// ---- placement and expansion -------------------------------------------------------------------

const intersects = (a: Box, b: Box, pad = 0): boolean =>
	a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;

/**
 * Free space for a w×h box: the first spot, row by row inside the user's view, clear of every
 * existing box by `margin`; else just below all content, so a new item never lands on another.
 */
export function placeIn(view: Box | undefined, taken: Box[], w: number, h: number, margin = 40): { x: number; y: number } {
	const area = view && view.w > 0 && view.h > 0 ? view : { x: 0, y: 0, w: 1200, h: 800 };
	const step = 20;
	for (let y = area.y + margin; y + h <= area.y + area.h - margin; y += step) {
		for (let x = area.x + margin; x + w <= area.x + area.w - margin; x += step) {
			const candidate = { x, y, w, h };
			if (!taken.some((b) => intersects(candidate, b, margin))) return { x, y };
		}
	}
	if (taken.length === 0) return { x: area.x + margin, y: area.y + margin };
	const all = unionBox(taken);
	return { x: Math.max(area.x + margin, all.x), y: all.y + all.h + margin * 2 };
}

let counter = 0;

/**
 * Expands composite ops into native edits; other edits pass through untouched, in order. `taken` is
 * the boxes already on the board (from a read); placed composites join it so two in one call never
 * overlap. Each composite ends in one `group` that carries the caller's ref (default `<op>-<n>`).
 */
export function expandComposites(edits: Edit[], board: { view?: Box; taken: Box[] }): { edits: Edit[]; placed: Array<{ ref: string; op: string; box: Box }>; origin: number[] } {
	const out: Edit[] = [];
	/** For each expanded edit, the index of the edit the caller wrote: Tern's errors name expanded ones. */
	const origin: number[] = [];
	/** Composite ref → the one shape an arrow may attach to (Tern refuses arrows to groups). */
	const anchors = new Map<string, string | null>();
	const placed: Array<{ ref: string; op: string; box: Box }> = [];
	const taken = [...board.taken];
	for (const [index, edit] of edits.entries()) {
		const op = String(edit.op);
		if (!(COMPOSITE_OPS as readonly string[]).includes(op)) {
			out.push(retarget(edit, anchors, index));
			origin.push(index);
			continue;
		}
		const ref = typeof edit.ref === "string" && edit.ref ? edit.ref : `${op}-${++counter}`;
		let built: Built;
		let arrows: Edit[] = [];
		try {
			if (op === "sticky") built = buildSticky(edit, ref);
			else if (op === "table") built = buildTable(edit, ref);
			else if (op === "chart") built = buildChart(edit, ref);
			else ({ built, arrows } = buildDiagram(edit, ref));
		} catch (error) {
			throw new Error(`edit ${index + 1} (${op}): ${error instanceof Error ? error.message : String(error)}`);
		}
		const { box } = built;
		const at = finite(edit.x) && finite(edit.y) ? { x: edit.x as number, y: edit.y as number } : placeIn(board.view, taken, box.w, box.h);
		const dx = at.x - box.x, dy = at.y - box.y;
		const finalBox = { x: at.x, y: at.y, w: box.w, h: box.h };
		taken.push(finalBox);
		placed.push({ ref, op, box: finalBox });
		const parts = built.parts.map((part) => shift(part, dx, dy));
		out.push(...parts, ...arrows);
		for (let k = 0; k < parts.length + arrows.length; k++) origin.push(index);
		const members = [...parts, ...arrows].map((part) => String(part.ref));
		anchors.set(ref, op === "sticky" ? `${ref}.note` : null);
		// A single shape needs no group; it keeps the caller's ref by being renamed in place.
		if (members.length === 1) {
			out[out.length - 1] = { ...out[out.length - 1], ref };
		} else {
			out.push({ op: "group", ids: members, ref });
			origin.push(index);
		}
	}
	// An item placed where the user cannot see it is shown: the board is shared, and an unseen sketch is
	// as good as missing. Only items placed by this call, and only when one falls outside the view.
	const view = board.view;
	const outside = view ? placed.filter((p) => !contains(view, p.box)) : [];
	if (outside.length > 0) {
		// Show the new items with a margin, and extra room at the bottom where Tern's toolbar floats over
		// the canvas: an exact fit put the lowest row under it.
		const all = unionBox(placed.map((p) => p.box));
		out.push({ op: "show", x: round(all.x - 60), y: round(all.y - 60), w: round(all.w + 120), h: round(all.h + 180) });
		origin.push(edits.length - 1);
	}
	return { edits: out, placed, origin };
}

const ANCHOR_HINT: Record<string, string> = {
	table: "a cell, e.g. <ref>.r0c0",
	chart: "a part such as <ref>.title",
	diagram: "a node, e.g. <ref>.<node id>",
};

/** Arrows naming a composite attach to its anchor shape; one with no anchor is refused with the ref to use. */
function retarget(edit: Edit, anchors: ReadonlyMap<string, string | null>, index: number): Edit {
	if (edit.op !== "add" || (edit.type !== "arrow" && edit.type !== "line")) return edit;
	const out = { ...edit };
	for (const key of ["from_shape", "to_shape"] as const) {
		const target = out[key];
		if (typeof target !== "string" || !anchors.has(target)) continue;
		const anchor = anchors.get(target);
		if (!anchor) {
			const kind = Object.keys(ANCHOR_HINT).find((k) => target.startsWith(`${k}-`)) ?? "diagram";
			throw new Error(`edit ${index + 1} (add ${edit.type}): ${target} is a group and arrows cannot attach to a group; attach to ${ANCHOR_HINT[kind]!.replace("<ref>", target)}`);
		}
		out[key] = anchor;
	}
	return out;
}

/** Rewrites Tern's "edit N" (an expanded position) to the caller's own edit number and op. */
export function originalEditError(message: string, origin: readonly number[], edits: readonly Edit[]): string {
	return message.replace(/\bedit (\d+)/, (whole, n: string) => {
		const index = origin[Number(n) - 1];
		if (index === undefined) return whole;
		const op = String(edits[index]?.op);
		return (COMPOSITE_OPS as readonly string[]).includes(op) ? `edit ${index + 1} (${op}, its part ${n})` : `edit ${index + 1}`;
	});
}

const contains = (outer: Box, inner: Box): boolean =>
	inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;

export function hasComposites(edits: Edit[]): boolean {
	return edits.some((edit) => (COMPOSITE_OPS as readonly string[]).includes(String(edit.op)));
}

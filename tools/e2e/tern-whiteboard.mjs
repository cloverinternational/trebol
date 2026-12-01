#!/usr/bin/env node
// Live check of the agent `whiteboard` tool against the real Tern window running this pane.
//   node --experimental-strip-types tools/e2e/tern-whiteboard.mjs [--keep]
// Needs TERN_PANE and the trebol-whiteboard plugin (linked by op "setup" when missing). Opens its own
// whiteboard, draws a labelled diagram with an image, reads it back, looks at it, proves a failing edit
// lands nothing, undoes and redoes one step, draws composites (sticky, table, charts, diagram), proves
// verification catches a planted crossing and clears after the fix, then closes the board unless --keep.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realDeps, runWhiteboard } from "../../.pi/lib/tern/whiteboard.ts";
import { encodePng, pngSize } from "../../.pi/lib/tern/png-crop.ts";

if (!process.env.TERN_PANE) {
	console.error("SKIP: TERN_PANE is not set (run inside a Tern pane)");
	process.exit(2);
}
const keep = process.argv.includes("--keep");
const deps = realDeps(process.env);
const step = (name, ok, extra = "") => {
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
	if (!ok) process.exitCode = 1;
};

const setup = await runWhiteboard({ op: "setup" }, deps);
step("plugin ready", true, setup.text);

const opened = await runWhiteboard({ op: "open" }, deps);
const pane = opened.details.pane;
step("open", Number.isInteger(pane), `pane ${pane}`);
try {
	// A generated PNG (a green square with a white diagonal) so the image path is always exercised.
	const image = join(mkdtempSync(join(tmpdir(), "wb-e2e-")), "square.png");
	const rgba = Buffer.alloc(64 * 64 * 4);
	for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) rgba.set(Math.abs(x - y) < 3 ? [255, 255, 255, 255] : [24, 120, 60, 255], (y * 64 + x) * 4);
	writeFileSync(image, encodePng({ width: 64, height: 64, rgba }));
	const edits = [
		{ op: "add", type: "rect", x: 0, y: 0, w: 160, h: 60, text: "Pi agent", ref: "pi", fill: "sky" },
		{ op: "add", type: "ellipse", x: 0, y: 0, w: 160, h: 60, text: "Tern", ref: "tern" },
		{ op: "add", type: "diamond", x: 0, y: 0, w: 160, h: 80, text: "Whiteboard", ref: "wb" },
		{ op: "layout", ids: ["pi", "tern", "wb"], axis: "horizontal", gap: 140, x: 40, y: 40 },
		{ op: "add", type: "arrow", from_shape: "pi", to_shape: "tern", text: "tern open" },
		{ op: "add", type: "arrow", from_shape: "tern", to_shape: "wb", text: "cx.whiteboard" },
		{ op: "add", type: "text", x: 40, y: 180, text: "Drawn by the e2e check" },
	];
	edits.push({ op: "add", type: "image", path: image, x: 40, y: 230, w: 60 });
	// SVG: Tern's add image refuses it; the tool rasterizes it with resvg first (file and inline markup).
	edits.push({ op: "add", type: "image", path: ".pi/lib/tern/assets/trebol-shamrock.svg", x: 140, y: 230, w: 60, ref: "svgfile" });
	edits.push({
		op: "add",
		type: "image",
		ref: "svginline",
		x: 240,
		y: 230,
		svg: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60"><rect x="1" y="1" width="198" height="58" rx="12" fill="#1f6feb"/><text x="100" y="38" font-size="22" text-anchor="middle" fill="white" font-family="sans-serif">SVG inline</text></svg>',
	});
	const edited = await runWhiteboard({ op: "edit", pane, edits }, deps);
	step("edit refs", ["pi", "tern", "wb", "svgfile", "svginline"].every((ref) => typeof edited.details.refs?.[ref] === "string"));
	const inline = edited.details.shapes.find((s) => s.id === edited.details.refs.svginline);
	step("inline SVG keeps its own size", inline?.type === "image" && inline.w === 200 && inline.h === 60, `${inline?.w}x${inline?.h}`);

	const read = await runWhiteboard({ op: "read", pane }, deps);
	const types = read.details.shapes.map((s) => s.type);
	step("read back", read.details.shapes.length === edits.filter((e) => e.op === "add").length, types.join(","));
	const arrow = read.details.shapes.find((s) => s.type === "arrow");
	step("arrow bound to shapes", arrow?.from_shape === edited.details.refs.pi && arrow?.to_shape === edited.details.refs.tern);

	let failed = "";
	try {
		await runWhiteboard({ op: "edit", pane, edits: [{ op: "add", type: "rect", x: 0, y: 0, w: 10, h: 10 }, { op: "move", id: "ffffffffffffffff", dx: 1 }] }, deps);
	} catch (error) {
		failed = String(error.message);
	}
	const afterFail = await runWhiteboard({ op: "read", pane }, deps);
	step("failing edit lands nothing", failed.length > 0 && afterFail.details.shapes.length === read.details.shapes.length, failed.split("\n")[0]);

	const look = await runWhiteboard({ op: "look", pane }, deps);
	const size = look.image ? pngSize(Buffer.from(look.image.data, "base64")) : { width: 0, height: 0 };
	step("look returns a PNG", size.width > 100 && size.height > 100, `${size.width}x${size.height} via ${look.details.source}`);

	const undo = await runWhiteboard({ op: "undo", pane }, deps);
	step("undo removes the edit step", undo.details.changed === true && undo.details.shapes === 0, `shapes ${undo.details.shapes}`);
	const redo = await runWhiteboard({ op: "redo", pane }, deps);
	step("redo restores it", redo.details.shapes === read.details.shapes.length, `shapes ${redo.details.shapes}`);

	// Scratchboard: composites expand to native shapes, land in free space and are verified with a picture.
	const scratch = await runWhiteboard({
		op: "edit",
		pane,
		edits: [
			{ op: "sticky", ref: "idea", text: "Scratch idea" },
			{ op: "table", ref: "tbl", rows: [["Op", "Native"], ["table", "yes"], ["chart", "yes"]] },
			{ op: "chart", ref: "bars", kind: "bar", labels: ["a", "b", "c"], values: [2, 15, 24], title: "Bars" },
			{ op: "chart", ref: "pie", kind: "pie", labels: ["x", "y"], values: [1, 3] },
			{ op: "diagram", ref: "flow", nodes: ["ask", "draw", "check"], edges: [{ from: "ask", to: "draw" }, { from: "draw", to: "check" }, { from: "check", to: "draw", label: "fix" }] },
			{ op: "add", type: "arrow", from_shape: "idea", to_shape: "flow.ask", route: "curve" },
		],
	}, deps);
	const placedRefs = scratch.details.placed?.map((p) => p.ref) ?? [];
	step("composites placed and grouped", ["idea", "tbl", "bars", "pie", "flow"].every((r) => placedRefs.includes(r) && typeof scratch.details.refs?.[r] === "string"), placedRefs.join(","));
	const boxes = scratch.details.placed.map((p) => p.box);
	const apart = boxes.every((a, i) => boxes.every((b, j) => i === j || a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y));
	step("composites do not overlap each other", apart);
	step("every edit is verified with a picture", Boolean(scratch.image) && Array.isArray(scratch.details.verify?.issues), [scratch.text.split("\n")[0], ...scratch.details.verify.issues.map((i) => i.message)].join(" / "));

	// Concurrency: three simultaneous composite placements must serialise on the board lock, not
	// read the same free-space snapshot and stack on one slot (the bug the lock fixes).
	const concurrent = await Promise.all(
		[
			{ op: "edit", pane, verify: false, edits: [{ op: "sticky", ref: "k1", text: "one" }] },
			{ op: "edit", pane, verify: false, edits: [{ op: "sticky", ref: "k2", text: "two" }] },
			{ op: "edit", pane, verify: false, edits: [{ op: "sticky", ref: "k3", text: "three" }] },
		].map((p) => runWhiteboard(p, deps)),
	);
	const race = concurrent.map((r) => r.details.placed?.[0]?.box);
	const stacked = race.some((a, i) => race.some((b, j) => i !== j && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h));
	step("concurrent placements serialise (no stacking)", race.length === 3 && !stacked, JSON.stringify(race));

	// A planted problem must be caught, and fixing it must clear it.
	const planted = await runWhiteboard({
		op: "edit",
		pane,
		edits: [
			{ op: "add", type: "rect", ref: "pa", x: 3000, y: 3000, w: 100, h: 50, text: "A" },
			{ op: "add", type: "rect", ref: "pb", x: 3400, y: 3000, w: 100, h: 50, text: "B" },
			{ op: "add", type: "ellipse", ref: "pm", x: 3200, y: 3000, w: 60, h: 50 },
			{ op: "add", type: "arrow", from_shape: "pa", to_shape: "pb" },
		],
	}, deps);
	const kinds = planted.details.verify.issues.map((i) => i.kind);
	step("verify catches a crossing arrow and an off-view shape", kinds.includes("overlap") && kinds.includes("outside_view"), kinds.join(","));
	const fixed = await runWhiteboard({ op: "edit", pane, edits: [{ op: "move", id: planted.details.refs.pm, dy: 200 }, { op: "show", ids: [planted.details.refs.pa, planted.details.refs.pb, planted.details.refs.pm] }] }, deps);
	step("the fix verifies clean", fixed.details.verify.ok === true, JSON.stringify(fixed.details.verify.issues));
} finally {
	if (!keep && Number.isInteger(pane)) execFileSync(process.env.TERN_BIN || "tern", ["close", String(pane)]);
}

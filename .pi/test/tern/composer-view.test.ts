import { describe, expect, it } from "vitest";
import { composerNodes, contextThresholds, formatCount, modelDisplayName, workingNodes } from "../../lib/tern/composer-view.ts";
import { parseGitStatus } from "../../lib/tern/git-facts.ts";

const find = (nodes: any[], id: string): any => {
	for (const n of nodes) {
		if (n.id === id) return n;
		const hit = n.c && find(n.c, id);
		if (hit) return hit;
	}
	return undefined;
};

describe("OMP composer port", () => {
	it("formats counts like OMP's De()", () => {
		expect([999, 1500, 1000, 200_000, 1_200_000, 25_000_000].map(formatCount)).toEqual(["999", "1.5K", "1K", "200K", "1.2M", "25M"]);
	});

	it("uses OMP's context thresholds", () => {
		expect(contextThresholds(200_000)).toEqual({ warn: 0.5, bad: 0.9 });
		expect(contextThresholds(1_000_000)).toEqual({ warn: 0.15, bad: 0.5 });
	});

	it("drops the Claude prefix from model names like OMP", () => {
		expect(modelDisplayName({ id: "claude-haiku", name: "Claude Haiku 4.5" })).toBe("Haiku 4.5");
		expect(modelDisplayName({ id: "gpt-x" })).toBe("gpt-x");
	});

	it("draws the turn as omp's Spindle working row, not as a clock in the bar", () => {
		const [col] = composerNodes({ draft: "", busy: true });
		expect(find([col], "composer-turn")).toBeUndefined();
		const [hud] = workingNodes({ turnAgeMs: 4200, shimmer: true });
		expect(hud.p?.role).toBe("omp.hud.activity");
		const row = find([hud], "working")!;
		expect(row.p?.role).toBe("omp.working");
		// The starburst must be a direct child of the working row: only then does Tern paint the Spindle mark.
		expect(row.c?.[0]).toMatchObject({ k: "spinner", p: { style: "starburst" } });
		expect(row.c?.map((n) => n.id)).toEqual(["working-spin", "working-age", "working-sep", "working-label"]);
		// Tern counts the timer on from `age`, so no ticking frame is needed.
		expect(find([hud], "working-age")?.p).toMatchObject({ age: 4200, format: "short" });
		expect(find([hud], "working-label")).toMatchObject({ k: "shimmer", p: { role: "omp.working.label", spans: [{ t: "Working…", s: "muted" }] } });
		// A turn whose start was never observed gets no invented clock; a terminal without shimmer gets text.
		const [plain] = workingNodes({});
		expect(find([plain], "working-age")).toBeUndefined();
		expect(find([plain], "working-label")?.k).toBe("text");
	});

	it("mirrors OMP's dock frame for the same facts", () => {
		const [col] = composerNodes({
			draft: "",
			busy: false,
			context: { tokens: 36_000, window: 200_000, compactAt: 85 },
			model: "Haiku 5.5",
			effortKind: true,
			git: { branch: "main", staged: 0, unstaged: 2, untracked: 26 },
		});
		expect(col.p.role).toBe("omp.editor");
		expect(col.c.map((n: any) => n.p.role)).toEqual(["omp.composer.context", "omp.composer.line", "omp.composer.bar"]);
		const ctx = find([col], "ctx");
		expect(ctx.p).toMatchObject({ label: "18%", total: "200K", thresholds: { warn: 0.5, bad: 0.9 }, marks: [{ at: 0.85, icon: "context.compaction" }] });
		expect(find([col], "composer-bar").c.map((n: any) => n.p.role)).toEqual(["omp.composer.model", "omp.composer.extras", "omp.composer.usage", "omp.composer.send"]);
		expect(find([col], "git").p.spans.map((s: any) => s.t).join("")).toBe("main *2 ?26");
		expect(find([col], "usage").p.text).toBe("");
	});

	it("puts Tern's plus before the editor as the drawing affordance", () => {
		const [col] = composerNodes({ draft: "hello", busy: false });
		const line = find([col], "composer-line")!;
		expect(line.c.map((n: any) => n.id)).toEqual(["composer-add", "composer"]);
		expect(find([col], "composer-add").p).toMatchObject({
			name: "plus",
			role: "pi.composer.drawing",
			actions: { click: "drawing.attach" },
		});
		// The editor keeps its own identity and the typed draft.
		expect(find([col], "composer").p.text).toBe("hello");
	});

	it("shows the live drawing preview only while drawn, with its send path", () => {
		expect(find(composerNodes({ draft: "", busy: false }), "drawing-preview")).toBeUndefined();
		const [col] = composerNodes({ draft: "", busy: false, drawing: { shapes: 3, image: { blob: "b1", width: 30, height: 40 } } });
		const row = find([col], "drawing-preview");
		expect(row?.k).toBe("row");
		expect(find([row], "drawing-preview.img")?.p).toMatchObject({ blob: "b1", w: 30, h: 40, alt: "Whiteboard drawing" });
		expect(find([row], "drawing-preview.facts")?.p.text).toBe("3 shapes · live");
		expect(find([row], "drawing-preview.send")?.p).toMatchObject({ text: "Attach drawing", variant: "primary", actions: { click: "drawing.send" } });
		expect(find([row], "drawing-preview.hide")?.p).toMatchObject({ text: "Hide", actions: { click: "drawing.discard" } });
		// The preview reads as one column of things going with the message: it sits above the editor line.
		const ids = col.c.map((n: any) => n.id);
		expect(ids.indexOf("drawing-preview")).toBeLessThan(ids.indexOf("composer-line"));
	});

	it("draws a live take as a native waveform strip directly above the editor", () => {
		const levels = [0, 0.2, 0.9, 0.42];
		const [col] = composerNodes({
			draft: "",
			busy: false,
			wave: { levels, elapsedMs: 65_000, modelState: "ready", microphoneStopped: false },
		});
		expect(col.c.map((n: any) => n.p.role)).toEqual(["pi.composer.wave", "omp.composer.line", "omp.composer.bar"]);
		const chart = find([col], "composer-wave-chart");
		expect(chart.p).toMatchObject({
			kind: "bars",
			size: "sm",
			token: "accent",
			grow: 1,
			series: levels.map((value) => ({ value })),
		});
		expect(find([col], "composer-wave-meta").p.text).toBe("1:05");
	});

	it("omits the waveform row when nothing is recording", () => {
		const [col] = composerNodes({ draft: "", busy: false });
		expect(find([col], "composer-wave")).toBeUndefined();
		expect(col.c.map((n: any) => n.p.role)).toEqual(["omp.composer.line", "omp.composer.bar"]);
	});

	it("collapses the waveform to readable columns and shortens its facts on a phone-width bar", () => {
		const levels = Array.from({ length: 96 }, (_, index) => index / 95);
		const [col] = composerNodes({
			draft: "",
			busy: false,
			compact: true,
			wave: { levels, elapsedMs: 7000, modelState: "loading" },
		});
		const series = find([col], "composer-wave-chart").p.series as Array<{ value: number }>;
		expect(series).toHaveLength(48);
		// Buckets keep each pair's peak, so the envelope's shape survives the collapse.
		expect(series[0].value).toBeCloseTo(1 / 95);
		expect(series.at(-1)?.value).toBe(1);
		expect(find([col], "composer-wave-meta").p.text).toBe("0:07");
	});

	it("folds the effort glyph into the model chip when Tern has the effort kind, else a separate chip", () => {
		const base = { draft: "", busy: false, model: "M", thinking: "high" };
		expect(find(composerNodes({ ...base, effortKind: true }), "model-effort")?.k).toBe("effort");
		const plain = composerNodes({ ...base, effortKind: false });
		expect(find(plain, "model-icon")?.k).toBe("icon");
		expect(find(plain, "effort")?.p.role).toBe("omp.composer.effort");
	});

	it("swaps send for Stop while running, and shows real cost", () => {
		const nodes = composerNodes({ draft: "", busy: true, effortKind: false, cost: 0.134 });
		expect(find(nodes, "stop")?.p.role).toBe("omp.composer.stop");
		expect(find(nodes, "send")).toBeUndefined();
		expect(find(nodes, "usage").p.text).toBe("$0.13");
		expect(find(nodes, "composer-col").p.tone).toBe("pending");
	});

	it("turns the keycap into a labelled Send touch target on a phone-width bar", () => {
		const nodes = composerNodes({
			draft: "hello",
			busy: false,
			compact: true,
			model: "Haiku 5.5",
			cost: 0.42,
			git: { branch: "main", staged: 0, unstaged: 2, untracked: 0 },
			backgroundable: true,
		});
		expect(find(nodes, "send")?.p).toMatchObject({ role: "pi.composer.send", text: "Send", actions: { click: "submit" } });
		// Secondary facts move out rather than clipping the primary action; the context meter above stays.
		expect(find(nodes, "git")).toBeUndefined();
		expect(find(nodes, "usage")).toBeUndefined();
		expect(find(nodes, "composer-background")).toBeUndefined();
		expect(find(nodes, "composer-bar").c.map((n: any) => n.p.role)).toEqual(["omp.composer.model", "omp.composer.extras", "pi.composer.send"]);
	});

	it("parses git status --porcelain -b", () => {
		expect(parseGitStatus("## main...origin/main [ahead 1]\n M a\nM  b\nMM c\n?? d\n")).toEqual({ branch: "main", staged: 2, unstaged: 2, untracked: 1 });
		expect(parseGitStatus("## No commits yet on dev\n")).toEqual({ branch: "dev", staged: 0, unstaged: 0, untracked: 0 });
		expect(parseGitStatus("## HEAD (no branch)\n")?.branch).toBeUndefined();
		expect(parseGitStatus("")).toBeUndefined();
	});

	it("counts an unmerged file once, and never as staged work", () => {
		// Real output from a scratch repo mid-merge: one conflicted file, unmerged in both columns.
		expect(parseGitStatus("## main\nUU both.txt\n")).toEqual({ branch: "main", staged: 0, unstaged: 1, untracked: 0 });
		// The other unmerged pairs are conflicts too; only a clean "A " / "M " is staged work.
		expect(parseGitStatus("## main\nAU added.txt\nDD gone.txt\n")).toEqual({ branch: "main", staged: 0, unstaged: 2, untracked: 0 });
		// The bar must not show a green "+n" for a conflict: nothing there can be committed as-is.
		const git = parseGitStatus("## main\nUU both.txt\n");
		const seg = find(composerNodes({ draft: "", busy: false, effortKind: false, git }), "git")!;
		expect(seg.p.spans.map((s: any) => s.t).join("")).toBe("main *1");
		// One conflicted file keeps the branch dirty, so the seg stays warning-toned and is never dropped.
		expect(seg.p.tone).toBe("warning");
	});
});

describe("OMP composer fact parity", () => {
	it("tones a dirty git seg warning and gives every fact OMP's click action", () => {
		const nodes = composerNodes({ draft: "", busy: false, effortKind: false, model: "M", context: { tokens: 1, window: 10 }, git: { branch: "main", staged: 0, unstaged: 1, untracked: 0 } });
		expect(find(nodes, "git").p).toMatchObject({ tone: "warning", actions: { click: "git.open" } });
		expect(find(nodes, "ctx").p.actions).toEqual({ click: "status.context" });
		expect(find(nodes, "model").p.actions).toEqual({ click: "model.select" });
		// A chip that cannot act is a label: a click that only writes "unavailable" into the transcript is a trap.
		const inert = composerNodes({ draft: "", busy: false, effortKind: false, model: "M", modelSelectable: false });
		expect(find(inert, "model").p.actions).toBeUndefined();
		expect(find(nodes, "usage").p.actions).toEqual({ click: "status.cost" });
		const clean = composerNodes({ draft: "", busy: false, effortKind: false, git: { branch: "main", staged: 0, unstaged: 0, untracked: 0 } });
		expect(find(clean, "git").p.tone).toBeUndefined();
	});
});

describe("composer running-work pulse", () => {
	const facts = (over: Record<string, unknown> = {}) => ({ draft: "", busy: false, effortKind: false, ...over });

	it("sits directly after the git facts in the same slot, and costs no space when work is idle", () => {
		const withWork = composerNodes(facts({
			git: { branch: "main", staged: 0, unstaged: 1, untracked: 0 },
			work: { running: 1, queued: 0, newest: "npm test" },
		}));
		const extras = find(withWork, "extras");
		expect(extras.c.map((n: any) => n.id)).toEqual(["git", "work"]);
		// No work fact, or a phone-width bar, means no node at all — not an empty pulse.
		expect(find(composerNodes(facts()), "work")).toBeUndefined();
		expect(find(composerNodes(facts({ work: { running: 1, queued: 0, newest: "x" }, compact: true })), "work")).toBeUndefined();
	});

	it("shows one counted pulse that Tern clocks, opens the sheet on click, and never floats a card", () => {
		const nodes = composerNodes(facts({ work: { running: 1, queued: 2, newest: "npm test" } }));
		const work = find(nodes, "work");
		expect(work.p).toMatchObject({ role: "pi.composer.work", actions: { click: "bg.open=all" } });
		// The spinner is Tern's own kind: it is clocked by the host, so Pi sends no frames for it.
		expect(find(nodes, "work-pulse")).toMatchObject({ k: "spinner", p: { style: "orbit", tone: "info" } });
		expect(find(nodes, "work-count").p.text).toBe("3");
		expect(find(nodes, "work-now").p.text).toBe(" · npm test");
		// The bar's status band clips its own children, so a hover card there could never paint.
		expect(find(nodes, "work-card")).toBeUndefined();
		// The pulse carries no per-job rows: the sheet is the only place a list is drawn.
		expect(work.c.map((n: any) => n.id)).toEqual(["work-pulse", "work-count", "work-now"]);
	});

	it("draws no name to reveal when the store never published one", () => {
		const nodes = composerNodes(facts({ work: { running: 2, queued: 0 } }));
		expect(find(nodes, "work-count").p.text).toBe("2");
		expect(find(nodes, "work-now")).toBeUndefined();
	});
});

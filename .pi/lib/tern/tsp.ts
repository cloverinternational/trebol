// Minimal Tern Surface Protocol (TSP) v1 adapter: wire encoding, handshake
// detection, a single inline surface with credit-based flow control, and a
// pure projection from transcript messages to TSP nodes. Written from the
// captured docs in docs/reference/tern-site/protocol/. Not wired into Pi.

export const ESC = "\x1b";
export const ST = "\x1b\\";
export const PROTOCOL_VERSION = 1;
export const APC_LIMIT = 65536;
const DEFAULT_CREDITS = 2;

export interface TspNode {
	id: string;
	k: string;
	p?: Record<string, unknown>;
	c?: TspNode[];
}

export interface TspMessage {
	verb: string;
	body: Record<string, unknown>;
}

export interface TernCapabilities {
	term: string;
	ver: string;
	kinds: string[];
	features: string[];
	apc: number;
	credits: number;
	/** The pane's width in columns at handshake time; `resize` events update it. */
	cols?: number;
}

export type TspWriter = (data: string) => void;

export function encodeTsp(verb: string, body: unknown): string {
	return encodeTspJson(verb, JSON.stringify(body));
}

function encodeTspJson(verb: string, json: string): string {
	const bytes = utf8Length(json);
	if (bytes > APC_LIMIT) {
		throw new RangeError(`TSP ${verb} body is ${bytes} bytes; chunking is not implemented (limit ${APC_LIMIT})`);
	}
	return `${ESC}_tsp;${verb};${json}${ST}`;
}

let chunkCounter = 0;

// Splits an oversized body into chunk messages (`c=<id>`, `m=1` on all but the last).
// Splits only where the next byte cannot begin a parameter-shaped segment, per transport.md.
export function encodeTspChunks(verb: string, body: unknown, limit: number = APC_LIMIT): string[] {
	const json = JSON.stringify(body);
	// Stringified once: a resumed session's first frame is megabytes, and every pass over it is felt.
	if (utf8Length(json) <= limit) return [encodeTspJson(verb, json)];
	const id = `k${++chunkCounter}`;
	const pieces = splitJson(json, limit);
	return pieces.map((piece, i) => {
		const more = i < pieces.length - 1 ? "m=1;" : "";
		return `${ESC}_tsp;${verb};c=${id};${more}${piece}${ST}`;
	});
}

// `b` carries a base64 blob (transport.md#blobs). Base64 contains no `;`, so any split is chunk-safe.
export function encodeTspBlob(id: string, mime: string, base64: string, limit: number = APC_LIMIT): string[] {
  const meta = `id=${id};mime=${mime};`;
  const room = Math.max(1, limit - 256);
  if (base64.length <= room) return [`${ESC}_tsp;b;${meta}${base64}${ST}`];
  const cid = `k${++chunkCounter}`;
  const pieces: string[] = [];
  for (let at = 0; at < base64.length; at += room) pieces.push(base64.slice(at, at + room));
  return pieces.map((piece, i) => {
    const more = i < pieces.length - 1 ? "m=1;" : "";
    const head = i === 0 ? meta : "";
    return `${ESC}_tsp;b;c=${cid};${more}${head}${piece}${ST}`;
  });
}

function utf8Length(s: string): number {
	return Buffer.byteLength(s, "utf8");
}

// UTF-8 size of the code point starting at `i` and how many UTF-16 units it spans, without allocating. A lone
// surrogate encodes as U+FFFD (3 bytes), as TextEncoder does.
function codePointBytes(s: string, i: number): [bytes: number, units: number] {
	const c = s.charCodeAt(i);
	if (c < 0x80) return [1, 1];
	if (c < 0x800) return [2, 1];
	if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
		const d = s.charCodeAt(i + 1);
		if (d >= 0xdc00 && d <= 0xdfff) return [4, 2];
	}
	return [3, 1];
}

// A chunk body must not begin with a parameter-shaped segment (`name=value;`), since the
// terminal would parse it as a parameter and drop it. See transport.md#chunking.
function isSafeSplit(json: string, at: number): boolean {
	if (at >= json.length) return true;
	const code = json.charCodeAt(at);
	if (code >= 0xdc00 && code <= 0xdfff) return false;
	const semi = json.indexOf(";", at);
	const segment = semi < 0 ? json.slice(at) : json.slice(at, semi);
	return !/^[A-Za-z0-9_-]+=/.test(segment);
}

function splitJson(json: string, limit: number): string[] {
	const out: string[] = [];
	let start = 0;
	while (start < json.length) {
		let end = start;
		let bytes = 0;
		while (end < json.length) {
			const [size, units] = codePointBytes(json, end);
			if (bytes + size > limit) break;
			bytes += size;
			end += units;
		}
		if (end < json.length) {
			let e = end;
			while (e > start && !isSafeSplit(json, e)) e -= 1;
			if (e === start) throw new RangeError(`TSP body has no safe chunk boundary within ${limit} bytes`);
			end = e;
		}
		out.push(json.slice(start, end));
		start = end;
	}
	return out;
}

// Terminal → program framings: APC everywhere, and OSC 877 through a Windows ConPTY, whose input parser drops
// APC (protocol/transport.md#windows). OSC 877 may end with ST or BEL; both are accepted on every platform.
const INPUT_STARTS = [`${ESC}_tsp;`, `${ESC}]877;tsp;`] as const;
const BEL = "\x07";

// The first complete-or-partial message start at or after `from`.
function nextStart(buffer: string, from: number): { at: number; osc: boolean; prefix: string } | null {
	let best: { at: number; osc: boolean; prefix: string } | null = null;
	for (const prefix of INPUT_STARTS) {
		const at = buffer.indexOf(prefix, from);
		if (at >= 0 && (!best || at < best.at)) best = { at, osc: prefix !== INPUT_STARTS[0], prefix };
	}
	return best;
}

// End of a message body (index of its terminator) and the terminator's length; -1 when not yet complete.
function messageEnd(buffer: string, from: number, osc: boolean): { at: number; len: number } {
	const st = buffer.indexOf(ST, from);
	const bel = osc ? buffer.indexOf(BEL, from) : -1;
	if (bel >= 0 && (st < 0 || bel < st)) return { at: bel, len: 1 };
	return { at: st, len: ST.length };
}

// `<verb>[;key=value]*;<json>` → message. Parameters (chunking metadata) are skipped; JSON is the rest.
function parseInner(inner: string): TspMessage | null {
	const m = /^([A-Za-z]);((?:[A-Za-z0-9_-]+=[^;]*;)*)([\s\S]*)$/.exec(inner);
	if (!m) return null;
	try {
		const body: unknown = JSON.parse(m[3]!);
		return isRecord(body) ? { verb: m[1]!, body } : null;
	} catch {
		// Malformed bodies are ignored, as Tern would report them as error events.
		return null;
	}
}

// Separates complete TSP messages (APC or OSC 877) from key input in a raw read buffer.
// An unterminated message or a partial message prefix is held back as `rest`.
export function splitInput(buffer: string): { messages: TspMessage[]; keys: string; rest: string } {
	const messages: TspMessage[] = [];
	let keys = "";
	let i = 0;
	while (i < buffer.length) {
		const start = nextStart(buffer, i);
		keys += buffer.slice(i, start ? start.at : buffer.length);
		if (!start) break;
		const bodyAt = start.at + start.prefix.length;
		const end = messageEnd(buffer, bodyAt, start.osc);
		if (end.at < 0) return { messages, keys, rest: buffer.slice(start.at) };
		const msg = parseInner(buffer.slice(bodyAt, end.at));
		if (msg) messages.push(msg);
		i = end.at + end.len;
	}
	let rest = "";
	const lastEsc = keys.lastIndexOf(ESC);
	const tail = lastEsc >= 0 ? keys.slice(lastEsc) : "";
	if (tail && INPUT_STARTS.some((p) => p.startsWith(tail) && tail.length < p.length)) {
		rest = tail;
		keys = keys.slice(0, lastEsc);
	}
	return { messages, keys, rest };
}

// Hello query followed by DA1; a terminal that speaks TSP answers before DA1.
export function helloQuery(app: string, features: string[] = []): string {
	return `${encodeTsp("q", { q: "hello", v: [PROTOCOL_VERSION], app, features })}${ESC}[c`;
}

// Program features the Pi runner's hello advertises, the same set OMP's does. edit: Tern keeps a native
// selection in editor/input fields (a click places the caret; drag, double/triple click and ⌘A or Ctrl+A select)
// and reports changes as `edit` events; undo: ⌘Z/Ctrl+Z arrives as an `undo` event; send: atomic prompts into a
// `sendable` composer. PiTernBridge.handle applies all three.
export const PI_TSP_FEATURES = ["edit", "undo", "send"] as const;

const DA1_RE = /\x1b\[\?[\d;]*c/;

// Every complete TSP message in `input`, in either input framing.
export function parseTspMessages(input: string): TspMessage[] {
	return splitInput(input).messages;
}

// Returns capabilities only when a v1 hello reply precedes a DA1 answer.
// A DA1 answer with no preceding hello means no TSP: the caller keeps its own renderer.
export function detectTern(input: string): TernCapabilities | null {
	const da1 = DA1_RE.exec(input);
	if (!da1) return null;
	const before = input.slice(0, da1.index);
	const hello = parseTspMessages(before).find((m) => m.verb === "r" && m.body.r === "hello");
	if (!hello) return null;
	const b = hello.body;
	// The reply's `v` is the single version Tern picked from our list.
	if (b.v !== PROTOCOL_VERSION) return null;
	return {
		term: typeof b.term === "string" ? b.term : "",
		ver: typeof b.ver === "string" ? b.ver : "",
		kinds: stringArray(b.kinds),
		features: stringArray(b.features),
		apc: typeof b.apc === "number" ? b.apc : APC_LIMIT,
		credits: typeof b.credits === "number" && b.credits > 0 ? b.credits : DEFAULT_CREDITS,
		// The width the pane already has. A pane that opens on a phone never resizes, so this is the only
		// chance the surface gets to draw at the width it will actually be seen at.
		...(typeof b.cols === "number" && b.cols > 0 ? { cols: b.cols } : {}),
	};
}

// Multiplexers swallow APC strings and Tern disables TSP on request; do not probe then.
export function shouldProbe(env: Record<string, string | undefined>): boolean {
	if (env.TERN_TSP === "0") return false;
	return !env.TMUX && !env.STY && !env.ZELLIJ;
}

// Keyed diff between the last applied children and the next children. Matching is by id and kind
// over a shared prefix; growing text becomes a `text append`, other prop changes a `set`, and the
// remaining tail is deleted and re-added in order. Streaming therefore costs only the new bytes.
// Children are matched by id, never by position. A positional diff re-adds every sibling after an insert or a
// removal, which destroys the state the terminal keeps per node (a local fold, an ansi scroll position, a
// highlighted block) and repaints the whole tail of a work card every time a step settles. Instead: delete what
// is gone, diff a matched id in place, add new ids at the end, then move the children that ended up out of order
// (protocol `move id parent before`).
export function diffChildren(parent: string, prev: TspNode[], next: TspNode[]): unknown[] {
	const ops: unknown[] = [];
	const prevById = new Map<string, TspNode>();
	for (const child of prev) if (!prevById.has(child.id)) prevById.set(child.id, child);
	const nextIds = new Set(next.map((child) => child.id));
	for (const child of prev) if (!nextIds.has(child.id)) ops.push(["del", child.id]);
	// The order the terminal now holds: the survivors in their old order, then the new children in next order.
	const order = prev.filter((child) => nextIds.has(child.id)).map((child) => child.id);
	const kinds = new Map<string, string>();
	for (const child of prev) kinds.set(child.id, child.k);
	for (const child of next) {
		const old = prevById.get(child.id);
		if (old && old.k === child.k) {
			ops.push(...diffNode(old, child));
			continue;
		}
		// A new id, or an id whose kind changed: the terminal cannot re-k the node, so replace it.
		if (old) {
			ops.push(["del", child.id]);
			const at = order.indexOf(child.id);
			if (at >= 0) order.splice(at, 1);
		}
		ops.push(["add", child.id, parent, null, child]);
		order.push(child.id);
	}
	// Usually nothing moved; checking that is O(n), while the placement loop below is O(n²) on indexOf.
	if (order.length === next.length && order.every((id, i) => id === next[i]!.id)) return ops;
	// Place from the end, so each move's `before` sibling is already final.
	for (let i = next.length - 1; i >= 0; i -= 1) {
		const id = next[i]!.id;
		const at = order.indexOf(id);
		if (at === i) continue;
		if (at < 0) continue;
		ops.push(["move", id, parent, i + 1 < next.length ? next[i + 1]!.id : null]);
		order.splice(at, 1);
		order.splice(i, 0, id);
	}
	return ops;
}

function diffNode(prev: TspNode, next: TspNode): unknown[] {
	// Projections reuse unchanged subtrees by reference (settled transcript segments), so an identical object
	// means an identical subtree and costs nothing to diff.
	if (prev === next) return [];
	// Compare this node's own kind and props, never the whole subtree: JSON of a
	// node includes its children, so the old early return re-serialised every
	// descendant at every level — quadratic in transcript size on every render
	// and the reason diffing 20 nodes could take milliseconds.
	const pp = prev.p ?? {};
	const np = next.p ?? {};
	const ops: unknown[] = [];
	const { text: pt, ...pRest } = pp;
	const { text: nt, ...nRest } = np;
	if (
		typeof pt === "string" &&
		typeof nt === "string" &&
		nt.length > pt.length &&
		nt.startsWith(pt) &&
		JSON.stringify(pRest) === JSON.stringify(nRest)
	) {
		ops.push(["text", next.id, "append", nt.slice(pt.length)]);
	} else if (JSON.stringify(pp) !== JSON.stringify(np)) {
		const props: Record<string, unknown> = {};
		for (const key of Object.keys(pp)) if (!(key in np)) props[key] = null;
		// Local host state (notably collapse) must not be reset by unrelated updates.
		for (const key of Object.keys(np)) {
			if (JSON.stringify(pp[key]) !== JSON.stringify(np[key])) props[key] = np[key];
		}
		if (Object.keys(props).length > 0) ops.push(["set", next.id, props]);
	}
	ops.push(...diffChildren(next.id, prev.c ?? [], next.c ?? []));
	return ops;
}

export interface TspView {
	main: TspNode[];
	dock: TspNode[];
	layer: TspNode[];
	focus?: string;
	reveal?: string;
}

// One inline surface with `main` (transcript), `dock` (composer) and `layer` (overlays above both)
// regions. While credit is exhausted
// only the newest view is kept; each frame is diffed against the last view Tern acknowledged applying.
export class TernInlineSurface {
	readonly #write: TspWriter;
	readonly #id: string;
	readonly #credits: number;
	readonly #apc: number;
	#opened = false;
	#seq = 0;
	#acked = 0;
	#sent: TspView | null = null;
	#pending: TspView | null = null;

	constructor(write: TspWriter, id: string, credits: number = DEFAULT_CREDITS, apc: number = APC_LIMIT) {
		this.#write = write;
		this.#id = id;
		this.#credits = credits;
		this.#apc = apc;
	}

	/**
	 * Opens the pane as omp's chat surface: `role: "omp.session"` implies `chat: true`, so Tern draws the user's
	 * chat style (Reader / Spine / Console) — sans prose, mono code, the reader column, the floating composer and
	 * its intro — and treats the pane as an agent (prompt marks, `cx.agents`). This is exactly what omp sends.
	 */
	open(title?: string): void {
		if (this.#opened) return;
		this.#write(encodeTsp("o", { id: this.#id, mode: "inline", role: "omp.session", ...(title ? { title } : {}) }));
		this.#opened = true;
	}

	stylesheet(name: string, css: string): void {
		if (!this.#opened) throw new Error("TernInlineSurface.stylesheet called before open");
		if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("Invalid TSP stylesheet name");
		for (const chunk of encodeTspChunks("s", { sf: this.#id, name, css }, this.#apc)) this.#write(chunk);
	}

	render(main: TspNode[], dock: TspNode[] = [], focus?: string, layer: TspNode[] = [], reveal?: string): void {
		if (!this.#opened) throw new Error("TernInlineSurface.render called before open");
		this.#pending = { main, dock, layer, focus, reveal };
		this.#flush(false);
	}

	// Ack messages are `{ev:"ack", sf, s}`; `s` is the highest frame applied and drawn.
	handleEvent(msg: TspMessage): void {
		if (msg.verb !== "e" || msg.body.ev !== "ack" || msg.body.sf !== this.#id) return;
		if (typeof msg.body.s !== "number") return;
		this.#acked = Math.max(this.#acked, msg.body.s);
		this.#flush(false);
	}

	close(keep = false): void {
		if (!this.#opened) return;
		this.#flush(true);
		this.#write(encodeTsp("x", { id: this.#id, keep }));
		this.#opened = false;
	}

	/** The view the last frame was diffed to (what Tern holds once it applies every sent frame). Test oracle. */
	get sent(): TspView | null {
		return this.#sent;
	}

	#flush(force: boolean): void {
		if (!this.#pending) return;
		if (!force && this.#seq - this.#acked >= this.#credits) return;
		const view = this.#pending;
		this.#pending = null;
		const ops = this.#ops(view);
		// An empty frame still advances the baseline, so the next diff compares against the current objects and
		// its reference-equality skip applies.
		if (ops.length === 0) { this.#sent = view; return; }
		this.#seq += 1;
		for (const chunk of encodeTspChunks("f", { sf: this.#id, s: this.#seq, ops }, this.#apc)) this.#write(chunk);
		this.#sent = view;
	}

	#ops(view: TspView): unknown[] {
		const sent = this.#sent;
		const ops: unknown[] = [];
		if (!sent) {
			ops.push(["add", "main", this.#id, null, { id: "main", k: "col", c: [] }]);
			ops.push(["add", "dock", this.#id, null, { id: "dock", k: "col", c: [] }]);
			ops.push(["add", "layer", this.#id, null, { id: "layer", k: "col", c: [] }]);
		}
		ops.push(...diffChildren("main", sent?.main ?? [], view.main));
		ops.push(...diffChildren("dock", sent?.dock ?? [], view.dock));
		ops.push(...diffChildren("layer", sent?.layer ?? [], view.layer));
		if (view.focus && view.focus !== sent?.focus) ops.push(["focus", view.focus]);
		if (view.reveal && view.reveal !== sent?.reveal) ops.push(["reveal", view.reveal, "nearest"]);
		return ops;
	}
}

export interface TranscriptMessage {
	id: string;
	role: "user" | "assistant" | "system";
	text: string;
	streaming?: boolean;
	/** The session's folder: Run on a shell fence in a reply runs there instead of the pane's folder. */
	cwd?: string;
}

// omp's message roles, so Tern's chat skin draws them: `omp.user` (chatPart prompt) is the user's bubble and a
// scrollbar mark, `omp.assistant` (chatPart reply) is the plain answer Carly and `cx.agents` read.
export function projectTranscript(messages: TranscriptMessage[]): TspNode[] {
	return messages.map((m) => {
		const id = `msg-${m.id}`;
		if (m.role === "user") return {
			id, k: "card", p: { role: "omp.user", tone: "user" },
			c: [{ id: `${id}.body`, k: "md", p: { text: m.text } }],
		};
		if (m.role === "assistant") return {
			id, k: "col", p: { role: "omp.assistant" },
			c: [{ id: `${id}.body`, k: "md", p: { text: m.text, stream: m.streaming === true, ...(m.cwd ? { cwd: m.cwd } : {}) } }],
		};
		return { id, k: "md", p: { text: m.text } };
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

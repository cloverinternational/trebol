/** Minimal Hoja (Linear-compatible GraphQL) client for /claw. Credentials are the canonical `HOJA_*` pair
 *  (`HOJA_TOKEN`, `HOJA_API_URL`); the `LINEAR_*` names are deprecated aliases that are still consulted so
 *  existing deployments keep working, but they never win over the canonical names. The token is never placed
 *  in errors, logs or results. Project names decide the team: every Hoja project belongs to exactly one team,
 *  and the assignee must be a member of that team. */
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal; redirect?: "error" }) => Promise<{ status: number; text(): Promise<string> }>;
/** Credential names in precedence order: canonical first, deprecated alias second. Only a missing (or blank)
 *  canonical value falls through to the alias, so a session that exports only `HOJA_*` is never left unconfigured. */
export const HOJA_TOKEN_VARS = ["HOJA_TOKEN", "LINEAR_TOKEN"] as const;
export const HOJA_URL_VARS = ["HOJA_API_URL", "LINEAR_API_URL"] as const;
/** There is deliberately no default endpoint. The former default `https://hoja.clover4.app/graphql` answers
 *  404/521, and the shared `https://app.hoja.work/graphql` answers 401 "Authentication required" for a *valid*
 *  API token (measured 2026-11-08) — tokens authenticate against the tenant host, which is a deployment fact
 *  rather than a code constant. This deployment's tenant host is `https://clover.hoja.work/graphql` (verified
 *  2026-11-09: `{ viewer }` returns Robert Nadales with the stored API key). An unset URL therefore fails with a
 *  message naming the variable instead of reaching a host that looks like a credential problem. */
export const HOJA_ENDPOINT_HINT =
	"No Hoja endpoint configured. Set HOJA_API_URL (e.g. https://clover.hoja.work/graphql) or HOJA_MCP_URL; " +
	"LINEAR_API_URL is honoured only as a deprecated alias.";
/** GraphQL endpoint: explicit option, then HOJA_API_URL / LINEAR_API_URL, then the host of HOJA_MCP_URL rewritten
 *  to /graphql. Returns "" when nothing is configured so the caller fails closed. */
export function resolveHojaUrl(env: Env = process.env, override?: string): string {
	const direct = override?.trim() || credentialValue(HOJA_URL_VARS, env);
	if (direct) return direct;
	const mcp = env.HOJA_MCP_URL?.trim();
	if (!mcp) return "";
	try {
		const parsed = new URL(mcp);
		parsed.pathname = "/graphql";
		parsed.search = "";
		parsed.hash = "";
		return parsed.toString();
	} catch {
		return "";
	}
}
/** Token: explicit option, then HOJA_TOKEN, then the deprecated LINEAR_TOKEN. */
export function resolveHojaToken(env: Env = process.env, override?: string): string {
	return override ?? credentialValue(HOJA_TOKEN_VARS, env) ?? "";
}
/** Names every variable that was consulted, canonical first. The deprecated alias is reported as a fallback
 *  only, never as the primary credential (issue #415: the message used to name only `LINEAR_TOKEN`). */
export const MISSING_HOJA_TOKEN =
	"HOJA_TOKEN is not set (deprecated fallback LINEAR_TOKEN is also unset); Hoja is unavailable";
type Env = Record<string, string | undefined>;
/** First non-blank, trimmed value among `names`. A variable exported as an empty string is not a credential, so
 *  it falls through to the next name instead of authenticating with an empty bearer. */
export function credentialValue(names: readonly string[], env: Env = process.env): string | undefined {
	for (const name of names) {
		const value = env[name]?.trim();
		if (value) return value;
	}
	return undefined;
}
/** Only locally authored errors may cross the tool boundary. Never echo server bodies.
 *  `ambiguous` means a write may have been applied even though no usable answer arrived (timeout, dropped connection,
 *  non-200, unreadable body). Only a GraphQL error with no data is a definitive rejection: nothing was committed. */
export class HojaRequestError extends Error {
	readonly ambiguous: boolean;
	constructor(message: string, ambiguous = false) { super(message); this.ambiguous = ambiguous; }
}
/** The server refused only the artifact, so nothing was written (a definitive refusal, never ambiguous).
 *  `rejected`: BAD_USER_INPUT on field `artifact`. `unsupported`: an older server that does not know the field. */
export class HojaArtifactRefusal extends HojaRequestError {
	readonly reason: "rejected" | "unsupported";
	constructor(reason: "rejected" | "unsupported") {
		super(reason === "rejected" ? "Hoja refused the task artifact; retrying without it." : "Hoja does not accept task artifacts; sending without them.");
		this.reason = reason;
	}
}
/** The named project (or its team) could not be resolved. Distinct from an assignee problem so a caller can fall
 *  back to another configured project name without masking a real membership error. */
export class HojaProjectError extends Error {}

/* ---- Artifacts: the brief shown at the top of a task, and the evidence brief on a completion comment. ----
 * Pure functions, no I/O. A brief is structured data the server renders natively (`kind: "component"`), so no HTML,
 * no script and no URL is produced here. Every label, text and goal is non-empty and within the server's limits. */

export type BriefTone = "neutral" | "good" | "warn" | "bad";
/** The blocks a brief may hold (exact field names; the server refuses extra fields). */
export type BriefBlock =
	| { type: "checklist"; title?: string; items: { label: string; done?: boolean }[] }
	| { type: "facts"; items: { label: string; value: string; tone?: BriefTone }[] }
	| { type: "text"; title?: string; text: string }
	| { type: "note"; tone?: "info" | "good" | "warn" | "bad"; text: string };
/** The brief: what `HojaArtifact.content` is the JSON of. There is deliberately no title key; the artifact's own does that. */
export type HojaBrief = { kind: "brief"; goal: string; blocks: BriefBlock[] };
/** Shape the server accepts beside a task's text or a comment's body. */
export type HojaArtifact = { title: string; kind: "component"; content: string; height?: number };
/** One acceptance question as this client knows it. Nothing else is read from the task. */
export type BriefQuestion = { text: string; answer?: string; evidence?: string };
/** What a task brief is built from; each field is something the caller already holds. */
export type TaskBrief = { title: string; description?: string; questions?: BriefQuestion[]; parentIdentifier?: string };

/** Server limits: the artifact title is 1 to 80 characters; `content` is refused above 24,576 bytes, and this client
 *  keeps it at or under 24,000. */
export const ARTIFACT_TITLE_MAX = 80;
export const ARTIFACT_CONTENT_MAX_BYTES = 24_000;
const GOAL_MAX = 280;
const TEXT_MAX = 4_000;
const LABEL_MAX = 160;
const TEXT_TITLE_MAX = 60;
const CHECKLIST_PER_BLOCK = 10;
const MAX_BLOCKS = 12;
/** A completion checklist takes at most this many blocks (60 criteria), so the answers keep room beside it. */
const COMPLETION_CHECKLIST_BLOCKS = 6;
const EVIDENCE_REF_MAX = 500;
const UNTITLED = "(untitled criterion)";

/** One line, trimmed, capped with an ellipsis when cut. Used for titles, labels and values. */
const oneLine = (value: unknown, max: number): string => {
	const text = String(value ?? "").replace(/\s*\r?\n\s*/g, " ").replace(/\s+/g, " ").trim();
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
/** Plain text for a goal: a link becomes its text, `*` and backticks are removed, and underscores stay (they are part of names). */
export function plainText(value: string): string {
	return String(value ?? "").replace(/\[([^\]\r\n]*)\]\([^)\r\n]*\)/g, "$1").replace(/[*`]/g, "").replace(/\s+/g, " ").trim();
}
const isAnswered = (question: BriefQuestion): boolean => String(question.answer ?? "").trim().length > 0;
const labelOf = (question: BriefQuestion): string => oneLine(question.text, LABEL_MAX) || UNTITLED;

const tailLine = (hidden: number): string => `\n\n… and ${hidden} more characters`;
/** Markdown cut to at most `max` characters in total. A cut ends with a line that says how many characters were left
 *  out, and that line counts toward `max`. */
export function cutText(value: string, max: number): string {
	const text = value.replace(/\r\n?/g, "\n").trim();
	if (text.length <= max) return text;
	let hidden = text.length;
	let keep = 0;
	for (let i = 0; i < 5; i += 1) {
		keep = max - tailLine(hidden).length;
		if (/[\uD800-\uDBFF]/.test(text.charAt(keep - 1))) keep -= 1;
		const next = text.length - keep;
		if (next === hidden) break;
		hidden = next;
	}
	return text.slice(0, keep) + tailLine(text.length - keep);
}

/** The first sentence of the first paragraph is the goal; what follows it is the rest of the description. */
function splitDescription(description: string): { head: string; rest: string } {
	const raw = description.replace(/\r\n?/g, "\n").trim();
	const paragraphBreak = raw.search(/\n\s*\n/);
	const paragraph = paragraphBreak < 0 ? raw : raw.slice(0, paragraphBreak);
	const sentence = /^[\s\S]*?[.!?](?=\s|$)/.exec(paragraph);
	const head = sentence ? sentence[0] : paragraph;
	return { head, rest: raw.slice(head.length).trim() };
}

/** Items as checklist blocks of 10, the first titled "Acceptance criteria". When they would need more than `budget`
 *  blocks, the last block is a note counting what was left out. */
function checklistBlocks(items: { label: string; done: boolean }[], budget: number, leftOutNote: (count: number) => string): BriefBlock[] {
	const chunks: { label: string; done: boolean }[][] = [];
	for (let i = 0; i < items.length; i += CHECKLIST_PER_BLOCK) chunks.push(items.slice(i, i + CHECKLIST_PER_BLOCK));
	const overflow = chunks.length > budget;
	const shown = overflow ? chunks.slice(0, Math.max(0, budget - 1)) : chunks;
	const blocks: BriefBlock[] = shown.map((chunk, index): BriefBlock => ({
		type: "checklist",
		...(index === 0 ? { title: "Acceptance criteria" } : {}),
		items: chunk,
	}));
	if (overflow) blocks.push({ type: "note", tone: "info", text: leftOutNote(items.length - shown.length * CHECKLIST_PER_BLOCK) });
	return blocks;
}

const bodyOf = (text: string): string => text.slice(0, tailMatchIndex(text));
function tailMatchIndex(text: string): number {
	const match = /\n\n… and \d+ more characters$/.exec(text);
	return match ? match.index : text.length;
}
/** Halves a text block's body, keeping its "and N more characters" line accurate. */
function halveText(text: string): string {
	const body = bodyOf(text);
	const previouslyHidden = Number(/\d+/.exec(text.slice(body.length))?.[0] ?? 0);
	const keep = Math.floor(body.length / 2);
	return `${body.slice(0, keep)}${tailLine(previouslyHidden + body.length - keep)}`;
}

/** The brief's JSON, shortened until it is at most ARTIFACT_CONTENT_MAX_BYTES. The longest text block is halved first,
 *  repeatedly; only when no text is left is the widest checklist label shortened. */
export function fitBriefContent(brief: HojaBrief): string {
	const work = JSON.parse(JSON.stringify(brief)) as HojaBrief;
	const bytes = (value: string): number => new TextEncoder().encode(value).length;
	let content = JSON.stringify(work);
	while (bytes(content) > ARTIFACT_CONTENT_MAX_BYTES) {
		const texts = work.blocks.flatMap((block) => (block.type === "text" ? [block] : []))
			.filter((block) => bodyOf(block.text).length > 0)
			.sort((a, b) => b.text.length - a.text.length);
		if (texts.length) {
			texts[0].text = halveText(texts[0].text);
		} else {
			const items = work.blocks.flatMap((block) => (block.type === "checklist" ? block.items : []));
			const widest = items.reduce<{ label: string } | undefined>((best, item) => (!best || item.label.length > best.label.length ? item : best), undefined);
			if (!widest || widest.label.length <= 20) break;
			widest.label = `${widest.label.slice(0, Math.max(20, Math.floor(widest.label.length / 2)) - 1)}…`;
		}
		content = JSON.stringify(work);
	}
	return content;
}

function artifactOf(title: string, brief: HojaBrief): HojaArtifact {
	return { title, kind: "component", content: fitBriefContent(brief) };
}

/** The brief a task is filed with: its goal, its parent when it is a sub-issue, its text and its acceptance checklist. */
export function buildTaskArtifact(brief: TaskBrief): HojaArtifact {
	const title = oneLine(brief.title, ARTIFACT_TITLE_MAX) || "Task";
	const { head, rest } = splitDescription(String(brief.description ?? ""));
	const blocks: BriefBlock[] = [];
	const parent = oneLine(brief.parentIdentifier ?? "", 64);
	if (parent) blocks.push({ type: "facts", items: [{ label: "Sub-task of", value: parent }] });
	if (rest) blocks.push({ type: "text", text: cutText(rest, TEXT_MAX) });
	const questions = brief.questions ?? [];
	blocks.push(...checklistBlocks(questions.map((question) => ({ label: labelOf(question), done: isAnswered(question) })),
		MAX_BLOCKS - blocks.length, (count) => `and ${count} more acceptance criteria`));
	if (!blocks.length) blocks.push({ type: "note", tone: "info", text: "No acceptance criteria yet." });
	const goal = oneLine(plainText(head), GOAL_MAX) || oneLine(brief.title, GOAL_MAX) || "Task";
	return artifactOf(title, { kind: "brief", goal, blocks });
}

/** The evidence brief a completed task posts beside its completion comment: the criteria ticked when answered, then
 *  each answer with its evidence references. Same facts as the comment body; the comment itself is unchanged. */
export function buildCompletionArtifact(input: { title: string; questions: BriefQuestion[] }): HojaArtifact {
	const title = oneLine(`Evidence: ${input.title || "task"}`, ARTIFACT_TITLE_MAX);
	const questions = input.questions;
	const answered = questions.flatMap((question, index) => (isAnswered(question) ? [{ question, number: index + 1 }] : []));
	const goal = questions.length
		? `${answered.length} of ${questions.length} acceptance criteria answered.`
		: "No acceptance criteria.";
	const blocks = checklistBlocks(questions.map((question) => ({ label: labelOf(question), done: isAnswered(question) })),
		COMPLETION_CHECKLIST_BLOCKS, (count) => `and ${count} more acceptance criteria`);
	const room = MAX_BLOCKS - blocks.length;
	const shownCount = answered.length > room ? room - 1 : answered.length;
	for (const { question, number } of answered.slice(0, shownCount)) {
		const prefix = `${number}. `;
		blocks.push({
			type: "text",
			title: prefix + (oneLine(question.text, TEXT_TITLE_MAX - prefix.length) || UNTITLED),
			text: answerText(question),
		});
	}
	if (answered.length > shownCount) blocks.push({ type: "note", tone: "info", text: `and ${answered.length - shownCount} more answers` });
	if (!blocks.length) blocks.push({ type: "note", tone: "info", text: "No acceptance criteria." });
	return artifactOf(title, { kind: "brief", goal, blocks });
}

/** The answer, then a blank line and its evidence references, each in backticks on one line. */
function answerText(question: BriefQuestion): string {
	const answer = String(question.answer ?? "").replace(/\r\n?/g, "\n").trim();
	const refs = String(question.evidence ?? "").split(";")
		.map((ref) => oneLine(ref.replace(/`/g, "'"), EVIDENCE_REF_MAX))
		.filter(Boolean)
		.map((ref) => `\`${ref}\``)
		.join(" ");
	return cutText(refs ? `${answer}\n\n${refs}` : answer, TEXT_MAX);
}

/** The line the server adds beside a description (leading) or a comment body (trailing):
 *  `[Title](/workspace/artifacts/<id>)` with an optional `?v=<digits>`, always as a whole line. */
const ARTIFACT_LINK = String.raw`\[[^\]\r\n]{0,200}\]\(/workspace/artifacts/[A-Za-z0-9_-]{1,64}(?:\?v=\d+)?\)`;
const LEADING_ARTIFACT_LINE = new RegExp(`^${ARTIFACT_LINK}(?:\\r?\\n\\r?\\n|\\s*$)`);
const TRAILING_ARTIFACT_LINE = new RegExp(`\\r?\\n\\r?\\n${ARTIFACT_LINK}\\s*$`);
/** Removes the artifact line the server added, with the blank line after it (leading, on a description) or before
 *  it (trailing, on a comment body). Anything else is returned untouched, so a human link is never removed. */
export function stripArtifactLine(text: string): string {
	const value = String(text ?? "");
	return value.replace(LEADING_ARTIFACT_LINE, "").replace(TRAILING_ARTIFACT_LINE, "");
}

/** Which refusal, if any, a GraphQL error list is. Classified from the server's code, field and message here, and
 *  never echoed. */
const ARTIFACT_INPUT_TYPES = /\b(TaskCreateInput|TaskUpdateInput|CommentCreateInput)\b/;
function artifactRefusalOf(errors: unknown[]): "rejected" | "unsupported" | undefined {
	for (const error of errors) {
		if (!error || typeof error !== "object") continue;
		const { message, extensions } = error as { message?: unknown; extensions?: { code?: unknown; field?: unknown } };
		if (extensions?.code === "BAD_USER_INPUT" && extensions.field === "artifact") return "rejected";
		if (typeof message === "string" && /\bartifact\b/i.test(message) && ARTIFACT_INPUT_TYPES.test(message)) return "unsupported";
	}
	return undefined;
}
export type Resolved = {
	teamId: string; teamKey: string; projectId: string; project: string; assigneeId: string; assignee: string;
	states: Record<string, string>;
};
export type IssueRef = { id: string; identifier: string };
export type IssueView = {
	id: string; identifier: string; title: string; description: string; state: string;
	teamId: string; projectId: string; assigneeId: string; comments: string[];
	/** Parent issue id when this is a sub-issue. `Task.parent` and `TaskCreateInput.parentId` are both
	 *  supported by the Hoja schema (verified by read-only introspection), so hierarchy is read back, not assumed. */
	parentId?: string; parentIdentifier?: string;
};

type Member = { id: string; name: string; email?: string };
type Catalog = {
	viewer: Member;
	projects: { id: string; name: string; teams: { nodes: { id: string; key: string }[] } }[];
	teams: { id: string; key: string; states: { nodes: { id: string; name: string }[] }; members: { nodes: Member[] } }[];
};

export class HojaClient {
	private catalog?: Promise<Catalog>;
	private readonly url: string;
	private readonly token: string;
	private readonly fetchImpl: FetchLike;
	private readonly timeoutMs: number;
	/** Set when the server does not know the `artifact` field at all. Artifacts then stop for this client instance. */
	private artifactsUnsupported = false;
	constructor(options: { url?: string; token?: string; fetch?: FetchLike; timeoutMs?: number } = {}) {
		this.url = options.url ?? resolveHojaUrl(process.env);
		this.token = options.token ?? resolveHojaToken(process.env);
		this.fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
		this.timeoutMs = options.timeoutMs ?? 15_000;
		if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw new Error("Invalid Hoja timeout");
	}

	/** Both credentials resolve. Claw is usable without a board, so this — not a failed request — is what decides
	 *  whether this process has one. It says nothing about the token being valid: that is only known on a call. */
	get configured(): boolean {
		return Boolean(this.url && this.token);
	}

	async gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
		// Token first: issue #415 pins the "name HOJA_TOKEN before LINEAR_TOKEN" message as the
		// no-credentials case, so an unset endpoint must not shadow it.
		if (!this.token) throw new HojaRequestError(MISSING_HOJA_TOKEN);
		if (!this.url) throw new HojaRequestError(HOJA_ENDPOINT_HINT);
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				reject(new HojaRequestError("Hoja request timed out; outcome unknown for writes. Read state before retrying.", true));
				controller.abort();
			}, this.timeoutMs);
		});
		try {
			return await Promise.race([deadline, (async () => {
				const res = await this.fetchImpl(this.url, {
					method: "POST",
					signal: controller.signal,
					redirect: "error",
					headers: { Authorization: this.token, "Content-Type": "application/json" },
					body: JSON.stringify({ query, variables }),
				});
				if (res.status !== 200) throw new HojaRequestError(`Hoja HTTP ${Number(res.status)}`, true);
				const body = await res.text();
				const parsed = JSON.parse(body);
				// A refused artifact commits nothing, so it is classified before the ambiguous-with-data case below.
				const refusal = parsed.errors?.length ? artifactRefusalOf(parsed.errors) : undefined;
				if (refusal) throw new HojaArtifactRefusal(refusal);
				if (parsed.errors?.length && !parsed.data) throw new HojaRequestError("Hoja GraphQL request failed; no result accepted.");
				if (parsed.errors?.length) throw new HojaRequestError("Hoja GraphQL returned errors with data; outcome unknown.", true);
				if (!parsed.data || typeof parsed.data !== "object") throw new HojaRequestError("Hoja returned no valid data.", true);
				return parsed.data as T;
			})()]);
		} catch (error) {
			if (error instanceof HojaRequestError) throw error;
			throw new HojaRequestError("Hoja request failed; check connectivity and configuration. No server details exposed.", true);
		} finally {
			clearTimeout(timer);
		}
	}

	invalidateCatalog(): void { this.catalog = undefined; }

	private load(): Promise<Catalog> {
		this.catalog ??= this.gql<any>(`{ viewer { id name email }
			projects(first: 200) { nodes { id name teams { nodes { id key } } } }
			teams { nodes { id key states { nodes { id name } } members { nodes { id name email } } } } }`)
			.then((d) => ({ viewer: d.viewer, projects: d.projects.nodes, teams: d.teams.nodes }))
			.catch((e) => { this.catalog = undefined; throw e; });
		return this.catalog;
	}

	/** project: exact name, case-insensitive. assignee: undefined or "me" = the token's user; else exact email or name substring. */
	async resolve(project: string, assignee?: string): Promise<Resolved> {
		const c = await this.load();
		const p = c.projects.find((x) => x.name.toLowerCase() === project.trim().toLowerCase());
		if (!p) throw new HojaProjectError(`Hoja project "${project}" not found. Projects: ${c.projects.map((x) => x.name).join(", ")}`);
		if (p.teams.nodes.length !== 1) throw new HojaProjectError(`Hoja project "${p.name}" belongs to ${p.teams.nodes.length} teams; expected exactly 1`);
		const team = c.teams.find((t) => t.id === p.teams.nodes[0].id);
		if (!team) throw new HojaProjectError(`team of project "${p.name}" is not visible to this token`);
		const members = team.members.nodes;
		let who: Member | undefined;
		const want = (assignee ?? "me").trim().toLowerCase();
		if (want === "me") who = members.find((m) => m.id === c.viewer.id);
		else {
			const byEmail = members.filter((m) => m.email?.toLowerCase() === want);
			const byName = members.filter((m) => m.name.toLowerCase().includes(want));
			const exact = members.filter((m) => m.name.toLowerCase() === want);
			const hits = byEmail.length ? byEmail : exact.length ? exact : byName;
			if (hits.length > 1) throw new Error(`assignee "${assignee}" is ambiguous in ${team.key}: ${hits.map((m) => m.name).join(", ")}`);
			who = hits[0];
		}
		if (!who) throw new Error(`assignee "${assignee ?? "me"}" is not a member of team ${team.key}. Members: ${members.map((m) => m.name).join(", ")}`);
		return {
			teamId: team.id, teamKey: team.key, projectId: p.id, project: p.name, assigneeId: who.id, assignee: who.name,
			states: Object.fromEntries(team.states.nodes.map((s) => [s.name.toLowerCase(), s.id])),
		};
	}

	private stateId(r: Resolved, name: string): string {
		const id = r.states[name.toLowerCase()];
		if (!id) throw new Error(`team ${r.teamKey} has no state "${name}"`);
		return id;
	}

	/** Sends a write with its artifact. If the server refuses only the artifact, the same write is retried once without
	 *  it (nothing was written by the refused attempt). An older server that does not know the field turns artifacts
	 *  off for this client. Any other error propagates unchanged, and the retry's own error is never replaced. */
	private async withArtifact<T>(artifact: HojaArtifact | undefined, send: (sent: HojaArtifact | undefined) => Promise<T>): Promise<T> {
		if (!artifact || this.artifactsUnsupported) return send(undefined);
		try {
			return await send(artifact);
		} catch (error) {
			if (!(error instanceof HojaArtifactRefusal)) throw error;
			if (error.reason === "unsupported") this.artifactsUnsupported = true;
			return send(undefined);
		}
	}

	async createIssue(r: Resolved, title: string, description: string, state = "In Progress", options: { parentId?: string; priority?: number; brief?: Omit<TaskBrief, "title"> } = {}): Promise<IssueRef> {
		// A caller's brief carries the human text and checklist; without one the artifact shows the description as sent.
		const artifact = buildTaskArtifact(options.brief ? { title, ...options.brief } : { title, description });
		const base = {
			title: title.slice(0, 250), description, teamId: r.teamId, projectId: r.projectId, assigneeId: r.assigneeId, stateId: this.stateId(r, state),
			// Only send a parent that an existing issue provided; a caller can never guess an id.
			...(options.parentId ? { parentId: options.parentId } : {}),
			...(Number.isInteger(options.priority) && options.priority! >= 0 && options.priority! <= 4 ? { priority: options.priority } : {}),
		};
		const d = await this.withArtifact(artifact, (sent) => this.gql<any>(`mutation($input: TaskCreateInput!) { taskCreate(input: $input) { success task { id identifier } } }`, {
			input: sent ? { ...base, artifact: sent } : base,
		}));
		if (!d.taskCreate?.success || !d.taskCreate.task) throw new Error("Hoja taskCreate did not succeed");
		return d.taskCreate.task;
	}

	/** Read-back used after every write; the caller compares the fields it cares about. */
	async readIssue(issueId: string): Promise<IssueView> {
		const d = await this.gql<any>(`query($id: String!) { task(id: $id) { id identifier title description state { name } team { id } project { id } assignee { id }
			parent { id identifier }
			comments(first: 100) { nodes { body } } } }`, { id: issueId });
		const i = d.task;
		if (!i) throw new Error(`Hoja issue ${issueId} not found on read-back`);
		return {
			id: i.id, identifier: i.identifier, title: i.title ?? "", description: i.description ?? "", state: i.state?.name ?? "",
			teamId: i.team?.id ?? "", projectId: i.project?.id ?? "", assigneeId: i.assignee?.id ?? "",
			...(i.parent ? { parentId: i.parent.id ?? "", parentIdentifier: i.parent.identifier ?? "" } : {}),
			comments: (i.comments?.nodes ?? []).map((c: { body: string }) => c.body),
		};
	}

	/** Adopt an issue the caller named, server-side and by exact identifier. A reused issue is never written to. */
	async findIssueByIdentifier(identifier: string): Promise<(IssueRef & { teamId: string }) | undefined> {
		const d = await this.gql<any>(`query ($first: Int!, $filter: TaskFilter) { tasks(first: $first, filter: $filter) { nodes { id identifier team { id } } } }`,
			{ first: 2, filter: { identifier: { eq: identifier } } });
		const hit = (d.tasks?.nodes ?? []).find((n: { identifier?: string }) => n.identifier?.toUpperCase() === identifier.toUpperCase());
		return hit ? { id: hit.id, identifier: hit.identifier, teamId: hit.team?.id ?? "" } : undefined;
	}

	/** Reconciliation after a crash: an issue already created for this run carries its marker in the description.
	 *  Uses the server-side description filter, so the lookup is exact and not limited to a page of recent issues. */
	async findIssueByMarker(marker: string): Promise<IssueRef | undefined> {
		const d = await this.gql<any>(`{ tasks(first: 50, filter: { description: { contains: ${JSON.stringify(marker)} } }) { nodes { id identifier description } } }`);
		const hit = (d.tasks?.nodes ?? []).find((n: { description?: string }) => n.description?.includes(marker));
		return hit ? { id: hit.id, identifier: hit.identifier } : undefined;
	}

	/** Reconciliation without any text in the issue: issues with exactly this title in this project created since
	 *  `since`, with their bodies so the caller can match the exact description it sent. */
	async findIssuesByTitle(title: string, projectId: string, since: string): Promise<{ id: string; identifier: string; description: string }[]> {
		const filter = { title: { eq: title.slice(0, 250) }, project: { id: { eq: projectId } }, createdAt: { gte: since } };
		const d = await this.gql<any>(`query($filter: TaskFilter) { tasks(first: 20, filter: $filter) { nodes { id identifier description } } }`, { filter });
		return (d.tasks?.nodes ?? []).map((n: any) => ({ id: n.id, identifier: n.identifier, description: n.description ?? "" }));
	}

	/** Posts a comment. An `artifact` is appended by the server after the body; the body itself is sent unchanged. */
	async comment(issueId: string, body: string, artifact?: HojaArtifact): Promise<void> {
		const input = { taskId: issueId, body: body.slice(0, 20_000) };
		const d = await this.withArtifact(artifact, (sent) => this.gql<any>(`mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`, {
			input: sent ? { ...input, artifact: sent } : input,
		}));
		if (!d.commentCreate?.success) throw new Error("Hoja commentCreate did not succeed");
	}

	private async updateIssue(issueId: string, input: Record<string, unknown>, artifact?: HojaArtifact): Promise<void> {
		const d = await this.withArtifact(artifact, (sent) => this.gql<any>(`mutation($id: String!, $input: TaskUpdateInput!) { taskUpdate(id: $id, input: $input) { success } }`, {
			id: issueId, input: sent ? { ...input, artifact: sent } : input,
		}));
		if (!d.taskUpdate?.success) throw new Error("Hoja taskUpdate did not succeed");
	}

	async setState(r: Pick<Resolved, "states" | "teamKey">, issueId: string, state: string): Promise<void> {
		await this.updateIssue(issueId, { stateId: this.stateId(r as Resolved, state) });
	}

	/** Writes the whole description. Callers merge the managed block themselves, so human text is never dropped.
	 *  The server drops the artifact line on a description-only update, so the artifact is sent again with every
	 *  rewrite, rebuilt from the current task. */
	async setDescription(issueId: string, description: string, artifact: HojaArtifact): Promise<void> {
		await this.updateIssue(issueId, { description }, artifact);
	}
}

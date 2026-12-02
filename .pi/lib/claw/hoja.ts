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
 *  404 for every path, and the obvious replacement `https://app.hoja.work/graphql` answers 401
 *  "Authentication required" for a *valid* API token (measured 2026-11-08) — tokens authenticate against the
 *  tenant host, which is a deployment fact rather than a code constant. An unset URL therefore fails with a
 *  message naming the variable instead of reaching a host that looks like a credential problem. */
export const HOJA_ENDPOINT_HINT =
	"No Hoja endpoint configured. Set HOJA_API_URL (e.g. https://workspace.hoja.work/graphql) or HOJA_MCP_URL; " +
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

/* ---- Artifacts: the visual brief shown at the top of a task, and the evidence page on a completion comment. ----
 * Pure functions, no I/O. Every piece of user text is HTML-escaped; the page has no script, no external resource
 * and no URL in an attribute, so the server's content rules hold by construction. */

/** Shape the server accepts beside a task's text or a comment's body (`kind` is always `html` here). */
export type HojaArtifact = { title: string; kind: "html"; content: string; height?: number };
/** One acceptance question as this client knows it. Nothing else is read from the task. */
export type BriefQuestion = { text: string; answer?: string; evidence?: string };
/** What a task brief is built from; each field is something the caller already holds. */
export type TaskBrief = { title: string; description?: string; questions?: BriefQuestion[]; parentIdentifier?: string };

export const ARTIFACT_TITLE_MAX = 120;
/** Server limit is 200,000 bytes. The caps below keep every page far under it even when every character is escaped. */
export const ARTIFACT_CONTENT_MAX_BYTES = 200_000;
const DESCRIPTION_MAX_CHARS = 4_000;
const QUESTION_MAX_CHARS = 300;
const MAX_QUESTIONS = 40;
const ANSWER_MAX_CHARS = 1_500;
const EVIDENCE_MAX_CHARS = 500;
const MAX_ANSWERED_ITEMS = 40;

export function escapeHtml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
/** One line, trimmed, capped. Used for titles and list labels. */
const oneLine = (value: unknown, max: number): string => {
	const text = String(value ?? "").replace(/\s*\r?\n\s*/g, " ").replace(/\s+/g, " ").trim();
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
/** Text cut to `max` characters, with the count of characters left out (0 when nothing was cut). */
const clip = (value: string, max: number): { text: string; hidden: number } =>
	value.length > max ? { text: value.slice(0, max), hidden: value.length - max } : { text: value, hidden: 0 };
/** Paragraphs split on blank lines; single line breaks kept. Escaped, and cut with a visible count. */
function paragraphsHtml(text: string, max: number): string {
	const { text: shown, hidden } = clip(String(text ?? "").replace(/\r\n?/g, "\n").trim(), max);
	const body = shown.split(/\n{2,}/).map((paragraph) => paragraph.trim()).filter(Boolean)
		.map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, "<br>")}</p>`).join("");
	return hidden ? `${body}<p class="more">and ${hidden} more characters</p>` : body;
}
/** Evidence references as inline code, one span per `;`-separated reference (as the completion comment does). */
function evidenceHtml(evidence: string): string {
	const refs = evidence.split(";").map((ref) => oneLine(ref, EVIDENCE_MAX_CHARS)).filter(Boolean);
	return refs.map((ref) => `<code>${escapeHtml(ref)}</code>`).join(" ");
}
const PAGE_STYLE = [
	":root { color-scheme: light dark; }",
	"html, body { margin: 0; padding: 0; background: transparent; color: inherit; }",
	"body { font: 15px/1.5 system-ui, -apple-system, \"Segoe UI\", Roboto, \"Helvetica Neue\", Arial, sans-serif; padding: 12px 14px; max-width: 100%; overflow-x: hidden; overflow-wrap: anywhere; }",
	"h1 { font-size: 17px; line-height: 1.3; font-weight: 650; margin: 0 0 6px; }",
	"h2 { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.75; margin: 14px 0 6px; }",
	"p { margin: 0 0 8px; }",
	".meta, .more, .summary { font-size: 13px; opacity: 0.75; margin: 0 0 8px; }",
	".card { border: 1px solid color-mix(in srgb, currentColor 20%, transparent); border-radius: 8px; padding: 10px 12px; }",
	"ul, ol { margin: 0; padding: 0; list-style: none; }",
	".checklist li { display: flex; gap: 8px; align-items: flex-start; padding: 3px 0; }",
	".checklist .mark { flex: none; min-width: 1em; text-align: center; }",
	".checklist .open { opacity: 0.8; }",
	"ol.answers { list-style: decimal; padding-left: 1.4em; }",
	"ol.answers li { margin: 0 0 12px; }",
	".answer { margin-top: 2px; }",
	".evidence { font-size: 13px; opacity: 0.8; margin-top: 4px; }",
	"code { font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; border: 1px solid color-mix(in srgb, currentColor 20%, transparent); border-radius: 4px; padding: 0 4px; white-space: pre-wrap; overflow-wrap: anywhere; }",
].join("\n");
function pageHtml(title: string, body: string): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>${PAGE_STYLE}</style></head><body>${body}</body></html>`;
}
/** The acceptance checklist: ticked once answered, unticked otherwise. Long lists end with a visible count. */
function checklistHtml(questions: BriefQuestion[]): string {
	const shown = questions.slice(0, MAX_QUESTIONS);
	const items = shown.map((question) => {
		const done = !!String(question.answer ?? "").trim();
		const label = oneLine(question.text, QUESTION_MAX_CHARS) || "(untitled criterion)";
		return `<li class="${done ? "done" : "open"}"><span class="mark" aria-hidden="true">${done ? "&#10003;" : "&#9675;"}</span><span>${escapeHtml(label)}</span></li>`;
	}).join("");
	const hidden = questions.length - shown.length;
	return `<ul class="checklist">${items}</ul>${hidden > 0 ? `<p class="more">and ${hidden} more</p>` : ""}`;
}

/** The brief a task is filed with: its text, its parent when it is a sub-issue, and its acceptance checklist. */
export function buildTaskArtifact(brief: TaskBrief): HojaArtifact {
	const title = oneLine(brief.title, ARTIFACT_TITLE_MAX) || "Task";
	const parts: string[] = [`<h1>${escapeHtml(title)}</h1>`];
	if (brief.parentIdentifier) parts.push(`<p class="meta">Sub-task of ${escapeHtml(oneLine(brief.parentIdentifier, 64))}</p>`);
	if (String(brief.description ?? "").trim()) parts.push(`<div class="card">${paragraphsHtml(String(brief.description), DESCRIPTION_MAX_CHARS)}</div>`);
	const questions = brief.questions ?? [];
	if (questions.length) {
		const answered = questions.filter((question) => String(question.answer ?? "").trim()).length;
		parts.push(`<h2>Acceptance criteria (${answered} of ${questions.length} answered)</h2>${checklistHtml(questions)}`);
	}
	return { title, kind: "html", content: pageHtml(title, parts.join("")) };
}

/** The evidence page a completed task posts beside its completion comment: each acceptance question with its answer
 *  and evidence, in order. Same facts as the comment body; the comment itself is unchanged. */
export function buildCompletionArtifact(input: { title: string; questions: BriefQuestion[] }): HojaArtifact {
	const title = oneLine(`Evidence: ${input.title || "task"}`, ARTIFACT_TITLE_MAX);
	const questions = input.questions;
	const answered = questions.filter((question) => String(question.answer ?? "").trim()).length;
	const summary = questions.length
		? `${answered} of ${questions.length} acceptance criteria answered.`
		: "No acceptance criteria.";
	const shown = questions.slice(0, MAX_ANSWERED_ITEMS);
	const items = shown.map((question) => {
		const answer = clip(String(question.answer ?? "").replace(/\r\n?/g, "\n").trim(), ANSWER_MAX_CHARS);
		const answerHtml = answer.text
			? `<div class="answer">${escapeHtml(answer.text).replace(/\n/g, "<br>")}${answer.hidden ? `<div class="more">and ${answer.hidden} more characters</div>` : ""}</div>`
			: `<div class="answer"><em>(unanswered)</em></div>`;
		const evidence = String(question.evidence ?? "").trim();
		const evidenceHtmlText = evidence ? `<div class="evidence">Evidence: ${evidenceHtml(evidence)}</div>` : "";
		return `<li><strong>${escapeHtml(oneLine(question.text, QUESTION_MAX_CHARS) || "(untitled criterion)")}</strong>${answerHtml}${evidenceHtmlText}</li>`;
	}).join("");
	const hidden = questions.length - shown.length;
	const body = `<h1>${escapeHtml(title)}</h1><p class="summary">${escapeHtml(summary)}</p>`
		+ (items ? `<ol class="answers">${items}</ol>` : "")
		+ (hidden > 0 ? `<p class="more">and ${hidden} more</p>` : "");
	return { title, kind: "html", content: pageHtml(title, body) };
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

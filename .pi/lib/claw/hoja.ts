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
/** The named project (or its team) could not be resolved. Distinct from an assignee problem so a caller can fall
 *  back to another configured project name without masking a real membership error. */
export class HojaProjectError extends Error {}
export type Resolved = {
	teamId: string; teamKey: string; projectId: string; project: string; assigneeId: string; assignee: string;
	states: Record<string, string>;
};
export type IssueRef = { id: string; identifier: string };
export type IssueView = {
	id: string; identifier: string; title: string; description: string; state: string;
	teamId: string; projectId: string; assigneeId: string; comments: string[];
	/** Parent issue id when this is a sub-issue. `Issue.parent` and `IssueCreateInput.parentId` are both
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

	async createIssue(r: Resolved, title: string, description: string, state = "In Progress", options: { parentId?: string; priority?: number } = {}): Promise<IssueRef> {
		const d = await this.gql<any>(`mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier } } }`, {
			input: {
				title: title.slice(0, 250), description, teamId: r.teamId, projectId: r.projectId, assigneeId: r.assigneeId, stateId: this.stateId(r, state),
				// Only send a parent that an existing issue provided; a caller can never guess an id.
				...(options.parentId ? { parentId: options.parentId } : {}),
				...(Number.isInteger(options.priority) && options.priority! >= 0 && options.priority! <= 4 ? { priority: options.priority } : {}),
			},
		});
		if (!d.issueCreate?.success || !d.issueCreate.issue) throw new Error("Hoja issueCreate did not succeed");
		return d.issueCreate.issue;
	}

	/** Read-back used after every write; the caller compares the fields it cares about. */
	async readIssue(issueId: string): Promise<IssueView> {
		const d = await this.gql<any>(`query($id: String!) { issue(id: $id) { id identifier title description state { name } team { id } project { id } assignee { id }
			parent { id identifier }
			comments(first: 100) { nodes { body } } } }`, { id: issueId });
		const i = d.issue;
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
		const d = await this.gql<any>(`query ($first: Int!, $filter: IssueFilter) { issues(first: $first, filter: $filter) { nodes { id identifier team { id } } } }`,
			{ first: 2, filter: { identifier: { eq: identifier } } });
		const hit = (d.issues?.nodes ?? []).find((n: { identifier?: string }) => n.identifier?.toUpperCase() === identifier.toUpperCase());
		return hit ? { id: hit.id, identifier: hit.identifier, teamId: hit.team?.id ?? "" } : undefined;
	}

	/** Reconciliation after a crash: an issue already created for this run carries its marker in the description.
	 *  Uses the server-side description filter, so the lookup is exact and not limited to a page of recent issues. */
	async findIssueByMarker(marker: string): Promise<IssueRef | undefined> {
		const d = await this.gql<any>(`{ issues(first: 50, filter: { description: { contains: ${JSON.stringify(marker)} } }) { nodes { id identifier description } } }`);
		const hit = (d.issues?.nodes ?? []).find((n: { description?: string }) => n.description?.includes(marker));
		return hit ? { id: hit.id, identifier: hit.identifier } : undefined;
	}

	/** Reconciliation without any text in the issue: issues with exactly this title in this project created since
	 *  `since`, with their bodies so the caller can match the exact description it sent. */
	async findIssuesByTitle(title: string, projectId: string, since: string): Promise<{ id: string; identifier: string; description: string }[]> {
		const filter = { title: { eq: title.slice(0, 250) }, project: { id: { eq: projectId } }, createdAt: { gte: since } };
		const d = await this.gql<any>(`query($filter: IssueFilter) { issues(first: 20, filter: $filter) { nodes { id identifier description } } }`, { filter });
		return (d.issues?.nodes ?? []).map((n: any) => ({ id: n.id, identifier: n.identifier, description: n.description ?? "" }));
	}

	async comment(issueId: string, body: string): Promise<void> {
		const d = await this.gql<any>(`mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`, { input: { issueId, body: body.slice(0, 20_000) } });
		if (!d.commentCreate?.success) throw new Error("Hoja commentCreate did not succeed");
	}

	private async updateIssue(issueId: string, input: Record<string, unknown>): Promise<void> {
		const d = await this.gql<any>(`mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`, { id: issueId, input });
		if (!d.issueUpdate?.success) throw new Error("Hoja issueUpdate did not succeed");
	}

	async setState(r: Pick<Resolved, "states" | "teamKey">, issueId: string, state: string): Promise<void> {
		await this.updateIssue(issueId, { stateId: this.stateId(r as Resolved, state) });
	}

	/** Writes the whole description. Callers merge the managed block themselves, so human text is never dropped. */
	async setDescription(issueId: string, description: string): Promise<void> {
		await this.updateIssue(issueId, { description });
	}
}

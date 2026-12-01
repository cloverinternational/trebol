/**
 * Ranked HistorySearch: entry-level BM25 over the indexed full tier.
 *
 * Used for a plain query (no regex, field list, case sensitivity, explicit
 * sort or segment/stats filter); every other form keeps the exact matcher.
 * A hit names the entry (`matches[].entry_id`) so HistoryGet can open it.
 * By default a search subagent (history-agent.ts) then looks for the entries
 * that answer the query; its picks are listed first and reported in `agent`.
 * When it is unavailable or fails, the ranked result is returned unchanged.
 */
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { ensureHistoryIndex, MAX_INDEXED_RECORD_BYTES } from "./history-index.ts";
import { readHistoryRecords, type HistoryBudget } from "./history-reader.ts";
import { boundedHistorySnippet } from "./history-matching.ts";
import { historyDocs, redactHistoryDocText } from "./history-docs.ts";
import { createHistoryRanker, type HistoryDoc, type RankOptions } from "./history-rank.ts";
import { searchHistoryWithAgent } from "./history-agent.ts";

type AnyMap = Record<string, any>;
export interface RankedSearchInput {
  root: string; workspace: string; scope: string; query: string; limit: number; maxMatches: number; snippetContext: number; minMessages: number;
  signal?: AbortSignal; rank?: RankOptions;
  /** The calling session: still returned, but flagged and listed after other sessions. */
  currentSession?: string;
  /** Present when the caller asked for the model-assisted pass. */
  agent?: { pi: any; cwd: string; model: any };
  helpers: { clean(text: string): string; substantive(text: string): boolean; title(preview: string): string; iso(value: string): string };
}

export async function rankedHistorySearch(input: RankedSearchInput): Promise<AnyMap> {
  const budget: HistoryBudget = { maxTotalBytes: 256 * 1024 * 1024, maxFiles: 10000, maxDirectoryEntries: 20000, maxDepth: 32, deadline: Date.now() + 30000, signal: input.signal, maxRecordBytes: MAX_INDEXED_RECORD_BYTES };
  const ranker = createHistoryRanker(input.query, { ...input.rank, snippetContext: input.snippetContext });
  const meta = new Map<string, { id: string; cwd: string; title: string; preview: string; updatedAt: string; messageCount: number; file: string }>();
  // The default fields are user/assistant text, which is exactly the small prose tier; the full tier is read only
  // when tool fields are asked for, and to show an entry the subagent picked.
  const wantTools = input.rank?.fields === "all";
  if (existsSync(input.root)) for (const { prose, full } of await ensureHistoryIndex(input.root, budget)) {
    const file = wantTools ? full : prose;
    let header: AnyMap | undefined, updated = "", messageCount = 0, firstUser = "", id = "";
    for await (const { value: entry } of readHistoryRecords(file, budget)) {
      input.signal?.throwIfAborted();
      if (!header) {
        if (entry.type !== "session" || typeof entry.cwd !== "string" || !isAbsolute(entry.cwd)) { const reasons = budget.partialReasons ??= []; if (!reasons.includes("invalid_header")) reasons.push("invalid_header"); break; }
        if (input.workspace && resolve(entry.cwd) !== input.workspace) break;
        header = entry; id = String(entry.id ?? file).slice(0, 256);
        if (typeof entry.name === "string" && entry.name.trim()) ranker.add({ session: id, entry: "title", kind: "title", text: redactHistoryDocText(entry.name) });
      }
      if (typeof entry.timestamp === "string") updated = entry.timestamp;
      if (entry.type === "session_info") header.name = typeof entry.name === "string" ? entry.name : "";
      if (entry.type === "message") {
        messageCount++;
        if (!firstUser && (entry as any).message?.role === "user") { const doc = historyDocs(id, entry).find((d) => d.kind === "user"); if (doc && input.helpers.substantive(doc.text)) firstUser = doc.text.slice(0, 4096); }
      }
      for (const doc of historyDocs(id, entry)) ranker.add(doc);
    }
    if (!header) continue;
    const preview = input.helpers.clean(firstUser), persisted = input.helpers.clean(typeof header.name === "string" ? header.name : "").slice(0, 4096);
    meta.set(id, { id, cwd: header.cwd, title: redactHistoryDocText(persisted || input.helpers.title(preview)), preview, updatedAt: input.helpers.iso(updated), messageCount, file: full });
  }
  input.signal?.throwIfAborted();
  const ranked = ranker.finish();
  if (ranked.candidateLimit) (budget.partialReasons ??= []).push("candidateLimit");
  let sessions = ranked.sessions.filter((s) => (meta.get(s.session)?.messageCount ?? 0) >= input.minMessages && meta.has(s.session));
  if (input.currentSession) sessions = [...sessions.filter((s) => s.session !== input.currentSession), ...sessions.filter((s) => s.session === input.currentSession)];
  let agent: AnyMap | undefined;
  if (input.agent && sessions.length) {
    const picked = await searchHistoryWithAgent({ pi: input.agent.pi, cwd: input.agent.cwd, model: input.agent.model, query: input.query, signal: input.signal,
      scope: { root: input.root, ...(input.workspace ? { workspace: input.workspace } : {}) },
      exists: async (session, entry) => { const m = meta.get(session); return Boolean(m) && await messageIndexOfEntry(m!.file, entry, { ...budget, counters: undefined, partialReasons: undefined }) >= 0; } });
    if (picked.status === "ok") {
      const order = [...new Set(picked.selected.map((p) => p.session))];
      // A session the subagent found with a rephrased query may not be in the ranked list; add it.
      for (const id of order) if (!sessions.some((s) => s.session === id)) sessions.push({ session: id, score: 0, phrase: false, terms: 0, entries: [] });
      sessions = [...order.map((id) => sessions.find((s) => s.session === id)!), ...sessions.filter((s) => !order.includes(s.session))];
      agent = { status: "ok", note: picked.note, selected: picked.selected.map((p) => ({ conversation_id: p.session, entry_id: p.entry, why: p.why })) };
      for (const s of sessions) {
        const chosen = picked.selected.filter((p) => p.session === s.session).map((p) => p.entry); if (!chosen.length) continue;
        const docs: HistoryDoc[] = [], own: HistoryBudget = { ...budget, counters: undefined, partialReasons: undefined };
        for await (const { value: entry } of readHistoryRecords(meta.get(s.session)!.file, own)) if (chosen.includes(String((entry as any).id))) docs.push(...historyDocs(s.session, entry));
        s.entries = [...chosen.map((e) => { const d = docs.find((x) => x.entry === e); return s.entries.find((x) => x.entry === e) ?? { entry: e, kind: d?.kind ?? ("tool_result" as const), ...(d?.tool ? { tool: d.tool } : {}), ...(d?.ts ? { ts: d.ts } : {}), score: 0, phrase: false, terms: 0, snippet: (d?.text ?? "").replace(/\s+/g, " ").slice(0, input.snippetContext * 3) }; }), ...s.entries.filter((x) => !chosen.includes(x.entry))];
      }
    } else agent = { status: picked.status, ...("reason" in picked ? { reason: picked.reason } : { note: picked.note }), selected: [] };
  }
  const results = sessions.slice(0, input.limit).map((s) => {
    const m = meta.get(s.session)!, seen = new Set<string>(), matches: AnyMap[] = [], picked = new Set((agent?.selected ?? []).filter((p: AnyMap) => p.conversation_id === s.session).map((p: AnyMap) => p.entry_id));
    for (const e of s.entries) {
      if (e.entry === "title" || seen.has(e.entry)) continue; seen.add(e.entry);
      matches.push({ entry_id: e.entry, kind: e.kind, ...(e.tool ? { tool_name: e.tool } : {}), ...(e.ts ? { timestamp: e.ts } : {}), text: boundedHistorySnippet(e.snippet, 1024) });
      if (matches.length >= Math.max(input.maxMatches, picked.size)) break;
    }
    return { id: m.id, title: boundedHistorySnippet(m.title, 512), ...(m.preview && m.preview !== m.title ? { preview: boundedHistorySnippet(m.preview, 512) } : {}), ...(m.messageCount ? { message_count: m.messageCount } : {}),
      ...(m.updatedAt ? { updated_at: m.updatedAt } : {}), ...(input.scope === "all" ? { workspace_path: m.cwd } : {}), ...(m.id === input.currentSession ? { current_session: true } : {}), ...(matches.length ? { matches } : {}) };
  });
  return { complete: !budget.partialReasons?.length, scan: budget.counters, ...(budget.partialReasons?.length ? { partial_reasons: [...new Set(budget.partialReasons)] } : {}),
    scope: input.scope, query: input.query.toLowerCase(), sort: "relevance", order: "desc", ranking: "bm25", ...(agent ? { agent } : {}), results,
    ...(input.workspace ? { workspace_path: input.workspace } : {}), ...(sessions.length > results.length ? { truncated: true } : {}) };
}

/** Index of the message that carries `entryId` within a session's full-tier file, or -1. */
export async function messageIndexOfEntry(file: string, entryId: string, budget: HistoryBudget): Promise<number> {
  let index = 0;
  for await (const { value: entry } of readHistoryRecords(file, budget)) {
    if (entry.type !== "message" || !(entry as any).message) continue;
    if (entry.id === entryId) return index;
    index++;
  }
  return -1;
}

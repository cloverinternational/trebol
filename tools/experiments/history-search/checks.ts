/**
 * Pass/fail checks over a frozen snapshot, through the real tool functions.
 *   node --experimental-strip-types tools/experiments/history-search/checks.ts determinism <root> <gold.json>
 *   node --experimental-strip-types tools/experiments/history-search/checks.ts oracle <root> [n]
 *   node --experimental-strip-types tools/experiments/history-search/checks.ts latency <root> <gold.json> [runs]
 * Set PI_SWARM_STATE_DIR to a scratch directory first; the index is built there.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { historyGet, historySearch } from "../../../.pi/lib/tools/swarm-history-tools.ts";
import { loadCorpus } from "./corpus.ts";

const [mode, root, arg3, arg4] = process.argv.slice(2);
const cwd = "/nonexistent/workspace";
let seed = 20261201; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)];

if (mode === "determinism") {
  const gold: any[] = JSON.parse(readFileSync(arg3, "utf8")), queries = [...gold].sort(() => rnd() - 0.5).slice(0, 25);
  const pass = async () => { const h = createHash("sha256"); let bytes = 0;
    for (const q of queries) {
      for (const params of [{ query: q.query, scope: "all" }, { query: q.query, scope: "all", snippet: true, limit: 50 }, { query: q.query, scope: "all", sort: "relevance" }, { query: q.query.split(/\s+/)[0] ?? "x", scope: "all", segment_kind: "tool_result" }]) {
        const r = await historySearch(params, { root, cwd }), text = JSON.stringify(r); h.update(text); bytes += text.length;
        const first = r.results?.[0]; if (first?.matches?.[0]) { const g = JSON.stringify(await historyGet({ conversation_id: first.id, entry_id: first.matches[0].entry_id, all_workspaces: true }, { root, cwd })); h.update(g); bytes += g.length; }
      } }
    h.update(JSON.stringify(await historySearch({ query: "", scope: "all", limit: 20 }, { root, cwd })));
    return { hash: h.digest("hex"), bytes }; };
  const a = await pass(), b = await pass();
  console.log(JSON.stringify({ queries: queries.length, callsPerPass: queries.length * 4 + 1, firstPass: a, secondPass: b, identical: a.hash === b.hash }));
  process.exit(a.hash === b.hash ? 0 : 1);
}

if (mode === "oracle") {
  const n = Number(arg3 ?? 200), corpus = await loadCorpus(root);
  const prose = corpus.docs.filter((d) => (d.kind === "user" || d.kind === "assistant") && d.text.length > 60);
  const byFile = new Map([...corpus.sessions.values()].map((s) => [s.file, s.id]));
  const strings: string[] = [];
  while (strings.length < n) { const d = pick(prose), words = d.text.split(/\s+/), at = Math.floor(rnd() * Math.max(1, words.length - 4)), s = words.slice(at, at + 3).join(" ");
    if (/^[A-Za-z0-9][A-Za-z0-9 _./-]{10,48}[A-Za-z0-9]$/.test(s) && !s.includes("REDACTED") && !strings.includes(s)) strings.push(s); }
  const gaps: Record<string, number> = {}, unexplained: any[] = []; let rgSessions = 0, returned = 0, inRanked = 0;
  for (const s of strings) {
    let out = ""; try { out = execFileSync("rg", ["-l", "-i", "-F", "--", s, root], { encoding: "utf8", maxBuffer: 16 << 20 }); } catch (e: any) { if (e.status !== 1) throw e; }
    const rg = new Set(out.split("\n").filter(Boolean).map((f) => byFile.get(f) ?? f));
    const exact = await historySearch({ regex: s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), scope: "all", limit: 50 }, { root, cwd });
    const ranked = await historySearch({ query: s, scope: "all", limit: 50 }, { root, cwd });
    const got = new Set((exact.results ?? []).map((r: any) => r.id)), rankedIds = new Set((ranked.results ?? []).map((r: any) => r.id)), low = s.toLowerCase();
    for (const id of rg) { rgSessions++; if (rankedIds.has(id)) inRanked++;
      if (got.has(id)) { returned++; continue; }
      const inProse = prose.some((d) => d.session === id && d.text.toLowerCase().includes(low));
      const inTools = corpus.docs.some((d) => d.session === id && (d.kind === "tool_call" || d.kind === "tool_result") && d.text.toLowerCase().includes(low));
      const cause = exact.truncated && inProse ? "beyond the 50-result limit" : inProse ? "UNEXPLAINED" : inTools ? "only in tool calls or tool results (not searched by the exact matcher)" : "only in bookkeeping, system prompt, reasoning or images (never searched)";
      gaps[cause] = (gaps[cause] ?? 0) + 1; if (cause === "UNEXPLAINED") unexplained.push({ string: createHash("sha256").update(s).digest("hex").slice(0, 12), session: id });
    } }
  console.log(JSON.stringify({ strings: n, rgSessionHits: rgSessions, returnedByExactSearch: returned, gapsByCause: gaps, unexplained, rankedTop50ContainsRgSession: `${inRanked}/${rgSessions}` }, null, 1));
  process.exit(unexplained.length ? 1 : 0);
}

if (mode === "latency") {
  const gold: any[] = JSON.parse(readFileSync(arg3, "utf8")), runs = Number(arg4 ?? 5), q = pick(gold).query, times: number[] = []; let last: any;
  for (let i = 0; i < runs; i++) { const t = performance.now(); last = await historySearch({ query: q, scope: "all" }, { root, cwd }); times.push(Math.round(performance.now() - t)); }
  console.log(JSON.stringify({ runs, ms: times, firstMs: times[0], medianOfRestMs: [...times.slice(1)].sort((a, z) => a - z)[(times.length - 1) >> 1], complete: last.complete, partial: last.partial_reasons, scan: last.scan, results: last.results.length, rssMB: Math.round(process.memoryUsage().rss / 1048576) }));
}

if (mode === "cost") {
  // Preregistered policy: one HistorySearch, then HistoryGet with entry_id on results in rank order, at most 5 reads.
  const gold: any[] = JSON.parse(readFileSync(arg3, "utf8")), corpus = await loadCorpus(root); const rows: any[] = [];
  for (const q of gold) {
    const search = await historySearch({ query: q.query, scope: "all", limit: 50, agent: false }, { root, cwd }); let bytes = JSON.stringify(search).length, calls = 1, found = false;
    const allowed = (search.results ?? []).filter((r: any) => !q.asOf || (r.id !== q.session && (corpus.sessions.get(r.id)?.started ?? "9") < q.asOf)).slice(0, 5);
    for (const r of allowed) { if (!r.matches?.[0]) continue; const got = await historyGet({ conversation_id: r.id, entry_id: r.matches[0].entry_id, all_workspaces: true }, { root, cwd }); calls++; bytes += JSON.stringify(got).length;
      if (got.messages.some((m: any) => q.gold.some((g: any) => g.session === r.id && g.entry === m.id))) { found = true; break; } }
    rows.push({ set: q.set, found, calls, tokens: Math.ceil(bytes / 4) });
  }
  const med = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1];
  const sum = (rs: any[]) => ({ n: rs.length, reachedGoldEntry: rs.filter((r) => r.found).length, medianCallsWhenReached: med(rs.filter((r) => r.found).map((r) => r.calls)) ?? null, medianTokensWhenReached: med(rs.filter((r) => r.found).map((r) => r.tokens)) ?? null, medianTokensSpentWhenNot: med(rs.filter((r) => !r.found).map((r) => r.tokens)) ?? null });
  console.log(JSON.stringify({ all: sum(rows), T: sum(rows.filter((r) => r.set === "T")), M: sum(rows.filter((r) => r.set === "M")) }, null, 1));
}

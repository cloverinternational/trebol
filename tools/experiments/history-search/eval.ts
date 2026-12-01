/**
 * Runs the preregistered deterministic systems over a frozen snapshot.
 *   node --experimental-strip-types tools/experiments/history-search/eval.ts rank <snapshotRoot> <gold.json> <out.json> <s0Module>
 * Writes, per query and system, sessions in rank order with at most 3 entry ids each.
 * Query text never leaves the ignored artifacts directory.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { loadCorpus, type CorpusDoc } from "./corpus.ts";
import { createHistoryRanker, queryTerms, type RankOptions } from "../../../.pi/lib/tools/history-rank.ts";

type Ranked = { session: string; entries: string[] }[];
const [mode, root, goldPath, outPath, s0Path] = process.argv.slice(2);
if (mode !== "rank") throw new Error("usage: eval.ts rank <snapshotRoot> <gold.json> <out.json> <s0Module>");
const gold: any[] = JSON.parse(readFileSync(goldPath, "utf8"));
const corpus = await loadCorpus(root);
const RAW_BUDGET = 256 * 1024 * 1024;
/** FULL as preregistered; the module defaults changed after the sealed decisions. */
const PRE: RankOptions = { fields: "all", phraseFirst: true };

function rank(docs: Iterable<CorpusDoc>, query: string, options: RankOptions): Ranked {
  const ranker = createHistoryRanker(query, options);
  for (const doc of docs) ranker.add(doc);
  return ranker.finish().sessions.map((s) => ({ session: s.session, entries: [...new Set(s.entries.map((e) => e.entry).filter((e) => e !== "title"))].slice(0, 10) }));
}
const budgeted = corpus.docs.filter((d) => d.rawEnd <= RAW_BUDGET);
// Amendment 1: T queries are copied from TaskManage entries, so those entries are not candidates for T.
const noTask = corpus.docs.filter((d) => d.tool !== "TaskManage"), noTaskBudgeted = noTask.filter((d) => d.rawEnd <= RAW_BUDGET);
const ARMS: Record<string, (q: any) => Ranked> = {
  FULL: (q) => rank(q.set === "T" ? noTask : corpus.docs, q.query, PRE),
  "A1-complete": (q) => rank(q.set === "T" ? noTaskBudgeted : budgeted, q.query, PRE),
  "A2-any": (q) => rank(q.set === "T" ? noTask : corpus.docs, q.query, { ...PRE, match: "all" }),
  "A3-bm25": (q) => rank(q.set === "T" ? noTask : corpus.docs, q.query, { ...PRE, scoring: "coordinate" }),
  "A4-toolfields": (q) => rank(q.set === "T" ? noTask : corpus.docs, q.query, { ...PRE, fields: "prose" }),
  "A5-phrase": (q) => rank(q.set === "T" ? noTask : corpus.docs, q.query, { ...PRE, phraseFirst: false }),
  // Post hoc: the module defaults after the preregistered decisions (prose fields, no phrase tier).
  SHIPPED: (q) => rank(q.set === "T" ? noTask : corpus.docs, q.query, {}),
};
const byFile = new Map([...corpus.sessions.values()].map((s) => [s.file, s.id]));
function rg(query: string): Ranked {
  const score = new Map<string, { terms: number; lines: number }>();
  for (const term of queryTerms(query)) {
    let out = ""; try { out = execFileSync("rg", ["-c", "-i", "-F", "--", term, root], { encoding: "utf8", maxBuffer: 64 << 20 }); } catch (e: any) { out = e.status === 1 ? "" : (() => { throw e; })(); }
    for (const line of out.split("\n")) { const at = line.lastIndexOf(":"); if (at < 0) continue; const file = line.slice(0, at), v = score.get(file) ?? { terms: 0, lines: 0 }; v.terms++; v.lines += Number(line.slice(at + 1)); score.set(file, v); }
  }
  return [...score].sort((a, z) => z[1].terms - a[1].terms || z[1].lines - a[1].lines || a[0].localeCompare(z[0])).map(([file]) => ({ session: byFile.get(file) ?? file, entries: [] }));
}
const s0 = s0Path ? await import(s0Path) : undefined;
async function current(query: string): Promise<{ ranked: Ranked; complete: boolean }> {
  const r = await s0.historySearch({ query, scope: "all", limit: 50, snippet: true }, { root, cwd: process.cwd() });
  return { ranked: (r.results ?? []).map((x: any) => ({ session: x.id, entries: [] })), complete: Boolean(r.complete) };
}
/** As-of rule for M queries: drop the calling session and sessions that started at or after the call. */
function allowed(q: any, ranked: Ranked): Ranked {
  if (!q.asOf) return ranked.slice(0, 50);
  return ranked.filter((r) => r.session !== q.session && (corpus.sessions.get(r.session)?.started ?? "9") < q.asOf).slice(0, 50);
}
const out: any = { root, gold: goldPath, queries: gold.length, corpus: { docs: corpus.docs.length, sessions: corpus.sessions.size, budgetedDocs: budgeted.length }, results: {} };
let n = 0;
for (const q of gold) {
  const row: any = {};
  for (const [name, run] of Object.entries(ARMS)) row[name] = allowed(q, run(q));
  if (process.env.SKIP_BASELINES !== "1") row.S1 = allowed(q, rg(q.query));
  if (s0 && process.env.SKIP_BASELINES !== "1") { const c = await current(q.query); row.S0 = allowed(q, c.ranked); row.S0complete = c.complete; }
  out.results[q.qid] = row;
  if (++n % 20 === 0) console.error(`${n}/${gold.length}`);
}
writeFileSync(outPath, JSON.stringify(out));
console.log(JSON.stringify(out.corpus), "->", outPath);

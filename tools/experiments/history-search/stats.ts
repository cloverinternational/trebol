/**
 * Metrics and paired bootstrap for eval.ts output.
 *   node --experimental-strip-types tools/experiments/history-search/stats.ts <gold.json> <results.json> [agent.json]
 */
import { readFileSync } from "node:fs";
const [goldPath, resultsPath, agentPath] = process.argv.slice(2);
const gold: any[] = JSON.parse(readFileSync(goldPath, "utf8")), res = JSON.parse(readFileSync(resultsPath, "utf8")).results;
const agent = agentPath ? JSON.parse(readFileSync(agentPath, "utf8")).results : {};
type Ranked = { session: string; entries: string[] }[];
const dcg = (gains: number[]) => gains.reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);
function score(q: any, ranked: Ranked, level: "entry" | "session") {
  const gain = new Map<string, number>();
  for (const g of q.gold) { const key = level === "entry" ? `${g.session}#${g.entry}` : g.session; gain.set(key, Math.max(gain.get(key) ?? 0, g.gain)); }
  const flat = (level === "entry" ? ranked.flatMap((r) => r.entries.slice(0, 3).map((e) => `${r.session}#${e}`)) : ranked.map((r) => r.session)).slice(0, 10);
  const gains = flat.map((k) => gain.get(k) ?? 0), ideal = [...gain.values()].sort((a, z) => z - a).slice(0, 10);
  // Secondary: is a gold entry among the 3 entries shown for its session, given that session is in the top 10?
  const top = ranked.slice(0, 10), goldSessions = new Set(q.gold.map((g: any) => g.session)), found = top.filter((r) => goldSessions.has(r.session));
  const shown = found.some((r) => r.entries.slice(0, 3).some((e) => q.gold.some((g: any) => g.session === r.session && g.entry === e)));
  return { ndcg: dcg(gains) / dcg(ideal), r5: gains.slice(0, 5).some(Boolean) ? 1 : 0, r10: gains.some(Boolean) ? 1 : 0, found: found.length ? 1 : 0, shown: shown ? 1 : 0 };
}
let seed = 20261201; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)))];
function boot(diffs: number[], clusters: string[]) {
  const B = 10000, q: number[] = [], c: number[] = [];
  const groups = new Map<string, number[]>(); diffs.forEach((d, i) => { if (!groups.has(clusters[i])) groups.set(clusters[i], []); groups.get(clusters[i])!.push(d); });
  const G = [...groups.values()];
  for (let b = 0; b < B; b++) {
    let s = 0; for (let i = 0; i < diffs.length; i++) s += diffs[Math.floor(rnd() * diffs.length)]; q.push(s / diffs.length);
    let t = 0, n = 0; for (let i = 0; i < G.length; i++) { const g = G[Math.floor(rnd() * G.length)]; for (const d of g) { t += d; n++; } } c.push(t / (n || 1));
  }
  q.sort((a, z) => a - z); c.sort((a, z) => a - z);
  const ci = (s: number[], a: number) => [pct(s, a / 2), pct(s, 1 - a / 2)];
  return { q95: ci(q, 0.05), qAdj: ci(q, 0.05 / 8), c95: ci(c, 0.05), cAdj: ci(c, 0.05 / 8) };
}
const f = (x: number) => (x >= 0 ? "+" : "") + x.toFixed(3), iv = (v: number[]) => `[${f(v[0])}, ${f(v[1])}]`;
function table(label: string, subset: any[]) {
  console.log(`\n## ${label}: n=${subset.length} queries, ${new Set(subset.map((q) => q.session)).size} sessions`);
  const sys = (name: string, level: "entry" | "session") => subset.map((q) => score(q, (name === "AGENT" ? agent[q.qid]?.ranked : res[q.qid]?.[name]) ?? [], level));
  const names = Object.keys(res[subset[0].qid]).filter((k) => Array.isArray(res[subset[0].qid][k]));
  console.log("system         level    nDCG@10  R@5    R@10");
  for (const name of [...names, ...(agentPath ? ["AGENT"] : [])]) for (const level of (name.startsWith("S") ? ["session"] : ["session", "entry"]) as ("entry" | "session")[]) {
    const s = sys(name, level); console.log(`${name.padEnd(14)} ${level.padEnd(8)} ${mean(s.map((x) => x.ndcg)).toFixed(3)}    ${mean(s.map((x) => x.r5)).toFixed(3)}  ${mean(s.map((x) => x.r10)).toFixed(3)}` + (level === "entry" ? `   gold entry shown in its session's top 3: ${s.filter((x) => x.shown).length}/${s.filter((x) => x.found).length} sessions found` : ""));
  }
  if (subset[0] && res[subset[0].qid].S0complete !== undefined) console.log("S0 complete scans:", subset.filter((q) => res[q.qid].S0complete).length, "/", subset.length);
  console.log("\ncomparison (nDCG@10)         diff     95% CI             99.375% CI         cluster 95%        cluster 99.375%    verdict");
  const cmp = (a: string, b: string, level: "entry" | "session", name: string) => {
    const A = sys(a, level), Bs = sys(b, level), d = A.map((x, i) => x.ndcg - Bs[i].ndcg), ci = boot(d, subset.map((q) => q.session));
    const pos = ci.qAdj[0] > 0 && ci.cAdj[0] > 0, neg = ci.qAdj[1] < 0 && ci.cAdj[1] < 0, half = Math.max(ci.qAdj[1] - ci.qAdj[0], ci.cAdj[1] - ci.cAdj[0]) / 2;
    console.log(`${name.padEnd(28)} ${f(mean(d))}   ${iv(ci.q95).padEnd(18)} ${iv(ci.qAdj).padEnd(18)} ${iv(ci.c95).padEnd(18)} ${iv(ci.cAdj).padEnd(18)} ${pos ? "positive" : neg ? "NEGATIVE" : half <= 0.10 ? "no effect" : "insufficient data"}`);
  };
  if (names.includes("S0")) cmp("FULL", "S0", "session", "FULL - S0 current (session)");
  cmp("FULL", "S1", "session", "FULL - S1 rg (session)");
  for (const a of names.filter((n) => /^A\d/.test(n))) cmp("FULL", a, "session", `FULL - ${a}`);
  if (agentPath) cmp("AGENT", "FULL", "session", "AGENT - FULL");
  if (names.includes("SHIPPED")) { console.log("(post hoc, no decision)"); cmp("SHIPPED", "FULL", "session", "SHIPPED - FULL"); if (names.includes("S0")) cmp("SHIPPED", "S0", "session", "SHIPPED - S0 current"); if (names.includes("S1")) cmp("SHIPPED", "S1", "session", "SHIPPED - S1 rg"); }
  console.log("(entry level, descriptive only)");
  for (const a of names.filter((n) => /^A\d/.test(n))) cmp("FULL", a, "entry", `FULL - ${a} [entry]`);
  if (agentPath) cmp("AGENT", "FULL", "entry", "AGENT - FULL [entry]");
}
table("ALL", gold); table("T", gold.filter((q) => q.set === "T")); table("M", gold.filter((q) => q.set === "M"));

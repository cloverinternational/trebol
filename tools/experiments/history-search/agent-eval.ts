/**
 * Search subagent arm (search / read / submit). The preregistered first design, which handed the child a
 * pre-built snapshot of FULL's candidates, was removed from the product before release.
 *   node --experimental-strip-types tools/experiments/history-search/agent-eval.ts <snapshotRoot> <gold.json> <out.json> [model] [concurrency]
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { loadCorpus } from "./corpus.ts";
import { createHistoryRanker, type HistoryDoc } from "../../../.pi/lib/tools/history-rank.ts";
import { searchHistoryWithAgent } from "../../../.pi/lib/tools/history-agent.ts";

const [root, goldPath, outPath, model = "clover-plexus/glm-5p3-flash", conc = "4"] = process.argv.slice(2);
const gold: any[] = JSON.parse(readFileSync(goldPath, "utf8")), corpus = await loadCorpus(root);
const bySession = new Map<string, HistoryDoc[]>(); for (const d of corpus.docs) { if (!bySession.has(d.session)) bySession.set(d.session, []); bySession.get(d.session)!.push(d); }
const noTask = corpus.docs.filter((d) => d.tool !== "TaskManage");
const pi = { exec: (cmd: string, args: string[], opts: any) => new Promise<any>((done) => {
  const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] }); let stdout = "", stderr = "", killed = false;
  const timer = setTimeout(() => { killed = true; child.kill("SIGKILL"); }, opts.timeout ?? 45000);
  child.stdout.on("data", (d) => { if (stdout.length < 8 << 20) stdout += d; }); child.stderr.on("data", (d) => { if (stderr.length < 1 << 20) stderr += d; });
  child.on("close", (code) => { clearTimeout(timer); done({ code, stdout, stderr, killed }); });
}) };
function usage(stdout = "") { let input = 0, output = 0, turns = 0;
  let fresh = 0, cached = 0, peak = 0;
  for (const line of stdout.split("\n")) { if (!line.includes('"usage"')) continue; try { const e = JSON.parse(line); const u = e.type === "message_end" && e.message?.role === "assistant" ? e.message.usage : undefined; if (u) { fresh += (u.input ?? 0) + (u.cacheWrite ?? 0); cached += u.cacheRead ?? 0; peak = Math.max(peak, (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0)); input += (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0); output += u.output ?? 0; turns++; } } catch { /* partial line */ } }
  return { input, fresh, cached, peak, output, turns }; }
// Resume: queries already present in the output file are kept and skipped.
const out: any = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : { model, results: {} }; let next = 0, done = Object.keys(out.results).length;
async function worker() {
  for (;;) { const q = gold[next++]; if (!q) return; if (out.results[q.qid]) continue;
    const docs = q.set === "T" ? noTask : corpus.docs, ranker = createHistoryRanker(q.query, { fields: "all", phraseFirst: true }); for (const d of docs) ranker.add(d);
    const ranked = ranker.finish();
    ranked.sessions = ranked.sessions.filter((s) => !q.asOf || (s.session !== q.session && (corpus.sessions.get(s.session)?.started ?? "9") < q.asOf));
    const r: any = await searchHistoryWithAgent({ pi, cwd: process.cwd(), model, query: q.query, scope: { root, ...(q.asOf ? { excludeSessions: [q.session], before: q.asOf } : {}), ...(q.set === "T" ? { excludeTools: ["TaskManage"] } : {}) },
      exists: (s, e) => (bySession.get(s) ?? []).some((d) => d.entry === e) && (!q.asOf || (s !== q.session && (corpus.sessions.get(s)?.started ?? "9") < q.asOf)) });
    const base = ranked.sessions.map((s) => ({ session: s.session, entries: [...new Set(s.entries.map((e) => e.entry).filter((e) => e !== "title"))].slice(0, 10) }));
    const order = [...new Set((r.selected ?? []).map((p: any) => p.session))] as string[];
    const first = order.map((id) => ({ session: id, entries: [...new Set([...r.selected.filter((p: any) => p.session === id).map((p: any) => p.entry), ...(base.find((b) => b.session === id)?.entries ?? [])])].slice(0, 10) }));
    out.results[q.qid] = { status: r.status, reason: r.reason, selected: (r.selected ?? []).map((p: any) => ({ session: p.session, entry: p.entry })), calls: r.calls, ms: r.ms, usage: usage(r.stdout), ranked: [...first, ...base.filter((b) => !order.includes(b.session))].slice(0, 50) };
    console.error(`${++done}/${gold.length} ${q.qid} ${r.status} ${r.ms ?? ""}ms`);
    writeFileSync(outPath, JSON.stringify(out));
  }
}
await Promise.all(Array.from({ length: Number(conc) }, worker));
const rows = Object.values(out.results) as any[]; const med = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1];
console.log(JSON.stringify({ n: rows.length, status: rows.reduce((m: any, r) => (m[r.status] = (m[r.status] ?? 0) + 1, m), {}), medianMs: med(rows.map((r) => r.ms ?? 0)), medianFreshInput: med(rows.map((r) => r.usage.fresh)), medianCachedInput: med(rows.map((r) => r.usage.cached)), medianPeakContext: med(rows.map((r) => r.usage.peak)), medianTurns: med(rows.map((r) => r.usage.turns)), medianInputTokens: med(rows.map((r) => r.usage.input)), medianOutputTokens: med(rows.map((r) => r.usage.output)), totalInput: rows.reduce((s, r) => s + r.usage.input, 0), totalOutput: rows.reduce((s, r) => s + r.usage.output, 0) }));

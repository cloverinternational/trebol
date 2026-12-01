/**
 * Mutation check for the history ranker and the redaction filter: every mutant must make a test fail.
 *   node tools/experiments/history-search/mutation-check.mjs
 * Each mutant is one textual edit, applied, tested and restored. A survivor exits non-zero.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const TESTS = [".pi/test/tools/history-rank.test.ts", ".pi/test/tools/history-ranked-search.test.ts"];
const R = ".pi/lib/tools/history-rank.ts", M = ".pi/lib/tools/history-matching.ts", D = ".pi/lib/tools/history-docs.ts", S = ".pi/lib/tools/history-ranked-search.ts", T = ".pi/lib/tools/swarm-history-tools.ts";
const MUTANTS = [
  ["ranker: idf ignored", R, "idf[i] * (c.tf[i] * (k1 + 1))", "1 * (c.tf[i] * (k1 + 1))"],
  ["ranker: no length normalisation", R, "k1 = 1.2, b = 0.75", "k1 = 1.2, b = 0"],
  ["ranker: match:all filter removed", R, 'if (options.match === "all" && !group.seen.every(Boolean)) continue;', ""],
  ["ranker: word-boundary check removed", R, "if (at === 0 || !WORD.test(text[at - 1]))", "if (true)"],
  ["ranker: session order reversed", R, "sessions.sort((a, z) => Number(z.phrase) - Number(a.phrase) || z.score - a.score", "sessions.sort((a, z) => Number(z.phrase) - Number(a.phrase) || a.score - z.score"],
  ["ranker: entry order reversed", R, "Number(z.phrase) - Number(a.phrase) || z.score - a.score || (z.ts ?? \"\").localeCompare(a.ts ?? \"\") || a.entry", "Number(z.phrase) - Number(a.phrase) || a.score - z.score || (z.ts ?? \"\").localeCompare(a.ts ?? \"\") || a.entry"],
  ["ranker: prose filter removed", R, 'if (fields === "prose" && (doc.kind === "tool_call" || doc.kind === "tool_result")) return;', ""],
  ["ranker: phrase tier ignored", R, "phrase = at >= 0;", "phrase = false;"],
  ["ranker: coordinate scoring equals bm25", R, 'options.scoring === "coordinate" ? 1 :', 'false ? 1 :'],
  ["ranker: stopwords kept", R, "!STOP.has(t.toLowerCase()) && [...t].length > 1", "true"],
  ["ranker: recency tie-break dropped", R, '|| (z.entries[0].ts ?? "").localeCompare(a.entries[0].ts ?? "") || a.session', "|| a.session"],
  ["ranker: candidate limit not flagged", R, "{ candidateLimit = true; return; }", "{ return; }"],
  ["redaction: private key block", M, '.replace(REDACT_PRIVATE_KEY, "[REDACTED PRIVATE KEY]")', ""],
  ["redaction: vendor tokens", M, '.replace(REDACT_VENDOR, "[REDACTED]")', ""],
  ["redaction: licence keys", M, '.replace(REDACT_LICENSE, "[REDACTED]")', ""],
  ["redaction: gh/sk tokens", M, '.replace(REDACT_TOKEN, "[REDACTED]")', ""],
  ["redaction: key=value assignments", M, ".replace(REDACT_ASSIGNMENT, (_match, jsonPrefix, _jsonValue, assignmentPrefix) => `${jsonPrefix ?? assignmentPrefix}[REDACTED]`)", ""],
  ["redaction: secret-named keys in tool arguments", D, 'if (SECRET_KEY.test(key)) return "[REDACTED]";', ""],
  ["redaction: document text not redacted", D, "export function redactHistoryDocText(text: string): string { return redactHistoryText(text); }", "export function redactHistoryDocText(text: string): string { return text; }"],
  ["redaction: tool argument strings not redacted", D, 'if (typeof value === "string") return redactHistoryDocText(value);', 'if (typeof value === "string") return value;'],
  ["docs: history tools' own calls indexed", D, '|| SELF_TOOLS.has(String(block.name ?? block.toolName ?? ""))) continue;', ") continue;"],
  ["agent: submit accepts unread entries", ".pi/lib/tools/history-search-worker.ts", "refs.some((r: string) => !read.has(r)) || ", ""],
  ["agent: submit does not end the run", ".pi/lib/tools/history-search-worker.ts", "return out({ submitted: true }, { terminate: true });", "return out({ submitted: true });"],
  ["agent: excluded sessions visible", ".pi/lib/tools/history-search-worker.ts", "if (excludeSessions.has(String(entry.id)) || ", "if ("],
  ["agent: parent accepts unverified ids", ".pi/lib/tools/history-agent.ts", "if (!await input.exists(session, entry))", "if (false)"],
  ["agent: runs when switched off", T, 'bool(params, "agent", true) && process.env', 'true && process.env'],
  ["search: calling session not moved last", S, "sessions = [...sessions.filter((s) => s.session !== input.currentSession), ...sessions.filter((s) => s.session === input.currentSession)];", ""],
  ["get: requested entry not fitted first", T, "const order = [target, ...selectedMessages.map((_, j) => j).filter((j) => j !== target).sort((a, z) => Math.abs(a - target) - Math.abs(z - target) || a - z)];", "const order = selectedMessages.map((_, j) => j).reverse();"],
];
const run = () => spawnSync("npx", ["vitest", "run", ...TESTS], { encoding: "utf8" });
if (run().status !== 0) { console.error("tests do not pass unmutated"); process.exit(2); }
const survivors = [];
for (const [name, file, from, to] of MUTANTS) {
  const original = readFileSync(file, "utf8");
  if (original.split(from).length !== 2) { console.log(`STALE   ${name} (pattern occurs ${original.split(from).length - 1} times)`); survivors.push(name + " [stale]"); continue; }
  writeFileSync(file, original.replace(from, to));
  let killed; try { killed = run().status !== 0; } finally { writeFileSync(file, original); }
  console.log(`${killed ? "killed " : "SURVIVED"} ${name}`); if (!killed) survivors.push(name);
}
console.log(JSON.stringify({ mutants: MUTANTS.length, killed: MUTANTS.length - survivors.length, survivors }));
process.exit(survivors.length ? 1 : 0);

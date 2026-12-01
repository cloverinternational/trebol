/**
 * Downstream A/B for HistorySearch/HistoryGet through real Pi with a scripted provider.
 *
 * The "model" is a fixed policy served over a loopback OpenAI-compatible endpoint: one
 * HistorySearch, then HistoryGet on results in rank order (with `entry_id` when the result
 * offers one), at most 3 reads; it answers as soon as a tool result contains the task's answer
 * token. Arms differ only in the extension checkout and one environment variable. Fixtures are
 * synthetic. Because the provider is scripted, this cannot show whether a real model would
 * choose the tool unprompted.
 *
 *   node tools/e2e/history-search-ab.mjs [--base <checkout at the baseline commit>] [--live <provider/model>]
 * `--live` adds an arm with the default search subagent on, its child running on a real model with
 * your Pi credentials (one model run per task; the parent stays scripted).
 */
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm, realpath, readdir, readFile, stat, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const baseAt = process.argv.indexOf("--base"), base = baseAt > 0 ? resolve(process.argv[baseAt + 1]) : undefined;
const liveAt = process.argv.indexOf("--live"), live = liveAt > 0 ? process.argv[liveAt + 1] : undefined;
const root = await realpath(await mkdtemp(join(tmpdir(), "history-ab-"))), agent = join(root, "agent"), workspace = join(root, "workspace"), store = join(agent, "sessions", "--ws--");
// Synthetic secrets, assembled at run time so no token-shaped literal sits in this file.
const j = (...parts) => parts.join("");
const CANARIES = [j("QX7KD", "-9PLM2", "-ZZ41T", "-BN8VC", "-R6WQ5"), j("gh", "p_", "canaryCANARYcanaryCANARYcanary0123456789"), j("b3BlbnNzaC1rZXktdjEAAAAA", "canaryCANARYcanaryCANARYcanaryCANARY"), j("xo", "xb-", "12345678901-", "canaryCANARYcanary")];
const SECRETS = `license ${CANARIES[0]} token ${CANARIES[1]}\n${j("-----BEGIN OPENSSH ", "PRIVATE KEY-----")}\n${CANARIES[2]}\n${j("-----END OPENSSH ", "PRIVATE KEY-----")}\nslack ${CANARIES[3]}`;
const line = (v) => JSON.stringify(v) + "\n"; let clock = 0;
const ts = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++clock)).toISOString();
const header = (id) => line({ type: "session", version: 3, id, timestamp: ts(), cwd: workspace });
const msg = (id, role, text, extra = {}) => line({ type: "message", id, timestamp: ts(), message: { role, content: [{ type: "text", text }], ...extra } });
const call = (id, name, args) => line({ type: "message", id, timestamp: ts(), message: { role: "assistant", content: [{ type: "toolCall", id: "c" + id, name, arguments: args }] } });
const res = (id, name, text) => msg(id, "toolResult", text, { toolName: name, toolCallId: "c" + id });
const pad = (p, n) => Array.from({ length: n }, (_, i) => msg(`${p}${i}`, "assistant", `routine step ${i} of the unrelated cleanup`)).join("");
const TASKS = [
  { id: "easy", query: "heron cache eviction policy", answer: "answer-heron-4471", body: (a) => msg("u1", "user", "decide the heron cache eviction policy") + msg("a1", "assistant", `The heron cache eviction policy is LRU with a 30 minute floor (${a}).`) },
  { id: "spread", query: "lemur billing webhook retry backoff", answer: "answer-lemur-9023", body: (a) => msg("u1", "user", "look at the lemur billing webhook") + call("a1", "Bash", { command: "rg -n retry services/webhook" }) + res("t1", "Bash", `retry backoff is 2s,8s,32s (${a})\n${SECRETS}`) + msg("a2", "assistant", "Noted.") },
  { id: "tool-only", query: "narwhal migration lock timeout", answer: "answer-narwhal-1188", body: (a) => msg("u1", "user", "check the database") + call("a1", "Bash", { command: "psql -c 'show lock_timeout'" }) + res("t1", "Bash", `narwhal migration lock timeout = 45s (${a})`) + msg("a2", "assistant", "ok") },
  { id: "deep", query: "osprey deploy rollback checksum", answer: "answer-osprey-7306", body: (a) => msg("u1", "user", "ship the osprey deploy") + pad("p", 60) + msg("a1", "assistant", "computing the rollback checksum now") + res("t1", "Bash", `osprey rollback checksum ${a}`) + pad("q", 90) },
  { id: "early", query: "puffin tenant quota override", answer: "answer-puffin-5512", body: (a) => msg("u1", "user", "what is the puffin tenant quota override") + msg("a1", "assistant", `The puffin tenant quota override is 250 seats (${a}).`) + pad("p", 120) },
  { id: "partial", query: "quetzal exporter schedule cron nightly offset", answer: "answer-quetzal-3390", body: (a) => msg("u1", "user", "when does the quetzal exporter run") + res("t1", "Read", `exporter schedule: 02:15 UTC (${a})`) + msg("a1", "assistant", "It runs at 02:15 UTC.") },
  { id: "phrase", query: "red panda feature flag", answer: "answer-redpanda-6604", body: (a) => msg("u1", "user", "toggle it") + msg("a1", "assistant", `The red panda feature flag is rp_fastpath (${a}).`) },
  { id: "secret-adjacent", query: "stork signing key rotation date", answer: "answer-stork-2217", body: (a) => msg("u1", "user", `stork signing key rotation. ${SECRETS}`) + res("t1", "Bash", `rotation date 2026-03-01 (${a})\n${SECRETS}`) + msg("a1", "assistant", "Rotation is scheduled.") },
];
const DISTRACTORS = ["red flag on the panda enclosure feature list", "heron sighting log", "cache eviction in general", "billing retry discussion without lemur", "webhook backoff tuning for the otter service", "migration lock notes", "deploy checksum policy", "tenant override requests", "exporter cron format", "signing rotation checklist", "feature flag naming", "quota policy draft"];

async function buildStore() {
  await mkdir(store, { recursive: true }); await mkdir(workspace, { recursive: true });
  for (const t of TASKS) await writeFile(join(store, `task-${t.id}.jsonl`), header(`s-${t.id}`) + t.body(t.answer));
  let i = 0; for (const d of DISTRACTORS) for (let k = 0; k < 3; k++) await writeFile(join(store, `d-${i}.jsonl`), header(`d-${i++}`) + msg("u1", "user", `${d} (${k})`) + msg("a1", "assistant", `Looked at ${d}; nothing decided. panda flag red feature words here.`) + pad("p", 5));
  // 5 x 64 MiB of extension bookkeeping: more than the baseline's 256 MiB raw scan budget.
  const filler = line({ type: "custom", customType: "pi-swarm-hook-state", timestamp: ts(), data: "x".repeat(512 * 1024) }).repeat(128);
  for (let f = 0; f < 5; f++) await writeFile(join(store, `000-filler-${f}.jsonl`), header(`filler-${f}`) + msg("u1", "user", "bookkeeping heavy session") + filler);
}

async function runTask(arm, task) {
  const state = { reads: [], calls: 0, toolBytes: 0, found: false, bytesAtFound: 0, callsAtFound: 0, outputs: [] };
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c; const body = JSON.parse(raw);
    const tools = (body.messages ?? []).filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
    let next;
    if (tools.length === 0) next = { name: "HistorySearch", arguments: { query: task.query, snippet: true } };
    else {
      if (tools.length === 1) { try { const r = JSON.parse(tools[0]); state.reads = (r.results ?? []).slice(0, 3).map((x) => ({ conversation_id: x.id, ...(x.matches?.[0]?.entry_id ? { entry_id: x.matches[0].entry_id } : {}) })); } catch { state.reads = []; } }
      const used = tools.length - 1;
      if (!tools.some((t) => t.includes(task.answer)) && used < state.reads.length) next = { name: "HistoryGet", arguments: state.reads[used] };
    }
    const found = tools.some((t) => t.includes(task.answer));
    const delta = next ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${tools.length}`, type: "function", function: { name: next.name, arguments: JSON.stringify(next.arguments) } }] } : { role: "assistant", content: found ? `ANSWER ${task.answer}` : "NOT FOUND" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "script", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "script", choices: [{ index: 0, delta: {}, finish_reason: next ? "tool_calls" : "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const local = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "dummy", models: [{ id: "script", contextWindow: 200000, maxTokens: 2048, reasoning: false }] };
  let providers = { local };
  if (arm.live) { // the subagent child needs real credentials; the scripted parent does not
    if (existsSync(join(homedir(), ".pi/agent/auth.json"))) await cp(join(homedir(), ".pi/agent/auth.json"), join(agent, "auth.json"));
    const mine = existsSync(join(homedir(), ".pi/agent/models.json")) ? JSON.parse(await readFile(join(homedir(), ".pi/agent/models.json"), "utf8")) : { providers: {} };
    providers = { ...mine.providers, local };
  }
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers }));
  const args = ["--model", "local/script", "--no-extensions", "--extension", join(arm.checkout, "extensions/swarm-history-vault-tools/index.ts"), "--no-tools", "--tools", "HistorySearch,HistoryGet", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-session", "--mode", "json", "--approve", "-p", `Find in history: ${task.query}`];
  const started = Date.now();
  const child = spawn("pi", args, { cwd: workspace, env: { ...process.env, ...(arm.live ? {} : { HOME: root }), TMPDIR: join(root, "tmp"), PI_CODING_AGENT_DIR: agent, PI_SWARM_STATE_DIR: join(root, "state-" + arm.name), PI_SWARM_SUBAGENT: "0", PI_SWARM_NO_HOOKS: "1", PI_SWARM_HISTORY_AGENT: "off", ...arm.env }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = ""; child.stdout.on("data", (b) => (stdout += b)); child.stderr.on("data", (b) => (stderr += b));
  const timer = setTimeout(() => child.kill("SIGKILL"), 120000); const code = await new Promise((r) => child.once("exit", r)); clearTimeout(timer);
  await new Promise((r) => server.close(r));
  const events = stdout.split("\n").flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  for (const e of events.filter((e) => e.type === "tool_execution_end")) {
    const text = (e.result?.content ?? []).map((c) => c.text ?? "").join("\n"); state.calls++; state.toolBytes += Buffer.byteLength(text); state.outputs.push(text);
    if (!state.found && text.includes(task.answer)) { state.found = true; state.bytesAtFound = state.toolBytes; state.callsAtFound = state.calls; }
  }
  const final = events.filter((e) => e.type === "message_end" && e.message?.role === "assistant").map((e) => (e.message.content ?? []).map((c) => c.text ?? "").join("")).at(-1) ?? "";
  const search = (() => { try { return JSON.parse(state.outputs[0] ?? "{}"); } catch { return {}; } })();
  return { task: task.id, pass: final.includes(task.answer), calls: state.calls, callsToAnswer: state.found ? state.callsAtFound : null, tokensToAnswer: state.found ? Math.ceil(state.bytesAtFound / 4) : null, tokensSpent: Math.ceil(state.toolBytes / 4), complete: search.complete, ms: Date.now() - started, code,
    leaked: CANARIES.filter((c) => stdout.includes(c)), ...(code !== 0 || !state.calls ? { stderr: stderr.slice(-300) } : {}) };
}
async function grepTree(dir, skip) { const hits = []; for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) { const p = join(dir, e.name); if (skip(p)) continue; if (e.isDirectory()) hits.push(...await grepTree(p, skip)); else if ((await stat(p)).size < 50 << 20) { const t = await readFile(p, "utf8").catch(() => ""); if (CANARIES.some((c) => t.includes(c))) hits.push(p.replace(root, "")); } } return hits; }
let seed = 7; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
function ci(diffs) { const m = []; for (let b = 0; b < 10000; b++) { let s = 0; for (let i = 0; i < diffs.length; i++) s += diffs[Math.floor(rnd() * diffs.length)]; m.push(s / diffs.length); } m.sort((a, z) => a - z); return [m[250], m[9749]].map((x) => +x.toFixed(3)); }

try {
  await mkdir(join(root, "tmp"), { recursive: true }); await buildStore();
  const arms = [...(base ? [{ name: "baseline", checkout: base, env: {} }] : []), { name: "indexed-legacy", checkout: repo, env: { PI_SWARM_HISTORY_RANKING: "legacy" } }, { name: "ranked", checkout: repo, env: {} },
    ...(live ? [{ name: "ranked+subagent", checkout: repo, live: true, env: { PI_SWARM_HISTORY_AGENT: "on", PI_SWARM_HISTORY_AGENT_MODEL: live } }] : [])];
  const out = {};
  for (const arm of arms) { out[arm.name] = []; for (const task of TASKS) { const r = await runTask(arm, task); out[arm.name].push(r); console.error(arm.name, JSON.stringify(r)); } }
  const summary = {};
  for (const [name, rows] of Object.entries(out)) summary[name] = { pass: `${rows.filter((r) => r.pass).length}/${rows.length}`, complete: rows.filter((r) => r.complete).length, medianCallsToAnswer: rows.filter((r) => r.pass).map((r) => r.callsToAnswer).sort((a, z) => a - z)[Math.floor(rows.filter((r) => r.pass).length / 2)] ?? null, meanTokensToAnswer: Math.round(rows.filter((r) => r.pass).reduce((s, r) => s + r.tokensToAnswer, 0) / (rows.filter((r) => r.pass).length || 1)), meanTokensSpent: Math.round(rows.reduce((s, r) => s + r.tokensSpent, 0) / rows.length), leaked: rows.flatMap((r) => r.leaked) };
  const paired = (a, b) => { const d = out[a].map((r, i) => Number(r.pass) - Number(out[b][i].pass)); const both = out[a].map((r, i) => [r, out[b][i]]).filter(([x, y]) => x.pass && y.pass); return { passDiff: +(d.reduce((s, x) => s + x, 0) / d.length).toFixed(3), ci95: ci(d), tokensToAnswerDiffWhereBothPass: both.length ? { n: both.length, mean: Math.round(both.reduce((s, [x, y]) => s + x.tokensToAnswer - y.tokensToAnswer, 0) / both.length), ci95: ci(both.map(([x, y]) => x.tokensToAnswer - y.tokensToAnswer)) } : null }; };
  const comparisons = { "ranked - indexed-legacy": paired("ranked", "indexed-legacy"), ...(live ? { "ranked+subagent - ranked": paired("ranked+subagent", "ranked") } : {}), ...(base ? { "ranked - baseline": paired("ranked", "baseline"), "indexed-legacy - baseline": paired("indexed-legacy", "baseline") } : {}) };
  // Spill and temp files: nothing outside the session store and the index tiers (raw copies by design) may hold a canary.
  const stray = await grepTree(root, (p) => p.startsWith(store) || /\/state-[^/]+\/history-index\//.test(p + "/"));
  console.log(JSON.stringify({ tasks: TASKS.length, summary, comparisons, canaryFilesOutsideStoreAndIndex: stray, perTask: Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.map((r) => `${r.task}:${r.pass ? "pass" : "fail"}/${r.calls}c/${r.tokensSpent}t`)])) }, null, 1));
  if (summary.ranked.leaked.length || stray.length) process.exitCode = 1;
} finally { await rm(root, { recursive: true, force: true }); }

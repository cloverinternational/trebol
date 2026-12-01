/**
 * The default HistorySearch subagent, end to end through real Pi.
 *
 * A parent Pi (scripted provider) calls HistorySearch with a plain query. The tool starts the
 * isolated child Pi; the same scripted provider drives the child through history_search (with a
 * rephrased query), history_read and history_submit. The check is on the parent's tool result:
 * the child's pick is validated, listed first and reported, and no planted secret leaves.
 * Nothing here needs a real model. `--live <provider/model>` additionally runs the child on a
 * real model against the same synthetic store (uses your Pi credentials and one model run).
 */
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm, realpath, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const liveAt = process.argv.indexOf("--live"), live = liveAt > 0 ? process.argv[liveAt + 1] : undefined;
const root = await realpath(await mkdtemp(join(tmpdir(), "history-agent-e2e-"))), agent = join(root, "agent"), workspace = join(root, "workspace"), store = join(agent, "sessions", "--ws--");
const CANARY = ["gh", "p_", "canaryCANARYcanaryCANARYcanary0123456789"].join(""); // assembled so no token-shaped literal is in this file
const line = (v) => JSON.stringify(v) + "\n"; let clock = 0; const ts = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++clock)).toISOString();
const header = (id) => line({ type: "session", version: 3, id, timestamp: ts(), cwd: workspace });
const msg = (id, role, text, extra = {}) => line({ type: "message", id, timestamp: ts(), message: { role, content: [{ type: "text", text }], ...extra } });
const sse = (res, delta, finish) => { res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "script", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "script", choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`); res.end("data: [DONE]\n\n"); };
const callOf = (n, name, args) => ({ role: "assistant", tool_calls: [{ index: 0, id: `call-${n}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });

async function run(childModel) {
  const seen = { parent: 0, child: 0, childTools: null, childSystem: "", childCalls: [] };
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c; const body = JSON.parse(raw);
    const names = (body.tools ?? []).map((t) => t.function?.name).sort(), tools = (body.messages ?? []).filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
    if (names.includes("history_submit")) {
      seen.child++; seen.childTools = names; seen.childSystem = String((body.messages ?? []).find((m) => m.role === "system")?.content ?? "").slice(0, 60);
      let next;
      if (tools.length === 0) next = ["history_search", { query: "exporter schedule" }];           // rephrased: not the parent's words
      else if (tools.length === 1) { const r = JSON.parse(tools[0]).results.find((x) => x.matches.some((m) => m.kind === "tool_result")); next = ["history_read", { conversation: r.conversation, entry: r.matches.find((m) => m.kind === "tool_result").entry }]; seen.pick = next[1]; }
      else next = ["history_submit", { supported: true, note: "found by rephrasing", selected: [{ ...seen.pick, why: "states the schedule" }] }];
      seen.childCalls.push(next[0]); return sse(res, callOf(tools.length, next[0], next[1]), "tool_calls");
    }
    seen.parent++;
    if (tools.length === 0) return sse(res, callOf(0, "HistorySearch", { query: "quetzal nightly cron offset" }), "tool_calls");
    return sse(res, { role: "assistant", content: "done" }, "stop");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const local = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "dummy", models: [{ id: "script", contextWindow: 200000, maxTokens: 2048, reasoning: false }] };
  let providers = { local };
  if (childModel) { // real credentials for the child only; the parent stays scripted
    for (const f of ["models.json", "auth.json"]) if (existsSync(join(homedir(), ".pi/agent", f))) await cp(join(homedir(), ".pi/agent", f), join(agent, f));
    const mine = existsSync(join(agent, "models.json")) ? JSON.parse(await (await import("node:fs/promises")).readFile(join(agent, "models.json"), "utf8")) : { providers: {} };
    providers = { ...mine.providers, local };
  }
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers }));
  const args = ["--model", "local/script", "--no-extensions", "--extension", join(repo, "extensions/swarm-history-vault-tools/index.ts"), "--no-tools", "--tools", "HistorySearch,HistoryGet", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-session", "--mode", "json", "--approve", "-p", "look it up"];
  const child = spawn("pi", args, { cwd: workspace, env: { ...process.env, ...(childModel ? {} : { HOME: root }), TMPDIR: join(root, "tmp"), PI_CODING_AGENT_DIR: agent, PI_SWARM_STATE_DIR: join(root, "state"), PI_SWARM_SUBAGENT: "0", PI_SWARM_NO_HOOKS: "1", ...(childModel ? { PI_SWARM_HISTORY_AGENT_MODEL: childModel } : {}) }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = ""; child.stdout.on("data", (b) => (stdout += b)); child.stderr.on("data", (b) => (stderr += b));
  const started = Date.now(), timer = setTimeout(() => child.kill("SIGKILL"), 120000), code = await new Promise((r) => child.once("exit", r)); clearTimeout(timer); await new Promise((r) => server.close(r));
  const end = stdout.split("\n").flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }).find((e) => e.type === "tool_execution_end");
  const text = (end?.result?.content ?? []).map((c) => c.text ?? "").join(""); let result = {}; try { result = JSON.parse(text); } catch { /* reported below */ }
  return { code, ms: Date.now() - started, seen, result, text, leaked: stdout.includes(CANARY), stderr: stderr.slice(-400) };
}

try {
  await mkdir(store, { recursive: true }); await mkdir(workspace, { recursive: true }); await mkdir(join(root, "tmp"), { recursive: true });
  // The words of the parent's query are in the noisy session; the answer sits in a tool result of another one.
  await writeFile(join(store, "a.jsonl"), header("noisy") + msg("u1", "user", "quetzal nightly cron offset quetzal nightly cron offset") + msg("a1", "assistant", "nothing decided about the quetzal nightly cron offset"));
  await writeFile(join(store, "b.jsonl"), header("answer") + msg("u1", "user", "when does the exporter run") + msg("t1", "toolResult", `exporter schedule: 02:15 UTC\ntoken ${CANARY}`, { toolName: "Read", toolCallId: "c1" }) + msg("a1", "assistant", "It runs at night."));
  const r = await run();
  const a = r.result.agent ?? {};
  const proof = { exit: r.code, ms: r.ms, parentRequests: r.seen.parent, childRequests: r.seen.child, childTools: r.seen.childTools, childCalls: r.seen.childCalls, childSystemPrompt: r.seen.childSystem,
    agentStatus: a.status, selected: a.selected, order: (r.result.results ?? []).map((x) => x.id), firstMatch: r.result.results?.[0]?.matches?.[0], complete: r.result.complete, canaryLeaked: r.leaked };
  const ok = r.code === 0 && a.status === "ok" && a.selected?.[0]?.conversation_id === "answer" && a.selected?.[0]?.entry_id === "t1" && proof.order[0] === "answer" && proof.firstMatch?.entry_id === "t1" && /02:15/.test(proof.firstMatch?.text ?? "") && !r.leaked &&
    JSON.stringify(r.seen.childTools) === JSON.stringify(["history_read", "history_search", "history_submit"]) && r.seen.childCalls.join(",") === "history_search,history_read,history_submit" && r.seen.child === 3;
  console.log(JSON.stringify({ scripted: { ok, ...proof } }, null, 1)); if (!ok) { console.error(r.stderr, r.text.slice(0, 600)); process.exitCode = 1; }
  if (live) {
    const l = await run(live), la = l.result.agent ?? {};
    console.log(JSON.stringify({ live: { model: live, exit: l.code, ms: l.ms, agentStatus: la.status, reason: la.reason, note: la.note, selected: la.selected, order: (l.result.results ?? []).map((x) => x.id), scriptedChildRequests: l.seen.child, canaryLeaked: l.leaked } }, null, 1));
    if (l.leaked) process.exitCode = 1;
  }
} finally { await rm(root, { recursive: true, force: true }); }

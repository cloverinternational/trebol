/**
 * memory_history remember -> ask through real Pi, with the isolated memory child on a real model.
 * The parent is a scripted provider; only the child consults `<provider/model>`. Synthetic records,
 * temporary memory directory. Checks the child model resolution, the tool budget and the receipt path.
 *   node tools/e2e/memory-ask-live.mjs <provider/model>
 */
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm, realpath, cp, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const model = process.argv[2]; if (!model) { console.error("usage: memory-ask-live.mjs <provider/model>"); process.exit(2); }
const repo = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const root = await realpath(await mkdtemp(join(tmpdir(), "memory-ask-live-"))), agent = join(root, "agent"), workspace = join(root, "workspace");
const FACT = "quetzal-exporter-0215-utc";
const calls = [
  { operation: "remember", scope: "repository", text: `The quetzal exporter runs nightly; its schedule id is ${FACT}.` },
  ...Array.from({ length: 9 }, (_, i) => ({ operation: "remember", scope: "repository", text: `Unrelated note ${i}: the exporter dashboard colour for team ${i} is teal-${i}.` })),
  { operation: "ask", scope: "repository", query: "What is the schedule id of the quetzal exporter?" },
];
let server, child;
try {
  await mkdir(agent, { recursive: true }); await mkdir(workspace, { recursive: true });
  server = createServer(async (req, res) => { let raw = ""; for await (const c of req) raw += c; const n = (JSON.parse(raw).messages ?? []).filter((m) => m.role === "tool").length, t = calls[n];
    const delta = t ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${n}`, type: "function", function: { name: "memory_history", arguments: JSON.stringify(t) } }] } : { role: "assistant", content: "done" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "script", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "script", choices: [{ index: 0, delta: {}, finish_reason: t ? "tool_calls" : "stop" }] })}\n\n`); res.end("data: [DONE]\n\n"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  if (existsSync(join(homedir(), ".pi/agent/auth.json"))) await cp(join(homedir(), ".pi/agent/auth.json"), join(agent, "auth.json"));
  const mine = existsSync(join(homedir(), ".pi/agent/models.json")) ? JSON.parse(await readFile(join(homedir(), ".pi/agent/models.json"), "utf8")) : { providers: {} };
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { ...mine.providers, local: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "dummy", models: [{ id: "script", contextWindow: 200000, maxTokens: 2048, reasoning: false }] } } }));
  const args = ["--model", "local/script", "--no-extensions", "--extension", join(repo, "extensions/memory-history/index.ts"), "--no-tools", "--tools", "memory_history", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-session", "--mode", "json", "--approve", "-p", "go"];
  child = spawn("pi", args, { cwd: workspace, env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_SWARM_MEMORY_DIR: join(root, "memory"), PI_SWARM_STATE_DIR: join(root, "state"), PI_SWARM_SUBAGENT: "0", PI_SWARM_NO_HOOKS: "1", PI_SWARM_MEMORY_RETRIEVAL_MODEL: model, PI_SWARM_MEMORY_CAPTURE: "off" }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = ""; child.stdout.on("data", (b) => (stdout += b)); child.stderr.on("data", (b) => (stderr += b));
  const started = Date.now(), timer = setTimeout(() => child.kill("SIGKILL"), 240000), code = await new Promise((r) => child.once("exit", r)); clearTimeout(timer);
  const ends = stdout.split("\n").flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }).filter((e) => e.type === "tool_execution_end");
  const ask = ends.at(-1), details = ask?.result?.details ?? {}, text = (ask?.result?.content ?? []).map((c) => c.text ?? "").join("");
  const proof = { model, exit: code, seconds: Math.round((Date.now() - started) / 1000), toolResults: ends.length, remembered: ends.slice(0, -1).filter((e) => !e.isError).length, askStatus: details.status, answerHasFact: String(details.answer ?? text).includes(FACT), references: (details.references ?? []).length, reason: details.reason };
  const ok = code === 0 && ends.length === calls.length && proof.remembered === calls.length - 1 && proof.askStatus === "ok" && proof.answerHasFact && proof.references >= 1;
  console.log(JSON.stringify({ ok, ...proof }, null, 1)); if (!ok) { console.error(text.slice(0, 500), stderr.slice(-300)); process.exitCode = 1; }
} finally { if (child && child.exitCode === null) child.kill("SIGKILL"); if (server) await new Promise((r) => server.close(r)); await rm(root, { recursive: true, force: true }); }

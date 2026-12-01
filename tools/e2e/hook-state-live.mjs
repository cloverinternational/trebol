/**
 * Hook-state persistence in a real Pi process (RPC mode, scripted provider).
 * Covers what the unit tests cannot: a toggle surviving a run, session replacement (new_session),
 * switching back (switch_session) and a process restart on the same session file, plus the bytes
 * the hook engine actually appends to a real session. It also proves per-turn hooks still run after
 * a session replacement: the warm-up turn counter used to be installed once per process, so every
 * session after the first stayed dormant.
 */
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm, realpath, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const root = await realpath(await mkdtemp(join(tmpdir(), "hook-state-live-"))), agent = join(root, "agent"), workspace = join(root, "workspace");
const CALLS = 14; let server; const procs = [];
const hookEntries = async (file) => (await readFile(file, "utf8")).split("\n").filter((l) => l.includes('"customType":"pi-swarm-hook-state"')).map((l) => ({ bytes: Buffer.byteLength(l) + 1, data: JSON.parse(l).data }));

function start(extra = []) {
  const child = spawn("pi", ["--mode", "rpc", "--model", "local/script", "--no-extensions", "--extension", join(repo, "extensions/hooks/index.ts"), "--extension", join(repo, "extensions/taskmanage/index.ts"), "--no-tools", "--tools", "TaskManage", "--no-skills", "--no-context-files", "--no-prompt-templates", "--approve", ...extra],
    { cwd: workspace, env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: agent, PI_SWARM_STATE_DIR: join(root, "state"), PI_SWARM_SUBAGENT: "0", PI_SWARM_NO_HOOKS: "0" }, stdio: ["pipe", "pipe", "pipe"] });
  procs.push(child); let buf = "", stderr = ""; const waiters = [], events = [];
  child.stderr.on("data", (b) => (stderr += b));
  child.stdout.on("data", (b) => { buf += b; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); let e; try { e = JSON.parse(l); } catch { continue; } events.push(e); for (const w of [...waiters]) if (w.test(e)) { waiters.splice(waiters.indexOf(w), 1); w.done(e); } } });
  const wait = (test, ms = 60000) => new Promise((done, fail) => { const hit = events.find(test); if (hit) return done(hit); const w = { test, done }; waiters.push(w); setTimeout(() => fail(new Error("timeout waiting; stderr: " + stderr.slice(-300))), ms); });
  let n = 0;
  const send = async (cmd) => { const id = `r${++n}`; child.stdin.write(JSON.stringify({ id, ...cmd }) + "\n"); return wait((e) => e.type === "response" && e.id === id); };
  const prompt = async (message) => { const mark = events.length; await send({ type: "prompt", message }); return new Promise((done, fail) => { const check = () => events.slice(mark).some((e) => e.type === "agent_end"); if (check()) return done(); const w = { test: () => check(), done }; waiters.push(w); setTimeout(() => fail(new Error("no agent_end; stderr: " + stderr.slice(-300))), 60000); }); };
  const state = async () => (await send({ type: "get_state" })).data;
  const stop = () => new Promise((r) => { child.once("exit", r); child.stdin.end(); setTimeout(() => child.kill("SIGTERM"), 3000); });
  return { send, prompt, state, stop, events };
}

try {
  await mkdir(agent, { recursive: true }); await mkdir(workspace, { recursive: true });
  server = createServer(async (req, res) => { let raw = ""; for await (const c of req) raw += c; const body = JSON.parse(raw);
    const lastUser = (body.messages ?? []).map((m) => m.role).lastIndexOf("user"), n = (body.messages ?? []).slice(lastUser + 1).filter((m) => m.role === "tool").length;
    const delta = n < CALLS ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${Date.now()}-${n}`, type: "function", function: { name: "TaskManage", arguments: JSON.stringify({ operations: [{ key: "l", op: "list" }] }) } }] } : { role: "assistant", content: "done" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "script", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "script", choices: [{ index: 0, delta: {}, finish_reason: n < CALLS ? "tool_calls" : "stop" }] })}\n\n`); res.end("data: [DONE]\n\n"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { local: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "dummy", models: [{ id: "script", contextWindow: 200000, maxTokens: 2048, reasoning: false }] } } }));

  const proof = {};
  let pi = start();
  await pi.prompt("first run");                                   // session A, defaults
  const A = (await pi.state()).sessionFile; let a = await hookEntries(A);
  const toolCalls = pi.events.filter((e) => e.type === "tool_execution_end").length;
  proof.runA = { toolCalls, hookStateEntries: a.length, hookStateBytes: a.reduce((s, e) => s + e.bytes, 0), largestEntryBytes: Math.max(...a.map((e) => e.bytes)), counts: a.at(-1)?.data.counts, recentRows: a.at(-1)?.data.recent.length };
  await pi.send({ type: "prompt", message: "/hooks autogenskills on" }); // a toggle is written at once
  await new Promise((r) => setTimeout(r, 500)); a = await hookEntries(A);
  proof.toggle = { enabledAfterToggle: a.at(-1)?.data.enabled, entries: a.length };
  await pi.send({ type: "new_session" });                          // session B: replacement
  await pi.prompt("second session");
  const B = (await pi.state()).sessionFile, b = await hookEntries(B); a = await hookEntries(A);
  proof.newSession = { differentFile: B !== A, bEnabled: b.at(-1)?.data.enabled, bExecuted: b.at(-1)?.data.counts.executed, aFinalEnabled: a.at(-1)?.data.enabled, aFinalExecuted: a.at(-1)?.data.counts.executed };
  await pi.send({ type: "switch_session", sessionPath: A });       // back to A: its toggle must come back
  await pi.prompt("back in the first session");
  a = await hookEntries(A); proof.switchBack = { enabled: a.at(-1)?.data.enabled, executed: a.at(-1)?.data.counts.executed, entries: a.length };
  await pi.stop();
  pi = start(["--session", A]);                                    // process restart on the same file
  await pi.prompt("after restart");
  a = await hookEntries(A); proof.restart = { enabled: a.at(-1)?.data.enabled, executed: a.at(-1)?.data.counts.executed, entries: a.length, totalHookStateBytes: a.reduce((s, e) => s + e.bytes, 0) };
  await pi.stop();
  const on = (e) => e?.autogenskills === true;
  const ok = proof.runA.toolCalls === CALLS && proof.runA.hookStateEntries <= 3 && proof.runA.largestEntryBytes < 8192 && on(proof.toggle.enabledAfterToggle) && proof.newSession.differentFile && !on(proof.newSession.bEnabled) && on(proof.newSession.aFinalEnabled) &&
    on(proof.switchBack.enabled) && on(proof.restart.enabled) &&
    // Hooks must keep running after the session is replaced in the same process (warm-up counter re-installed).
    proof.newSession.bExecuted > 20 && proof.switchBack.executed - proof.newSession.aFinalExecuted > 20 && proof.restart.executed - proof.switchBack.executed > 20;
  console.log(JSON.stringify({ ok, ...proof }, null, 1)); if (!ok) process.exitCode = 1;
} catch (e) { console.error(String(e)); process.exitCode = 1; }
finally { for (const p of procs) if (p.exitCode === null) p.kill("SIGKILL"); if (server) await new Promise((r) => server.close(r)); await rm(root, { recursive: true, force: true }); }

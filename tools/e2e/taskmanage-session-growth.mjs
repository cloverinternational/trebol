/**
 * TaskManage bookkeeping in a real Pi process (RPC mode, scripted provider): what a focused task
 * and a run of tool calls actually append to the session file, and whether the task list survives
 * a process restart and stays out of a new session.
 */
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm, realpath, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const root = await realpath(await mkdtemp(join(tmpdir(), "task-growth-"))), agent = join(root, "agent"), workspace = join(root, "workspace");
const OBSERVED = 30; let server, script = [], cursor = 0; const procs = [];
const byType = async (file) => { const out = {}; for (const l of (await readFile(file, "utf8")).split("\n")) { const m = /"customType":"(pi-swarm-task-[a-z]+)"/.exec(l); if (!m) continue; const v = (out[m[1]] ??= { entries: 0, bytes: 0, largest: 0 }); v.entries++; v.bytes += Buffer.byteLength(l) + 1; v.largest = Math.max(v.largest, Buffer.byteLength(l) + 1); } return out; };

function start(extra = []) {
  const child = spawn("pi", ["--mode", "rpc", "--model", "local/script", "--no-extensions", "--extension", join(repo, "extensions/hooks/index.ts"), "--extension", join(repo, "extensions/taskmanage/index.ts"), "--no-tools", "--tools", "TaskManage,bash", "--no-skills", "--no-context-files", "--no-prompt-templates", "--approve", ...extra],
    { cwd: workspace, env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: agent, PI_SWARM_STATE_DIR: join(root, "state"), PI_SWARM_SUBAGENT: "0", PI_SWARM_NO_HOOKS: "0", HOJA_TOKEN: "", LINEAR_TOKEN: "" }, stdio: ["pipe", "pipe", "pipe"] });
  procs.push(child); let buf = "", stderr = ""; const waiters = [], events = [];
  child.stderr.on("data", (b) => (stderr += b));
  child.stdout.on("data", (b) => { buf += b; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); let e; try { e = JSON.parse(l); } catch { continue; } events.push(e); for (const w of [...waiters]) if (w.test(e)) { waiters.splice(waiters.indexOf(w), 1); w.done(e); } } });
  const wait = (test) => new Promise((done, fail) => { const hit = events.find(test); if (hit) return done(hit); waiters.push({ test, done }); setTimeout(() => fail(new Error("timeout; stderr: " + stderr.slice(-300))), 90000); });
  let n = 0; const send = async (cmd) => { const id = `r${++n}`; child.stdin.write(JSON.stringify({ id, ...cmd }) + "\n"); return wait((e) => e.type === "response" && e.id === id); };
  const prompt = async (message, calls) => { script = calls; cursor = 0; const mark = events.length; await send({ type: "prompt", message }); await new Promise((done, fail) => { const check = () => events.slice(mark).some((e) => e.type === "agent_end"); if (check()) return done(); waiters.push({ test: () => check(), done }); setTimeout(() => fail(new Error("no agent_end; stderr: " + stderr.slice(-300))), 90000); });
    return events.slice(mark).filter((e) => e.type === "tool_execution_end").map((e) => (e.result?.content ?? []).map((c) => c.text ?? "").join("")); };
  const stop = () => new Promise((r) => { child.once("exit", r); child.stdin.end(); setTimeout(() => child.kill("SIGTERM"), 3000); });
  return { send, prompt, stop, state: async () => (await send({ type: "get_state" })).data };
}
const op = (operations) => ({ operations });
const LIST = op([{ key: "l", op: "list" }]);
const WORK = { command: "true" };                                   // an acting tool call, observed against the focused task

try {
  await mkdir(agent, { recursive: true }); await mkdir(workspace, { recursive: true });
  server = createServer(async (req, res) => { let raw = ""; for await (const c of req) raw += c; const body = JSON.parse(raw);
    // One pass through the script per prompt, whatever the task hooks inject or continue afterwards.
    const n = cursor, next = script[cursor++];
    const delta = next ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${Date.now()}-${n}`, type: "function", function: { name: next.operations ? "TaskManage" : "bash", arguments: JSON.stringify(next) } }] } : { role: "assistant", content: "done" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "script", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "script", choices: [{ index: 0, delta: {}, finish_reason: next ? "tool_calls" : "stop" }] })}\n\n`); res.end("data: [DONE]\n\n"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { local: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "dummy", models: [{ id: "script", contextWindow: 200000, maxTokens: 2048, reasoning: false }] } } }));

  const proof = {}; let pi = start();
  const create = op([{ key: "t", op: "create", subject: "Measure the okapi ledger", status: "in_progress", active: true, metadata: { hoja: "local" }, questions: [{ id: "where", text: "Where is the ledger kept?" }] }]);
  const out = await pi.prompt("work", [create, ...Array.from({ length: OBSERVED }, () => WORK), op([{ key: "n", op: "update", taskId: "1", addNote: "halfway" }]), ...Array.from({ length: OBSERVED }, () => WORK)]);
  const A = (await pi.state()).sessionFile;
  const journaled = (await readFile(A, "utf8")).split("\n").filter((l) => l.includes('"customType":"pi-swarm-task-audit"')).reduce((n, l) => n + JSON.parse(l).data.events.length, 0);
  proof.run = { observationsJournaled: journaled, toolResults: out.length, createSucceeded: /"status":"succeeded"/.test(out[0]), bookkeeping: await byType(A) };
  const total = Object.values(proof.run.bookkeeping).reduce((s, v) => s + v.bytes, 0); proof.run.bytesPerToolResult = Math.round(total / out.length);
  await pi.send({ type: "new_session" });
  const fresh = await pi.prompt("list", [LIST]); proof.newSession = { listsNoTask: !/okapi ledger/.test(fresh[0]) };
  await pi.stop();
  pi = start(["--session", A]);                                   // restart: the task list must come back from the journal
  const back = await pi.prompt("list", [op([{ key: "g", op: "get", taskId: "1", include_audit: true }])]);
  let task = {}; try { task = JSON.parse(back[0]).results[0].data.task; } catch { /* reported */ }
  proof.restart = { subject: task.content, status: task.status, active: task.active, questions: task.questions?.length, notes: task.notes?.length, toolObservations: (task.audit_events ?? []).filter((e) => e.tool === "bash").length };
  await pi.stop();
  const ok = proof.run.createSucceeded && proof.run.toolResults === 2 * OBSERVED + 2 && proof.run.bytesPerToolResult < 2000 && proof.newSession.listsNoTask && proof.restart.subject === "Measure the okapi ledger" && proof.restart.status === "in_progress" && proof.restart.active === true && proof.restart.questions === 1 && proof.restart.notes === 1 &&
    // Every journaled observation comes back; the first few calls fall inside hook warm-up and are never observed.
    proof.restart.toolObservations === proof.run.observationsJournaled && proof.run.observationsJournaled >= 2 * OBSERVED - 5;
  console.log(JSON.stringify({ ok, ...proof }, null, 1)); if (!ok) process.exitCode = 1;
} catch (e) { console.error(String(e)); process.exitCode = 1; }
finally { for (const p of procs) if (p.exitCode === null) p.kill("SIGKILL"); if (server) await new Promise((r) => server.close(r)); await rm(root, { recursive: true, force: true }); }

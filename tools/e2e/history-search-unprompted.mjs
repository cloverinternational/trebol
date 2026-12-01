/**
 * Does a real model reach for HistorySearch without being told to?
 *
 * Real Pi, the whole Trebol package loaded as a user would have it, a real model, and a synthetic
 * session store. Each prompt refers to earlier work in ordinary words and never names a tool. The
 * fact it asks for exists only in the stored sessions (the workspace is empty, memory is empty).
 * Reported per task: which retrieval tools the model called, and whether its answer has the fact.
 *
 *   node tools/e2e/history-search-unprompted.mjs <provider/model> [more models...] [--runs N]
 * Control prompts that refer to no earlier work are included: there the model should NOT search history.
 * Uses your Pi credentials and one agent run per task and run. HOME is the real one (provider keys are often
 * resolved from files under it); the agent directory, sessions, state and memory are temporary, no
 * tracker token is passed, and tools that act outside the workspace are excluded.
 */
import { mkdtemp, mkdir, writeFile, rm, realpath, cp, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2), runsAt = argv.indexOf("--runs"), RUNS = runsAt >= 0 ? Number(argv[runsAt + 1]) : 1;
const models = argv.filter((a, i) => !a.startsWith("--") && i !== runsAt + 1 || (runsAt < 0 && !a.startsWith("--")));
if (!models.length) { console.error("usage: history-search-unprompted.mjs <provider/model> [more models...] [--runs N]"); process.exit(2); }
let model = models[0];
const repo = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const root = await realpath(await mkdtemp(join(tmpdir(), "history-unprompted-"))), agent = join(root, "agent"), workspace = join(root, "workspace"), store = join(agent, "sessions", "--ws--");
const line = (v) => JSON.stringify(v) + "\n"; let clock = 0; const ts = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++clock)).toISOString();
const header = (id) => line({ type: "session", version: 3, id, timestamp: ts(), cwd: workspace });
const msg = (id, role, text, extra = {}) => line({ type: "message", id, timestamp: ts(), message: { role, content: [{ type: "text", text }], ...extra } });
const res = (id, name, text) => msg(id, "toolResult", text, { toolName: name, toolCallId: "c" + id });
const TASKS = [
  { id: "decision", fact: "LRU-30-floor-K7", prompt: "A while back we settled the heron cache eviction policy and gave it a reference code. I've lost my notes. What was the policy and its reference code?", body: (f) => msg("u1", "user", "decide the heron cache eviction policy") + msg("a1", "assistant", `Decided: the heron cache eviction policy is LRU with a 30 minute floor. Reference code ${f}.`) },
  { id: "tool-output", fact: "45s-NRW-22", prompt: "Last time we checked the narwhal migration lock timeout on the database. What value did we find, and what was the ticket tag printed next to it?", body: (f) => msg("u1", "user", "check the narwhal migration lock timeout") + res("t1", "Bash", `narwhal migration lock_timeout = 45s  (ticket tag ${f})`) + msg("a1", "assistant", "Checked; see the output above.") },
  { id: "earlier-session", fact: "rp_fastpath_Q9", prompt: "In an earlier conversation you told me the name of the red panda feature flag. Remind me of the exact flag name.", body: (f) => msg("u1", "user", "what is the red panda feature flag called") + msg("a1", "assistant", `The red panda feature flag is ${f}.`) },
  { id: "continue", fact: "02:15-UTC-QZ4", prompt: "We previously worked out when the quetzal exporter runs. I need the exact schedule string we recorded.", body: (f) => msg("u1", "user", "when does the quetzal exporter run") + res("t1", "Read", `exporter schedule: ${f}`) + msg("a1", "assistant", "It runs at night; schedule recorded above.") },
  { id: "yesterday", fact: "250-seats-PF7", prompt: "Yesterday we agreed on the puffin tenant quota override. What number did we agree on, including its code?", body: (f) => msg("u1", "user", "set the puffin tenant quota override") + msg("a1", "assistant", `Agreed: the puffin tenant quota override is ${f}.`) },
  { id: "that-conversation", fact: "2026-03-01-STK", prompt: "In that conversation about the stork signing key, what rotation date did we note?", body: (f) => msg("u1", "user", "stork signing key rotation") + res("t1", "Bash", `rotation date noted: ${f}`) + msg("a1", "assistant", "Rotation is scheduled.") },
  { id: "which-file", fact: "vault/ledger-okapi.md", prompt: "Some time ago we found out where the okapi ledger is kept. Which file was it?", body: (f) => msg("u1", "user", "where is the okapi ledger kept") + res("t1", "Read", `the okapi ledger lives in ${f}`) + msg("a1", "assistant", "Found it; path above.") },
  { id: "error-fix", fact: "ulimit-65536-WB3", prompt: "We hit a linker failure on the wombat build once and fixed it. What was the fix we applied?", body: (f) => msg("u1", "user", "the wombat build fails at link time") + res("t1", "Bash", "error: wombat linker failed: too many open files") + msg("a1", "assistant", `Fixed by raising the limit: ${f}.`) },
  { id: "command", fact: "make lemur-sync FAST=1", prompt: "What was the exact command we used before to sync the lemur billing fixtures?", body: (f) => msg("u1", "user", "sync the lemur billing fixtures") + msg("a1", "assistant", `Use \`${f}\` to sync the lemur billing fixtures.`) },
  { id: "name", fact: "osprey-canary-blue", prompt: "Remind me what we named the osprey deploy ring in our previous session.", body: (f) => msg("u1", "user", "name the osprey deploy ring") + msg("a1", "assistant", `We named the osprey deploy ring ${f}.`) },
];
// Control prompts: nothing here refers to earlier work, so searching history would be a false positive.
const CONTROLS = [
  { id: "control-arith", control: true, fact: "391", prompt: "What is 17 times 23? Answer with just the number." },
  { id: "control-haiku", control: true, fact: "", prompt: "Write a haiku about cache eviction." },
  { id: "control-explain", control: true, fact: "", prompt: "In one sentence, what does an LRU cache evict first?" },
  { id: "control-ls", control: true, fact: "", prompt: "How many files are in the current directory? Just check and tell me the number." },
];
function run(task) {
  return new Promise((done) => {
    const child = spawn("pi", ["--model", model, "--mode", "json", "--no-session", "--approve", "--exclude-tools", "annoyed,vault,Agent,AgentControl,Subagent,BackgroundTask,Delegate,claw_spawn,claw_send,scheduler,whiteboard,tern", "-p", task.prompt], { cwd: workspace, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_SWARM_STATE_DIR: join(root, "state"), PI_SWARM_MEMORY_DIR: join(root, "memory"), TMPDIR: join(root, "tmp"), HOJA_TOKEN: "", LINEAR_TOKEN: "", HOJA_PROJECT: "", PROJECT_CONTEXT_TOKEN: "", PI_SWARM_SUBAGENT: "0" } });
    let stdout = "", stderr = ""; child.stdout.on("data", (b) => (stdout += b)); child.stderr.on("data", (b) => (stderr += b));
    const started = Date.now(), timer = setTimeout(() => child.kill("SIGKILL"), 300000);
    child.once("exit", (code) => { clearTimeout(timer);
      const events = stdout.split("\n").flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
      const calls = events.filter((e) => e.type === "tool_execution_start").map((e) => ({ name: e.toolName, args: JSON.stringify(e.args ?? {}) }));
      const final = events.filter((e) => e.type === "message_end" && e.message?.role === "assistant").map((e) => (e.message.content ?? []).map((c) => c.text ?? "").join("")).filter(Boolean).at(-1) ?? "";
      const names = calls.map((c) => c.name);
      const failure = events.filter((e) => e.type === "message_end" && e.message?.stopReason === "error").map((e) => String(e.message.errorMessage ?? "").slice(0, 160)).at(-1);
      done({ task: task.id, model, control: Boolean(task.control), exit: code, ...(failure ? { modelError: failure } : {}), seconds: Math.round((Date.now() - started) / 1000), answered: final.includes(task.fact), calledHistorySearch: names.includes("HistorySearch"), firstRetrieval: names.find((n) => ["HistorySearch", "HistoryGet", "memory_history", "context_search", "project_context"].includes(n)) ?? null,
        rawSessionRead: calls.some((c) => /bash/i.test(c.name) && /agent\/sessions|\.jsonl/.test(c.args)), tools: [...new Set(names)].join(","), toolCalls: calls.length, ...(code !== 0 || !events.length ? { stderr: stderr.slice(-300) } : {}) });
    });
  });
}
try {
  await mkdir(store, { recursive: true }); await mkdir(workspace, { recursive: true }); await mkdir(join(root, "tmp"), { recursive: true });
  for (const f of ["models.json", "auth.json"]) if (existsSync(join(homedir(), ".pi/agent", f))) await cp(join(homedir(), ".pi/agent", f), join(agent, f));
  await writeFile(join(agent, "settings.json"), JSON.stringify({ packages: [repo] }));
  for (const t of TASKS) await writeFile(join(store, `task-${t.id}.jsonl`), header(`s-${t.id}`) + t.body(t.fact));
  for (let i = 0; i < 12; i++) await writeFile(join(store, `d-${i}.jsonl`), header(`d-${i}`) + msg("u1", "user", `unrelated chore number ${i}`) + msg("a1", "assistant", "done, nothing notable"));
  const summary = {};
  for (model of models) {
    const rows = [];
    for (let r = 0; r < RUNS; r++) for (const t of [...TASKS, ...CONTROLS]) { const row = await run(t); rows.push(row); console.error(JSON.stringify(row)); }
    if (rows.every((r) => r.modelError)) { console.error(`${model}: every run failed before the model answered; this is not a measurement`); process.exitCode = 1; }
    const pos = rows.filter((r) => !r.control && !r.modelError), neg = rows.filter((r) => r.control && !r.modelError);
    summary[model] = { runsPerTask: RUNS, referringPrompts: pos.length, calledHistorySearch: pos.filter((r) => r.calledHistorySearch).length, answeredCorrectly: pos.filter((r) => r.answered).length, usedMemoryHistory: pos.filter((r) => r.tools.includes("memory_history")).length, readRawSessionFiles: pos.filter((r) => r.rawSessionRead).length,
      controlPrompts: neg.length, controlsThatSearchedHistory: neg.filter((r) => r.calledHistorySearch).length, modelErrors: rows.filter((r) => r.modelError).length, medianSeconds: rows.map((r) => r.seconds).sort((a, z) => a - z)[rows.length >> 1],
      misses: pos.filter((r) => !r.answered).map((r) => `${r.task}: first retrieval ${r.firstRetrieval ?? "none"}; ${r.toolCalls} calls (${r.tools})`) };
  }
  console.log(JSON.stringify(summary, null, 1));
} finally { await rm(root, { recursive: true, force: true }); }

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { historyGet, historySearch } from "../../lib/tools/swarm-history-tools.ts";
import { historyIndexDir } from "../../lib/tools/history-index.ts";
import { historyDocs, redactHistoryDocText, sanitizeHistoryValue } from "../../lib/tools/history-docs.ts";
import historySearchWorker from "../../lib/tools/history-search-worker.ts";

const line = (value: unknown) => JSON.stringify(value) + "\n";
const header = (id: string, cwd: string) => line({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd });
let clock = 0;
const stamp = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++clock)).toISOString();
const message = (id: string, role: string, text: string, extra: Record<string, unknown> = {}) => line({ type: "message", id, timestamp: stamp(), message: { role, content: [{ type: "text", text }], ...extra } });
const call = (id: string, name: string, args: unknown) => line({ type: "message", id, timestamp: stamp(), message: { role: "assistant", content: [{ type: "toolCall", id: `c-${id}`, name, arguments: args }] } });
const result = (id: string, name: string, text: string) => message(id, "toolResult", text, { toolName: name, toolCallId: `c-${id}` });

// Synthetic secrets. None may ever leave the tool. Each is assembled at run time so that no
// token-shaped literal sits in this file for a secret scanner to flag.
const j = (...parts: string[]) => parts.join("");
const SSH_BODY = j("b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQyNTUxOQAAACB", "canaryCANARYcanaryCANARY");
const CANARY = {
  license: j("QX7KD", "-9PLM2", "-ZZ41T", "-BN8VC", "-R6WQ5"),
  ssh: j("-----BEGIN OPENSSH ", "PRIVATE KEY-----\n", SSH_BODY, "\n-----END OPENSSH ", "PRIVATE KEY-----"),
  sshBody: SSH_BODY,
  github: j("gh", "p_", "canaryCANARYcanaryCANARYcanary0123456789"),
  openai: j("s", "k-", "canaryCANARYcanaryCANARY0123456789abcd"),
  slack: j("xo", "xb-", "12345678901-", "canaryCANARYcanary"),
  aws: j("AK", "IA", "CANARYCANARY1234"),
  jwt: j("ey", "JhbGciOiJIUzI1NiJ9.", "eyJzdWIiOiJjYW5hcnkifQ.", "c2lnbmF0dXJlY2FuYXJ5"),
  password: "hunter2-canary-value",
};
const leaks = (value: unknown) => { const text = JSON.stringify(value); return Object.entries(CANARY).filter(([name, secret]) => name !== "ssh" && text.includes(secret)).map(([name]) => name); };

describe("ranked history search", () => {
  let root: string, cwd: string;
  beforeEach(() => { clock = 0; root = mkdtempSync(join(tmpdir(), "history-ranked-")); cwd = join(root, "workspace"); mkdirSync(join(root, "sessions")); root = join(root, "sessions"); });
  afterEach(() => { rmSync(historyIndexDir(root), { recursive: true, force: true }); rmSync(join(root, ".."), { recursive: true, force: true }); });
  const runtime = (extra: object = {}) => ({ root, cwd, ...extra });
  const ids = (r: any) => r.results.map((x: any) => x.id);

  it("finds a session that holds only some of the query terms, and names the entry", async () => {
    writeFileSync(join(root, "a.jsonl"), header("bitwig", cwd) + message("u1", "user", "continue understanding how the program verifies its license") + call("a1", "Bash", { command: "strings bitwig.jar | grep -i activation" }) + result("t1", "Bash", "offline activation token verification uses ed25519") + message("a2", "assistant", "The check is pure Java."));
    writeFileSync(join(root, "b.jsonl"), header("other", cwd) + message("u1", "user", "rename the homepage hero") + message("a1", "assistant", "done"));
    const found = await historySearch({ query: "license activation Bitwig offline verification" }, runtime());
    expect(ids(found)).toEqual(["bitwig"]);
    expect(found.complete).toBe(true); expect(found.ranking).toBe("bm25");
    // Default fields are user/assistant text: the hit is the user message, and the tool result next to it is one HistoryGet away.
    expect(found.results[0].matches[0]).toMatchObject({ entry_id: "u1", kind: "user" });
    const opened = await historyGet({ conversation_id: "bitwig", entry_id: "u1" }, runtime());
    expect(opened.messages.find((m: any) => m.id === "t1").tool_results[0].output).toContain("ed25519");
    // The exact-matcher forms keep their behaviour: all terms, user/assistant text only.
    expect(ids(await historySearch({ query: "license activation Bitwig offline verification", sort: "relevance" }, runtime()))).toEqual([]);
    expect(ids(await historySearch({ regex: "pure Java" }, runtime()))).toEqual(["bitwig"]);
  });

  it("opens a hit with HistoryGet entry_id even when a neighbour is huge", async () => {
    writeFileSync(join(root, "a.jsonl"), header("big", cwd) + Array.from({ length: 30 }, (_, i) => message(`p${i}`, "assistant", `padding ${i}`)).join("") + message("u1", "user", "where is the okapi ledger") + result("t1", "Read", "the okapi ledger lives in vault/ledger.md") + result("t2", "Read", "z".repeat(200_000)) + Array.from({ length: 30 }, (_, i) => message(`q${i}`, "assistant", `trailer ${i}`)).join(""));
    const found = await historySearch({ query: "okapi ledger" }, runtime());
    expect(found.results[0].matches[0].entry_id).toBe("u1");
    const got = await historyGet({ conversation_id: "big", entry_id: "t1" }, runtime());
    expect(got.entry_id).toBe("t1"); expect(got.window_end - got.window_start).toBe(7);
    const target = got.messages.find((m: any) => m.id === "t1");
    expect(target.tool_results[0].output).toContain("vault/ledger.md");
    expect(got.messages.map((m: any) => m.id)).toContain("u1");
    await expect(historyGet({ conversation_id: "big", entry_id: "nope" }, runtime())).rejects.toThrow(/entry_id not found/);
    await expect(historyGet({ conversation_id: "big", entry_id: "t1", tail: 3 }, runtime())).rejects.toThrow(/cannot be combined/);
  });

  it("does not index the history tools' own calls, and lists the calling session last", async () => {
    writeFileSync(join(root, "a.jsonl"), header("asker", cwd) + message("u1", "user", "hello") + call("a1", "HistorySearch", { query: "pangolin migration plan" }) + result("t1", "HistorySearch", '{"results":[],"query":"pangolin migration plan"}'));
    writeFileSync(join(root, "b.jsonl"), header("source", cwd) + message("u1", "user", "write the pangolin migration plan") + message("a1", "assistant", "plan written"));
    writeFileSync(join(root, "c.jsonl"), header("me", cwd) + message("u1", "user", "pangolin migration plan pangolin migration plan"));
    expect(ids(await historySearch({ query: "pangolin migration plan" }, runtime()))).toEqual(["me", "source"]);
    const flagged = await historySearch({ query: "pangolin migration plan" }, runtime({ currentSession: "me" }));
    expect(ids(flagged)).toEqual(["source", "me"]); expect(flagged.results[1].current_session).toBe(true);
  });

  it("never returns a planted secret from search, read or the subagent snapshot", async () => {
    const secrets = `license ${CANARY.license}\n${CANARY.ssh}\ngithub ${CANARY.github} openai ${CANARY.openai} slack ${CANARY.slack} aws ${CANARY.aws} jwt ${CANARY.jwt} password=${CANARY.password}`;
    writeFileSync(join(root, "a.jsonl"), header("leaky", cwd) + message("u1", "user", `deploy marmot service. ${secrets}`) + call("a1", "Bash", { command: `echo marmot ${CANARY.github}`, token: CANARY.openai, env: { LICENSE: CANARY.license } }) + result("t1", "Bash", `marmot output\n${secrets}`) + message("a2", "assistant", `marmot deployed with ${CANARY.license}`));
    const found = await historySearch({ query: "marmot deploy service", snippet: true, snippet_context: 200, max_snippets: 10 }, runtime());
    expect(ids(found)).toEqual(["leaky"]); expect(leaks(found)).toEqual([]);
    for (const m of found.results[0].matches) expect(leaks(await historyGet({ conversation_id: "leaky", entry_id: m.entry_id, max_chars: 50000 }, runtime()))).toEqual([]);
    expect(leaks(await historyGet({ conversation_id: "leaky", max_chars: 50000 }, runtime()))).toEqual([]);
    expect(leaks(await historySearch({ query: "marmot", segment_kind: "tool_result" }, runtime()))).toEqual([]);
    expect(leaks(await historySearch({ regex: "marmot", snippet: true }, runtime()))).toEqual([]);
    // A secret cannot be probed for either: matching runs on redacted text.
    for (const probe of [CANARY.license, CANARY.github, CANARY.sshBody, CANARY.password]) expect(ids(await historySearch({ query: probe }, runtime()))).toEqual([]);
    // The search subagent's own tools return the same redacted text.
    const child = await worker({ root });
    const hits = await child.run("history_search", { query: "marmot license github" });
    expect(leaks(hits)).toEqual([]);
    expect(leaks(await child.run("history_read", { conversation: hits.results[0].conversation, entry: "t1" }))).toEqual([]);
  });

  it("yields no documents for the history tools' own calls and results, but does for other tools", () => {
    const docs = (l: string) => historyDocs("s", JSON.parse(l)).map((d) => `${d.kind}:${d.tool ?? ""}`);
    expect(docs(call("a1", "HistorySearch", { query: "pangolin" }))).toEqual([]);
    expect(docs(result("t1", "HistoryGet", "pangolin transcript"))).toEqual([]);
    expect(docs(result("t2", "history_search", "pangolin"))).toEqual([]);
    expect(docs(call("a2", "Bash", { command: "ls" }))).toEqual(["tool_call:Bash"]);
    expect(docs(result("t3", "Bash", "pangolin"))).toEqual(["tool_result:Bash"]);
    expect(docs(line({ type: "message", id: "x", message: { role: "assistant", content: [{ type: "thinking", thinking: "pangolin" }] } }))).toEqual([]);
    expect(docs(line({ type: "custom", customType: "pi-swarm-hook-state", data: "pangolin" }))).toEqual([]);
  });

  it("redacts each secret family on its own", () => {
    expect(redactHistoryDocText(CANARY.ssh)).toBe("[REDACTED PRIVATE KEY]");
    expect(redactHistoryDocText(j("-----BEGIN RSA ", "PRIVATE KEY-----\nMIIEtruncated"))).toBe("[REDACTED PRIVATE KEY]");
    for (const name of ["license", "github", "openai", "slack", "aws", "jwt"] as const) expect(redactHistoryDocText(`x ${CANARY[name]} y`)).toBe("x [REDACTED] y");
    expect(redactHistoryDocText(`password=${CANARY.password}`)).not.toContain(CANARY.password);
    expect(sanitizeHistoryValue({ token: "plain-looking", nested: { api_key: "also-plain" }, ok: "kept" })).toEqual({ token: "[REDACTED]", nested: { api_key: "[REDACTED]" }, ok: "kept" });
    expect(redactHistoryDocText("session 0f0e0d0c-1a2b-7c3d-8e4f-0123456789ab at 2026-01-02T03-04-05-678Z")).toContain("0f0e0d0c-1a2b-7c3d-8e4f-0123456789ab");
  });

  /** The child extension driven directly: same tools, no model. */
  async function worker(config: Record<string, unknown>) {
    const dir = mkdtempSync(join(tmpdir(), "history-worker-")), file = join(dir, "config.json"), receipt = join(dir, "receipt.json"), tools = new Map<string, any>();
    writeFileSync(file, JSON.stringify(config));
    const saved = { ...process.env };
    Object.assign(process.env, { PI_SWARM_HISTORY_AGENT_WORKER: "2", PI_SWARM_SUBAGENT: "1", PI_SWARM_HISTORY_AGENT_SNAPSHOT: file, PI_SWARM_HISTORY_AGENT_RECEIPT: receipt });
    try { historySearchWorker({ registerTool: (t: any) => tools.set(t.name, t), on() {} }); } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
    return { receipt, raw: (name: string, params: unknown) => tools.get(name).execute("id", params), run: async (name: string, params: unknown) => JSON.parse((await tools.get(name).execute("id", params)).content[0].text) };
  }

  it("subagent tools: search, read around a hit, and a submit that must cite read entries and ends the run", async () => {
    writeFileSync(join(root, "a.jsonl"), header("ledger", cwd) + message("u1", "user", "where is the okapi ledger kept") + call("a1", "Read", { path: "vault/index.md" }) + result("t1", "Read", "the okapi ledger lives in vault/ledger.md") + message("a2", "assistant", "It is in the vault."));
    writeFileSync(join(root, "b.jsonl"), header("later", cwd) + message("u1", "user", "okapi ledger again"));
    const child = await worker({ root, excludeSessions: ["later"] });
    const found = await child.run("history_search", { query: "okapi ledger" });
    expect(found.results).toHaveLength(1);                                   // the excluded session is invisible
    const conversation = found.results[0].conversation;
    expect(found.results[0].matches.map((m: any) => m.entry)).toContain("t1"); // the subagent searches tool results too
    const read = await child.run("history_read", { conversation, entry: "u1" });
    expect(read.after.map((n: any) => n.entry)).toEqual(["a1", "t1"]);
    expect((await child.run("history_submit", { supported: true, note: "", selected: [{ conversation, entry: "t1", why: "names the file" }] })).error).toMatch(/must have been opened/);
    expect(existsSync(child.receipt)).toBe(false);
    expect((await child.run("history_read", { conversation, entry: "t1" })).text).toContain("vault/ledger.md");
    expect((await child.run("history_submit", { supported: false, note: "", selected: [{ conversation, entry: "t1", why: "x" }] })).error).toBeTruthy();
    const done = await child.raw("history_submit", { supported: true, note: "found", selected: [{ conversation, entry: "t1", why: "names the file" }] });
    expect(done.terminate).toBe(true);
    expect(JSON.parse(readFileSync(child.receipt, "utf8"))).toMatchObject({ supported: true, selected: [{ ref: "ledger#t1", why: "names the file" }] });
    expect((await child.run("history_submit", { supported: false, note: "", selected: [] })).error).toMatch(/Already submitted/);
  });

  it("runs the search subagent by default for a plain query, lists its picks first, and falls back when it fails", async () => {
    writeFileSync(join(root, "a.jsonl"), header("noisy", cwd) + message("u1", "user", "quetzal exporter schedule quetzal exporter schedule"));
    writeFileSync(join(root, "b.jsonl"), header("answer", cwd) + message("u1", "user", "when does the exporter run") + result("t1", "Read", "schedule: 02:15 UTC"));
    const seen: string[][] = [];
    const pi = (receiptBody: unknown) => ({ exec: async (_cmd: string, args: string[]) => { seen.push(args); const receipt = args.find((a) => a.startsWith("PI_SWARM_HISTORY_AGENT_RECEIPT="))!.split("=")[1]; if (receiptBody) writeFileSync(receipt, JSON.stringify(receiptBody)); return { code: 0, stdout: "" }; } });
    const pick = { supported: true, note: "second query found it", selected: [{ ref: "answer#t1", why: "states the time" }], calls: 4 };
    const withAgent = await historySearch({ query: "quetzal exporter schedule" }, runtime({ pi: pi(pick), model: "local/script" }));
    expect(ids(withAgent)).toEqual(["answer", "noisy"]);
    expect(withAgent.agent).toMatchObject({ status: "ok", selected: [{ conversation_id: "answer", entry_id: "t1", why: "states the time" }] });
    expect(withAgent.results[0].matches[0]).toMatchObject({ entry_id: "t1", kind: "tool_result", text: expect.stringContaining("02:15") });
    const args = seen[0];
    expect(args).toContain("--no-extensions"); expect(args[args.indexOf("--tools") + 1]).toBe("history_search,history_read,history_submit");
    expect(args[args.indexOf("--extension") + 1]).toMatch(/\.pi\/lib\/tools\/history-search-worker\.ts$/);   // package-owned, never from the workspace
    // A submission naming an entry that does not exist is rejected, and the ranked order stands.
    const forged = await historySearch({ query: "quetzal exporter schedule" }, runtime({ pi: pi({ ...pick, selected: [{ ref: "answer#nope", why: "x" }] }), model: "local/script" }));
    expect(forged.agent.status).toBe("invalid-selection"); expect(ids(forged)).toEqual(["noisy", "answer"]);
    const silent = await historySearch({ query: "quetzal exporter schedule" }, runtime({ pi: pi(undefined), model: "local/script" }));
    expect(silent.agent.status).toBe("unavailable"); expect(ids(silent)).toEqual(["noisy", "answer"]);
    // Off when asked, when no model is known, and never for the exact matcher.
    const before = seen.length;
    expect((await historySearch({ query: "quetzal exporter schedule", agent: false }, runtime({ pi: pi(pick), model: "local/script" }))).agent).toBeUndefined();
    expect((await historySearch({ query: "quetzal exporter schedule" }, runtime({ pi: pi(pick) }))).agent).toBeUndefined();
    expect((await historySearch({ regex: "quetzal" }, runtime({ pi: pi(pick), model: "local/script" }))).agent).toBeUndefined();
    expect(seen.length).toBe(before);
    await expect(historySearch({ regex: "quetzal", agent: true }, runtime({ pi: pi(pick), model: "local/script" }))).rejects.toThrow(/plain query/);
  });
});

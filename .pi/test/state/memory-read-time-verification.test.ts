import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import memoryHistoryExtension from "../../../extensions/memory-history/extension.ts";
import { captureTaskCandidates } from "../../lib/state/task-candidate-capture.ts";
import { recallKnowledge } from "../../lib/context/knowledge-recall.ts";
import { searchKnowledgeTree } from "../../lib/context/knowledge-pageindex.ts";
import { openKnowledgeStore } from "../../lib/state/knowledge-store.ts";

/** "verified" is shown only while every cited reference still resolves. The
 * stored status is a claim; every read re-checks it. */
describe("memory read-time verification", () => {
  let root: string, ws: string, previous: string | undefined, tool: any, launches: any[];
  const call = async (params: any) => { const result = await tool.execute("id", params); return { text: result.content[0].text as string, details: result.details, isError: result.isError === true }; };
  const records = async (params: any) => JSON.parse((await call(params)).text).knowledge as any[];

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "memory-verify-"))); ws = join(root, "ws");
    previous = process.env.PI_SWARM_MEMORY_DIR; process.env.PI_SWARM_MEMORY_DIR = join(root, "memory");
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, "src/greet.ts"), "// greeting module\nexport function greet(name: string) {\n  return `hello ${name}`;\n}\n");
    writeFileSync(join(ws, "README.md"), "# Project\n\n## Deploy\n\nBlue-green on kestrel.\n");
    execFileSync("git", ["init", "-q"], { cwd: ws });
    launches = [];
    // Stand-in for the isolated retrieval child: it reads and selects every offered card.
    const exec = async (_command: string, args: string[]) => {
      const env = Object.fromEntries(args.filter(arg => /^PI_SWARM_MEMORY_RETRIEVAL_(SNAPSHOT|RECEIPT)=/.test(arg)).map(arg => arg.split(/=(.*)/s).slice(0, 2)));
      const snapshot = JSON.parse(readFileSync(env.PI_SWARM_MEMORY_RETRIEVAL_SNAPSHOT, "utf8"));
      launches.push(snapshot);
      const keys: string[] = snapshot.cards.slice(0, snapshot.maxReturn).map((card: any) => card.key);
      writeFileSync(env.PI_SWARM_MEMORY_RETRIEVAL_RECEIPT, JSON.stringify({ supported: true, selected: keys.map(key => ({ key, why: "matches" })), note: "ok", ...(snapshot.answerRequired ? { answer: `It is in greet.ts ${keys.map(key => `[${key}]`).join(" ")}` } : {}) }));
      return { code: 0, killed: false };
    };
    const tools: Record<string, any> = {}, handlers: Record<string, any[]> = {};
    memoryHistoryExtension({ registerTool: (t: any) => { tools[t.name] = t; }, on: (event: string, handler: any) => { (handlers[event] ??= []).push(handler); }, registerCommand() {}, appendEntry() {}, getActiveTools: () => ["memory_history"], exec });
    for (const handler of handlers.session_start) handler({}, { cwd: ws, model: "local/script", sessionManager: { getSessionFile: () => join(root, "session.jsonl"), getEntries: () => [] } });
    tool = tools.memory_history;
  });
  afterEach(() => { if (previous === undefined) delete process.env.PI_SWARM_MEMORY_DIR; else process.env.PI_SWARM_MEMORY_DIR = previous; rmSync(root, { recursive: true, force: true }); });

  const captureAnswer = () => captureTaskCandidates({ cwd: ws, session: join(root, "session.jsonl"), entries: [], tasks: [{ id: "1", subject: "Explain the greeting", status: "completed",
    questions: [{ id: "impl", text: "Where is the greet function implemented?" }], answers: [{ question: "impl", answer: "greet returns a hello string built from the name.", evidence: "src/greet.ts#L2-L3" }] }] });
  const answerOf = (list: any[]) => list.find(record => String(record.source).startsWith("taskmanage-answer:"));
  const editCitedLine = () => writeFileSync(join(ws, "src/greet.ts"), "// greeting module\nexport function greet(name: string) {\n  return `goodbye ${name}`;\n}\n");

  it("a write claiming verified with a reference to nothing is not shown as verified", async () => {
    const [written] = await records({ operation: "remember", text: "The moon is made of cheese.", status: "verified", evidence: [{ ref: "nonexistent/file.md#Nowhere" }] });
    expect(written.status).toBe("candidate");
    expect(written.verification).toMatchObject({ claimed: "verified", resolved: false });
    const [found] = await records({ operation: "search", query: "moon cheese" });
    expect(found.status).toBe("candidate");
    expect(JSON.parse((await call({ operation: "get", id: written.id })).text).knowledge[0].status).toBe("candidate");
    expect(await records({ operation: "search", query: "moon cheese", status: "verified" })).toEqual([]);
  });

  it("a verified claim whose references resolve stays verified", async () => {
    const [written] = await records({ operation: "remember", text: "Deploys are blue-green on kestrel.", status: "verified", evidence: [{ ref: "README.md#Deploy" }, { ref: "src/greet.ts#L2-L3" }] });
    expect(written.status).toBe("verified");
    expect(written.verification).toBeUndefined();
    expect((await records({ operation: "search", query: "kestrel", status: "verified" })).map(record => record.id)).toEqual([written.id]);
  });

  it("search, get, recall and ask stop showing a task answer as verified once its cited lines change", async () => {
    captureAnswer();
    const query = "greet function implemented";
    expect(answerOf(await records({ operation: "search", query, scope: "all" })).status).toBe("verified");
    expect((await call({ operation: "recall", query, scope: "all" })).details.knowledge.map((item: any) => item.status)).toContain("verified");
    expect(launches.at(-1).cards.map((card: any) => card.status)).toContain("verified");

    editCitedLine();
    const stale = answerOf(await records({ operation: "search", query, scope: "all" }));
    expect(stale.status).toBe("candidate");
    expect(stale.verification).toMatchObject({ claimed: "verified", resolved: false });
    expect(stale.verification.reason).toMatch(/span_changed/);
    expect(JSON.parse((await call({ operation: "get", id: stale.id, scope: "worktree" })).text).knowledge[0].status).toBe("candidate");
    expect(answerOf(await records({ operation: "search", query, scope: "all", status: "verified" }))).toBeUndefined();

    const recalled = await call({ operation: "recall", query, scope: "all" });
    expect(launches.at(-1).cards.every((card: any) => card.status === "candidate")).toBe(true);
    expect(recalled.details.knowledge.every((item: any) => item.status === "candidate")).toBe(true);
    const asked = await call({ operation: "ask", query, scope: "all" });
    expect(asked.details.references.every((reference: any) => reference.status === "candidate")).toBe(true);
    expect((await call({ operation: "recall", query, scope: "all", status: "verified" })).details.knowledge).toEqual([]);
  });

  it("the page-index projection and verified-only recall apply the same check", () => {
    captureAnswer();
    const query = "greet function implemented";
    const statuses = () => searchKnowledgeTree(ws, query, { limit: 12 }).evidence.filter(item => item.source.startsWith("taskmanage-answer:")).map(item => item.status);
    expect(statuses()).toEqual(["verified"]);
    expect(recallKnowledge(ws, query).memories).toHaveLength(1);
    editCitedLine();
    expect(statuses()).toEqual(["candidate"]);
    expect(searchKnowledgeTree(ws, query, { limit: 12, status: "verified" }).evidence).toEqual([]);
    const recalled = recallKnowledge(ws, query);
    expect(recalled.memories).toEqual([]);
    expect(recalled.staleExcluded).toBe(1);
  });

  it("verified-only recall excludes any verified record whose evidence does not resolve, not only task answers", () => {
    openKnowledgeStore({ cwd: ws, scope: "repository" }).put({ text: "The ibis service owns billing exports.", status: "verified", evidence: [{ ref: "docs/missing.md#Billing" }] });
    openKnowledgeStore({ cwd: ws, scope: "repository" }).put({ text: "The ibis service deploys blue-green.", status: "verified", evidence: [{ ref: "README.md#Deploy", quote: "## Deploy" }] });
    const recalled = recallKnowledge(ws, "ibis service");
    expect(recalled.memories.map(memory => memory.text).join("\n")).toContain("blue-green");
    expect(recalled.memories.map(memory => memory.text).join("\n")).not.toContain("billing");
    expect(recalled.staleExcluded).toBe(1);
  });

  it("a session-entry reference resolves only against the entry it names", async () => {
    mkdirSync(join(ws, ".pi", "agent-sessions"), { recursive: true });
    const session = join(ws, ".pi", "agent-sessions", "session.jsonl");
    const entry = (id: string, text: string, role = "user") => JSON.stringify({ type: "message", id, parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role, content: [{ type: "text", text }] } }) + "\n";
    writeFileSync(session, JSON.stringify({ type: "session", id: "s", cwd: ws }) + "\n" + entry("entry1", "Please remember: the user   said so,\nexplicitly.") + JSON.stringify({ type: "custom", customType: "x", data: "y".repeat(5_000_000), id: "c1" }) + "\n" + entry("entry2", "another statement, long enough to quote") + entry("short", "ok", "toolResult") + entry("mine", "I, the assistant, assert that the deploy is safe.", "assistant"));
    const status = async (text: string, evidence: any) => (await records({ operation: "remember", text, status: "verified", evidence: [evidence] }))[0];
    expect((await status("Reviewed from the transcript.", { ref: `${session}#entry1`, quote: "the user said so, explicitly." })).status).toBe("verified");
    expect((await status("Entry after a very long line.", { ref: `${session}#entry2`, quote: "another statement, long enough to quote" })).status).toBe("verified");
    // A short result may be cited whole; a short fragment of a longer entry may not.
    expect((await status("Whole short result.", { ref: `${session}#short`, quote: "ok" })).status).toBe("verified");
    expect((await status("Trivial fragment.", { ref: `${session}#entry1`, quote: "the" })).verification.reason).toMatch(/session_quote_too_short/);
    // The agent's own prose is not evidence, and neither is a file outside the session directories.
    expect((await status("Self citation.", { ref: `${session}#mine`, quote: "I, the assistant, assert that the deploy is safe." })).verification.reason).toMatch(/assistant/);
    const outside = join(root, "elsewhere.jsonl"); writeFileSync(outside, entry("e1", "fabricated evidence written by the agent"));
    expect((await status("Outside file.", { ref: `${outside}#e1`, quote: "fabricated evidence written by the agent" })).verification.reason).toMatch(/outside_session_directories/);
    // A real file and a real entry do not make an invented quote resolve.
    expect((await status("Invented quote.", { ref: `${session}#entry1`, quote: "the user approved the deploy" })).verification.reason).toMatch(/session_quote_mismatch/);
    expect((await status("Invented entry.", { ref: `${session}#nope`, quote: "the user said so, explicitly." })).verification.reason).toMatch(/session_entry_missing/);
    expect((await status("No quote kept.", { ref: `${session}#entry1` })).status).toBe("candidate");
    // Entries appended later are found without re-reading the file from the start.
    appendFileSync(session, entry("entry3", "appended later, after the first scan"));
    expect((await status("Appended entry.", { ref: `${session}#entry3`, quote: "appended later, after the first scan" })).status).toBe("verified");
    rmSync(session);
    expect((await records({ operation: "search", query: "reviewed transcript" }))[0].status).toBe("candidate");
  });
  it("a verified write anchors its file references, and a bare path or URL alone never verifies", async () => {
    const [anchored] = await records({ operation: "remember", text: "greet is defined in greet.ts.", status: "verified", evidence: [{ ref: "src/greet.ts#L2-L3" }, { ref: "README.md" }] });
    expect(anchored.status).toBe("verified");
    expect(anchored.evidence[0]).toMatchObject({ ref: "src/greet.ts#L2-L3", quote: expect.stringContaining("export function greet") });
    editCitedLine();
    expect((await records({ operation: "search", query: "greet defined" }))[0].status).toBe("candidate");
    expect((await records({ operation: "remember", text: "Only a path.", status: "verified", evidence: [{ ref: "README.md" }] }))[0].verification.reason).toBe("no_anchored_evidence");
    expect((await records({ operation: "remember", text: "Only a link.", status: "verified", evidence: [{ ref: "https://example.com/spec" }] }))[0].status).toBe("candidate");
  });

  it("a promoted global record is shown as the user approved it", () => {
    const record = openKnowledgeStore({ cwd: ws, scope: "global", allowGlobal: true }).put({ text: "Global preference approved by the user.", status: "verified", source: "user-approved-global-promotion", evidence: [{ ref: "knowledge:repository:abc@def" }] });
    expect(recallKnowledge(ws, "global preference approved").memories.map(memory => memory.revision)).toEqual([record.revision]);
  });
});

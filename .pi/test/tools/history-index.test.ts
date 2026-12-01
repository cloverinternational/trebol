import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { historyGet, historySearch } from "../../lib/tools/swarm-history-tools.ts";
import { historyIndexDir } from "../../lib/tools/history-index.ts";

/** HistorySearch/HistoryGet must cover a store whatever its raw size: real
 * stores are dominated by payloads history never reads (hook snapshots, tool
 * details, images), which used to exhaust the per-call scan budget. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const line = (value: unknown) => JSON.stringify(value) + "\n";
const header = (id: string, cwd: string) => line({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd });
const message = (id: string, role: string, text: string, extra: Record<string, unknown> = {}) =>
  line({ type: "message", id, timestamp: "2026-01-01T00:00:01.000Z", message: { role, content: [{ type: "text", text }], ...extra } });
const bookkeeping = (bytes: number) => line({ type: "custom", customType: "pi-swarm-hook-state", timestamp: "2026-01-01T00:00:02.000Z", data: "x".repeat(bytes) });

describe("history index", () => {
  let root: string, cwd: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "history-index-")); cwd = join(root, "workspace"); mkdirSync(join(root, "sessions")); root = join(root, "sessions"); });
  afterEach(() => { rmSync(historyIndexDir(root), { recursive: true, force: true }); rmSync(join(root, ".."), { recursive: true, force: true }); });
  const runtime = () => ({ root, cwd });
  const ids = (result: any) => result.results.map((r: any) => r.id);

  it("searches a store larger than the per-call scan budget completely", async () => {
    // 5 sessions x 64 MiB of bookkeeping = 320 MiB raw, above the 256 MiB budget.
    const filler = bookkeeping(512 * 1024).repeat(128);
    for (let i = 0; i < 5; i++) writeFileSync(join(root, `s${i}.jsonl`), header(`big-${i}`, cwd) + message(`u${i}`, "user", `question number ${i} about the okapi${i} migration`) + filler + message(`a${i}`, "assistant", `final answer mentions pangolin${i}`));
    for (let i = 0; i < 5; i++) {
      const result = await historySearch({ query: `okapi${i} pangolin${i}` }, runtime());
      expect(ids(result)).toEqual([`big-${i}`]);
      expect(result.complete).toBe(true);
      expect(result.partial_reasons).toBeUndefined();
    }
  }, 60_000);

  it("keeps a session with a record above 1 MiB searchable and readable", async () => {
    writeFileSync(join(root, "big-record.jsonl"), header("big-record", cwd) + message("u1", "user", "first wombat line") +
      message("t1", "toolResult", "y".repeat(1_500_000), { toolName: "read", toolCallId: "c1" }) + message("a1", "assistant", "wombat conclusion after the big record"));
    const result = await historySearch({ query: "conclusion" }, runtime());
    expect(ids(result)).toEqual(["big-record"]);
    expect(result.complete).toBe(true);
    const got = await historyGet({ conversation_id: "big-record" }, runtime());
    expect(got.total_message_count).toBe(3);
    expect(got.messages.at(-1).content).toContain("wombat conclusion");
  });

  it("HistoryGet is not failed by an unrelated malformed file", async () => {
    writeFileSync(join(root, "good.jsonl"), header("good", cwd) + message("u1", "user", "hello heron"));
    writeFileSync(join(root, "stray.jsonl"), "{this is not json\n");
    const got = await historyGet({ conversation_id: "good" }, runtime());
    expect(got.messages[0].content).toBe("hello heron");
    // The search still reports that part of the store could not be read.
    const result = await historySearch({ query: "heron" }, runtime());
    expect(ids(result)).toEqual(["good"]);
    expect(result.complete).toBe(false);
  });

  it("picks up appended records, rewritten files and deletions", async () => {
    const file = join(root, "live.jsonl");
    writeFileSync(file, header("live", cwd) + message("u1", "user", "the first topic is axolotl"));
    expect(ids(await historySearch({ query: "axolotl" }, runtime()))).toEqual(["live"]);
    appendFileSync(file, bookkeeping(1000) + message("a1", "assistant", "later we discussed narwhal"));
    const appended = await historySearch({ query: "axolotl narwhal" }, runtime());
    expect(ids(appended)).toEqual(["live"]);
    expect(appended.results[0].message_count).toBe(2);
    expect(appended.results[0].updated_at).toBe("2026-01-01T00:00:01Z");
    // A non-append rewrite must not leave the old projection searchable.
    writeFileSync(file, header("live", cwd) + message("u1", "user", "the topic was replaced by capybara"));
    expect(ids(await historySearch({ query: "axolotl" }, runtime()))).toEqual([]);
    expect(ids(await historySearch({ query: "capybara" }, runtime()))).toEqual(["live"]);
    rmSync(file);
    expect(ids(await historySearch({ query: "capybara" }, runtime()))).toEqual([]);
    expect(readdirSync(historyIndexDir(root)).filter(name => /\.(jsonl|json)$/.test(name))).toEqual([]);
  });

  it("reports the latest activity timestamp even when it is not a message", async () => {
    writeFileSync(join(root, "late.jsonl"), header("late", cwd) + message("u1", "user", "quetzal") + line({ type: "custom", customType: "x", timestamp: "2026-05-05T05:05:05.000Z", data: {} }));
    expect((await historySearch({ query: "quetzal" }, runtime())).results[0].updated_at).toBe("2026-05-05T05:05:05Z");
  });

  it("finds tool-result text in segment mode and returns tool calls from HistoryGet", async () => {
    writeFileSync(join(root, "tools.jsonl"), header("tools", cwd) + message("u1", "user", "run the build") +
      line({ type: "message", id: "a1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "make" } }] } }) +
      message("t1", "toolResult", "error: quokka linker failed", { toolName: "bash", toolCallId: "c1", isError: true }));
    expect(ids(await historySearch({ query: "quokka" }, runtime()))).toEqual([]);
    const segment = await historySearch({ query: "quokka", segment_kind: "tool_result", tool_outcome: "failed" }, runtime());
    expect(segment.results[0].matched_segment).toMatchObject({ kind: "tool_result", tool_name: "bash", outcome: "failed" });
    const got = await historyGet({ conversation_id: "tools" }, runtime());
    expect(got.messages[1].tool_calls).toEqual([{ id: "c1", name: "bash", parameters: { command: "make" } }]);
    expect(got.messages[2].tool_results[0]).toMatchObject({ call_id: "c1", name: "bash", error: { type: "tool_error" } });
  });

  it("scope current excludes other workspaces, scope all includes them", async () => {
    writeFileSync(join(root, "here.jsonl"), header("here", cwd) + message("u1", "user", "tapir in this workspace"));
    writeFileSync(join(root, "elsewhere.jsonl"), header("elsewhere", join(cwd, "..", "other")) + message("u1", "user", "tapir in another workspace"));
    writeFileSync(join(root, "subdir.jsonl"), header("subdir", join(cwd, "src")) + message("u1", "user", "tapir in a subdirectory"));
    expect(ids(await historySearch({ query: "tapir" }, runtime()))).toEqual(["here"]);
    expect(ids(await historySearch({ query: "tapir", scope: "all" }, runtime())).sort()).toEqual(["elsewhere", "here", "subdir"]);
    expect(existsSync(historyIndexDir(root))).toBe(true);
  });
  it("a rewrite that keeps the header and then grows does not leave the old text searchable", async () => {
    const file = join(root, "scrub.jsonl");
    writeFileSync(file, header("scrub", cwd) + message("u1", "user", "the password is hunter2secret"));
    expect(ids(await historySearch({ query: "hunter2secret" }, runtime()))).toEqual(["scrub"]);
    // Same header, same length, one more line: only the content of the indexed part changed.
    writeFileSync(file, header("scrub", cwd) + message("u1", "user", "the password is xxxxxxxxxxxxx") + message("a1", "assistant", "noted"));
    expect(ids(await historySearch({ query: "hunter2secret" }, runtime()))).toEqual([]);
    const dir = historyIndexDir(root);
    for (const name of readdirSync(dir).filter(name => name.endsWith(".jsonl"))) expect(readFileSync(join(dir, name), "utf8")).not.toContain("hunter2secret");
  });

  it("rebuilds a projection whose files were removed or damaged", async () => {
    writeFileSync(join(root, "one.jsonl"), header("one", cwd) + message("u1", "user", "ocelot notes"));
    expect(ids(await historySearch({ query: "ocelot" }, runtime()))).toEqual(["one"]);
    const dir = historyIndexDir(root);
    for (const name of readdirSync(dir).filter(name => name.endsWith(".prose.jsonl"))) rmSync(join(dir, name));
    const healed = await historySearch({ query: "ocelot" }, runtime());
    expect(ids(healed)).toEqual(["one"]);
    expect(healed.complete).toBe(true);
    for (const name of readdirSync(dir).filter(name => name.endsWith(".full.jsonl"))) writeFileSync(join(dir, name), "");
    expect((await historyGet({ conversation_id: "one" }, runtime())).messages[0].content).toBe("ocelot notes");
  });

  it("reports gaps inside the requested conversation instead of returning it as whole", async () => {
    writeFileSync(join(root, "damaged.jsonl"), header("damaged", cwd) + message("u1", "user", "before the damage") + "{broken json line\n" + message("a1", "assistant", "after the damage"));
    writeFileSync(join(root, "healthy.jsonl"), header("healthy", cwd) + message("u1", "user", "healthy conversation"));
    await expect(historyGet({ conversation_id: "damaged" }, runtime())).rejects.toThrow(/lookup incomplete \(invalidRecord\)/);
    expect((await historyGet({ conversation_id: "healthy" }, runtime())).messages).toHaveLength(1);
    // A final line that is not a whole record yet is a gap too, until it is completed.
    const torn = join(root, "torn.jsonl");
    writeFileSync(torn, header("torn", cwd) + message("u1", "user", "torn conversation") + '{"type":"message","id":"a1","mess');
    const search = await historySearch({ query: "torn" }, runtime());
    expect(search.complete).toBe(false);
    expect(search.partial_reasons).toContain("truncatedFinalRecord");
    await expect(historyGet({ conversation_id: "torn" }, runtime())).rejects.toThrow(/truncatedFinalRecord/);
    writeFileSync(torn, header("torn", cwd) + message("u1", "user", "torn conversation") + message("a1", "assistant", "now complete"));
    expect((await historyGet({ conversation_id: "torn" }, runtime())).messages).toHaveLength(2);
  });

  it("keeps the last timestamp in file order and the text of unusual content shapes", async () => {
    writeFileSync(join(root, "shapes.jsonl"), header("shapes", cwd) +
      line({ type: "message", id: "u1", timestamp: "2026-09-09T09:09:09.000Z", message: { role: "user", content: "string shaped marmot" } }) +
      line({ type: "message", id: "t1", timestamp: "2026-09-09T09:09:10.000Z", message: { role: "toolResult", toolName: "x", toolCallId: "c", content: [{ type: "json", content: "numbat output" }, { type: "image", data: "AAAA" }] } }) +
      line({ type: "custom", customType: "x", data: {}, id: "c1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z" }));
    const found = await historySearch({ query: "marmot" }, runtime());
    expect(ids(found)).toEqual(["shapes"]);
    // Earlier than the messages, but last in the file: that is what the scan always reported.
    expect(found.results[0].updated_at).toBe("2026-01-01T00:00:00Z");
    expect(ids(await historySearch({ query: "numbat", segment_kind: "tool_result" }, runtime()))).toEqual(["shapes"]);
  });

  it("concurrent indexers, starting from a dead writer's lock, leave one correct projection", async () => {
    for (let i = 0; i < 6; i++) writeFileSync(join(root, `c${i}.jsonl`), header(`c${i}`, cwd) + Array.from({ length: 200 }, (_, n) => message(`m${n}`, n % 2 ? "assistant" : "user", `concurrent kinkajou ${i} line ${n}`)).join(""));
    const dir = historyIndexDir(root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "lock"), "999999999:dead");
    const script = `
      const { createRequire } = require("node:module");
      const jiti = createRequire(${JSON.stringify(join(REPO, "package.json"))})("jiti").createJiti(${JSON.stringify(join(REPO, "package.json"))});
      jiti.import(${JSON.stringify(join(REPO, ".pi/lib/tools/history-index.ts"))}).then(async ix => {
        for (let round = 0; round < 4; round++) await ix.ensureHistoryIndex(${JSON.stringify(root)}, { maxTotalBytes: 1e12, maxFiles: 10000, maxDirectoryEntries: 20000, maxDepth: 32 });
      });`;
    await Promise.all(Array.from({ length: 6 }, () => new Promise<void>((done, fail) => { const child = spawn(process.execPath, ["-e", script], { env: process.env, stdio: "ignore" }); child.on("exit", code => code === 0 ? done() : fail(new Error(`indexer exited ${code}`))); })));
    const result = await historySearch({ query: "kinkajou", limit: 50 }, runtime());
    expect(result.complete).toBe(true);
    expect(result.results.map((r: any) => `${r.id}:${r.message_count}`).sort()).toEqual(Array.from({ length: 6 }, (_, i) => `c${i}:200`));
  }, 60_000);
});

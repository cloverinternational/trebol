import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../../../extensions/memory-history/extension.ts";

let root: string, previous: string | undefined;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "memory-session-scope-")));
  previous = process.env.PI_SWARM_MEMORY_DIR;
  process.env.PI_SWARM_MEMORY_DIR = join(root, "store");
});
afterEach(() => {
  if (previous === undefined) delete process.env.PI_SWARM_MEMORY_DIR; else process.env.PI_SWARM_MEMORY_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

/** remember, search and replay must agree about the session store. */
async function harness() {
  let tool: any, start: any;
  extension({ on(name: string, fn: any) { if (name === "session_start") start = fn; }, registerTool(value: any) { tool = value; } });
  start({}, { cwd: root, sessionManager: { getEntries: () => [], getSessionFile: () => join(root, "session.jsonl") } });
  const call = async (params: any) => {
    const result = await tool.execute("t", params);
    expect(result.isError).not.toBe(true);
    return params.scope === "session" && params.operation !== "remember" ? JSON.parse(result.content[0].text) : JSON.parse(result.content[0].text);
  };
  return call;
}

it("search scope=session finds a record just written with scope=session", async () => {
  const call = await harness();
  const written = await call({ operation: "remember", scope: "session", text: "Amber otter habitat is the quiet marsh." });
  expect(written.legacy[0].text).toBe("Amber otter habitat is the quiet marsh.");
  const found = await call({ operation: "search", scope: "session", query: "amber otter habitat" });
  expect(found.map((record: any) => record.text)).toEqual(["Amber otter habitat is the quiet marsh."]);
  expect(found[0].id).toBe(written.legacy[0].id);
});

it("search scope=all merges the session store into legacy[]", async () => {
  const call = await harness();
  await call({ operation: "remember", scope: "session", text: "Amber otter habitat is the quiet marsh." });
  await call({ operation: "remember", scope: "repository", text: "Amber otter habitat is also recorded in the repository." });
  const all = await call({ operation: "search", scope: "all", query: "amber otter habitat" });
  expect(all.knowledge.map((record: any) => record.text)).toEqual(["Amber otter habitat is also recorded in the repository."]);
  expect(all.legacy.map((record: any) => record.text)).toContain("Amber otter habitat is the quiet marsh.");
  expect(all.legacy.find((record: any) => record.text.includes("quiet marsh")).source).toBe("legacy-session-memory");
});

it("search scope=session for words never written stays empty", async () => {
  const call = await harness();
  await call({ operation: "remember", scope: "session", text: "Amber otter habitat is the quiet marsh." });
  expect(await call({ operation: "search", scope: "session", query: "quasar zeppelin taxonomy" })).toEqual([]);
});

it("leaves repository search results unchanged", async () => {
  const call = await harness();
  await call({ operation: "remember", scope: "session", text: "Amber otter habitat is the quiet marsh." });
  const repository = await call({ operation: "remember", scope: "repository", text: "Amber otter habitat is also recorded in the repository." });
  const found = await call({ operation: "search", scope: "repository", query: "amber otter habitat" });
  expect(found.knowledge.map((record: any) => record.id)).toEqual([repository.knowledge[0].id]);
  expect(found.legacy).toEqual([]);
});

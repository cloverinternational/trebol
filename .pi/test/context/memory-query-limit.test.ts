import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../../../extensions/memory-history/extension.ts";
import { MAX_QUERY_CHARS, queryLengthFault, selectTaskMemory, taskTruncationWarning } from "../../lib/context/memory-agent.ts";
import { memoryLookupText } from "../../lib/state/memory-history-presentation.ts";

/**
 * The query cap used to exist only for `ask`/`recall`, was absent from the tool
 * schema, and sat next to a silently truncated task. These tests pin the
 * contract: one limit for every query-taking operation, advertised, refused with
 * the real length, and a visible warning when context is shortened.
 */

const dirs: string[] = [];
const saved: Record<string, string | undefined> = {};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    delete saved[key];
  }
});

function env(key: string, value: string) {
  if (!(key in saved)) saved[key] = process.env[key];
  process.env[key] = value;
}

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "memory-query-limit-"));
  dirs.push(dir);
  env("PI_SWARM_MEMORY_DIR", join(dir, "store"));
  env("PI_SWARM_MEMORY_RETRIEVAL_MODEL", "clover-plexus/glm-5p3-flash");
  let tool: any, start: any;
  extension({
    on(name: string, fn: any) { if (name === "session_start") start = fn; },
    registerTool(value: any) { tool = value; },
    getSettings: () => ({}),
    exec: async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
  });
  start({}, { cwd: dir, sessionModel: undefined, sessionManager: { getEntries: () => [], getSessionFile: () => join(dir, "session.jsonl") } });
  return { dir, tool };
}

const longQuery = (length: number) => "memory ".repeat(Math.ceil(length / 7)).slice(0, length);

describe("query length rule", () => {
  it("accepts exactly the limit and refuses one character more, naming the real length", () => {
    expect(queryLengthFault(longQuery(MAX_QUERY_CHARS))).toBeUndefined();
    const fault = queryLengthFault(longQuery(MAX_QUERY_CHARS + 1));
    expect(fault).toContain(String(MAX_QUERY_CHARS + 1));
    expect(fault).toContain(`limit is ${MAX_QUERY_CHARS}`);
  });

  it("does not treat an empty query as a length fault (search lists without one)", () => {
    expect(queryLengthFault("")).toBeUndefined();
  });

  it("advertises the limit in the tool schema", () => {
    const { tool } = harness();
    expect(tool.parameters.properties.query.maxLength).toBe(MAX_QUERY_CHARS);
    expect(tool.parameters.properties.query.description).toContain(String(MAX_QUERY_CHARS));
  });

  it("refuses an over-long ask with the same rule", async () => {
    const { tool } = harness();
    const details = (await tool.execute("t", { operation: "ask", scope: "repository", query: longQuery(MAX_QUERY_CHARS + 112) })).details;
    expect(details.status).toBe("invalid-query");
    expect(details.reason).toContain(String(MAX_QUERY_CHARS + 112));
  });

  it("applies the same cap to search, which used to be unbounded", async () => {
    const { tool } = harness();
    const result = await tool.execute("t", { operation: "search", scope: "repository", query: longQuery(MAX_QUERY_CHARS + 1) });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("limit is 500");
  });

  it("leaves a long-but-legal search alone (near miss that must remain allowed)", async () => {
    const { tool } = harness();
    const result = await tool.execute("t", { operation: "search", scope: "repository", query: longQuery(MAX_QUERY_CHARS) });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toHaveProperty("knowledge");
  });
});

describe("task truncation is visible", () => {
  it("warns when the focused task was shortened for the prompt", () => {
    expect(taskTruncationWarning("short task")).toBeUndefined();
    expect(taskTruncationWarning("x".repeat(1601))).toContain("1600");
  });

  it("carries the warning into the result and the rendered text", async () => {
    const { dir, tool } = harness();
    await tool.execute("t", { operation: "remember", scope: "repository", text: "Amber otter habitat is the quiet marsh." });
    const consult = async () => ({
      status: "completed" as const,
      value: { supported: true, selected: [{ key: "m0", why: "directly answers" }], note: "ok", answer: "The quiet marsh [m0]." },
    });
    const details = await selectTaskMemory({
      pi: {}, cwd: dir, query: "amber otter habitat", task: "y".repeat(2500),
      answerRequired: true, consult,
    });
    expect(details.status).toBe("ok");
    expect(details.warnings?.[0]).toContain("1600");
    expect(memoryLookupText("ask", details)).toContain("Note: Task context was truncated to 1600 characters");
    expect(memoryLookupText("ask", { status: "ok", knowledge: [], answer: "a [m0]", references: [] })).not.toContain("Note:");
  });
});

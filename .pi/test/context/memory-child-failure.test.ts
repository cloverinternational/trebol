import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryChildFailure } from "../../lib/context/memory-agent.ts";
import extension from "../../../extensions/memory-history/extension.ts";

const dirs: string[] = [];
const saved: Record<string, string | undefined> = {};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    delete saved[key];
  }
});

describe("no-receipt child outcome", () => {
  it("names a provider failure instead of blaming memory_select", () => {
    const reason = memoryChildFailure({
      stdout: '500: {"message":"No healthy target selected for alias \'luna\'","type":"api_error"}',
      stderr: "", code: 0, killed: false,
    });
    expect(reason).toContain("Memory model request failed");
    expect(reason).toContain("No healthy target");
    expect(reason).not.toContain("memory_select");
  });

  it("recognises a bare api_error marker and an HTTP status line", () => {
    expect(memoryChildFailure({ stdout: '{"type":"api_error","message":"boom"}', stderr: "", code: 0, killed: false }))
      .toContain("Memory model request failed");
    expect(memoryChildFailure({ stdout: "503: upstream unavailable", stderr: "", code: 0, killed: false }))
      .toContain("Memory model request failed");
  });

  it("reports a timeout, a nonzero exit and a plain decline distinctly", () => {
    expect(memoryChildFailure({ stdout: "", stderr: "", code: 0, killed: true })).toContain("timed out");
    expect(memoryChildFailure({ stdout: "", stderr: "segfault", code: 139, killed: false })).toContain("exited 139");
    expect(memoryChildFailure({ stdout: "I could not find anything relevant.", stderr: "", code: 0, killed: false }))
      .toBe("Memory retrieval agent ended without submitting a selection");
  });

  it("redacts credentials that appear in child output", () => {
    const reason = memoryChildFailure({ stdout: "501: api_error key=sk-1234567890123456", stderr: "", code: 0, killed: false });
    expect(reason).not.toContain("sk-1234567890123456");
  });
});

describe("recall classification through the tool", () => {
  async function recallWith(execResult: any) {
    const dir = mkdtempSync(join(tmpdir(), "memory-child-failure-")); dirs.push(dir);
    saved.PI_SWARM_MEMORY_DIR = process.env.PI_SWARM_MEMORY_DIR;
    saved.PI_SWARM_MEMORY_RETRIEVAL_MODEL = process.env.PI_SWARM_MEMORY_RETRIEVAL_MODEL;
    process.env.PI_SWARM_MEMORY_DIR = join(dir, "store");
    process.env.PI_SWARM_MEMORY_RETRIEVAL_MODEL = "clover-plexus/glm-5p3-flash";
    let tool: any, start: any;
    extension({
      on(name: string, fn: any) { if (name === "session_start") start = fn; },
      registerTool(value: any) { tool = value; },
      getSettings: () => ({}),
      exec: async () => execResult,
    });
    start({}, { cwd: dir, sessionModel: undefined, sessionManager: { getEntries: () => [], getSessionFile: () => join(dir, "session.jsonl") } });
    await tool.execute("t", { operation: "remember", scope: "repository", text: "Amber otter habitat is the quiet marsh." });
    return (await tool.execute("t", { operation: "recall", scope: "repository", query: "amber otter habitat" })).details;
  }

  it("returns unavailable, not invalid-selection, when the provider errors out", async () => {
    const details = await recallWith({
      stdout: '500: {"message":"No healthy target selected for alias \'luna\'","type":"api_error"}',
      stderr: "", code: 0, killed: false,
    });
    expect(details.status).toBe("unavailable");
    expect(details.reason).toContain("Memory model request failed");
  });

  it("returns unavailable when the child simply declined to select", async () => {
    const details = await recallWith({ stdout: "Nothing relevant here.", stderr: "", code: 0, killed: false });
    expect(details.status).toBe("unavailable");
    expect(details.reason).toBe("Memory retrieval agent ended without submitting a selection");
  });
});

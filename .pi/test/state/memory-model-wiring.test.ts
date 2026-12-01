import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../../../extensions/memory-history/extension.ts";

/**
 * The child `pi` process only understands `--model provider/id`. These tests pin
 * what the extension actually passes, so a Model object (or a hardcoded alias)
 * cannot silently reach the command line again.
 */
const dirs: string[] = [];
const saved: Record<string, string | undefined> = {};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  for (const key of Object.keys(saved)) delete saved[key];
});

async function modelUsedByRecall(options: { settings?: unknown; sessionModel?: unknown; env?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "memory-model-wiring-")); dirs.push(dir);
  const previousDir = process.env.PI_SWARM_MEMORY_DIR;
  saved.PI_SWARM_MEMORY_DIR = previousDir;
  process.env.PI_SWARM_MEMORY_DIR = join(dir, "store");
  if (options.env !== undefined) { saved.PI_SWARM_MEMORY_RETRIEVAL_MODEL = process.env.PI_SWARM_MEMORY_RETRIEVAL_MODEL; process.env.PI_SWARM_MEMORY_RETRIEVAL_MODEL = options.env; }

  let tool: any, start: any; const calls: string[][] = [];
  extension({
    on(name: string, fn: any) { if (name === "session_start") start = fn; },
    registerTool(value: any) { tool = value; },
    getSettings: () => options.settings,
    exec: async (_command: string, args: string[]) => { calls.push(args); return { code: 0 }; },
  });
  start({}, { cwd: dir, model: options.sessionModel, sessionManager: { getEntries: () => [], getSessionFile: () => join(dir, "session.jsonl") } });
  await tool.execute("t", { operation: "remember", scope: "repository", text: "Amber otter habitat is the quiet marsh." });
  await tool.execute("t", { operation: "recall", scope: "repository", query: "amber otter habitat" });
  const last = calls.at(-1);
  if (!last) throw new Error("recall never reached the child process");
  return last[last.indexOf("--model") + 1];
}

describe("memory recall model wiring", () => {
  it("uses memory.retrievalModel from settings ahead of the session model", async () => {
    await expect(modelUsedByRecall({
      settings: { memory: { retrievalModel: "clover-plexus/glm-5p3-flash" } },
      sessionModel: { provider: "other", id: "model" },
    })).resolves.toBe("clover-plexus/glm-5p3-flash");
  });

  it("uses the shared memory.model key", async () => {
    await expect(modelUsedByRecall({
      settings: { memory: { model: "clover-plexus/glm-5p3-flash" } },
      sessionModel: { provider: "other", id: "model" },
    })).resolves.toBe("clover-plexus/glm-5p3-flash");
  });

  it("falls back to the session model as provider/id, never an object", async () => {
    const used = await modelUsedByRecall({
      settings: {},
      sessionModel: { provider: "clover-plexus", id: "glm-5p3-flash" },
    });
    expect(used).toBe("clover-plexus/glm-5p3-flash");
    expect(used).not.toContain("[object");
  });

  it("lets the environment override win", async () => {
    await expect(modelUsedByRecall({
      settings: { memory: { model: "settings/model" } },
      sessionModel: { provider: "session", id: "model" },
      env: "env/model",
    })).resolves.toBe("env/model");
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import worker from "../../lib/state/memory-retrieval-worker.ts";

/**
 * Regression: the retrieval worker used a flat 8-call tool budget. On a large
 * snapshot the model reads most cards, spends the budget on memory_read, and
 * then cannot call memory_select, so the parent reported "ended without
 * submitting a selection" for an answer it had already worked out. The budget
 * must scale with the offered cards.
 */

const dirs: string[] = [];
const saved: Record<string, string | undefined> = {};

function env(key: string, value: string) {
  if (!(key in saved)) saved[key] = process.env[key];
  process.env[key] = value;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    delete saved[key];
  }
});

function harness(cardCount: number) {
  const dir = mkdtempSync(join(tmpdir(), "pi-memory-budget-"));
  dirs.push(dir);
  const snapshot = join(dir, "cards.json");
  const receipt = join(dir, "selected.json");
  const cards = Array.from({ length: cardCount }, (_, index) => ({
    key: `m${index}`,
    id: `id-${index}`,
    revision: "r1",
    status: "candidate",
    scope: "worktree",
    title: `card ${index}`,
    excerpt: `excerpt ${index} ${"x".repeat(900)}`,
    implementation: [],
  }));
  writeFileSync(snapshot, JSON.stringify({ cards, maxReturn: 5, answerRequired: false }), { flag: "wx", mode: 0o600 });
  env("PI_SWARM_MEMORY_RETRIEVAL_WORKER", "1");
  env("PI_SWARM_SUBAGENT", "1");
  env("PI_SWARM_MEMORY_RETRIEVAL_SNAPSHOT", snapshot);
  env("PI_SWARM_MEMORY_RETRIEVAL_RECEIPT", receipt);
  const tools = new Map<string, any>();
  worker({
    on() {},
    setActiveTools() {},
    registerTool(definition: any) { tools.set(definition.name, definition); },
  });
  const call = async (name: string, params: any = {}) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`missing tool ${name}`);
    return tool.execute("call", params);
  };
  return { receipt, call, cards };
}

describe("memory retrieval worker tool budget", () => {
  it("still submits after browsing and reading every card in a large snapshot", async () => {
    const { receipt, call, cards } = harness(11);
    await call("memory_browse");
    for (const card of cards) {
      const result = await call("memory_read", { key: card.key });
      expect(result.content[0].text).toContain(card.key);
    }
    const submitted = await call("memory_select", {
      supported: true,
      selected: [{ key: "m0", why: "directly answers" }],
      note: "one card supports the query",
    });
    expect(submitted.content[0].text).toContain("submitted");
    expect(existsSync(receipt)).toBe(true);
    expect(JSON.parse(readFileSync(receipt, "utf8"))).toMatchObject({ supported: true });
  });

  it("keeps a small snapshot working (near miss that must remain allowed)", async () => {
    const { receipt, call } = harness(2);
    await call("memory_browse");
    await call("memory_read", { key: "m0" });
    await call("memory_select", { supported: true, selected: [{ key: "m0", why: "answers" }], note: "ok" });
    expect(existsSync(receipt)).toBe(true);
  });

  it("covers the documented twelve-card maximum", async () => {
    const { receipt, call, cards } = harness(12);
    await call("memory_browse");
    for (const card of cards) await call("memory_read", { key: card.key });
    await call("memory_select", { supported: true, selected: [{ key: "m11", why: "last card answers" }], note: "ok" });
    expect(existsSync(receipt)).toBe(true);
  });

  it("still refuses a selection that was never read", async () => {
    const { receipt, call } = harness(11);
    await call("memory_browse");
    await call("memory_read", { key: "m0" });
    const result = await call("memory_select", { supported: true, selected: [{ key: "m5", why: "unread" }], note: "x" });
    expect(result.content[0].text).toContain("Invalid");
    expect(existsSync(receipt)).toBe(false);
  });
});

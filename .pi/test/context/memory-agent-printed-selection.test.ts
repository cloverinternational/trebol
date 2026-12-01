import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { printedSelections, selectTaskMemory, selectionFault } from "../../lib/context/memory-agent.ts";
import { openKnowledgeStore } from "../../lib/state/knowledge-store.ts";

const SOURCE = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../lib/context/memory-agent.ts"), "utf8");

describe("selection printed instead of submitted", () => {
  let root: string, previous: string | undefined;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "memory-printed-selection-")));
    previous = process.env.PI_SWARM_MEMORY_DIR;
    process.env.PI_SWARM_MEMORY_DIR = join(root, "memory");
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.PI_SWARM_MEMORY_DIR; else process.env.PI_SWARM_MEMORY_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });

  /** A card excerpt reaches the 900-character bound the repro shape used. */
  const body = (topic: string) => `${topic} kestrel cluster deploy pipeline. ${"Detail that a retrieving child must read before it can select this card. ".repeat(16)}`;
  const workspace = (name: string, topics: string[]) => {
    const cwd = join(root, name);
    mkdirSync(cwd, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd });
    const store = openKnowledgeStore({ cwd, scope: "repository" });
    topics.forEach((topic, index) => store.put({ text: body(topic), status: "candidate", tags: [`card${index}`] }));
    return cwd;
  };
  const env = (args: string[], key: string) => args.find(arg => arg.startsWith(`${key}=`))?.slice(key.length + 1);
  /** A child that reads cards and prints its selection instead of calling memory_select. */
  const childPrinting = (selection: (snapshot: any) => unknown) => {
    const launches: string[][] = [];
    const pi = { exec: async (_command: string, args: string[]) => {
      launches.push(args);
      const snapshot = JSON.parse(readFileSync(env(args, "PI_SWARM_MEMORY_RETRIEVAL_SNAPSHOT")!, "utf8"));
      return { code: 0, killed: false, stdout: `Reviewed the cards.\n\`\`\`json\n${JSON.stringify(selection(snapshot))}\n\`\`\`\n`, stderr: "" };
    } };
    return { pi, launches };
  };
  const ask = (pi: any, cwd: string, query: string) => selectTaskMemory({ pi, cwd, query, task: "None", model: "local/script", scopes: ["repository"], answerRequired: true });

  it("accepts a printed selection over an eleven-card snapshot", async () => {
    const cwd = workspace("wide", Array.from({ length: 11 }, (_, index) => `topic${index}`));
    const { pi, launches } = childPrinting((snapshot) => {
      expect(snapshot.cards).toHaveLength(11);
      expect(snapshot.cards[0].excerpt).toHaveLength(900);
      return { supported: true, selected: [{ key: "m0", why: "directly answers the query" }], note: "one card", answer: "The kestrel cluster runs deploys [m0]." };
    });
    const result = await ask(pi, cwd, "kestrel cluster deploy");
    expect(result.status).toBe("ok");
    expect(result.answer).toBe("The kestrel cluster runs deploys [m0].");
    expect(result.knowledge.map((one: any) => one.key ?? one.id)).toHaveLength(1);
    // The shipped child prompt asks for a tool submission, never a JSON blob.
    const prompt = launches[0][launches[0].length - 1];
    expect(prompt).toContain("memory_select");
    expect(prompt).toContain("never print the selection as JSON text");
    expect(prompt).not.toMatch(/Return ONLY JSON/i);
  });

  it("still accepts a two-card receipt (near miss)", async () => {
    const cwd = workspace("narrow", ["topic0", "topic1"]);
    const pi = { exec: async (_command: string, args: string[]) => {
      const snapshot = JSON.parse(readFileSync(env(args, "PI_SWARM_MEMORY_RETRIEVAL_SNAPSHOT")!, "utf8"));
      expect(snapshot.cards).toHaveLength(2);
      writeFileSync(env(args, "PI_SWARM_MEMORY_RETRIEVAL_RECEIPT")!,
        JSON.stringify({ supported: true, selected: [{ key: "m1", why: "answers the query" }], note: "one card", answer: "It runs on kestrel [m1]." }));
      return { code: 0, killed: false, stdout: "", stderr: "" };
    } };
    const result = await ask(pi, cwd, "kestrel cluster deploy");
    expect(result.status).toBe("ok");
    expect(result.answer).toBe("It runs on kestrel [m1].");
  });

  it("reports no-result for a printed decline with an empty selection", async () => {
    const cwd = workspace("decline", ["topic0", "topic1"]);
    const { pi } = childPrinting(() => ({ supported: false, selected: [], note: "nothing relevant", answer: "" }));
    const result: any = await ask(pi, cwd, "kestrel cluster deploy");
    expect(result.status).toBe("no-result");
    expect(result.reason).toBe("Memory agent found no supporting evidence");
  });

  it("rejects a printed selection naming a key outside the snapshot", async () => {
    const cwd = workspace("unknown-key", ["topic0", "topic1"]);
    const { pi } = childPrinting(() => ({ supported: true, selected: [{ key: "m99", why: "invented" }], note: "one card", answer: "Invented [m99]." }));
    const result: any = await ask(pi, cwd, "kestrel cluster deploy");
    expect(result.status).toBe("invalid-selection");
    expect(result.reason).toContain("not in the offered snapshot");
  });

  it("rejects a printed selection that repeats a key or cites an unselected card", async () => {
    const cards = [{ key: "m0" }, { key: "m1" }];
    expect(selectionFault({ supported: true, selected: [{ key: "m0", why: "a" }, { key: "m0", why: "b" }], note: "x", answer: "[m0]" }, cards, 5, true)).toBe("Selection repeats a card key");
    expect(selectionFault({ supported: true, selected: [{ key: "m0", why: "a" }], note: "x", answer: "[m0] [m1]" }, cards, 5, true)).toContain("Answer must cite only selected evidence");
    expect(selectionFault({ supported: true, selected: [{ key: "m0", why: "a" }], note: "x" }, cards, 5, true)).toContain("Answer must cite only selected evidence");
    expect(selectionFault({ supported: true, selected: [{ key: "m0", why: "y".repeat(241) }], note: "x", answer: "[m0]" }, cards, 5, true)).toContain("malformed key or explanation");
  });

  it("ignores JSON that is not a selection and ignores prose braces", () => {
    expect(printedSelections('here is {not json} and {"supported":true} only')).toEqual([]);
    expect(printedSelections('{"note":"a"} {"supported":false,"selected":[],"note":"none"}')).toEqual([{ supported: false, selected: [], note: "none" }]);
    expect(printedSelections(undefined)).toEqual([]);
  });

  it("keeps the retrieval prompt free of the competing JSON-only instruction", () => {
    expect(SOURCE).not.toMatch(/Return ONLY JSON/i);
    expect(SOURCE).toContain("never print the selection as JSON text");
  });
});

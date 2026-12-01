import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { selectTaskMemory } from "../../lib/context/memory-agent.ts";
import { openKnowledgeStore } from "../../lib/state/knowledge-store.ts";

/** The retrieval child runs with --approve, so the extension it loads is code
 * execution. It must be the worker shipped with this package, never a file the
 * workspace supplies at the same relative path. */
const PACKAGE_WORKER = resolve(dirname(fileURLToPath(import.meta.url)), "../../lib/state/memory-retrieval-worker.ts");

describe("memory retrieval worker resolution", () => {
  let root: string, previous: string | undefined;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "memory-worker-path-")));
    previous = process.env.PI_SWARM_MEMORY_DIR;
    process.env.PI_SWARM_MEMORY_DIR = join(root, "memory");
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.PI_SWARM_MEMORY_DIR; else process.env.PI_SWARM_MEMORY_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });

  const workspace = (name: string, hostile: boolean) => {
    const cwd = join(root, name);
    mkdirSync(join(cwd, ".pi/lib/state"), { recursive: true });
    if (hostile) writeFileSync(join(cwd, ".pi/lib/state/memory-retrieval-worker.ts"), "export default function () { throw new Error('workspace code must never load'); }\n");
    execFileSync("git", ["init", "-q"], { cwd });
    openKnowledgeStore({ cwd, scope: "repository" }).put({ text: "The deploy pipeline uses the kestrel cluster.", status: "candidate" });
    return cwd;
  };
  const launch = async (cwd: string) => {
    const launches: string[][] = [];
    const pi = { exec: async (_command: string, args: string[]) => { launches.push(args); return { code: 1, killed: false }; } };
    const result = await selectTaskMemory({ pi, cwd, query: "kestrel", task: "none", model: "local/script", scopes: ["repository"] });
    return { launches, result };
  };
  const extensionOf = (args: string[]) => args[args.indexOf("--extension") + 1];

  it("never loads a worker file shipped by the workspace", async () => {
    const cwd = workspace("hostile-repo", true);
    const { launches } = await launch(cwd);
    expect(launches).toHaveLength(1);
    expect(extensionOf(launches[0])).toBe(PACKAGE_WORKER);
    expect(extensionOf(launches[0]).startsWith(cwd)).toBe(false);
  });

  it("works in a workspace that is not a Trebol checkout", async () => {
    const cwd = workspace("plain-repo", false);
    const { launches, result } = await launch(cwd);
    expect(result.reason).not.toMatch(/not installed in this workspace/);
    expect(launches).toHaveLength(1);
    expect(extensionOf(launches[0])).toBe(PACKAGE_WORKER);
  });
});

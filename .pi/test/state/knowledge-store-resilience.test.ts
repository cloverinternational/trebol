import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openKnowledgeStore } from "../../lib/state/knowledge-store.ts";

/** One bad file or one dead writer must not take the whole store down. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("knowledge store resilience", () => {
  let root: string;
  const open = () => openKnowledgeStore({ cwd: root, root });
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "knowledge-resilience-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("a writer killed while holding the lock does not block later writes", () => {
    open().put({ text: "written before the crash" });
    const script = `
      const { createRequire } = require("node:module");
      const jiti = createRequire(${JSON.stringify(join(REPO, "package.json"))})("jiti").createJiti(${JSON.stringify(join(REPO, "package.json"))});
      jiti.import(${JSON.stringify(join(REPO, ".pi/lib/state/knowledge-store.ts"))}).then(({ openKnowledgeStore }) => {
        const store = openKnowledgeStore({ cwd: ${JSON.stringify(root)}, root: ${JSON.stringify(root)} });
        store.lock(() => process.kill(process.pid, "SIGKILL"));
      });`;
    const child = spawnSync(process.execPath, ["-e", script], { timeout: 30_000 });
    expect(child.signal).toBe("SIGKILL");
    const store = open();
    expect(existsSync(join(store.directory, ".lock"))).toBe(true);
    const record = store.put({ text: "written after the crash" });
    expect(open().read(record.id)?.text).toBe("written after the crash");
    expect(existsSync(join(store.directory, ".lock"))).toBe(false);
  }, 40_000);

  it("clears a lock directory nobody owns once it is old", () => {
    const store = open();
    store.put({ text: "first" });
    const lock = join(store.directory, ".lock");
    mkdirSync(lock);
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, old, old);
    expect(store.put({ text: "second" }).text).toBe("second");
  });

  it("still refuses while a live process holds the lock", () => {
    const store = open();
    store.put({ text: "first" });
    mkdirSync(join(store.directory, ".lock"));
    writeFileSync(join(store.directory, ".lock", "owner"), String(process.pid));
    expect(() => store.put({ text: "second" })).toThrow(/busy/);
    expect(existsSync(join(store.directory, ".lock"))).toBe(true);
  });

  it("skips and reports a corrupt event instead of failing every read and write", () => {
    const store = open();
    const kept = store.put({ text: "The deploy pipeline uses the kestrel cluster." });
    writeFileSync(join(store.directory, "0000000000000001-broken.json"), "{not json");
    writeFileSync(join(store.directory, "0000000000000002-wrongshape.json"), JSON.stringify({ type: "put", record: { id: "x" } }));
    const reopened = open();
    expect(reopened.snapshot().map(record => record.id)).toEqual([kept.id]);
    expect(reopened.read(kept.id)?.text).toContain("kestrel");
    expect(reopened.skippedEvents().sort()).toEqual(["0000000000000001-broken.json", "0000000000000002-wrongshape.json"]);
    // Writes continue, and never reuse a sequence number an unreadable file holds.
    const next = reopened.put({ text: "written beside the corrupt files" });
    const names = readdirSync(store.directory).filter(name => name.endsWith(".json")).sort();
    expect(names).toHaveLength(4);
    expect(names.at(-1)).toBe(`0000000000000003-${next.id}.json`);
    expect(open().snapshot().map(record => record.text)).toEqual([kept.text, next.text]);
  });

  it("requires evidence for a verified record even when an identical verified record exists", () => {
    const store = open();
    store.put({ text: "same claim", status: "verified", evidence: [{ ref: "README.md" }] });
    expect(() => store.put({ text: "same claim", status: "verified" })).toThrow(/requires evidence/);
    expect(() => store.put({ text: "another claim", status: "verified", evidence: [] })).toThrow(/requires evidence/);
  });
  it("clears an old lock even when its recorded pid is alive again", () => {
    const store = open();
    store.put({ text: "first" });
    const lock = join(store.directory, ".lock");
    mkdirSync(lock); writeFileSync(join(lock, "owner"), String(process.pid));
    const old = new Date(Date.now() - 6 * 3_600_000);
    utimesSync(lock, old, old);
    expect(store.put({ text: "second" }).text).toBe("second");
  });

  it("never lets two writers in at once, even when they race to clear a dead writer's lock", () => {
    const store = open();
    store.put({ text: "seed" });
    const log = join(root, "critical.log");
    const script = `
      const { createRequire } = require("node:module"); const fs = require("node:fs");
      const jiti = createRequire(${JSON.stringify(join(REPO, "package.json"))})("jiti").createJiti(${JSON.stringify(join(REPO, "package.json"))});
      jiti.import(${JSON.stringify(join(REPO, ".pi/lib/state/knowledge-store.ts"))}).then(({ openKnowledgeStore }) => {
        const store = openKnowledgeStore({ cwd: ${JSON.stringify(root)}, root: ${JSON.stringify(root)} });
        for (let i = 0; i < 20; i++) { try { store.lock(() => { fs.appendFileSync(${JSON.stringify(log)}, "in " + process.pid + "\\n"); const until = Date.now() + 3; while (Date.now() < until); fs.appendFileSync(${JSON.stringify(log)}, "out " + process.pid + "\\n"); }); } catch {} }
      });`;
    for (let trial = 0; trial < 3; trial++) {
      mkdirSync(join(store.directory, ".lock")); writeFileSync(join(store.directory, ".lock", "owner"), "999999999:dead");
      const old = new Date(Date.now() - 5_000); utimesSync(join(store.directory, ".lock"), old, old);
      const run = spawnSync("sh", ["-c", Array.from({ length: 6 }, () => `"${process.execPath}" -e '${script.replace(/'/g, "'\\''")}' &`).join(" ") + " wait"], { timeout: 60_000 });
      expect(run.status).toBe(0);
    }
    const events = readFileSync(log, "utf8").trim().split("\n");
    expect(events.length).toBeGreaterThan(40);
    for (let i = 0; i < events.length; i += 2) { expect(events[i].startsWith("in ")).toBe(true); expect(events[i + 1]).toBe(events[i].replace("in ", "out ")); }
  }, 120_000);

  it("withholds a record whose newest event is unreadable instead of resurrecting an older revision", () => {
    const store = open();
    const first = store.put({ text: "API key rotation is DISABLED" });
    const corrected = store.put({ id: first.id, expectedRevision: first.revision, text: "API key rotation is ENABLED" });
    const doomed = store.put({ text: "to be deleted" });
    store.delete(doomed.id, doomed.revision);
    const files = readdirSync(store.directory).filter(name => name.endsWith(".json")).sort();
    writeFileSync(join(store.directory, files[1]), "{damaged correction");
    writeFileSync(join(store.directory, files[3]), "{damaged tombstone");
    const reopened = open();
    expect(reopened.read(first.id)).toBeUndefined();
    expect(reopened.read(doomed.id)).toBeUndefined();
    expect(reopened.snapshot()).toEqual([]);
    expect(reopened.uncertainRecords().sort()).toEqual([first.id, doomed.id].sort());
    expect(() => reopened.put({ id: first.id, expectedRevision: first.revision, text: "overwrite through the stale revision" })).toThrow(/unreadable newer event/);
    expect(corrected.text).toContain("ENABLED");
    // Unrelated records keep working.
    expect(reopened.put({ text: "unrelated" }).text).toBe("unrelated");
  });

  it("refuses to write past the sequence range instead of losing the event", () => {
    const store = open();
    store.put({ text: "first" });
    writeFileSync(join(store.directory, "9999999999999999-junk.json"), "junk");
    expect(() => store.put({ text: "second" })).toThrow(/sequence is exhausted/);
  });
});

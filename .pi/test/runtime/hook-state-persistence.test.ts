import { beforeEach, describe, expect, it } from "vitest";
import {
  HOOK_CHECKPOINT_RUNS, HOOK_PERSIST_NOTABLE, HOOK_PERSIST_TAIL, HOOK_PERSIST_TEXT,
  flushHookState, hookState, isHookEnabled, hookRowsVisible, persistHookState, recordHook, registerHook,
  renderHookLines, restoreHookState, setHookVisibility, toggleHook,
} from "../../lib/runtime/hook-state.ts";
import hooksExtension from "../../../extensions/hooks/extension.ts";
import { establishedHookContext } from "../support/hook-session.ts";

const TYPE = "pi-swarm-hook-state";
type Entry = { type: "custom"; customType: string; data: any };

/** A fake Pi whose appendEntry serializes exactly as the session file does (one JSON line per entry). */
function host() {
  const handlers = new Map<string, Function[]>();
  const entries: Entry[] = [];
  const pi = {
    on: (name: string, fn: Function) => handlers.set(name, [...handlers.get(name) ?? [], fn]),
    appendEntry: (customType: string, data: unknown) => { entries.push(JSON.parse(JSON.stringify({ type: "custom", customType, data }))); },
    registerShortcut() {}, registerCommand() {}, sendMessage() {},
  };
  const emit = async (name: string, payload: any, ctx: any) => { const out = []; for (const fn of handlers.get(name) ?? []) out.push(await fn(payload, ctx)); return out; };
  const state = () => entries.filter(e => e.customType === TYPE);
  const bytes = () => state().reduce((sum, e) => sum + Buffer.byteLength(JSON.stringify(e)) + 1, 0);
  return { pi, entries, emit, state, bytes };
}

/** The restore logic as it shipped before this change (v0.10.0, c377cde), kept
 * verbatim against a local state object: the downgrade oracle. */
function legacyRestore(entries: readonly any[], registered = 0) {
  const state: any = { enabled: {}, visible: false, recent: [], counts: { registered, executed: 0, blocked: 0, failed: 0, skipped: 0 } };
  const e = [...entries].reverse().find(x => x?.type === "pi-swarm-hook-state" || x?.type === "custom" && x?.customType === "pi-swarm-hook-state")?.data;
  if (e) { state.enabled = { ...(e.enabled ?? {}) }; if (typeof e.visible === "boolean") state.visible = e.visible; if (Array.isArray(e.recent)) state.recent = e.recent.slice(-200); if (e.counts && typeof e.counts === "object") state.counts = { ...state.counts, ...e.counts, registered: Math.max(registered, Number(e.counts.registered) || 0) }; }
  return state;
}

/** A full snapshot as the old writer produced it: 200 records, whole history in every entry. */
function legacySnapshot() {
  const recent = Array.from({ length: 200 }, (_, i) => ({
    id: `1764547200000-${i}`, group: "taskmanage", event: i % 2 ? "tool_result" : "tool_call", at: "2026-11-30T00:00:00.000Z",
    enabled: true, outcome: i === 150 ? "blocked" : "executed", tool: "bash", toolCallId: `call_${i}`, ...(i === 150 ? { reason: "no focused task" } : {}),
  }));
  return { type: "custom", customType: TYPE, data: { enabled: { annoyance: false, autogenskills: true }, visible: true, recent, counts: { registered: 12, executed: 2586, blocked: 3, failed: 1, skipped: 40 } } };
}

beforeEach(() => { restoreHookState([]); });

describe("hook state persistence", () => {
  it("restores a legacy full snapshot: toggles, visibility, counters and recent rows", () => {
    const old = legacySnapshot();
    restoreHookState([{ type: "message" }, legacySnapshot(), { type: "custom", customType: "other", data: {} }]);
    expect(isHookEnabled("annoyance")).toBe(false);
    expect(isHookEnabled("autogenskills")).toBe(true);
    expect(isHookEnabled("taskmanage")).toBe(true);
    expect(hookRowsVisible()).toBe(true);
    expect(hookState().counts).toMatchObject({ executed: 2586, blocked: 3, failed: 1, skipped: 40 });
    expect(hookState().counts.registered).toBeGreaterThanOrEqual(12);
    expect(hookState().recent).toEqual(old.data.recent);
    expect(renderHookLines().filter(line => line.startsWith("  "))).toHaveLength(8);
  });

  it("round-trips the compact format and keeps every legacy key in each entry", () => {
    const h = host();
    toggleHook("annoyance", false); setHookVisibility(true);
    for (let i = 0; i < 30; i++) recordHook("taskmanage", "tool_call", { toolName: "bash", toolCallId: `c${i}` });
    persistHookState(h.pi);
    const [entry] = h.state();
    expect(Object.keys(entry.data).sort()).toEqual(["counts", "enabled", "recent", "visible"]);
    expect(entry.data.recent).toHaveLength(HOOK_PERSIST_TAIL);
    const before = { lines: renderHookLines(), counts: { ...hookState().counts } };

    restoreHookState(h.entries);
    expect(isHookEnabled("annoyance")).toBe(false);
    expect(hookRowsVisible()).toBe(true);
    expect(hookState().counts).toEqual(before.counts);
    expect(renderHookLines()).toEqual(before.lines);
  });

  it("downgrade: the pre-change restore reads new entries without losing toggles or counters", async () => {
    const h = host(), ctx = establishedHookContext();
    registerHook(h.pi, "taskmanage", "tool_call", async () => ({}));
    registerHook(h.pi, "taskmanage", "tool_result", async () => { throw new Error("boom"); });
    toggleHook("annoyance", false); toggleHook("autogenskills", true); setHookVisibility(true); persistHookState(h.pi);
    for (let i = 0; i < 20; i++) await h.emit("tool_call", { toolName: "bash", toolCallId: `c${i}` }, ctx);
    await expect(h.emit("tool_result", { toolName: "bash", toolCallId: "c20" }, ctx)).rejects.toThrow("boom");
    flushHookState(h.pi);

    // Every entry a new build writes must restore the toggles for an old build,
    // whichever one happens to be last when the old build opens the session.
    for (let end = 1; end <= h.entries.length; end++) {
      if (h.entries[end - 1].customType !== TYPE) continue;
      const restored = legacyRestore(h.entries.slice(0, end), 2);
      expect(restored.enabled).toEqual({ annoyance: false, autogenskills: true });
      expect(restored.visible).toBe(true);
      expect(Array.isArray(restored.recent)).toBe(true);
    }
    const last = legacyRestore(h.entries, 2);
    expect(last.counts).toMatchObject({ executed: 20, failed: 1, blocked: 0 });
    expect(last.counts.registered).toBeGreaterThanOrEqual(2);
    expect(last.recent.at(-1)).toMatchObject({ outcome: "failed", reason: "boom", event: "tool_result" });
  });

  it("writes nothing for ordinary hook runs until a checkpoint, and nothing twice", async () => {
    const h = host(), ctx = establishedHookContext();
    registerHook(h.pi, "taskmanage", "tool_call", async () => ({}));
    registerHook(h.pi, "annoyance", "tool_result", async () => ({}));
    toggleHook("annoyance", false); // a disabled group's "skipped" run used to write a snapshot too
    for (let i = 0; i < 50; i++) { await h.emit("tool_call", { toolName: "bash", toolCallId: `c${i}` }, ctx); await h.emit("tool_result", { toolName: "bash", toolCallId: `c${i}` }, ctx); }
    expect(h.state()).toHaveLength(0);
    expect(hookState().counts).toMatchObject({ executed: 50, skipped: 50 });
    expect(flushHookState(h.pi)).toBe(true);
    expect(flushHookState(h.pi)).toBe(false);
    expect(h.state()).toHaveLength(1);
    expect(h.state()[0].data.counts).toMatchObject({ executed: 50, skipped: 50 });
  });

  it("records a blocked and a failed run durably at once, and keeps them past the tail", async () => {
    const h = host(), ctx = establishedHookContext();
    let mode: "ok" | "block" | "throw" = "ok";
    registerHook(h.pi, "taskmanage", "tool_call", async () => { if (mode === "throw") throw new Error("x".repeat(5000)); return mode === "block" ? { block: true, reason: "no focused task" } : {}; });
    mode = "block"; const [result] = await h.emit("tool_call", { toolName: "bash", toolCallId: "b1" }, ctx);
    expect(result).toMatchObject({ block: true });
    expect(h.state()).toHaveLength(1);
    expect(h.state()[0].data.recent.at(-1)).toMatchObject({ outcome: "blocked", reason: "no focused task", toolCallId: "b1" });
    mode = "throw"; await expect(h.emit("tool_call", { toolName: "bash", toolCallId: "f1" }, ctx)).rejects.toThrow();
    expect(h.state()).toHaveLength(2);
    const failed = h.state()[1].data.recent.at(-1);
    expect(failed.outcome).toBe("failed");
    expect(failed.reason.length).toBe(HOOK_PERSIST_TEXT); // persisted copy is clipped
    expect(hookState().recent.at(-1)!.reason!.length).toBe(5000); // live copy is not
    mode = "ok"; for (let i = 0; i < 40; i++) await h.emit("tool_call", { toolName: "bash", toolCallId: `c${i}` }, ctx);
    flushHookState(h.pi);
    const recent = h.state().at(-1)!.data.recent;
    expect(recent.length).toBeLessThanOrEqual(HOOK_PERSIST_TAIL + HOOK_PERSIST_NOTABLE);
    expect(recent.filter((r: any) => r.outcome !== "executed").map((r: any) => r.toolCallId)).toEqual(["b1", "f1"]);
    expect(h.state().at(-1)!.data.counts).toMatchObject({ executed: 40, blocked: 1, failed: 1 });
  });

  it("bounds what a crash can lose: a checkpoint lands every HOOK_CHECKPOINT_RUNS runs", async () => {
    const h = host(), ctx = establishedHookContext();
    registerHook(h.pi, "taskmanage", "tool_call", async () => ({}));
    for (let i = 0; i < HOOK_CHECKPOINT_RUNS * 2 + 10; i++) await h.emit("tool_call", { toolName: "bash", toolCallId: `c${i}` }, ctx);
    expect(h.state()).toHaveLength(2);
    expect(h.state()[1].data.counts.executed).toBe(HOOK_CHECKPOINT_RUNS * 2);
  });

  it("does not carry one session's unsaved runs into the next session", async () => {
    const a = host(), b = host(), ctx = establishedHookContext();
    registerHook(a.pi, "taskmanage", "tool_call", async () => ({}));
    await a.emit("tool_call", { toolName: "bash", toolCallId: "c1" }, ctx);
    restoreHookState([]); // session_start of the replacement session
    expect(flushHookState(b.pi)).toBe(false);
    expect(b.state()).toHaveLength(0);
    expect(hookState().counts).toMatchObject({ executed: 0 });
    expect(hookState().recent).toEqual([]);
  });

  it("a stale pi that throws on appendEntry never breaks a hook run or a flush", async () => {
    const h = host(), ctx = establishedHookContext();
    (h.pi as any).appendEntry = () => { throw new Error("This extension ctx is stale"); };
    registerHook(h.pi, "taskmanage", "tool_result", async () => { throw new Error("boom"); });
    await expect(h.emit("tool_result", { toolName: "bash", toolCallId: "c1" }, ctx)).rejects.toThrow("boom");
    expect(flushHookState(h.pi)).toBe(false);
  });

  it("the hooks extension checkpoints at agent_end and session_shutdown, and restores at session_start", async () => {
    const h = host(), ctx = establishedHookContext();
    hooksExtension(h.pi);
    registerHook(h.pi, "taskmanage", "tool_call", async () => ({}));
    await h.emit("tool_call", { toolName: "bash", toolCallId: "c1" }, ctx);
    await h.emit("agent_end", {}, ctx);
    expect(h.state()).toHaveLength(1);
    await h.emit("agent_end", {}, ctx); // nothing new: no write
    expect(h.state()).toHaveLength(1);
    await h.emit("tool_call", { toolName: "bash", toolCallId: "c2" }, ctx);
    await h.emit("session_shutdown", {}, ctx);
    expect(h.state()).toHaveLength(2);
    // /reload: the next session_start restores from the branch.
    await h.emit("session_start", {}, { ...ctx, sessionManager: { ...ctx.sessionManager, getBranch: () => h.entries } });
    expect(hookState().counts.executed).toBe(2);
    expect(hookState().recent.map(r => r.toolCallId)).toEqual(["c1", "c2"]);
  });

  it("size: 100 tool calls of hook runs append under 32 KiB (legacy: ~38 KB per run, 700 runs)", async () => {
    const h = host(), ctx = establishedHookContext();
    hooksExtension(h.pi);
    const groups = ["taskmanage", "autogenskills", "disk-hooks", "annoyance", "structure-guard"] as const;
    toggleHook("autogenskills", true);
    for (const g of groups.slice(0, 4)) registerHook(h.pi, g, "tool_call", async () => ({}));
    for (const g of groups.slice(0, 3)) registerHook(h.pi, g, "tool_result", async () => ({}));
    let runs = 0;
    for (let call = 0; call < 100; call++) {
      const payload = { toolName: "bash", toolCallId: `call_${call}` };
      runs += (await h.emit("tool_call", payload, ctx)).length + (await h.emit("tool_result", payload, ctx)).length;
      if (call % 10 === 9) await h.emit("agent_end", {}, ctx); // one prompt per 10 tool calls
    }
    expect(runs).toBe(700);
    expect(hookState().counts.executed).toBe(700);
    expect(h.state().length).toBeLessThanOrEqual(10 + Math.floor(700 / HOOK_CHECKPOINT_RUNS));
    expect(h.bytes()).toBeLessThan(32 * 1024);
    for (const entry of h.state()) expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThan(2048);
  });
});

import { describe, expect, it } from "vitest";
import { HOOK_WARMUP_TURNS, hookTurnGateOpen, registerHook } from "../../lib/runtime/hook-state.ts";

/** One extension's API object, as Pi hands it out: listeners die with the object. */
function fakePi() {
  const listeners = new Map<string, ((event: any, ctx: any) => any)[]>();
  return { on(event: string, fn: (event: any, ctx: any) => any) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event)!.push(fn); }, appendEntry() {},
    async emit(event: string, payload: any, ctx: any) { for (const fn of listeners.get(event) ?? []) await fn(payload, ctx); } };
}
const ctxFor = (id: string) => ({ sessionManager: { getSessionId: () => id } });
let stamp = 1_800_000_000_000;
/** Pi emits one turn_start per turn; every extension's listener receives it. */
async function turns(pis: ReturnType<typeof fakePi>[], ctx: any, n: number) { for (let i = 0; i < n; i++) { const event = { type: "turn_start", turnIndex: i, timestamp: stamp++ }; for (const pi of pis) await pi.emit("turn_start", { ...event }, ctx); } }

describe("hook warm-up turn counter", () => {
  it("keeps counting after Pi replaces the extension API objects (new session, reload, switch)", async () => {
    const id = `turns-${Math.random()}`;
    const first = [fakePi(), fakePi()], ran: string[] = [];
    for (const pi of first) registerHook(pi, "taskmanage", "tool_call", async () => { ran.push("first"); });
    await turns(first, ctxFor(`${id}-a`), HOOK_WARMUP_TURNS + 1);
    expect(hookTurnGateOpen(ctxFor(`${id}-a`))).toBe(true);
    // Session replacement: the old objects are gone, fresh ones register the same hooks.
    for (const pi of first) await pi.emit("session_shutdown", {}, ctxFor(`${id}-a`));
    const second = [fakePi(), fakePi(), fakePi()];
    for (const pi of second) registerHook(pi, "taskmanage", "tool_call", async () => { ran.push("second"); });
    expect(hookTurnGateOpen(ctxFor(`${id}-b`))).toBe(false);
    await turns(second, ctxFor(`${id}-b`), HOOK_WARMUP_TURNS);
    expect(hookTurnGateOpen(ctxFor(`${id}-b`))).toBe(false);          // one turn is one count, not one per extension
    await turns(second, ctxFor(`${id}-b`), 1);
    expect(hookTurnGateOpen(ctxFor(`${id}-b`))).toBe(true);
    await second[0].emit("tool_call", { toolName: "Bash", toolCallId: "c1" }, ctxFor(`${id}-b`));
    expect(ran).toContain("second");
  });

  it("does not let a repeated registration on the same object count a turn twice", async () => {
    const id = `turns-${Math.random()}`, pi = fakePi();
    registerHook(pi, "taskmanage", "tool_call", async () => {}); registerHook(pi, "disk-hooks", "tool_result", async () => {});
    await turns([pi], ctxFor(id), HOOK_WARMUP_TURNS);
    expect(hookTurnGateOpen(ctxFor(id))).toBe(false);
    await turns([pi], ctxFor(id), 1);
    expect(hookTurnGateOpen(ctxFor(id))).toBe(true);
  });
});

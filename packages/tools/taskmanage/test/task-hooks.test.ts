import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskHooksCoordinator } from "../src/task-hooks.js";
import { TaskManager, type JournalEntry } from "../src/task-manage.js";

const pi = (entries: JournalEntry[] = []) => ({
  entries,
  handlers: new Map<string, any[]>(),
  on(name: string, fn: any) { this.handlers.set(name, [...(this.handlers.get(name) ?? []), fn]); },
  appendEntry(type: string, data: any) { this.entries.push({ type, data } as any); },
});
const event = (type: string, more: any = {}) => ({ type, ...more });

// The gate bypasses itself when PI_SWARM_SUBAGENT=1 (inherited from a subagent parent shell).
// Isolate that ambient state so these tests exercise the parent-session gate deterministically.
let savedSubagentEnv: string | undefined;
beforeEach(() => { savedSubagentEnv = process.env.PI_SWARM_SUBAGENT; delete process.env.PI_SWARM_SUBAGENT; });
afterEach(() => { if (savedSubagentEnv === undefined) delete process.env.PI_SWARM_SUBAGENT; else process.env.PI_SWARM_SUBAGENT = savedSubagentEnv; });

describe("TaskManage hooks coordinator", () => {
  it("queues advisory guidance until before_agent_start can inject a model message", () => {
    const h = new TaskHooksCoordinator(new TaskManager(), pi(), { enforcementMode: "advise" });
    expect(h.on(event("tool_call", { toolName: "write", input: {} }))).toMatchObject({ message: expect.stringContaining("No active task") });
    const result = h.on(event("before_agent_start", { prompt: "continue" }));
    expect(result).toMatchObject({ message: expect.stringContaining("No active task") });
    expect(h.on(event("before_agent_start", { prompt: "continue" }))).toBeUndefined();
  });

  it("guides legacy task creation and activation events", () => {
    const manager = new TaskManager();
    const h = new TaskHooksCoordinator(manager, pi());
    expect(h.on(event("tool_result", { toolName: "TaskCreate", input: { subject: "work" }, result: {} }))?.message).toContain("Update it");
    expect(h.on(event("tool_result", { toolName: "TaskUpdate", input: { taskId: "1", status: "in_progress" }, result: {} }))?.message).toContain("ACTIVE");
  });

  it("reminds about active or pending tasks on a throttled user-message cadence", () => {
    const m = new TaskManager();
    const h = new TaskHooksCoordinator(m, pi());
    m.execute({ operations: [{ key: "a", op: "create", subject: "Work", questions: [{ id: "accept", text: "Is this verified?" }], status: "in_progress" }] });
    expect(h.on(event("input", { text: "first" }))).toBeUndefined();
    expect(h.on(event("before_agent_start", { prompt: "first" }))).toMatchObject({ message: expect.stringContaining("active task") });
    for (let i = 0; i < 4; i++) {
      h.on(event("input", { text: `message ${i}` }));
      expect(h.on(event("before_agent_start", { prompt: `message ${i}` }))).toBeUndefined();
    }
    h.on(event("input", { text: "sixth" }));
    expect(h.on(event("before_agent_start", { prompt: "sixth" }))).toMatchObject({ message: expect.stringContaining("active task") });
  });

  it("orders the gate, allows exemptions, and bypasses subagents", () => {
    const p = pi(), m = new TaskManager(), h = new TaskHooksCoordinator(m, p, { enforcementMode: "block" });
    expect(h.on(event("tool_call", { toolName: "write", input: {} }), {})).toMatchObject({ block: true });
    expect(h.on(event("tool_call", { toolName: "read", input: {} }), {})).toBeUndefined();
    expect(h.on(event("tool_call", { toolName: "write", input: {} }), { isSubagent: true })).toBeUndefined();
    m.execute({ operations: [{ key: "a", op: "create", subject: "work", questions: [{ id: "accept", text: "Is this verified?" }], status: "in_progress" }] });
    expect(h.on(event("tool_call", { toolName: "write", input: {} }), {})).toBeUndefined();
  });
  it("only bypasses genuinely simple read-only bash commands", () => {
    const h = new TaskHooksCoordinator(new TaskManager(), pi(), { enforcementMode: "block" });
    for (const command of [
      "pwd", "ls -la", "find src -type f", "grep -n TODO file", "rg --hidden pattern .",
      "git status --short", "git log --oneline", "git diff --stat", "git show HEAD:file",
      "cat file", "head -n 5 file", "tail -f log",
      "wc -l file", "which node", "type npm", "echo hello", "printf %s hello",
    ]) expect(h.on(event("tool_call", { toolName: "bash", input: { command } }))).toBeUndefined();
    for (const command of [
      "echo x > file", "pwd && rm -rf .", "pwd; rm file", "echo $(rm file)", "pwd | tee file", "echo `rm file`", "(pwd)",
      "sed -i s/a/b/ file", "sed --in-place file", "awk -i inplace '{print}' file",
      "find . -delete", "find . -exec rm {} \\;", "find . -execdir touch {} \\;",
      "find . -ok rm {} \\;", "find . -fprint output", "git branch -d old", "git branch -D old",
      "git branch -m old new", "git diff --output=out", "git diff --no-index a b",
      "find . '-exec' rm {} \\;", "find . '-d' .", "find . '-i' .",
      "grep '$(touch pwned)' file", "git log --format='$(touch pwned)'",
      "sed -n 1,5p file", "awk '{print $1}' file",
    ]) {
      expect(h.on(event("tool_call", { toolName: "bash", input: { command } }))).toMatchObject({ block: true });
    }
  });
  it("guides task lifecycle and records redacted outcomes", () => {
    const p = pi(), m = new TaskManager(), h = new TaskHooksCoordinator(m, p);
    const createInput = { operations: [{ key: "a", op: "create", subject: "work", questions: [{ id: "accept", text: "Is this verified?" }] }] };
    const createResult = m.execute(createInput);
    expect(h.on(event("tool_result", { toolName: "TaskManage", input: createInput, result: createResult }))).toBeDefined();
    m.execute({ operations: [{ key: "focus", op: "update", taskId: "1", status: "in_progress" }] });
    h.on(event("tool_result", { toolCallId: "audit-call", toolName: "bash", input: { command: "curl -H 'token=abc' https://x" }, result: {} }));
    expect(h.auditSnapshot()[0].summary).toContain("[REDACTED]");
    const audited = m.execute({ operations: [{ key: "audit", op: "get", taskId: "1", include_audit: true }] });
    expect((audited.results[0].data as any).task.audit_events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "tool", tool: "bash", tool_call_id: "audit-call", outcome: "success" }),
    ]));
    expect(h.auditSnapshot()[0].outcome).toBe("success");
    h.on(event("tool_result", { toolName: "bash", input: {}, error: "nope" }));
    expect((h.on(event("tool_result", { toolName: "bash", input: {}, result: {} }))?.message)).toContain("resolved");
    // A tool result no longer appends a hook entry; counters wait for a checkpoint.
    expect(p.entries).toHaveLength(0);
    const restored = new TaskHooksCoordinator(m, p);
    restored.on(event("session_start"), { sessionManager: { getEntries: () => p.entries } });
    expect(restored.on(event("tool_result", { toolName: "bash", input: {}, result: {} }))).toBeUndefined();
  });
  it("uses a cadence and budget for empty-task nudges, then rehydrates it", () => {
    const entries: JournalEntry[] = [], p = pi(entries), m = new TaskManager(), h = new TaskHooksCoordinator(m, p, { nudgeInterval: 2, nudgeToolThreshold: 1 });
    h.on(event("turn_start")); h.on(event("tool_result", { toolName: "bash", input: {}, result: {} })); h.on(event("turn_end"));
    h.on(event("turn_start")); expect(h.on(event("turn_end"))?.message).toContain("no tasks");
    h.on(event("turn_start")); expect(h.on(event("turn_end"))).toBeUndefined();
    const restored = new TaskHooksCoordinator(m, p, { nudgeInterval: 2, nudgeToolThreshold: 1 });
    restored.on(event("session_start"), { sessionManager: { getEntries: () => entries } });
    // The audit ring is in-process inspection data; only cadence and budget are restored.
    expect(restored.auditSnapshot()).toEqual([]);
    restored.on(event("turn_start"));
    expect(restored.on(event("turn_end"))).toBeUndefined();
  });

  it("rehydrates hook state from the active branch instead of a sibling", () => {
    const p = pi();
    const h = new TaskHooksCoordinator(new TaskManager(), p);
    const sibling = [{ type: "pi-swarm-task-hooks", data: { turns: 99, nudgeBudget: 0 } }];
    const branch = [{ type: "pi-swarm-task-hooks", data: { turns: 3, nudgeBudget: 1 } }];
    h.on(event("session_start"), { sessionManager: {
      getEntries: () => sibling,
      getBranch: () => branch,
    } });
    // Restored state is already in the journal: a shutdown with no progress writes nothing.
    h.on(event("session_shutdown"));
    expect(p.entries).toHaveLength(0);
    h.on(event("turn_start"));
    h.on(event("session_shutdown"));
    expect((p.entries.at(-1) as any).data).toMatchObject({ turns: 4, nudgeBudget: 1 });
  });

  it("deduplicates Pi terminal events and rejects failed or partial batches", () => {
    const p = pi(), m = new TaskManager(), h = new TaskHooksCoordinator(m, p);
    const input = { operations: [{ key: "a", op: "create", subject: "work", questions: [{ id: "accept", text: "Is this verified?" }], status: "in_progress" }] };
    const result = m.execute(input);
    const end = event("tool_execution_end", { toolCallId: "call-1", toolName: "TaskManage", input, result, isError: false });
    expect(h.on(event("tool_result", { ...end, content: [{ type: "text", text: JSON.stringify(result) }] }))).toBeDefined();
    expect(h.on(end)).toBeUndefined();
    expect(h.auditSnapshot()).toHaveLength(0);
    expect(h.on(event("tool_result", { toolCallId: "call-2", toolName: "TaskManage", input, content: [{ type: "text", text: JSON.stringify({ status: "partial", results: [{ key: "a", status: "succeeded" }] }) }] }))).toBeUndefined();
  });

  it("deduplicates ID-less result/end pairs without merging distinct calls", () => {
    const p = pi(), h = new TaskHooksCoordinator(new TaskManager(), p);
    h.on(event("tool_result", { toolName: "bash", input: { command: "pwd" }, result: {} }));
    h.on(event("tool_execution_end", { toolName: "bash", input: { command: "pwd" }, result: {} }));
    h.on(event("tool_result", { toolName: "bash", input: { command: "pwd" }, result: {} }));
    h.on(event("tool_execution_end", { toolName: "bash", input: { command: "pwd" }, result: {} }));
    expect(h.auditSnapshot()).toHaveLength(2);
  });

  it("redacts secrets embedded in headers, paths, URLs, subjects, and commands", () => {
    const p = pi(), m = new TaskManager(), h = new TaskHooksCoordinator(m, p);
    m.execute({ operations: [{ key: "f", op: "create", subject: "work", questions: [{ id: "accept", text: "Is this verified?" }], status: "in_progress" }] });
    h.on(event("tool_result", { toolCallId: "x", toolName: "bash", input: {
      command: "curl --private_key=abc https://host/x?access_token=def", path: "/tmp/private_key=ghi",
      subject: "token=jkl", headers: { Authorization: "Bearer mno" }
    }, result: {} }));
    expect(h.auditSnapshot()[0].summary).not.toMatch(/abc|def|ghi|jkl|mno/);
  });

  it("redacts camel-case and embedded access key/token command forms", () => {
    const p = pi(), m = new TaskManager(), h = new TaskHooksCoordinator(m, p);
    m.execute({ operations: [{ key: "f", op: "create", subject: "work", questions: [{ id: "accept", text: "Is this verified?" }], status: "in_progress" }] });
    h.on(event("tool_result", { toolName: "bash", input: {
      command: `node -e "const accessToken='camel-secret'; const access_key=\"snake-secret\"; run --access-key kebab-secret --accessToken flag-secret"`,
    }, result: {} }));
    expect(h.auditSnapshot()[0].summary).not.toMatch(/camel-secret|snake-secret|kebab-secret|flag-secret/);
  });

  it("audits failed and partial TaskManage batches as failures from Pi-shaped results", () => {
    const p = pi(), m = new TaskManager(), h = new TaskHooksCoordinator(m, p);
    const input = { operations: [{ key: "a", op: "list" as const }] };
    for (const [toolCallId, status] of [["failed-1", "failed"], ["partial-1", "partial"]] as const) {
      h.on(event("tool_result", { toolCallId, toolName: "TaskManage", input,
        content: [{ type: "text", text: JSON.stringify({ status, results: [{ key: "a", status: status === "partial" ? "succeeded" : "failed" }] }) }] }));
    }
    expect(h.auditSnapshot().map(a => a.outcome)).toEqual(["failure", "failure"]);
  });

  it("exempts classifier aliases and resets maintenance when focus changes", () => {
    const p = pi(), m = new TaskManager(), h = new TaskHooksCoordinator(m, p, { enforcementMode: "block", maintenanceToolThreshold: 1 });
    expect(h.on(event("tool_call", { toolName: "readFile", input: {} }))).toBeUndefined();
    expect(h.on(event("tool_call", { toolName: "web_search", input: {} }))).toBeUndefined();
    for (const toolName of ["lsp", "lspSymbols", "recall", "skill", "skillManage", "skillReview", "patchSkill"])
      expect(h.on(event("tool_call", { toolName, input: {} }))).toBeUndefined();
    for (const toolName of ["lspwrite", "lspapply", "untrustedrecall"])
      expect(h.on(event("tool_call", { toolName, input: {} }))).toMatchObject({ block: true });
    m.execute({ operations: [{ key: "a", op: "create", subject: "a", questions: [{ id: "accept", text: "Is this verified?" }], status: "in_progress" }, { key: "b", op: "create", subject: "b", questions: [{ id: "accept", text: "Is this verified?" }] }] });
    h.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    expect(h.on(event("turn_end"))).toBeUndefined(); // focus change establishes the baseline
    h.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    expect(h.on(event("turn_end"))?.message).toContain("a");
    m.execute({ operations: [{ key: "f", op: "update", taskId: "2", status: "in_progress" }] });
    expect(h.on(event("turn_end"))).toBeUndefined();
  });

  it("keeps a separate maintenance baseline when switching away and back", () => {
    const p = pi(), m = new TaskManager(), h = new TaskHooksCoordinator(m, p, { maintenanceToolThreshold: 2 });
    m.execute({ operations: [{ key: "a", op: "create", subject: "a", questions: [{ id: "accept", text: "Is this verified?" }], status: "in_progress" }, { key: "b", op: "create", subject: "b", questions: [{ id: "accept", text: "Is this verified?" }] }] });
    h.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    h.on(event("turn_end")); // establish task a's baseline at one tool
    h.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    expect(h.on(event("turn_end"))).toBeUndefined(); // threshold is two tools after baseline
    h.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    expect(h.on(event("turn_end"))?.message).toContain("a");
    m.execute({ operations: [{ key: "b", op: "update", taskId: "2", status: "in_progress" }] });
    expect(h.on(event("turn_end"))).toBeUndefined();
    m.execute({ operations: [{ key: "a", op: "update", taskId: "1", status: "in_progress" }] });
    expect(h.on(event("turn_end"))).toBeUndefined(); // a resumes its own baseline
    h.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    expect(h.on(event("turn_end"))).toBeUndefined();
    h.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    expect(h.on(event("turn_end"))?.message).toContain("a");
  });

  it("advances skill review bookkeeping only on success and nudges once overdue", () => {
    const p = pi(), m = new TaskManager(), h = new TaskHooksCoordinator(m, p);
    h.on(event("tool_result", { toolName: "skill", input: { name: "failed" }, error: "nope" }));
    for (let i = 0; i < 10; i++) h.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    expect(h.on(event("turn_end"))).toBeUndefined(); // no successful skill usage yet
    h.on(event("tool_result", { toolName: "skill", input: { name: "useful" }, result: {} }));
    for (let i = 0; i < 9; i++) h.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    expect(h.on(event("turn_end"))).toBeUndefined();
    h.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    expect(h.on(event("turn_end"))?.message).toContain("Review reusable learning");
    expect(h.on(event("turn_end"))).toBeUndefined(); // bounded until another interval elapses
  });

  it("counts successful review and patch tools as completed skill reviews", () => {
    const h = new TaskHooksCoordinator(new TaskManager(), pi());
    h.on(event("tool_result", { toolName: "skill", input: {}, result: {} }));
    for (let i = 0; i < 9; i++) h.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    h.on(event("tool_result", { toolName: "skillReview", input: {}, result: {} }));
    h.on(event("tool_result", { toolName: "patchSkill", input: {}, result: {} }));
    for (let i = 0; i < 9; i++) h.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    expect(h.on(event("turn_end"))).toBeUndefined();
  });

  it("shares the empty-task nudge budget across coordinators in one session", () => {
    const p = pi(), m = new TaskManager(), h1 = new TaskHooksCoordinator(m, p, { nudgeInterval: 1, nudgeToolThreshold: 1 });
    const h2 = new TaskHooksCoordinator(m, p, { nudgeInterval: 1, nudgeToolThreshold: 1 });
    h1.on(event("turn_start")); h1.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    expect(h1.on(event("turn_end"))).toBeUndefined(); // first turn is never nudged
    h1.on(event("turn_start")); expect(h1.on(event("turn_end"))?.message).toContain("no tasks");
    h2.on(event("turn_start")); h2.on(event("turn_start")); h2.on(event("tool_result", { toolName: "bash", input: {}, result: {} }));
    expect(h2.on(event("turn_end"))).toBeUndefined();
  });
});

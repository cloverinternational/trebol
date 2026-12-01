/**
 * One scripted session through the real TaskManage registration and the real
 * task-hooks coordinator, with a fake `appendEntry` that stores entries the way
 * Pi does (`{type: "custom", customType, data}`) and counts their JSONL bytes.
 *
 * Used by `session-bytes.test.ts` (size assertion) and by
 * `tools/perf/taskmanage-session-bytes.ts` (before/after measurement).
 */
import { registerTaskHooks, registerTaskManage } from "../../src/index.js";

export interface ScriptedEntry { type: "custom"; customType: string; data: unknown; id: string; parentId: string | null; timestamp: string }
export interface ScriptedRun {
  entries: ScriptedEntry[];
  /** JSONL bytes appended, per custom type. */
  bytes: Record<string, number>;
  counts: Record<string, number>;
  toolResults: number;
  manager: ReturnType<typeof registerTaskManage>;
}

export function fakeSessionPi(seed: readonly ScriptedEntry[] = []) {
  const entries: ScriptedEntry[] = [...seed];
  const appended: ScriptedEntry[] = [];
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools: any[] = [];
  const pi = {
    registerTool(tool: unknown) { tools.push(tool); },
    on(event: string, handler: (event: any, ctx: any) => any) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    appendEntry(customType: string, data?: unknown) {
      // structuredClone mirrors the JSON round trip of a real session file.
      const entry: ScriptedEntry = { type: "custom", customType, data: JSON.parse(JSON.stringify(data ?? null)), id: `e${entries.length}`.padStart(8, "0"), parentId: entries.at(-1)?.id ?? null, timestamp: new Date().toISOString() };
      entries.push(entry); appended.push(entry);
    },
  };
  const sessionManager = { getEntries: () => entries, getBranch: () => entries, getSessionId: () => "scripted-session" };
  const ctx = { sessionManager };
  const emit = async (event: string, payload: Record<string, unknown> = {}) => {
    let last: unknown;
    for (const handler of handlers.get(event) ?? []) last = (await handler(payload, ctx)) ?? last;
    return last;
  };
  return { pi, entries, appended, handlers, tools, ctx, emit };
}

export function entryBytes(entries: readonly ScriptedEntry[]): { bytes: Record<string, number>; counts: Record<string, number> } {
  const bytes: Record<string, number> = {}, counts: Record<string, number> = {};
  for (const entry of entries) {
    bytes[entry.customType] = (bytes[entry.customType] ?? 0) + Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
    counts[entry.customType] = (counts[entry.customType] ?? 0) + 1;
  }
  return { bytes, counts };
}

const questions = [
  { id: "works", text: "Does the change behave as specified on the scripted run, with evidence from a real command?" },
  { id: "compat", text: "Do sessions written by the previous build still restore the same task list?" },
  { id: "tests", text: "Which focused tests cover the change and did they pass?" },
];

/**
 * `toolCalls` audited tool results under one focused task, four per turn, with
 * a TaskManage note every 25 calls. Production wiring: enforcement belongs to
 * the builtin pipeline, so the coordinator is registered silent with mode off.
 */
export async function runScriptedSession(toolCalls = 100, options: { evidenceFile?: string; workspaceRoot?: string } = {}): Promise<ScriptedRun> {
  const host = fakeSessionPi();
  const manager = registerTaskManage(host.pi, undefined, { workspaceRoot: options.workspaceRoot ?? process.cwd() });
  registerTaskHooks(host.pi, manager, { enforcementMode: "off", silent: true });
  const tool = host.tools.find(candidate => candidate.name === "TaskManage");
  let callId = 0, toolResults = 0;
  const taskManage = async (params: unknown) => {
    const id = `call_${++callId}`;
    await host.emit("tool_call", { toolCallId: id, toolName: "TaskManage", input: params });
    const result = await tool.execute(id, params, undefined, undefined, { cwd: options.workspaceRoot ?? process.cwd() });
    const terminal = { toolCallId: id, toolName: "TaskManage", input: params, content: result.content, details: result.details, isError: result.isError };
    await host.emit("tool_result", terminal);
    await host.emit("tool_execution_end", terminal);
    return result;
  };
  await host.emit("session_start");
  await host.emit("input", { text: "Stop the task layer from growing the session file." });
  await host.emit("before_agent_start", { prompt: "Stop the task layer from growing the session file.", systemPrompt: "base" });
  await host.emit("turn_start");
  await taskManage({ operations: [
    { key: "root", op: "create", subject: "Cut TaskManage session growth", description: "Find every writer of task bookkeeping entries, measure them on a scripted run, and replace per-result snapshots with something bounded.", questions, status: "in_progress", active: true },
    { key: "measure", op: "create", subject: "Measure bytes before and after", description: "Same scripted sequence through the real code paths with a fake appendEntry.", questions, parentTaskId: { ref: "root" } },
    { key: "docs", op: "create", subject: "Update the agent contract", description: "Persistence notes and the capability locator must describe the new entries.", questions, parentTaskId: { ref: "root" } },
  ] });
  await host.emit("turn_end");
  const commands = ["npx vitest run packages/tools/taskmanage/test", "git status --short", "rg -n \"pi-swarm-task-state\" --glob '*.ts' .", "node tools/repo/rewrite-imports.mjs --check"];
  for (let index = 0; index < toolCalls; index++) {
    if (index % 4 === 0) await host.emit("turn_start");
    const id = `call_${++callId}`;
    const file = index % 3 === 0;
    const toolName = file ? "Read" : index % 3 === 1 ? "bash" : "apply_patch";
    const input = file ? { file_path: `packages/tools/taskmanage/src/task-${index % 7}.ts` } : toolName === "bash" ? { command: commands[index % commands.length] } : { path: `packages/tools/taskmanage/src/task-${index % 7}.ts` };
    await host.emit("tool_call", { toolCallId: id, toolName, input });
    const terminal = { toolCallId: id, toolName, input, content: [{ type: "text", text: "ok" }], isError: index % 17 === 16 };
    await host.emit("tool_result", terminal);
    await host.emit("tool_execution_end", terminal);
    toolResults++;
    if (index % 25 === 24) await taskManage({ operations: [{ key: `note-${index}`, op: "update", taskId: "1", addNote: `Checkpoint after ${index + 1} tool calls: tests still green, no behaviour change observed.`, noteType: "milestone" }] });
    if (index % 4 === 3) await host.emit("turn_end");
  }
  if (toolCalls % 4 !== 0) await host.emit("turn_end");
  await host.emit("agent_end");
  await host.emit("session_shutdown");
  return { entries: host.entries, ...entryBytes(host.appended), toolResults, manager };
}

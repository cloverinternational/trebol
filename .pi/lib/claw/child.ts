/** Worker-side (child pi) helpers. The worker only appends events to its own run file; the daemon applies them. */
import { randomBytes } from "node:crypto";
import type { ClawStore, ClawEvent, Finish } from "./store.ts";
import type { GoalEvent } from "./goal.ts";
import { readProcessIdentity } from "./process.ts";

/** Tools a worker may never call: it is a depth-1 worker and must not create workers, schedules or triggers. */
export const WORKER_BLOCKED_TOOLS: readonly string[] = [
	// Subagent runs inside the worker's own session, so a worker may fan out in-process. Agent is blocked because
	// while Claw is on it routes to claw_spawn (a second worker); the others are background spawners.
	"Agent", "AgentControl", "Delegate", "DelegateOutput", "BackgroundTask", "TaskOutput",
	"claw_spawn", "claw_send", "claw_cancel", "claw_trigger", "claw_list", "claw_read",
	// A worker must not relaunch, close or un-keep runs: those are the orchestrator's decisions about other runs' tabs.
	"claw_resume", "claw_close", "claw_set_keep",
];

export type WorkerIdentity = { runId: string; clawDir: string };
export function workerIdentity(env: Record<string, string | undefined> = process.env): WorkerIdentity | undefined {
	const runId = env.PI_CLAW_RUN;
	const clawDir = env.PI_CLAW_DIR;
	return runId && clawDir && /^run-[\w-]+$/.test(runId) ? { runId, clawDir } : undefined;
}

const eid = () => `evt-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;

export function recordStarted(store: ClawStore, runId: string, pid: number, sessionFile?: string): void {
	// The worker records its own identity while it is certainly alive: the daemon may apply this event much later (it
	// was down, or the host rebooted), and by then the number can belong to another process. See .pi/lib/claw/process.ts.
	const identity = readProcessIdentity(pid);
	store.appendEvent({
		eid: eid(), type: "started", at: new Date().toISOString(), runId, pid, sessionFile,
		...(identity?.start ? { pidStart: identity.start } : {}),
		...(identity?.commandHash ? { pidCommandHash: identity.commandHash } : {}),
	});
}

/** Text and stop reason of the last assistant message in an agent_end event. */
export function lastAssistant(messages: unknown): { text: string; stopReason?: string } {
	const list = Array.isArray(messages) ? messages : [];
	for (let i = list.length - 1; i >= 0; i--) {
		const m = list[i] as { role?: string; content?: unknown; stopReason?: string };
		if (m?.role !== "assistant") continue;
		const text = typeof m.content === "string" ? m.content
			: Array.isArray(m.content) ? m.content.filter((p: { type?: string }) => p?.type === "text").map((p: { text?: string }) => p.text ?? "").join("\n")
			: "";
		return { text: text.slice(0, 4000), stopReason: m.stopReason };
	}
	return { text: "" };
}

export function recordSettled(store: ClawStore, runId: string, messages: unknown): void {
	const last = lastAssistant(messages);
	store.appendEvent({ eid: eid(), type: "settled", at: new Date().toISOString(), runId, text: last.text, stopReason: last.stopReason });
}

/** A worker's own question modal: what the daemon is told, derived only from the pi-ask lifecycle events the worker's
 *  own process emitted. It carries no answer content, so a summary can never be turned into a fabricated question. */
export type AskSnapshot = { flowId: string; title?: string; questionIds: string[]; state: "opened" | "answered" | "cancelled" };

const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);
const questionIds = (questions: unknown): string[] =>
	Array.isArray(questions)
		? questions.map((q) => str((q as { id?: unknown })?.id)).filter((id): id is string => id !== undefined).slice(0, 20)
		: [];

/** Validates a pi-ask `started` event. Anything without a flow id is ignored, so a malformed event can never open a run. */
export function askFromStarted(event: unknown): AskSnapshot | undefined {
	const e = event as { flowId?: unknown; title?: unknown; questions?: unknown } | undefined;
	const flowId = str(e?.flowId);
	if (!flowId) return undefined;
	return { flowId, title: str(e?.title), questionIds: questionIds(e?.questions), state: "opened" };
}

/** Validates a pi-ask `completed` event. Cancellation is only what the ask flow itself reported, never inferred. */
export function askFromCompleted(event: unknown): AskSnapshot | undefined {
	const e = event as { flowId?: unknown; result?: { cancelled?: unknown; questions?: unknown } } | undefined;
	const flowId = str(e?.flowId);
	if (!flowId) return undefined;
	return { flowId, questionIds: questionIds(e?.result?.questions), state: e?.result?.cancelled === true ? "cancelled" : "answered" };
}

/** The worker only appends; the daemon decides what an open or resolved modal means for the run. */
export function recordAsk(store: ClawStore, runId: string, ask: AskSnapshot): void {
	store.appendEvent({ eid: eid(), type: "ask", at: new Date().toISOString(), runId, ask });
}

/** A new agent turn in the same worker tab after this process already reported a finish: the same run continues. */
export function recordResumed(store: ClawStore, runId: string): void {
	store.appendEvent({ eid: eid(), type: "resumed", at: new Date().toISOString(), runId });
}

/** Validates the explicit completion report. Completion needs evidence; "completed" without it is refused here. */
export function validateFinish(input: { outcome?: unknown; summary?: unknown; evidence?: unknown }): Omit<Finish, "at"> {
	const outcome = input.outcome;
	if (outcome !== "completed" && outcome !== "failed" && outcome !== "needs_user") throw new Error('outcome must be "completed", "failed" or "needs_user"');
	const summary = typeof input.summary === "string" ? input.summary.trim() : "";
	if (!summary) throw new Error("summary is required");
	const evidence = Array.isArray(input.evidence) ? input.evidence.map((e) => String(e).trim()).filter(Boolean).slice(0, 50) : [];
	if (outcome === "completed" && evidence.length === 0) throw new Error("completed requires evidence: list the commands run, files changed or outputs checked");
	return { outcome, summary: summary.slice(0, 4000), evidence: evidence.map((e) => e.slice(0, 1000)) };
}

/** The tool-call ids of the last assistant message in a session branch: exactly the batch Pi would run for one message.
 *  Pi persists that message on `message_end`, before any `tool_call` preflight, so a handler reading the branch sees the
 *  whole batch — siblings before and after the call in source order. `[]` means the call could not be attributed to a
 *  model turn (see finishBatchRefusal). */
export function batchToolCallIds(branch: unknown): string[] {
	const entries = Array.isArray(branch) ? branch : [];
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as { type?: string; message?: { role?: string; content?: unknown } } | undefined;
		const message = entry?.type === "message" ? entry.message : undefined;
		if (message?.role !== "assistant") continue;
		const content = Array.isArray(message.content) ? message.content : [];
		return content.flatMap((part) => {
			const block = part as { type?: string; id?: unknown };
			return block?.type === "toolCall" && typeof block.id === "string" ? [block.id] : [];
		});
	}
	return [];
}

/** Why the worker's ENDING call must not run, or undefined when it is provably alone in its turn.
 *
 *  Pi executes sibling tool calls from one assistant message CONCURRENTLY in its default parallel mode, so a report
 *  issued in a batch races the work it describes: the finish writes the run's outcome while another tool is still
 *  running, and the supervisor may close this tab in the middle of it. Batching is therefore refused rather than
 *  serialized — a serialized batch would still let the report describe work whose result the worker never read. The
 *  refusal records nothing, and the reason tells the model to re-issue the finish by itself in the next turn.
 *
 *  Fails closed: a call whose batch cannot be established (`[]` — an unattributable, not an empty, transcript) is
 *  refused too, because "never batched" cannot be proven otherwise. */
export function finishBatchRefusal(event: { toolCallId?: string; parentToolCallId?: string }, batch: readonly string[]): string | undefined {
	if (event.parentToolCallId) {
		return "claw_finish was not run: it must be called by you directly, never from inside another tool (codemode or executeTool). Call claw_finish by itself, as the only tool call in its turn.";
	}
	if (batch.length === 0) {
		return "claw_finish was not run: could not confirm that it is the only tool call in its turn, and the ending call is never batched. Nothing was recorded. Call claw_finish by itself, as the only tool call in its turn.";
	}
	const siblings = batch.filter((id) => id && id !== event.toolCallId);
	if (siblings.length === 0) return undefined;
	const others = siblings.length === 1 ? "another tool call" : `${siblings.length} other tool calls`;
	return `claw_finish was not run: it shared its assistant message with ${others}, and the ending call is never batched — a report from a batch races the work it describes. Nothing was recorded. If those calls were still needed, read their results, then call claw_finish ALONE as the only tool call in your next turn.`;
}

export function recordFinish(store: ClawStore, runId: string, finish: Omit<Finish, "at">): void {
	const event: ClawEvent = { eid: eid(), type: "finish", at: new Date().toISOString(), runId, outcome: finish.outcome, summary: finish.summary, evidence: finish.evidence };
	store.appendEvent(event);
}

/** The worker's own completion-loop report (established, verdict, end). Observability only: the daemon decides what an
 *  ended goal means for the run, and the worker never writes run state. */
export function recordGoal(store: ClawStore, runId: string, goal: GoalEvent): void {
	store.appendEvent({ eid: eid(), type: "goal", at: new Date().toISOString(), runId, goal });
}

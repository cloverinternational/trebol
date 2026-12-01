/**
 * Model-assisted history search. An isolated Pi child gets three tools (search,
 * read, submit), queries the history index itself so it can rephrase, and must
 * finish by submitting entry ids. The parent passes only the scope, and accepts
 * a submitted id only after re-checking that the entry exists inside that scope.
 * The child has no filesystem, shell or network tool. This path is not
 * deterministic and costs one model run per call.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const HISTORY_AGENT_LIMITS = { maxReturn: 5, timeoutMs: 45000 } as const;
export interface HistoryAgentSelection { session: string; entry: string; why: string }
export type HistoryAgentResult = { status: "ok" | "no-result"; selected: HistoryAgentSelection[]; note: string; calls?: number } | { status: "unavailable" | "cancelled" | "invalid-selection"; selected: []; reason: string };

/** Package-owned worker; never resolved from the workspace, because the child loads it as code. */
export const HISTORY_SEARCH_WORKER = fileURLToPath(new URL("./history-search-worker.ts", import.meta.url));

/**
 * Search/read/submit subagent: the child queries the index itself and can rephrase.
 * `scope` bounds what it may see; the parent re-checks every submitted id against `exists`.
 */
export async function searchHistoryWithAgent(input: { pi: any; cwd: string; model: any; query: string; signal?: AbortSignal;
  scope: { root: string; workspace?: string; excludeSessions?: string[]; excludeTools?: string[]; before?: string };
  exists: (session: string, entry: string) => boolean | Promise<boolean> }): Promise<HistoryAgentResult & { stdout?: string; ms?: number }> {
  if (input.signal?.aborted) return { status: "cancelled", selected: [], reason: "History search cancelled" };
  if (typeof input.pi?.exec !== "function") return { status: "unavailable", selected: [], reason: "Pi exec is unavailable" };
  const model = typeof input.model === "string" ? input.model : input.model?.provider && input.model?.id ? `${input.model.provider}/${input.model.id}` : undefined;
  if (!model) return { status: "unavailable", selected: [], reason: "No history search model" };
  if (!existsSync(HISTORY_SEARCH_WORKER)) return { status: "unavailable", selected: [], reason: "History search worker is missing from the installed package" };
  const folder = mkdtempSync(join(tmpdir(), "pi-history-agent-")), file = join(folder, "config.json"), receipt = join(folder, `selected-${randomUUID()}.json`);
  try {
    writeFileSync(file, JSON.stringify({ ...input.scope, maxReturn: HISTORY_AGENT_LIMITS.maxReturn }), { flag: "wx", mode: 0o600 });
    const { HISTORY_SEARCH_AGENT_PROMPT } = await import("./history-search-worker.ts");
    const args = ["PI_SWARM_HISTORY_AGENT_WORKER=2", "PI_SWARM_SUBAGENT=1", `PI_SWARM_HISTORY_AGENT_SNAPSHOT=${file}`, `PI_SWARM_HISTORY_AGENT_RECEIPT=${receipt}`,
      "pi", "-p", "--model", model, "--system-prompt", HISTORY_SEARCH_AGENT_PROMPT, "--no-session", "--no-extensions", "--extension", HISTORY_SEARCH_WORKER, "--no-tools", "--tools", "history_search,history_read,history_submit", "--no-context-files", "--no-skills", "--no-prompt-templates", "--mode", "json", "--approve", "--", `Find: ${input.query.slice(0, 500)}`];
    const started = Date.now();
    const result = await input.pi.exec("env", args, { cwd: input.cwd, signal: input.signal, timeout: HISTORY_AGENT_LIMITS.timeoutMs });
    const ms = Date.now() - started, stdout = typeof result?.stdout === "string" ? result.stdout : undefined;
    if (input.signal?.aborted) return { status: "cancelled", selected: [], reason: "History search cancelled" };
    if (!existsSync(receipt)) return { status: "unavailable", selected: [], reason: result?.killed ? "History search agent timed out without submitting" : "History search agent ended without submitting", stdout, ms };
    let value: any; try { value = JSON.parse(readFileSync(receipt, "utf8")); } catch { return { status: "invalid-selection", selected: [], reason: "Unreadable submission", stdout, ms }; }
    if (typeof value?.supported !== "boolean" || !Array.isArray(value.selected) || value.selected.length > HISTORY_AGENT_LIMITS.maxReturn || typeof value.note !== "string") return { status: "invalid-selection", selected: [], reason: "Malformed submission", stdout, ms };
    const selected: HistoryAgentSelection[] = [];
    for (const one of value.selected) {
      const at = typeof one?.ref === "string" ? one.ref.lastIndexOf("#") : -1; if (at < 1) return { status: "invalid-selection", selected: [], reason: "Malformed entry reference", stdout, ms };
      const session = one.ref.slice(0, at), entry = one.ref.slice(at + 1);
      if (!await input.exists(session, entry)) return { status: "invalid-selection", selected: [], reason: "Submission names an entry outside the searched history", stdout, ms };
      selected.push({ session, entry, why: String(one.why ?? "").slice(0, 240) });
    }
    return { status: selected.length ? "ok" : "no-result", selected, note: value.note.slice(0, 400), calls: value.calls, stdout, ms };
  } catch { return { status: input.signal?.aborted ? "cancelled" : "unavailable", selected: [], reason: "History search agent could not start" }; }
  finally { rmSync(folder, { recursive: true, force: true }); }
}

/**
 * Session entries as searchable documents for `history-rank.ts`.
 * Text is redacted here, before matching, so a secret can neither be returned
 * nor probed for by searching for it.
 */
import { redactHistoryText } from "./history-matching.ts";
import type { HistoryDoc } from "./history-rank.ts";

const SECRET_KEY = /(api.?key|authorization|token|password|secret|credential|private.?key|cookie|session.?id|client.?secret)/i;
/** One redaction for every history output; kept as a name so call sites say what they redact. */
export function redactHistoryDocText(text: string): string { return redactHistoryText(text); }

export function sanitizeHistoryValue(value: unknown, key = "", depth = 0): unknown {
  if (depth > 32) return "[TRUNCATED]";
  if (SECRET_KEY.test(key)) return "[REDACTED]";
  if (typeof value === "string") return redactHistoryDocText(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeHistoryValue(item, key, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeHistoryValue(v, k, depth + 1)]));
  return value;
}

/** Calls to the history tools restate earlier queries; indexing them would make every repeated search find itself. */
const SELF_TOOLS = new Set(["HistorySearch", "HistoryGet", "history_search"]);
const blocksOf = (content: unknown): any[] => Array.isArray(content) ? content : typeof content === "string" ? [{ type: "text", text: content }] : [];
const textBlocks = (content: unknown) => blocksOf(content).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");

/** Documents for one parsed session record. Reasoning, images, system prompts and extension bookkeeping yield nothing. */
export function historyDocs(session: string, entry: any): HistoryDoc[] {
  if (!entry || typeof entry !== "object") return [];
  if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim())
    return [{ session, entry: "title", kind: "title", ts: entry.timestamp, text: redactHistoryDocText(entry.name) }];
  if (entry.type !== "message" || !entry.message || typeof entry.id !== "string") return [];
  const message = entry.message, role = message.role, ts = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
  const docs: HistoryDoc[] = [];
  if (role === "user" || role === "assistant") {
    const text = textBlocks(message.content);
    if (text.trim()) docs.push({ session, entry: entry.id, kind: role, ts, text: redactHistoryDocText(text) });
    for (const block of blocksOf(message.content)) {
      if ((block?.type !== "toolCall" && block?.type !== "tool_call") || SELF_TOOLS.has(String(block.name ?? block.toolName ?? ""))) continue;
      const args = JSON.stringify(sanitizeHistoryValue(block.arguments ?? block.input ?? {}));
      if (args && args !== "{}") docs.push({ session, entry: entry.id, kind: "tool_call", tool: String(block.name ?? block.toolName ?? ""), ts, text: args });
    }
  } else if (role === "toolResult" || role === "tool") {
    const text = textBlocks(message.content);
    if (text.trim() && !SELF_TOOLS.has(String(message.toolName ?? ""))) docs.push({ session, entry: entry.id, kind: "tool_result", tool: String(message.toolName ?? ""), ts, text: redactHistoryDocText(text) });
  }
  return docs;
}

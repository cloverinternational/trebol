import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { redactKnowledge, type EvidenceRef, type KnowledgeRecord } from "./knowledge-store.ts";
import { memoryIdentity } from "./shared-memory.ts";
import { splitEvidence } from "../../../packages/tools/taskmanage/src/task-manage.ts";

/** Evidence anchoring for TaskManage answers.
 *
 * "verified" here means only: every cited reference resolved at capture time
 * and its anchored content is unchanged now. It does NOT prove the answer is
 * correct. Rule (explicit, deterministic, no model):
 *   - span    (`path#Lx-Ly`)    anchored: quote = redacted span text; re-checked on read.
 *   - heading (`file.md#Text`)  anchored: quote = heading line; re-checked on read.
 *   - tool    (`tool:Name#n`)   anchored: resolved to `<session>#<entryId>` with a
 *     non-empty result excerpt. Session entries are append-only, so not re-read.
 *   - path    (bare path)       exists-only: re-checked, but cannot verify alone.
 *   verified  <=> >=1 anchored ref AND every ref resolved; otherwise candidate.
 */
export type AnchorKind = "span" | "heading" | "tool" | "path";
export interface ResolvedRef { kind: AnchorKind | "unresolved"; ref: EvidenceRef; reason?: string }

const MAX_QUOTE = 1000, MAX_SPAN_LINES = 200, MAX_BYTES = 2_000_000;
const SENSITIVE = /(^|\/)(\.git|\.swarm|\.swarmpi|node_modules)(\/|$)|(^|\/)\.env|secret|credential|\.(pem|key|p12)$/i;
export const ANSWER_SOURCE = "taskmanage-answer";
export const answerId = (session: string, taskId: string, questionId: string) =>
  createHash("sha256").update(`taskmanage-answer:v1\n${session}\n${taskId}\n${questionId}`).digest("hex").slice(0, 32);

/** Paths are resolved from `base` (the cwd TaskManage validated against at
 * capture; the worktree root on re-check) but bounded by and stored relative to
 * the git worktree root, the same identity that keys the worktree store. Recall
 * from any subdirectory therefore re-checks the same file. */
function workspaceFile(cwd: string, path: string, base = cwd, root?: string): { abs: string; rel: string } | string {
  let workspace: string, abs: string;
  try { workspace = root ?? realpathSync(memoryIdentity(cwd).worktree); abs = realpathSync(isAbsolute(path) ? path : resolve(realpathSync(base), path)); } catch { return "missing"; }
  const rel = relative(workspace, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return "outside_workspace";
  if (SENSITIVE.test(rel)) return "sensitive_path";
  try { const s = statSync(abs); if (!s.isFile()) return "not_a_file"; if (s.size > MAX_BYTES) return "too_large"; } catch { return "missing"; }
  return { abs, rel };
}
const lines = (abs: string) => readFileSync(abs, "utf8").split(/\r?\n/);
const spanQuote = (all: string[], start: number, end: number) => redactKnowledge(all.slice(start - 1, end).join("\n")).slice(0, MAX_QUOTE);
const headingLine = (all: string[], text: string) => all.find(line => /^#{1,6}\s/.test(line) && line.replace(/^#{1,6}\s+/, "").trim().toLowerCase() === text.trim().toLowerCase());
const textOf = (message: any) => typeof message?.content === "string" ? message.content : Array.isArray(message?.content)
  ? message.content.filter((p: any) => p?.type === "text" && typeof p.text === "string").map((p: any) => p.text).join("\n") : "";

/** Resolve one TaskManage evidence reference at completion time. */
export function resolveAnswerRef(cwd: string, raw: string, session: { file?: string; entries?: readonly any[] }): ResolvedRef {
  const ref = raw.trim().slice(0, 2000);
  const tool = /^tool:([A-Za-z0-9_-]+)(?:#(\d+))?$/i.exec(ref);
  if (tool) {
    const results = (session.entries ?? []).filter(e => e?.type === "message" && e.message?.role === "toolResult" && e.message?.toolName === tool[1]);
    const entry = tool[2] ? results[Number(tool[2]) - 1] : results.at(-1);
    if (!entry || typeof entry.id !== "string" || !session.file) return { kind: "unresolved", ref: { ref }, reason: "tool_result_unavailable" };
    const quote = redactKnowledge(textOf(entry.message)).trim().slice(0, MAX_QUOTE);
    if (!quote) return { kind: "unresolved", ref: { ref }, reason: "empty_tool_result" };
    return { kind: "tool", ref: { ref: `${session.file}#${entry.id}`, quote } };
  }
  const span = /^(.+?)#L([1-9]\d*)(?:-L?([1-9]\d*))?$/.exec(ref);
  if (span) {
    const file = workspaceFile(cwd, span[1]);
    if (typeof file === "string") return { kind: "unresolved", ref: { ref }, reason: file };
    const start = Number(span[2]), end = Number(span[3] ?? span[2]), all = lines(file.abs);
    if (end < start || end > all.length || end - start + 1 > MAX_SPAN_LINES) return { kind: "unresolved", ref: { ref }, reason: "span_out_of_range" };
    const quote = spanQuote(all, start, end);
    if (!quote.trim()) return { kind: "unresolved", ref: { ref }, reason: "empty_span" };
    return { kind: "span", ref: { ref: `${file.rel}#L${start}-L${end}`, quote } };
  }
  const hash = ref.lastIndexOf("#");
  const file = workspaceFile(cwd, hash > 0 ? ref.slice(0, hash) : ref);
  if (typeof file === "string") return { kind: "unresolved", ref: { ref }, reason: file };
  if (hash > 0) {
    const heading = ref.slice(hash + 1), line = headingLine(lines(file.abs), heading);
    return line ? { kind: "heading", ref: { ref: `${file.rel}#${heading}`, quote: line } } : { kind: "unresolved", ref: { ref }, reason: "heading_missing" };
  }
  return { kind: "path", ref: { ref: file.rel } };
}

export function anchorAnswer(cwd: string, evidence: string, session: { file?: string; entries?: readonly any[] }) {
  const refs = splitEvidence(evidence).slice(0, 16).map(r => resolveAnswerRef(cwd, r, session));
  const verified = refs.some(r => r.kind === "span" || r.kind === "heading" || r.kind === "tool") && refs.every(r => r.kind !== "unresolved");
  return { refs, verified };
}

/** Where each message entry of a session file starts, so a cited entry can be
 * read back without parsing the file. Session files are append-only: a known
 * offset stays valid, and only bytes added since the last look are scanned. */
const MESSAGE_PREFIX = Buffer.from('{"type":"message","id":"'), SCAN_CHUNK = 4 * 1024 * 1024, MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const sessionOffsets = new Map<string, { scanned: number; entries: Map<string, [number, number]> }>();
const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();
const SMALL_SESSION_BYTES = 8 * 1024 * 1024;
function sessionEntryText(file: string, id: string): { text: string; role: string } | undefined {
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return undefined; }
  try {
    const size = fstatSync(fd).size;
    // Small files (review snapshots) are parsed whole, whatever their key order.
    if (size <= SMALL_SESSION_BYTES) {
      for (const line of readFileSync(fd, "utf8").split("\n")) {
        if (!line.includes(id)) continue;
        try { const entry = JSON.parse(line); if (entry?.type === "message" && entry.id === id) return { text: textOf(entry.message), role: String(entry.message?.role ?? "") }; } catch { /* not this line */ }
      }
      return undefined;
    }
    let known = sessionOffsets.get(file);
    if (!known || known.scanned > size) sessionOffsets.set(file, known = { scanned: 0, entries: new Map() });
    const chunk = Buffer.allocUnsafe(SCAN_CHUNK);
    // `known.scanned` always sits at the start of a line.
    for (let position = known.scanned; position < size;) {
      const read = readSync(fd, chunk, 0, SCAN_CHUNK, position);
      if (!read) break;
      let start = 0, advanced = false;
      for (;;) {
        const newline = chunk.indexOf(10, start);
        if (newline < 0 || newline >= read) break;
        if (newline - start > MESSAGE_PREFIX.length && chunk.compare(MESSAGE_PREFIX, 0, MESSAGE_PREFIX.length, start, start + MESSAGE_PREFIX.length) === 0) {
          const quote = chunk.indexOf(34, start + MESSAGE_PREFIX.length);
          if (quote > 0 && quote < newline) known.entries.set(chunk.toString("utf8", start + MESSAGE_PREFIX.length, quote), [position + start, newline - start]);
        }
        start = newline + 1; advanced = true;
      }
      // A line longer than the chunk holds no short message header worth indexing: step over it.
      if (!advanced) { let skip = position + read, end = -1; while (skip < size && end < 0) { const more = readSync(fd, chunk, 0, SCAN_CHUNK, skip); if (!more) break; const at = chunk.subarray(0, more).indexOf(10); if (at >= 0) end = skip + at + 1; skip += more; } if (end < 0) break; position = end; }
      else position += start;
      known.scanned = position;
    }
    const at = known.entries.get(id);
    if (!at || at[1] > MAX_ENTRY_BYTES) return undefined;
    const line = Buffer.allocUnsafe(at[1]);
    readSync(fd, line, 0, at[1], at[0]);
    const entry = JSON.parse(line.toString("utf8"));
    return entry?.id === id ? { text: textOf(entry.message), role: String(entry.message?.role ?? "") } : undefined;
  } catch { return undefined; }
  finally { closeSync(fd); }
}

/** Per-call cache of file contents, so checking many records reads each file once. */
export type EvidenceCache = Map<string, string[]>;

/** Read-time check that every evidence reference of a record still resolves.
 *   - session entry (`<session>.jsonl#<entryId>`): the file must be inside Pi's
 *     session directory (or this worktree's `.pi/agent-sessions`), and still
 *     hold a message entry with that id, not written by the assistant, whose
 *     text contains the kept quote. The quote must be at least 20 characters
 *     or the whole entry. A real file with an invented quote does not resolve.
 *   - workspace span or heading (`path#Lx-Ly`, `file.md#Heading`): must exist
 *     inside the worktree and still equal the quote anchored when it was saved.
 *   - bare workspace path: must exist, but anchors nothing.
 *   - anything else (URL, prose, `tool:` without an anchor) cannot be resolved.
 * A record resolves when every reference does and at least one is anchored
 * (session entry, span or heading). This says the cited evidence is still
 * there and unchanged; it does not say the claim is true, and a tool result an
 * agent produced itself is still a tool result. */
export function recheckAnswerEvidence(cwd: string, evidence: readonly EvidenceRef[], cache: EvidenceCache = new Map()): { ok: boolean; reason?: string } {
  if (!evidence.length) return { ok: false, reason: "no_evidence" };
  // Resolving the worktree runs git; do it once per call, not once per reference.
  const known = cache.get(`\0worktree:${cwd}`);
  let worktree = known?.[0];
  if (worktree === undefined) { try { worktree = realpathSync(memoryIdentity(cwd).worktree); } catch { worktree = resolve(cwd); } cache.set(`\0worktree:${cwd}`, [worktree]); }
  let anchored = 0;
  for (const item of evidence) {
    if (/\.jsonl#[^#/]+$/.test(item.ref)) {
      if (!item.quote) return { ok: false, reason: "tool_quote_missing" };
      const marker = item.ref.lastIndexOf("#"), label = item.ref.slice(marker);
      let file: string;
      try { file = realpathSync(resolve(cwd, item.ref.slice(0, marker))); } catch { return { ok: false, reason: `${label}: session_missing` }; }
      if (!inSessionDirectory(file, worktree)) return { ok: false, reason: `${label}: session_outside_session_directories` };
      const entry = sessionEntryText(file, item.ref.slice(marker + 1));
      if (!entry) return { ok: false, reason: `${label}: session_entry_missing` };
      if (entry.role === "assistant") return { ok: false, reason: `${label}: session_entry_is_assistant_text` };
      const text = squeeze(redactKnowledge(entry.text)), quote = squeeze(item.quote);
      if (!text.includes(quote)) return { ok: false, reason: `${label}: session_quote_mismatch` };
      if (quote.length < MIN_QUOTE && quote !== text && quote !== squeeze(redactKnowledge(entry.text).trim().slice(0, MAX_QUOTE))) return { ok: false, reason: `${label}: session_quote_too_short` };
      anchored++;
      continue;
    }
    const hash = item.ref.lastIndexOf("#");
    const file = workspaceFile(cwd, hash > 0 ? item.ref.slice(0, hash) : item.ref, worktree, worktree);
    if (typeof file === "string") return { ok: false, reason: `${item.ref}: ${file}` };
    if (hash < 0) continue;
    let all = cache.get(file.abs); if (!all) cache.set(file.abs, all = lines(file.abs));
    const fragment = item.ref.slice(hash + 1), span = /^L(\d+)(?:-L?(\d+))?$/.exec(fragment);
    if (item.quote === undefined) return { ok: false, reason: `${item.ref}: quote_not_anchored` };
    if (span) {
      const start = Number(span[1]), end = Number(span[2] ?? span[1]);
      if (start < 1 || end < start || end > all.length) return { ok: false, reason: `${item.ref}: span_out_of_range` };
      if (spanQuote(all, start, end) !== item.quote) return { ok: false, reason: `${item.ref}: span_changed` };
      anchored++;
      continue;
    }
    const heading = headingLine(all, fragment);
    if (heading === undefined) return { ok: false, reason: `${item.ref}: heading_missing` };
    if (heading !== item.quote) return { ok: false, reason: `${item.ref}: heading_changed` };
    anchored++;
  }
  return anchored ? { ok: true } : { ok: false, reason: "no_anchored_evidence" };
}

const MIN_QUOTE = 20;
/** Where a cited session may live: Pi's session directory, or a review
 * snapshot (`.pi/agent-sessions/` under this worktree, where the maintenance
 * runner writes them). Not any `.jsonl` a record happens to name. */
function inSessionDirectory(file: string, worktree: string): boolean {
  let sessions: string | undefined;
  try { sessions = realpathSync(join(process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"), "sessions")); } catch { /* no Pi session directory */ }
  return (sessions !== undefined && file.startsWith(sessions + sep)) || (file.startsWith(worktree + sep) && file.includes(`${sep}.pi${sep}agent-sessions${sep}`));
}

/** Anchor a reference for a verified write: a workspace span or heading takes
 * its quote from the file as it is now, so a later change is detectable. Other
 * references are kept as given. */
export function anchorEvidence(cwd: string, item: EvidenceRef): EvidenceRef {
  if (/^tool:/i.test(item.ref) || /\.jsonl#[^#/]+$/.test(item.ref)) return item;
  const resolved = resolveAnswerRef(cwd, item.ref, {});
  return resolved.kind === "span" || resolved.kind === "heading" ? resolved.ref : item;
}

/** A record as it may be shown: `verified` is a stored claim, and it is only
 * presented as such while its evidence resolves. Nothing is written back.
 * Global records are the exception: an agent cannot write that scope, each one
 * is a copy the user confirmed through /memory-promote, and its references
 * belong to the project it came from. */
export function shownRecord<T extends Pick<KnowledgeRecord, "status" | "evidence">>(cwd: string, record: T, cache: EvidenceCache = new Map()): T & { verification?: { claimed: "verified"; resolved: false; reason: string } } {
  if (record.status !== "verified" || (record as { scope?: string }).scope === "global") return record;
  const check = recheckAnswerEvidence(cwd, record.evidence, cache);
  return check.ok ? record : { ...record, status: "candidate", verification: { claimed: "verified", resolved: false, reason: check.reason ?? "unresolved" } };
}

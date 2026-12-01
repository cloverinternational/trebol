/**
 * Incremental projection of Pi session JSONL for HistorySearch / HistoryGet.
 *
 * A session store is dominated by payloads history never reads (images, tool
 * details, usage, hook bookkeeping), so a per-call scan budget covers only a
 * prefix of it. This module keeps, per session file, two compact append-only
 * projections under the machine-local state directory:
 *
 *   <key>.prose.jsonl  header, names and user/assistant text (ordinary search)
 *   <key>.full.jsonl   the same plus tool calls and tool-result text
 *                      (segment/stats search and HistoryGet)
 *   <key>.meta.json    raw size/mtime/offset, so only appended bytes are re-read
 *
 * Session files are append-only. A file that was replaced (inode), shrank,
 * changed without growing, or whose first bytes or last indexed bytes differ is
 * rebuilt. An in-place edit that keeps the inode, the first 256 bytes and the
 * last 4 KiB before the indexed offset, and then grows, is NOT detected: after
 * editing a session by hand, delete this directory (it is rebuilt).
 * Projections of deleted sessions are removed. Work that does not fit the
 * caller's deadline is reported (`indexIncomplete`), never hidden, and is
 * resumed by the next call. The projections hold session text verbatim (mode
 * 0600); redaction stays at the output boundary, as before.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { appendFile, mkdir, open, readFile, readdir, rename, rm, stat, truncate, utimes, writeFile, type FileHandle } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { stateRoot } from "../state/workspace-state.ts";
import { discoverHistoryFiles, type HistoryBudget } from "./history-reader.ts";

export const HISTORY_INDEX_VERSION = 2;
/** Raw records above this are skipped and reported; projected records never exceed it. */
export const MAX_INDEXED_RECORD_BYTES = 64 * 1024 * 1024;
const READ_CHUNK = 1024 * 1024, FLUSH_BYTES = 4 * 1024 * 1024, HEAD_BYTES = 256, TAIL_BYTES = 4096;
const LOCK_STALE_MS = 10 * 60 * 1000, STEAL_STALE_MS = 10_000;
const CUSTOM_PREFIX = Buffer.from('{"type":"custom"');

export type HistoryTier = "prose" | "full";
/** `reasons` are the gaps in this session's own projection (skipped, invalid or unfinished records). */
export interface IndexedSession { raw: string; prose: string; full: string; reasons: string[] }
interface Meta { version: number; raw: string; ino: number; size: number; mtimeMs: number; offset: number; head: string; headLen: number; tail: string; proseSize: number; fullSize: number; skipped: number; invalid: number }

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export function historyIndexDir(root: string): string { return join(stateRoot(), "history-index", sha(resolve(root)).slice(0, 16)); }
function note(reasons: string[], reason: string) { if (!reasons.includes(reason)) reasons.push(reason); }
const expired = (budget: HistoryBudget, deadline: number) => budget.signal?.aborted === true || Date.now() >= deadline;

/** Keep exactly what swarm-history-tools' `textOf` reads from a value: a string,
 * an array of such values, or the first of `text` / `content` / `output`. */
function readable(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value;
  if (depth > 16 || !value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) return value.map(item => readable(item, depth + 1) ?? null);
  const v = value as Record<string, unknown>, field = v.text !== undefined && v.text !== null ? "text" : v.content !== undefined && v.content !== null ? "content" : v.output !== undefined && v.output !== null ? "output" : undefined;
  const out: Record<string, unknown> = typeof v.type === "string" ? { type: v.type } : {};
  if (field) { const inner = readable(v[field], depth + 1); if (inner !== undefined) out[field] = inner; }
  return out;
}
function blocks(content: unknown, tier: HistoryTier): unknown {
  if (!Array.isArray(content)) return readable(content);
  const out: unknown[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "toolCall" || b.type === "tool_call") { if (tier === "full") out.push({ type: b.type, id: b.id, toolCallId: b.toolCallId, name: b.name, toolName: b.toolName, arguments: b.arguments, input: b.input }); }
    else if (tier === "full") { const kept = readable(b); if (kept !== undefined) out.push(kept); }
    else if (b.type === "text" && typeof b.text === "string") out.push({ type: "text", text: b.text });
  }
  return out;
}

/** The fields swarm-history-tools reads, and nothing else. `undefined` = not a history record. */
export function projectHistoryRecord(entry: Record<string, any>): { prose: object; full: object } | undefined {
  if (entry.type === "session") {
    const header = { type: "session", id: entry.id, timestamp: entry.timestamp, cwd: entry.cwd, name: entry.name, version: entry.version };
    return { prose: header, full: header };
  }
  if (entry.type === "session_info") { const info = { type: "session_info", name: entry.name, timestamp: entry.timestamp }; return { prose: info, full: info }; }
  if (entry.type !== "message" || !entry.message) return undefined;
  const base = { type: "message", id: entry.id, timestamp: entry.timestamp };
  if (typeof entry.message !== "object") return { prose: { ...base, message: {} }, full: { ...base, message: {} } };
  const message = entry.message, role = message.role, spoken = role === "user" || role === "assistant";
  return {
    // Rows of other roles stay (message counts, first-user detection) but carry no text.
    prose: { ...base, message: { role, content: spoken ? blocks(message.content, "prose") : [] } },
    full: { ...base, message: { role, content: blocks(message.content, "full"), toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError ? true : undefined } },
  };
}

async function readMeta(path: string): Promise<Meta | undefined> {
  try { const meta = JSON.parse(await readFile(path, "utf8")) as Meta; return meta?.version === HISTORY_INDEX_VERSION && typeof meta.offset === "number" ? meta : undefined; } catch { return undefined; }
}
async function writeAtomic(path: string, text: string) { const tmp = `${path}.${process.pid}.tmp`; await writeFile(tmp, text, { mode: 0o600 }); await rename(tmp, path); }
async function sizeOf(path: string): Promise<number> { try { return (await stat(path)).size; } catch { return -1; } }
async function slice(handle: FileHandle, start: number, end: number): Promise<Buffer> { const buffer = Buffer.alloc(Math.max(0, end - start)); if (buffer.length) await handle.read(buffer, 0, buffer.length, start); return buffer; }

/** Is this lock file left behind? Dead owner, or not refreshed for a long time (pid reuse). */
async function lockIsStale(lock: string, staleMs: number): Promise<boolean> {
  try {
    const info = await stat(lock);
    if (Date.now() - info.mtimeMs > staleMs) return true;
    const pid = Number((await readFile(lock, "utf8")).split(":")[0]);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  } catch { return false; }
}
/**
 * One writer per index. A lock is only ever removed by its owner, or — when it
 * is stale — by the single process holding the short `lock.steal` guard, which
 * re-checks staleness under that guard. Two contenders can therefore not both
 * remove a lock, and nobody removes a lock another process just took.
 */
async function acquire(dir: string): Promise<{ touch: () => Promise<void>; release: () => Promise<void> } | undefined> {
  const lock = join(dir, "lock"), steal = join(dir, "lock.steal"), token = `${process.pid}:${randomUUID()}`;
  const mine = async () => { try { return await readFile(lock, "utf8") === token; } catch { return false; } };
  const handle = { touch: async () => { const now = new Date(); if (await mine()) await utimes(lock, now, now).catch(() => {}); }, release: async () => { if (await mine()) await rm(lock, { force: true }); } };
  for (let attempt = 0; attempt < 3; attempt++) {
    try { await writeFile(lock, token, { flag: "wx", mode: 0o600 }); return handle; } catch { /* held */ }
    if (!await lockIsStale(lock, LOCK_STALE_MS)) return undefined;
    try { await writeFile(steal, token, { flag: "wx", mode: 0o600 }); }
    catch { if (await lockIsStale(steal, STEAL_STALE_MS)) await rm(steal, { force: true }); continue; }
    try { if (await lockIsStale(lock, LOCK_STALE_MS)) await rm(lock, { force: true }); }
    finally { await rm(steal, { force: true }); }
  }
  return undefined;
}

type Paths = { prose: string; full: string; meta: string };
/** Does the stored meta still describe this raw file and its tier files? */
async function current(meta: Meta | undefined, rel: string, info: { ino: number; size: number; mtimeMs: number }, paths: Paths): Promise<boolean> {
  return !!meta && meta.raw === rel && meta.ino === info.ino && meta.size === info.size && meta.mtimeMs === info.mtimeMs &&
    await sizeOf(paths.prose) === meta.proseSize && await sizeOf(paths.full) === meta.fullSize;
}

/** Bring one session's projections up to date; returns false when the deadline cut it short. */
async function indexOne(raw: string, paths: Paths, rel: string, budget: HistoryBudget, deadline: number, touch: () => Promise<void>, reasons: string[]): Promise<boolean> {
  let handle: FileHandle;
  try { handle = await open(raw, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch (error) { note(reasons, `fileError:${(error as NodeJS.ErrnoException).code ?? "unknown"}`); return true; }
  try {
    const info = await handle.stat();
    if (!info.isFile()) { note(reasons, "notRegularFile"); return true; }
    let meta = await readMeta(paths.meta);
    if (await current(meta, rel, info, paths)) return true;
    // Append-only is the contract. Anything that does not look like "the same
    // file, with bytes added" is rebuilt from the start, as is a projection
    // whose own files are missing or shorter than recorded.
    if (meta) {
      const head = await slice(handle, 0, Math.min(meta.headLen, info.size));
      const appended = meta.raw === rel && meta.ino === info.ino && info.size > meta.offset && head.length === meta.headLen && sha(head) === meta.head &&
        sha(await slice(handle, Math.max(0, meta.offset - TAIL_BYTES), meta.offset)) === meta.tail;
      const resumable = appended && await sizeOf(paths.prose) >= meta.proseSize && await sizeOf(paths.full) >= meta.fullSize;
      if (!resumable) meta = undefined;
    }
    if (!meta) {
      const head = await slice(handle, 0, Math.min(HEAD_BYTES, info.size));
      meta = { version: HISTORY_INDEX_VERSION, raw: rel, ino: info.ino, size: -1, mtimeMs: -1, offset: 0, head: sha(head), headLen: head.length, tail: sha(Buffer.alloc(0)), proseSize: 0, fullSize: 0, skipped: 0, invalid: 0 };
      // The meta goes first: tier files without a matching meta are never trusted.
      await writeAtomic(paths.meta, JSON.stringify(meta));
      await writeFile(paths.prose, "", { mode: 0o600 }); await writeFile(paths.full, "", { mode: 0o600 });
    } else {
      // A crash between an append and the meta write leaves extra bytes; drop them.
      await truncate(paths.prose, meta.proseSize); await truncate(paths.full, meta.fullSize);
    }
    const state = meta;
    let prose: string[] = [], full: string[] = [], pending = 0, offset = state.offset, complete = true;
    let carry: Buffer[] = [], carried = 0, oversized = false, lastOther: string | undefined;
    const stub = () => { const row = JSON.stringify({ type: "activity", timestamp: lastOther }); prose.push(row); full.push(row); lastOther = undefined; };
    const flush = async (upTo: number) => {
      // History reports a session's last activity from its last timestamped record, whatever its type.
      if (lastOther !== undefined) stub();
      if (prose.length) { const text = prose.join("\n") + "\n"; await appendFile(paths.prose, text, { mode: 0o600 }); state.proseSize += Buffer.byteLength(text); }
      if (full.length) { const text = full.join("\n") + "\n"; await appendFile(paths.full, text, { mode: 0o600 }); state.fullSize += Buffer.byteLength(text); }
      prose = []; full = []; pending = 0;
      state.offset = upTo; state.tail = sha(await slice(handle, Math.max(0, upTo - TAIL_BYTES), upTo));
      // size/mtime are only final once the whole file was consumed.
      const whole = upTo === info.size;
      await writeAtomic(paths.meta, JSON.stringify({ ...state, size: whole ? info.size : -1, mtimeMs: whole ? info.mtimeMs : -1 }));
      await touch();
    };
    const line = (bytes: Buffer) => {
      // Bookkeeping entries are most of a store and carry nothing history reads
      // except their time; take that from the tail instead of parsing them.
      if (bytes.length > CUSTOM_PREFIX.length && bytes.subarray(0, CUSTOM_PREFIX.length).equals(CUSTOM_PREFIX)) {
        const tail = /"timestamp":"([^"\\]+)"\}\s*$/.exec(bytes.toString("latin1", Math.max(0, bytes.length - 96)));
        if (tail) { lastOther = tail[1]; return; }
      }
      const text = bytes.toString("utf8");
      if (!text.trim()) return;
      let entry: unknown;
      try { entry = JSON.parse(text); } catch { state.invalid++; return; }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) { state.invalid++; return; }
      const projected = projectHistoryRecord(entry as Record<string, any>);
      const timestamp = (entry as Record<string, unknown>).timestamp;
      if (!projected) { if (typeof timestamp === "string") lastOther = timestamp; return; }
      // A projected record with its own timestamp supersedes a pending one; without, the pending one must be kept.
      if (lastOther !== undefined) { if (typeof timestamp === "string") lastOther = undefined; else stub(); }
      const p = JSON.stringify(projected.prose), f = JSON.stringify(projected.full);
      prose.push(p); full.push(f); pending += p.length + f.length;
    };
    const chunk = Buffer.allocUnsafe(READ_CHUNK);
    let position = state.offset;
    while (true) {
      if (expired(budget, deadline)) { complete = false; break; }
      const { bytesRead } = await handle.read(chunk, 0, READ_CHUNK, position);
      if (!bytesRead) break;
      position += bytesRead;
      let start = 0;
      while (start < bytesRead) {
        const newline = chunk.indexOf(10, start);
        if (newline < 0 || newline >= bytesRead) {
          if (!oversized) { carried += bytesRead - start; if (carried > MAX_INDEXED_RECORD_BYTES) { oversized = true; carry = []; carried = 0; } else carry.push(Buffer.from(chunk.subarray(start, bytesRead))); }
          break;
        }
        if (oversized) { state.skipped++; oversized = false; }
        else if (carried) { carry.push(Buffer.from(chunk.subarray(start, newline))); line(Buffer.concat(carry)); carry = []; carried = 0; }
        else line(chunk.subarray(start, newline));
        start = newline + 1; offset = position - bytesRead + start;
      }
      if (pending >= FLUSH_BYTES) await flush(offset);
    }
    // A final record without a newline counts once it parses. One that does not
    // is either still being written or torn; it is reported and retried.
    if (complete && oversized) note(reasons, "maxRecordBytes");
    else if (complete && carried > 0) {
      const last = Buffer.concat(carry);
      let whole = false; try { const value = JSON.parse(last.toString("utf8")); whole = !!value && typeof value === "object"; } catch { /* not a record yet */ }
      if (whole) { line(last); offset = info.size; } else if (last.toString("utf8").trim()) note(reasons, "truncatedFinalRecord");
      else offset = info.size;
    }
    await flush(offset);
    if (state.skipped) note(reasons, "maxRecordBytes");
    if (state.invalid) note(reasons, "invalidRecord");
    return complete;
  } catch (error) { note(reasons, `readError:${(error as NodeJS.ErrnoException).code ?? "unknown"}`); return true; }
  finally { await handle.close().catch(() => {}); }
}

/**
 * Update the projections for every session under `root` and return them.
 * Discovery limits, cancellation and the deadline are the caller's budget;
 * anything left undone is recorded in `budget.partialReasons`, and each
 * session carries the gaps of its own projection.
 */
export async function ensureHistoryIndex(root: string, budget: HistoryBudget, reserveMs = 5000): Promise<IndexedSession[]> {
  const dir = historyIndexDir(root), base = resolve(root);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const deadline = budget.deadline === undefined ? Number.POSITIVE_INFINITY : budget.deadline - reserveMs;
  const global = budget.partialReasons ??= [], before = global.length;
  const raws: { raw: string; rel: string; key: string; info: { ino: number; size: number; mtimeMs: number }; reasons: string[] }[] = [];
  for await (const raw of discoverHistoryFiles(base, budget)) {
    if (!raw.endsWith(".jsonl")) continue;
    const rel = relative(base, raw);
    try { const info = await stat(raw); raws.push({ raw, rel, key: sha(rel).slice(0, 24), info: { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs }, reasons: [] }); } catch { /* vanished during discovery */ }
  }
  const discoveryComplete = global.length === before;
  const pathsOf = (key: string): Paths => ({ prose: join(dir, `${key}.prose.jsonl`), full: join(dir, `${key}.full.jsonl`), meta: join(dir, `${key}.meta.json`) });
  const stale: typeof raws = [];
  for (const item of raws) {
    const paths = pathsOf(item.key), meta = await readMeta(paths.meta);
    if (!await current(meta, item.rel, item.info, paths)) stale.push(item);
    else { if (meta!.skipped) note(item.reasons, "maxRecordBytes"); if (meta!.invalid) note(item.reasons, "invalidRecord"); }
  }
  const live = new Set(raws.map(item => item.key));
  let names: string[] = []; try { names = await readdir(dir); } catch { /* nothing to sweep */ }
  const orphans = discoveryComplete ? names.filter(name => { const key = /^([a-f0-9]{24})\.(?:prose\.jsonl|full\.jsonl|meta\.json)$/.exec(name)?.[1]; return key !== undefined && !live.has(key); }) : [];
  const attempted = new Set<string>();
  if (stale.length || orphans.length) {
    const lock = await acquire(dir);
    if (!lock) { if (stale.length) note(global, "indexBusy"); }
    else try {
      // Newest first: the sessions most likely to be asked about become searchable first.
      for (const item of stale.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs)) {
        if (expired(budget, deadline)) { note(global, budget.signal?.aborted ? "aborted" : "indexIncomplete"); break; }
        attempted.add(item.key);
        if (!await indexOne(item.raw, pathsOf(item.key), item.rel, budget, deadline, lock.touch, item.reasons)) { note(global, budget.signal?.aborted ? "aborted" : "indexIncomplete"); break; }
      }
      // A deleted session must not leave its text behind. Only the lock holder
      // sweeps, and only what its session file confirms is gone: another
      // process may have indexed a session created after this discovery.
      for (const name of orphans) {
        const key = name.slice(0, 24), meta = await readMeta(pathsOf(key).meta);
        let gone = true;
        if (meta) { try { await stat(join(base, meta.raw)); gone = false; } catch (error) { gone = (error as NodeJS.ErrnoException).code === "ENOENT"; } }
        if (gone) await rm(join(dir, name), { force: true });
      }
    } finally { await lock.release(); }
  }
  const sessions: IndexedSession[] = [];
  for (const item of raws) {
    const paths = pathsOf(item.key);
    // A session with nothing usable yet is a gap, and is said to be one.
    if (await readMeta(paths.meta) && await sizeOf(paths.prose) >= 0 && await sizeOf(paths.full) >= 0) sessions.push({ raw: item.raw, prose: paths.prose, full: paths.full, reasons: item.reasons });
    else note(global, "indexIncomplete");
    for (const reason of item.reasons) note(global, reason);
  }
  return sessions;
}

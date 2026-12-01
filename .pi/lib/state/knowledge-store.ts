import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, readSync, mkdirSync, openSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, dirname, sep } from "node:path";
import { memoryIdentity, sharedMemoryRoot, type SharedScope } from "./shared-memory.ts";
import { redactContext } from "../context/page-index-memory.ts";

export type KnowledgeStatus = "candidate" | "verified";
export type KnowledgeKind = "fact" | "decision" | "process" | "context";
export interface EvidenceRef { ref: string; quote?: string; }
export interface KnowledgeInput {
  text: string; tags?: string[]; namespace?: string; status?: KnowledgeStatus;
  kind?: KnowledgeKind; evidence?: EvidenceRef[]; source?: string;
  id?: string; expectedRevision?: string;
}
export interface KnowledgeRecord extends Required<Omit<KnowledgeInput, "id" | "expectedRevision" | "evidence" | "source">> {
  id: string; revision: string; evidence: EvidenceRef[]; source: string;
  scope: SharedScope; createdAt: string; updatedAt: string; deleted?: boolean;
}
export interface KnowledgeEvent { type: "put" | "tombstone"; record: KnowledgeRecord; revision: string; at: string; }
export interface StoreOptions { cwd: string; scope?: SharedScope; allowGlobal?: boolean; root?: string; namespace?: string; }
export interface PageIndexSource { id: string; title: string; section: string; text: string; revision: string; status: KnowledgeStatus; evidence: EvidenceRef[]; }

const MAX_TEXT = 20_000, MAX_EVIDENCE = 32, MAX_READ = 100;
const digest = (v: string) => createHash("sha256").update(v).digest("hex").slice(0, 32);
const redactions: RegExp[] = [
  /(?<![A-Za-z0-9_./-])(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|xai-[A-Za-z0-9_-]{12,})\b/gi,
  /\b(bearer\s+)[A-Za-z0-9._~+\/-]{12,}/gi,
  /\b((?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*)[^\s,;]+/gi,
];
export function redactKnowledge(value: string): string {
  let out = value;
  // redactContext carries the common credential rules; these cover Slack and
  // the store-specific forms. Never use a captured secret as the replacement.
  out = redactContext(out).replace(/\b(?:xox[baprs]-[A-Za-z0-9-]{12,})\b/gi, "[REDACTED]");
  out = out.replace(redactions[0], "[REDACTED]");
  for (const pattern of redactions.slice(1)) out = out.replace(pattern, "$1[REDACTED]");
  return out;
}
const clean = (s: string) => redactKnowledge(s).trim();
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_EVENT_BYTES = 2_000_000;
/** A writer holds the lock for milliseconds; an ownerless or dead-owner lock older than this is abandoned. */
const LOCK_STALE_MS = 30_000, LOCK_WAIT_MS = 1_500, DEAD_OWNER_GRACE_MS = 1_000, STEAL_STALE_MS = 10_000;
const pause = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const requireId = (id: string) => { if (typeof id !== "string" || !SAFE_ID.test(id)) throw new Error("Invalid knowledge id"); return id; };
const validDate = (value: unknown) => typeof value === "string" && !Number.isNaN(Date.parse(value));

function validateEvent(value: unknown): KnowledgeEvent {
  if (!value || typeof value !== "object") throw new Error("Malformed knowledge event");
  const e = value as Partial<KnowledgeEvent>, r = e.record as Partial<KnowledgeRecord>;
  if ((e.type !== "put" && e.type !== "tombstone") || typeof e.revision !== "string" || !/^[a-f0-9]{32}$/.test(e.revision) || !r || !SAFE_ID.test(r.id ?? "") || typeof r.text !== "string" || !r.text.trim() || r.text.length > MAX_TEXT || (r.status !== "candidate" && r.status !== "verified") || !["fact", "decision", "process", "context"].includes(r.kind as string) || !["repository", "worktree", "global"].includes(r.scope as string) || typeof r.namespace !== "string" || !r.namespace.trim() || typeof r.source !== "string" || !validDate(r.createdAt) || !validDate(r.updatedAt) || !validDate(e.at) || !Array.isArray(r.tags) || r.tags.some(x => typeof x !== "string") || !Array.isArray(r.evidence)) throw new Error("Malformed knowledge event");
  if (r.evidence.length > MAX_EVIDENCE || r.evidence.some(x => !x || typeof x.ref !== "string" || !x.ref.trim() || x.ref.length > 2000 || (x.quote !== undefined && typeof x.quote !== "string"))) throw new Error("Malformed knowledge evidence");
  if (r.status === "verified" && r.evidence.length === 0) throw new Error("Verified knowledge requires evidence");
  if (r.deleted !== undefined && typeof r.deleted !== "boolean") throw new Error("Malformed tombstone");
  if ((e.type === "tombstone") !== (r.deleted === true)) throw new Error("Inconsistent tombstone");
  if (e.type === "put" && r.deleted === true) throw new Error("Put cannot be tombstone");
  if (r.revision !== e.revision) throw new Error("Inconsistent revision");
  return e as KnowledgeEvent;
}

export class KnowledgeStore {
  readonly directory: string; readonly scope: SharedScope; readonly namespace: string;
  private readonly root: string;
  constructor(private readonly options: StoreOptions) {
    this.scope = options.scope ?? "repository"; this.namespace = options.namespace?.trim() || "default";
    const identity = memoryIdentity(options.cwd), key = this.scope === "global" ? "shared" : digest(identity[this.scope]);
    if (!["repository", "worktree", "global"].includes(this.scope)) throw new Error("Invalid knowledge scope");
    const root = resolve(options.root ?? sharedMemoryRoot()); this.directory = resolve(root, "knowledge", this.scope, key);
    if (!this.directory.startsWith(root + sep)) throw new Error("Invalid knowledge store boundary");
    this.root = root;
    this.checkDirectory(false);
  }
  /** Reject existing symlink ancestors. Not a defense against hostile concurrent
   * ancestor replacement; the configured store root must be user-controlled.
   * The walk stops at the configured root: a symlink above it (macOS's /var and
   * /tmp both are symlinks) belongs to the host, and refusing it rejected every
   * temporary store. A symlink at or below the root still fails closed. */
  private checkDirectory(create: boolean): void {
    const walk = (path: string): void => {
      const parent = dirname(path);
      if (path !== this.root && parent !== path) walk(parent);
      try {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Unsafe knowledge directory");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (create) mkdirSync(path, { mode: 0o700 });
      }
    };
    walk(this.directory);
  }

  /** Single-writer lock (a directory holding its owner's token).
   *  - Only the owner removes its own lock.
   *  - A lock is abandoned when it is older than any write can take, or when its
   *    owner process is gone; it is then removed by the one process holding the
   *    short `.lock.steal` guard, which re-checks under that guard. Two
   *    contenders can therefore never both remove a lock, nor remove a lock
   *    that another writer has just taken. */
  private lock<T>(fn: () => T): T {
    this.checkDirectory(true);
    const lock = join(this.directory, ".lock"), owner = join(lock, "owner"), steal = join(this.directory, ".lock.steal");
    const token = `${process.pid}:${randomUUID()}`, deadline = Date.now() + LOCK_WAIT_MS;
    const age = (path: string) => { try { return Date.now() - statSync(path).mtimeMs; } catch { return -1; } };
    for (;;) {
      try {
        mkdirSync(lock, { mode: 0o700 });
        try { writeFileSync(owner, token, { flag: "wx", mode: 0o600 }); break; } catch { /* removed under us; contend again */ }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error("Knowledge store is busy");
        if (this.abandoned(lock, owner)) {
          try {
            mkdirSync(steal, { mode: 0o700 });
            try { if (this.abandoned(lock, owner)) rmSync(lock, { recursive: true, force: true }); } finally { rmSync(steal, { recursive: true, force: true }); }
            continue;
          } catch { if (age(steal) > STEAL_STALE_MS) rmSync(steal, { recursive: true, force: true }); }
        }
      }
      if (Date.now() >= deadline) throw new Error("Knowledge store is busy");
      pause(20);
    }
    try { return fn(); }
    finally { try { if (readFileSync(owner, "utf8") === token) rmSync(lock, { recursive: true, force: true }); } catch { /* no longer ours */ } }
  }
  private abandoned(lock: string, owner: string): boolean {
    let age: number;
    try { age = Date.now() - statSync(lock).mtimeMs; } catch { return false; }
    // A write holds the lock for milliseconds, so an old lock is abandoned
    // whoever its pid now belongs to (pid reuse after a reboot).
    if (age > LOCK_STALE_MS) return true;
    if (age < DEAD_OWNER_GRACE_MS) return false;
    try { const pid = Number(readFileSync(owner, "utf8").split(":")[0]); if (!Number.isInteger(pid) || pid <= 0) return false; process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  }
  private skipped: string[] = [];
  private uncertain = new Set<string>();
  private lastValid = new Map<string, number>();
  /** Event files that could not be read or validated in the last read; they are left in place. */
  skippedEvents(): string[] { return [...this.skipped]; }
  /** Records withheld because an unreadable event is newer than everything readable about them. */
  uncertainRecords(): string[] { return [...this.uncertain]; }
  private events(): KnowledgeEvent[] {
    this.checkDirectory(false);
    let files: string[]; try { files = readdirSync(this.directory).filter(x => /^\d{16}-.+\.json$/.test(x)).sort(); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    if (files.length > 100_000) throw new Error("Knowledge store exceeds read bound");
    // One unreadable event must not make every other record unavailable: it is
    // skipped, left on disk for inspection, and reported through skippedEvents().
    const skipped: string[] = [], events: KnowledgeEvent[] = [], lastValid = new Map<string, number>();
    for (const file of files) {
      try {
        const path = join(this.directory, file);
        const st = lstatSync(path);
        if (!st.isFile() || st.isSymbolicLink()) throw new Error("Unsafe knowledge event");
        const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const opened = fstatSync(fd);
          if (!opened.isFile() || opened.size > MAX_EVENT_BYTES) throw new Error("Unsafe or oversized knowledge event");
          const buffer = Buffer.alloc(opened.size + 1);
          let size = 0, count = 0;
          while (size < buffer.length && (count = readSync(fd, buffer, size, buffer.length - size, null)) > 0) size += count;
          if (size > opened.size) throw new Error("Knowledge event changed during read");
          const event = validateEvent(JSON.parse(buffer.subarray(0, size).toString("utf8")));
          if (event.record.scope !== this.scope) throw new Error("Knowledge event scope mismatch");
          events.push(event); lastValid.set(event.record.id, Number(file.slice(0, 16)));
        } finally { closeSync(fd); }
      } catch { skipped.push(file); }
    }
    this.skipped = skipped; this.lastValid = lastValid;
    return events;
  }
  /** Next sequence number: above every file that holds one, readable or not. */
  private nextSequence(): number {
    let highest = -1;
    try { for (const name of readdirSync(this.directory)) { const match = /^(\d{16})-/.exec(name); if (match) highest = Math.max(highest, Number(match[1])); } } catch { /* empty store */ }
    // Past 16 digits a file would no longer be read back: refuse instead of losing the write.
    if (!Number.isSafeInteger(highest + 1) || String(highest + 1).length > 16) throw new Error("Knowledge store sequence is exhausted; inspect the store directory");
    return highest + 1;
  }
  private current(): Map<string, KnowledgeRecord> {
    const out = new Map<string, KnowledgeRecord>();
    for (const event of this.events()) if (event.record.scope === this.scope && event.record.namespace === this.namespace) out.set(event.record.id, event.record);
    // The file name carries the record id. When the newest event of a record is
    // unreadable, an older revision must not be presented as current (it could
    // undo a correction or a deletion): that one record is withheld instead.
    const uncertain = new Set<string>();
    for (const file of this.skipped) {
      const match = /^(\d{16})-(.+)\.json$/.exec(file);
      if (match && !((this.lastValid.get(match[2]) ?? -1) > Number(match[1]))) { uncertain.add(match[2]); out.delete(match[2]); }
    }
    this.uncertain = uncertain;
    return out;
  }
  put(input: KnowledgeInput): KnowledgeRecord {
    if (input.id !== undefined) requireId(input.id);
    if (this.scope === "global" && !this.options.allowGlobal) throw new Error("Global knowledge mutation requires explicit approval");
    return this.lock(() => {
      const text = clean(input.text); if (!text || text.length > MAX_TEXT) throw new Error("Knowledge text must contain 1–20000 characters");
      const evidence = (input.evidence ?? []).map(e => ({ ref: clean(e.ref), ...(e.quote ? { quote: clean(e.quote) } : {}) }));
      if (input.status === "verified" && evidence.length === 0) throw new Error("Verified knowledge requires evidence");
      const records = this.current(), same = [...records.values()].find(r => !r.deleted && r.text === text && r.status === (input.status ?? "candidate") && r.kind === (input.kind ?? "fact"));
      if (same && !input.id) return same;
      if (input.id && this.uncertain.has(input.id)) throw new Error("Knowledge record has an unreadable newer event; inspect the store before writing it");
      const old = input.id ? records.get(input.id) : undefined;
      if (old?.deleted) throw new Error("Cannot resurrect tombstoned knowledge");
      if (old && input.expectedRevision !== old.revision) throw new Error("Expected revision does not match");
      if (!old && input.expectedRevision) throw new Error("Expected revision does not match");
      const now = new Date().toISOString(), record: KnowledgeRecord = { id: input.id ?? randomUUID(), revision: "", text, tags: [...new Set((input.tags ?? []).map(clean).filter(Boolean))].slice(0, 64), namespace: this.namespace, status: input.status ?? "candidate", kind: input.kind ?? "fact", evidence: evidence.slice(0, MAX_EVIDENCE), source: clean(input.source ?? "explicit"), scope: this.scope, createdAt: old?.createdAt ?? now, updatedAt: now, ...(old?.deleted ? {} : {}) };
      const revision = digest(JSON.stringify({ ...record, revision: old?.revision ?? "" })); record.revision = revision;
      this.append({ type: "put", record, revision, at: now }); return record;
    });
  }
  delete(id: string, expectedRevision: string): void { requireId(id); if (this.scope === "global" && !this.options.allowGlobal) throw new Error("Global knowledge mutation requires explicit approval"); this.lock(() => { const old = this.current().get(id); if (!old || old.deleted || old.revision !== expectedRevision) throw new Error("Expected revision does not match"); const now = new Date().toISOString(), revision = digest(id + now); this.append({ type: "tombstone", record: { ...old, deleted: true, updatedAt: now, revision }, revision, at: now }); }); }
  private append(event: KnowledgeEvent) { validateEvent(event); requireId(event.record.id); const file = join(this.directory, `${String(this.nextSequence()).padStart(16, "0")}-${event.record.id}.json`), tmp = `${file}.${randomUUID()}.tmp`; writeFileSync(tmp, JSON.stringify(event), { flag: "wx", mode: 0o600 }); renameSync(tmp, file); }
  read(id: string): KnowledgeRecord | undefined { requireId(id); const record = this.current().get(id); return record && !record.deleted ? record : undefined; }
  /** Capture one consistent projection of the event log. Callers may paginate
   * this array without rereading (and potentially mixing) later events. */
  snapshot(): KnowledgeRecord[] { return [...this.current().values()]; }
  page(snapshot: readonly KnowledgeRecord[], offset = 0, limit = 50): KnowledgeRecord[] {
    const start = Math.max(0, offset), count = Math.max(0, limit);
    return snapshot.filter(x => !x.deleted).slice(start, start + count);
  }
  listPage(snapshot: readonly KnowledgeRecord[], offset = 0, limit = 50): KnowledgeRecord[] { return this.page(snapshot, offset, limit); }
  list(limit = 50): KnowledgeRecord[] { return [...this.current().values()].filter(x => !x.deleted).slice(0, Math.min(MAX_READ, Math.max(0, limit))); }
  sources(limit = 50): PageIndexSource[] { return this.list(limit).map(r => ({ id: r.id, title: r.text.slice(0, 100), section: r.kind, text: r.text, revision: r.revision, status: r.status, evidence: r.evidence })); }
  readSource(id: string, maxChars = 4000): PageIndexSource | undefined { const r = this.read(id); return r && { id: r.id, title: r.text.slice(0, 100), section: r.kind, text: r.text.slice(0, Math.max(0, Math.min(maxChars, 20_000))), revision: r.revision, status: r.status, evidence: r.evidence }; }
}
export function openKnowledgeStore(options: StoreOptions): KnowledgeStore { return new KnowledgeStore(options); }

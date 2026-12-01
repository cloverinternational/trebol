/** Load a session store as ranker documents, skipping extension bookkeeping lines before parsing. */
import { closeSync, openSync, readSync } from "node:fs";
import { discoverHistoryFiles } from "../../../.pi/lib/tools/history-reader.ts";
import { historyDocs } from "../../../.pi/lib/tools/history-docs.ts";
import type { HistoryDoc } from "../../../.pi/lib/tools/history-rank.ts";

export interface CorpusDoc extends HistoryDoc { rawEnd: number }
export interface CorpusSession { id: string; cwd: string; started: string; file: string; messages: number }
const SKIP = Buffer.from('{"type":"custom"');

/** Complete lines of a file; lines that start with the bookkeeping prefix are dropped without being assembled. */
export function* messageLines(file: string): Generator<{ text: string; end: number }> {
  const fd = openSync(file, "r"), buf = Buffer.allocUnsafe(4 << 20);
  let carry: Buffer[] | null = null, skipping = false, pos = 0, n: number;
  try {
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) {
      let start = 0;
      while (start < n) {
        const nl = buf.indexOf(10, start), end = nl < 0 || nl >= n ? n : nl, last = end === n;
        if (carry === null && !skipping && end - start >= SKIP.length && buf.compare(SKIP, 0, SKIP.length, start, start + SKIP.length) === 0) skipping = true;
        if (!skipping && (last || carry)) (carry ??= []).push(Buffer.from(buf.subarray(start, end)));
        if (last) break;
        if (!skipping) {
          const line = carry ? Buffer.concat(carry) : buf.subarray(start, end);
          if (!(line.length >= SKIP.length && line.compare(SKIP, 0, SKIP.length, 0, SKIP.length) === 0) && line.length) yield { text: line.toString("utf8"), end: pos + nl + 1 };
        }
        carry = null; skipping = false; start = nl + 1;
      }
      pos += n;
    }
    if (carry && !skipping) { const line = Buffer.concat(carry); if (line.length) yield { text: line.toString("utf8"), end: pos }; }
  } finally { closeSync(fd); }
}

export async function loadCorpus(root: string): Promise<{ docs: CorpusDoc[]; sessions: Map<string, CorpusSession>; rawBytes: number }> {
  const budget = { maxTotalBytes: Number.MAX_SAFE_INTEGER, maxFiles: 1e9, maxDirectoryEntries: 1e9, maxDepth: 32 };
  const docs: CorpusDoc[] = [], sessions = new Map<string, CorpusSession>(); let base = 0;
  for await (const file of discoverHistoryFiles(root, budget)) {
    if (!file.endsWith(".jsonl")) continue;
    let session: CorpusSession | undefined, size = 0;
    for (const { text, end } of messageLines(file)) {
      size = end; let entry: any; try { entry = JSON.parse(text); } catch { continue; }
      if (!session) { if (entry.type !== "session") break; session = { id: entry.id, cwd: entry.cwd, started: entry.timestamp, file, messages: 0 }; sessions.set(session.id, session); continue; }
      if (entry.type === "message") session.messages++;
      for (const doc of historyDocs(session.id, entry)) docs.push({ ...doc, rawEnd: base + end });
    }
    base += (await import("node:fs")).statSync(file).size;
  }
  return { docs, sessions, rawBytes: base };
}

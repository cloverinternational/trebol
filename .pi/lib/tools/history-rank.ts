/**
 * Entry-level ranking for HistorySearch.
 *
 * One document is one session entry (a user or assistant text, a tool call's
 * arguments, a tool result's text, or the session title). Documents are fed in
 * a single streaming pass; only entries that contain at least one query term
 * are retained, so memory follows the number of hits, not the corpus.
 *
 * Every switch below exists so the evaluation can remove one behaviour at a
 * time (`tools/experiments/history-search`). Defaults are the shipped ones:
 * on the sealed set, any-term matching and BM25 each raised session nDCG@10,
 * while tool fields and a phrase tier did not, so those two are off.
 */
export type HistoryDocKind = "title" | "user" | "assistant" | "tool_call" | "tool_result";
export interface HistoryDoc { session: string; entry: string; kind: HistoryDocKind; tool?: string; ts?: string; text: string }
export interface RankOptions {
  /** "any": a session matches when any term occurs; "all": every term must occur somewhere in the session. */
  match?: "any" | "all";
  /** "bm25" or the legacy-style count of distinct terms, newest first. */
  scoring?: "bm25" | "coordinate";
  /** Entries containing the whole query as one phrase sort before the rest. Off by default: no measured benefit. */
  phraseFirst?: boolean;
  /** "prose" (default) is user/assistant text and titles; "all" also searches tool calls and tool results. */
  fields?: "prose" | "all";
  caseSensitive?: boolean;
  /** Retained hit entries; beyond it the result is flagged partial. */
  maxCandidates?: number;
  snippetContext?: number;
}
export interface RankedEntry { entry: string; kind: HistoryDocKind; tool?: string; ts?: string; score: number; phrase: boolean; terms: number; snippet: string }
export interface RankedSession { session: string; score: number; phrase: boolean; terms: number; entries: RankedEntry[] }
export interface RankResult { sessions: RankedSession[]; terms: string[]; docs: number; candidates: number; candidateLimit: boolean }

const STOP = new Set(["a", "an", "and", "are", "as", "at", "be", "by", "did", "do", "does", "for", "from", "has", "have", "how", "in", "is", "it", "its", "of", "on", "or", "that", "the", "this", "to", "was", "were", "what", "when", "where", "which", "who", "why", "will", "with"]);
const WORD = /[\p{L}\p{N}_]/u;

/** Query terms: whitespace-separated, outer punctuation stripped, de-duplicated; stopwords dropped unless nothing else is left. */
export function queryTerms(query: string, caseSensitive = false): string[] {
  const raw = (caseSensitive ? query : query.toLowerCase()).split(/\s+/).map((t) => t.replace(/^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu, "")).filter(Boolean);
  const unique = [...new Set(raw)];
  const kept = unique.filter((t) => !STOP.has(t.toLowerCase()) && [...t].length > 1);
  return (kept.length ? kept : unique).slice(0, 32);
}

/** Occurrences of `term` that start at a word boundary (so "licens" finds "license" but "rea" does not find "area"). */
export function countAtWordStart(text: string, term: string, limit = 255): { count: number; first: number } {
  let count = 0, first = -1, at = text.indexOf(term);
  while (at >= 0 && count < limit) {
    if (at === 0 || !WORD.test(text[at - 1])) { if (first < 0) first = at; count++; }
    at = text.indexOf(term, at + term.length);
  }
  return { count, first };
}

type Candidate = { session: string; entry: string; kind: HistoryDocKind; tool?: string; ts?: string; tf: number[]; length: number; phrase: boolean; snippet: string };

export function createHistoryRanker(query: string, options: RankOptions = {}) {
  const caseSensitive = Boolean(options.caseSensitive);
  const terms = queryTerms(query, caseSensitive);
  const phraseText = (caseSensitive ? query : query.toLowerCase()).trim().replace(/\s+/g, " ");
  const usePhrase = options.phraseFirst === true && terms.length > 1 && phraseText.length > 0;
  const fields = options.fields ?? "prose", maxCandidates = options.maxCandidates ?? 200_000, context = options.snippetContext ?? 120;
  const df = terms.map(() => 0), candidates: Candidate[] = [];
  let docs = 0, totalLength = 0, candidateLimit = false;

  function add(doc: HistoryDoc): void {
    if (fields === "prose" && (doc.kind === "tool_call" || doc.kind === "tool_result")) return;
    if (!doc.text || !terms.length) return;
    docs++; totalLength += doc.text.length;
    const text = caseSensitive ? doc.text : doc.text.toLowerCase();
    const tf: number[] = []; let any = false, first = -1;
    for (let i = 0; i < terms.length; i++) {
      const hit = countAtWordStart(text, terms[i]);
      tf.push(hit.count);
      if (hit.count) { any = true; df[i]++; if (first < 0 || hit.first < first) first = hit.first; }
    }
    if (!any) return;
    if (candidates.length >= maxCandidates) { candidateLimit = true; return; }
    let phrase = false;
    if (usePhrase) { const at = text.replace(/\s+/g, " ").indexOf(phraseText); phrase = at >= 0; if (phrase) first = Math.max(0, text.indexOf(terms[0])); }
    const start = Math.max(0, first - context), end = Math.min(doc.text.length, first + context * 2);
    candidates.push({ session: doc.session, entry: doc.entry, kind: doc.kind, tool: doc.tool, ts: doc.ts, tf, length: doc.text.length, phrase,
      snippet: (start ? "…" : "") + doc.text.slice(start, end).replace(/\s+/g, " ") + (end < doc.text.length ? "…" : "") });
  }

  function finish(): RankResult {
    const average = docs ? totalLength / docs : 1, k1 = 1.2, b = 0.75;
    const idf = df.map((n) => Math.log(1 + (docs - n + 0.5) / (n + 0.5)));
    const bySession = new Map<string, { seen: boolean[]; entries: RankedEntry[] }>();
    for (const c of candidates) {
      let score = 0, matched = 0;
      for (let i = 0; i < terms.length; i++) {
        if (!c.tf[i]) continue;
        matched++;
        score += options.scoring === "coordinate" ? 1 : idf[i] * (c.tf[i] * (k1 + 1)) / (c.tf[i] + k1 * (1 - b + b * c.length / average));
      }
      let group = bySession.get(c.session);
      if (!group) bySession.set(c.session, group = { seen: terms.map(() => false), entries: [] });
      c.tf.forEach((n, i) => { if (n) group!.seen[i] = true; });
      group.entries.push({ entry: c.entry, kind: c.kind, ...(c.tool ? { tool: c.tool } : {}), ...(c.ts ? { ts: c.ts } : {}), score, phrase: c.phrase, terms: matched, snippet: c.snippet });
    }
    const order = (a: RankedEntry, z: RankedEntry) => Number(z.phrase) - Number(a.phrase) || z.score - a.score || (z.ts ?? "").localeCompare(a.ts ?? "") || a.entry.localeCompare(z.entry);
    const sessions: RankedSession[] = [];
    for (const [session, group] of bySession) {
      if (options.match === "all" && !group.seen.every(Boolean)) continue;
      group.entries.sort(order);
      const best = group.entries[0];
      sessions.push({ session, score: best.score, phrase: best.phrase, terms: group.seen.filter(Boolean).length, entries: group.entries });
    }
    sessions.sort((a, z) => Number(z.phrase) - Number(a.phrase) || z.score - a.score || (z.entries[0].ts ?? "").localeCompare(a.entries[0].ts ?? "") || a.session.localeCompare(z.session));
    return { sessions, terms, docs, candidates: candidates.length, candidateLimit };
  }
  return { add, finish, terms };
}

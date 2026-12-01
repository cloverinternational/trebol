import { describe, expect, it } from "vitest";
import { countAtWordStart, createHistoryRanker, queryTerms, type HistoryDoc, type RankOptions } from "../../lib/tools/history-rank.ts";

const doc = (session: string, entry: string, text: string, kind: HistoryDoc["kind"] = "assistant", ts = "2026-01-01T00:00:00Z"): HistoryDoc => ({ session, entry, kind, text, ts });
const rank = (docs: HistoryDoc[], query: string, options: RankOptions = {}) => { const r = createHistoryRanker(query, options); docs.forEach((d) => r.add(d)); return r.finish(); };
const order = (docs: HistoryDoc[], query: string, options: RankOptions = {}) => rank(docs, query, options).sessions.map((s) => s.session);

describe("history ranker", () => {
  it("drops stopwords and punctuation but keeps a query made only of them", () => {
    expect(queryTerms("What is the layout of the USB?")).toEqual(["layout", "usb"]);
    expect(queryTerms("the of")).toEqual(["the", "of"]);
    expect(queryTerms("agent-mcp-old-viz.svg, render")).toEqual(["agent-mcp-old-viz.svg", "render"]);
  });
  it("matches a term only where a word starts", () => {
    expect(countAtWordStart("the area is real; rea tool and rea", "rea").count).toBe(3);
    expect(countAtWordStart("area", "rea").count).toBe(0);
    expect(countAtWordStart("agent-mcp viewer", "mcp").count).toBe(1);
  });
  it("returns a session when only some terms occur, and requires all of them in match:all", () => {
    const docs = [doc("a", "1", "the bitwig license check"), doc("b", "1", "offline activation of bitwig license verification"), doc("c", "1", "nothing relevant")];
    expect(order(docs, "bitwig license offline verification")).toEqual(["b", "a"]);
    expect(order(docs, "bitwig license offline verification", { match: "all" })).toEqual(["b"]);
  });
  it("collects all-terms across entries of one session in match:all", () => {
    const docs = [doc("a", "1", "pubkey for kevin"), doc("a", "2", "authorized_keys updated", "tool_result")];
    expect(order(docs, "kevin authorized_keys", { match: "all", fields: "all" })).toEqual(["a"]);
    expect(order(docs, "kevin authorized_keys", { match: "all", fields: "prose" })).toEqual([]);
  });
  it("weights a rare term above a common one (BM25), unlike the coordinate count", () => {
    const docs = [doc("rare", "1", "the ventoy stick", "assistant", "2026-01-01T00:00:00Z"), ...Array.from({ length: 30 }, (_, i) => doc(`c${i}`, "1", "the script ran", "assistant", `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00Z`))];
    expect(order(docs, "script ventoy")[0]).toBe("rare");
    expect(order(docs, "script ventoy", { scoring: "coordinate" })[0]).toBe("c29");
  });
  it("prefers a short focused entry to a long one with the same hits", () => {
    const docs = [doc("long", "1", "quokka " + "filler ".repeat(4000)), doc("short", "1", "quokka linker failed")];
    expect(order(docs, "quokka")).toEqual(["short", "long"]);
  });
  it("puts a whole-phrase hit first unless the phrase tier is off", () => {
    const docs = [doc("spread", "1", "work work work background background bar"), doc("phrase", "1", "x ".repeat(300) + "the background work bar " + "y ".repeat(300))];
    expect(order(docs, "background work bar", { phraseFirst: true })[0]).toBe("phrase");
    expect(order(docs, "background work bar")[0]).toBe("spread");
  });
  it("searches tool calls and results only when fields is all", () => {
    const docs = [doc("t", "1", "error: quokka linker failed", "tool_result"), doc("p", "1", "we saw a quokka")];
    expect(order(docs, "quokka", { fields: "all" }).sort()).toEqual(["p", "t"]);
    expect(order(docs, "quokka")).toEqual(["p"]);
  });
  it("orders entries inside a session and names them", () => {
    const r = rank([doc("a", "e1", "ventoy"), doc("a", "e2", "ventoy ventoy partitions script"), doc("a", "e3", "unrelated")], "ventoy partitions");
    expect(r.sessions[0].entries.map((e) => e.entry)).toEqual(["e2", "e1"]);
    expect(r.sessions[0].entries[0].snippet).toContain("partitions");
  });
  it("is deterministic under ties: newest first, then id", () => {
    const docs = [doc("b", "1", "okapi", "assistant", "2026-01-02T00:00:00Z"), doc("a", "1", "okapi", "assistant", "2026-01-02T00:00:00Z"), doc("c", "1", "okapi", "assistant", "2026-01-03T00:00:00Z")];
    expect(order(docs, "okapi")).toEqual(["c", "a", "b"]);
    expect(order([...docs].reverse(), "okapi")).toEqual(["c", "a", "b"]);
  });
  it("flags the candidate limit instead of silently dropping hits", () => {
    const r = rank(Array.from({ length: 5 }, (_, i) => doc(`s${i}`, "1", "okapi")), "okapi", { maxCandidates: 3 });
    expect(r.candidateLimit).toBe(true); expect(r.candidates).toBe(3);
  });
});

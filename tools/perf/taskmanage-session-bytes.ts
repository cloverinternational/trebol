/**
 * Bytes TaskManage appends to a Pi session for one scripted run.
 *
 *   npx vite-node tools/perf/taskmanage-session-bytes.ts [toolCalls=100]
 *
 * Real `registerTaskManage` + `registerTaskHooks` (production wiring), a fake
 * `appendEntry` that stores entries in Pi's `{type: "custom", customType}`
 * shape. Run it on two checkouts to compare builds.
 */
import { runScriptedSession } from "../../packages/tools/taskmanage/test/fixtures/session-bytes.ts";

const toolCalls = Number(process.argv[2]) || 100;
const run = await runScriptedSession(toolCalls);
const rows = Object.keys(run.bytes).sort().map(type => ({
  type, entries: run.counts[type], bytes: run.bytes[type],
  bytesPerToolResult: Math.round(run.bytes[type] / run.toolResults),
}));
console.log(JSON.stringify({ toolResults: run.toolResults, rows, totalBytes: rows.reduce((sum, row) => sum + row.bytes, 0) }, null, 2));

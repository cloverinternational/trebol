import { onAgentSettled } from "../../.pi/lib/runtime/agent-settled.ts";
import { consultWithPi } from "../../.pi/lib/context/context-consult.ts";
import { loadSessionEvidence, reviewOneCandidate } from "../../.pi/lib/state/candidate-memory-review.ts";
import { modelId, resolveMemoryModel } from "../../.pi/lib/state/memory-model.ts";

export const CANDIDATE_REVIEW_ENTRY = "pi-swarm-candidate-memory-review";
const registered = new WeakSet<object>();

export default function candidateMemoryReview(pi: any, deps = { consult: consultWithPi }): void {
  if (registered.has(pi)) return;
  registered.add(pi);
  let generation = 0;
  let busy: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let ctx: any;
  const attempted = new Set<string>();
  let sessionModel: string | undefined;
  const cancel = () => { generation++; controller?.abort(); controller = undefined; busy = undefined; };
  pi.on("session_start", (_event: unknown, next: any) => { cancel(); attempted.clear(); ctx = next; sessionModel = modelId(next?.model); });
  pi.on("model_select", (event: any) => { sessionModel = modelId(event?.model) ?? sessionModel; });
  pi.on("session_switch", (_event: unknown, next: any) => { cancel(); attempted.clear(); ctx = next; });
  pi.on("session_before_switch", cancel);
  pi.on("session_before_fork", cancel);
  pi.on("session_shutdown", cancel);
  pi.registerCommand("memory-review", { description: "Review one pending candidate memory", handler: async (_args: string, commandCtx: any) => { ctx = commandCtx; await run(ctx); } });
  const run = (current: any): Promise<void> => {
    if (process.env.PI_SWARM_SUBAGENT === "1" || busy) return busy ?? Promise.resolve();
    ctx = current;
    const own = generation, ctrl = new AbortController(); controller = ctrl;
    const job = async () => {
      let settings: unknown;
      try { settings = pi.getSettings?.(); } catch { settings = undefined; }
      const { model: modelName } = resolveMemoryModel({ purpose: "review", settings, sessionModel: modelId(current?.model) ?? sessionModel });
      // Background review is optional: with no override and no active model there is nothing to consult.
      if (!modelName) return;
      const [provider, id] = modelName.split("/");
      const resolved = provider && id ? current.modelRegistry?.find?.(provider, id) : undefined;
      const outcome = await reviewOneCandidate({ cwd: current.cwd, ctx: current, model: current.modelRegistry ? resolved : modelName,
        signal: ctrl.signal, generation: own, currentGeneration: () => generation,
        attempted, deps: { pi, consult: deps.consult, loadSource: (ref, sourceCtx) => loadSessionEvidence(ref, sourceCtx) } });
      if (own !== generation || ctrl.signal.aborted) return;
      pi.appendEntry(CANDIDATE_REVIEW_ENTRY, { version: 1, outcome });
    };
    const promise = job().catch(() => {}).finally(() => { if (generation === own) { busy = undefined; controller = undefined; } });
    busy = promise; return promise;
  };
  onAgentSettled(pi, (_event: unknown, settledCtx: any) => run(settledCtx));
}

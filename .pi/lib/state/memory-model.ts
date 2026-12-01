/**
 * Model resolution for the memory consultation children (`recall`/`ask` and `offer`/
 * candidate review). Each child is a separate `pi` process, so it needs a concrete
 * `provider/id` string. The session's active model, an explicit settings override and
 * the environment are the only sources.
 *
 * There is deliberately no built-in provider/model fallback: `ctx.model` is a `Model`
 * object (not a string), so a naive `env || ctx.model || "<alias>"` sends
 * `[object Object]` as `--model` or, when the context has no model yet, silently runs
 * on a hardcoded alias. When that alias is not served by the gateway every
 * consultation fails with the misleading "did not call memory_select" diagnostic.
 */

export type MemoryModelPurpose = "retrieval" | "review";
export type MemoryModelSource = "env" | "settings" | "session" | "none";

const ENV_KEY: Record<MemoryModelPurpose, string> = {
  retrieval: "PI_SWARM_MEMORY_RETRIEVAL_MODEL",
  review: "PI_SWARM_MEMORY_REVIEW_MODEL",
};

/** Settings keys under `memory`, most specific first. `memory.model` applies to both purposes. */
const SETTINGS_KEYS: Record<MemoryModelPurpose, string[]> = {
  retrieval: ["retrievalModel", "model"],
  review: ["reviewModel", "model"],
};

/**
 * `provider/id` for a `Model` object, an already-qualified string, or `undefined`.
 * Never returns `[object Object]`.
 */
export function modelId(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const model = value as { provider?: unknown; id?: unknown; modelId?: unknown };
  const provider = typeof model.provider === "string" && model.provider.trim() ? model.provider.trim() : undefined;
  const id = typeof model.id === "string" && model.id.trim() ? model.id.trim()
    : typeof model.modelId === "string" && model.modelId.trim() ? model.modelId.trim() : undefined;
  if (provider && id) return `${provider}/${id}`;
  return id;
}

export interface MemoryModelInput {
  purpose: MemoryModelPurpose;
  /** Defaults to `process.env`; injected in tests. */
  env?: Record<string, string | undefined>;
  /** Effective settings (`pi.getSettings()`); unknown keys are preserved by the loader. */
  settings?: unknown;
  /** `ctx.model` (`Model` object) or an already-qualified string. */
  sessionModel?: unknown;
}

export interface MemoryModelResolution {
  model?: string;
  source: MemoryModelSource;
}

/**
 * Resolution order: environment override, then `memory.<purpose>Model` /
 * `memory.model` from settings, then the session's active model. Never a built-in alias.
 */
export function resolveMemoryModel(input: MemoryModelInput): MemoryModelResolution {
  const env = input.env ?? process.env;
  const fromEnv = modelId(env[ENV_KEY[input.purpose]]);
  if (fromEnv) return { model: fromEnv, source: "env" };

  const memory = (input.settings as { memory?: Record<string, unknown> } | undefined)?.memory;
  if (memory && typeof memory === "object") {
    for (const key of SETTINGS_KEYS[input.purpose]) {
      const value = modelId(memory[key]);
      if (value) return { model: value, source: "settings" };
    }
  }

  const session = modelId(input.sessionModel);
  if (session) return { model: session, source: "session" };
  return { source: "none" };
}

/** Actionable hint for the error shown when no model resolves. */
export function memoryModelHint(purpose: MemoryModelPurpose): string {
  return `set "memory.${SETTINGS_KEYS[purpose][0]}" (or "memory.model") in settings.json, or ${ENV_KEY[purpose]}`;
}

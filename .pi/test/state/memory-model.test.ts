import { describe, expect, it } from "vitest";
import { memoryModelHint, modelId, resolveMemoryModel } from "../../lib/state/memory-model.ts";

describe("memory consultation model resolution", () => {
  it("turns a Model object into provider/id and never into [object Object]", () => {
    expect(modelId({ provider: "clover-plexus", id: "glm-5p3-flash" })).toBe("clover-plexus/glm-5p3-flash");
    expect(modelId({ provider: "single", id: "model" })).toBe("single/model");
    expect(modelId({ id: "unqualified" })).toBe("unqualified");
    expect(modelId("clover-plexus/glm-5p3-flash")).toBe("clover-plexus/glm-5p3-flash");
    expect(modelId("  spaced/model  ")).toBe("spaced/model");
    expect(modelId(undefined)).toBeUndefined();
    expect(modelId({})).toBeUndefined();
    expect(modelId(42)).toBeUndefined();
    expect(String(modelId({ provider: "a", id: "b" }))).not.toContain("[object");
  });

  it("prefers the environment override over settings and the session model", () => {
    const resolved = resolveMemoryModel({
      purpose: "retrieval",
      env: { PI_SWARM_MEMORY_RETRIEVAL_MODEL: "env/model" },
      settings: { memory: { retrievalModel: "settings/model" } },
      sessionModel: { provider: "session", id: "model" },
    });
    expect(resolved).toEqual({ model: "env/model", source: "env" });
  });

  it("uses memory.retrievalModel, then the shared memory.model, before the session model", () => {
    expect(resolveMemoryModel({
      purpose: "retrieval",
      env: {},
      settings: { memory: { retrievalModel: "settings/retrieval", model: "settings/shared" } },
      sessionModel: "session/model",
    })).toEqual({ model: "settings/retrieval", source: "settings" });

    expect(resolveMemoryModel({
      purpose: "retrieval",
      env: {},
      settings: { memory: { model: "settings/shared" } },
      sessionModel: "session/model",
    })).toEqual({ model: "settings/shared", source: "settings" });

    expect(resolveMemoryModel({
      purpose: "review",
      env: {},
      settings: { memory: { reviewModel: "settings/review" } },
      sessionModel: "session/model",
    })).toEqual({ model: "settings/review", source: "settings" });
  });

  it("falls back to the active session model when nothing is configured", () => {
    expect(resolveMemoryModel({
      purpose: "retrieval",
      env: {},
      settings: {},
      sessionModel: { provider: "clover-plexus", id: "glm-5p3-flash" },
    })).toEqual({ model: "clover-plexus/glm-5p3-flash", source: "session" });
  });

  it("never invents a provider alias when no model is available", () => {
    expect(resolveMemoryModel({ purpose: "retrieval", env: {}, settings: {}, sessionModel: undefined }))
      .toEqual({ source: "none" });
    expect(resolveMemoryModel({ purpose: "retrieval", env: {}, settings: { memory: {} }, sessionModel: {} }))
      .toEqual({ source: "none" });
  });

  it("keeps the retrieval and review environment keys separate", () => {
    expect(resolveMemoryModel({
      purpose: "retrieval",
      env: { PI_SWARM_MEMORY_REVIEW_MODEL: "review/only" },
      sessionModel: "session/model",
    })).toEqual({ model: "session/model", source: "session" });
    expect(resolveMemoryModel({
      purpose: "review",
      env: { PI_SWARM_MEMORY_REVIEW_MODEL: "review/only" },
    })).toEqual({ model: "review/only", source: "env" });
  });

  it("names the settings key in the failure hint", () => {
    expect(memoryModelHint("retrieval")).toContain("memory.retrievalModel");
    expect(memoryModelHint("review")).toContain("memory.reviewModel");
    expect(memoryModelHint("review")).toContain("PI_SWARM_MEMORY_REVIEW_MODEL");
  });
});

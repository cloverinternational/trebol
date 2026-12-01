import { describe, expect, it } from "vitest";
import { TaskManager, type JournalEntry } from "../src/task-manage.js";

const questions = [{ id: "accept", text: "Is it verified?" }];
const create = (key: string, subject: string) => ({ key, op: "create" as const, subject, questions });

describe("TaskManage create keys", () => {
  it("replays an identical create and returns the same task", () => {
    const manager = new TaskManager();
    const first = manager.execute({ operations: [create("k", "Write the parser")] });
    const again = manager.execute({ operations: [create("k", "Write the parser")] });
    expect(again.status).toBe("succeeded");
    expect((again.results[0].data as any).task.id).toBe((first.results[0].data as any).task.id);
    expect(manager.snapshot().tasks).toHaveLength(1);
  });

  it("rejects the same create key with a different payload as idempotency_conflict", () => {
    const manager = new TaskManager();
    manager.execute({ operations: [create("k", "Write the parser")] });
    const conflict = manager.execute({ operations: [create("k", "Write the lexer")] });
    expect(conflict.status).toBe("failed");
    expect(conflict.results[0].error).toMatchObject({ code: "idempotency_conflict", retryable: false });
    expect(conflict.results[0].error?.message).toContain("task 1");
    expect(manager.snapshot().tasks.map(task => task.subject)).toEqual(["Write the parser"]);
  });

  it("compares subject and questions for tasks persisted before fingerprints", () => {
    const manager = new TaskManager();
    manager.restore({ nextId: 2, keys: { k: "1" }, tasks: [{ id: "1", subject: "Write the parser", status: "pending", priority: "medium", dependsOn: [], notes: [], questions, createdAt: "x", updatedAt: "x" }] });
    expect(manager.execute({ operations: [create("k", "Write the parser")] }).status).toBe("succeeded");
    expect(manager.execute({ operations: [create("k", "Write the lexer")] }).results[0].error?.code).toBe("idempotency_conflict");
  });

  it("does not treat an update's key as a create key", () => {
    const manager = new TaskManager();
    manager.execute({ operations: [create("first", "Write the parser")] });
    expect(manager.execute({ operations: [{ key: "note", op: "update", taskId: "1", addNote: "progress" }] }).status).toBe("succeeded");
    // The alias still resolves to the task it updated…
    expect((manager.execute({ operations: [{ key: "g", op: "get", taskId: { ref: "note" } }] }).results[0].data as any).task.id).toBe("1");
    // …but it never created anything, so a create may use it.
    const created = manager.execute({ operations: [create("note", "Write the lexer")] });
    expect(created.status).toBe("succeeded");
    expect((created.results[0].data as any).task.id).toBe("2");
    // From then on it is that task's create key.
    expect((manager.execute({ operations: [create("note", "Write the lexer")] }).results[0].data as any).task.id).toBe("2");
    expect(manager.execute({ operations: [create("note", "Something else")] }).results[0].error?.code).toBe("idempotency_conflict");
  });

  it("keeps create-key identity across a journal replay", () => {
    const entries: JournalEntry[] = [];
    const manager = new TaskManager(entry => entries.push(entry));
    manager.execute({ operations: [create("first", "Write the parser")] });
    manager.execute({ operations: [{ key: "note", op: "update", taskId: "1", addNote: "progress" }] });
    const restored = new TaskManager();
    restored.rehydrate(entries);
    expect(restored.execute({ operations: [create("first", "Different")] }).results[0].error?.code).toBe("idempotency_conflict");
    expect(restored.execute({ operations: [create("note", "Write the lexer")] }).status).toBe("succeeded");
  });

  it("an update alias never displaces another task's create key", () => {
    const manager = new TaskManager();
    manager.execute({ operations: [create("k", "Write the parser")] });
    manager.execute({ operations: [create("o", "Write the lexer")] });
    // The same word used as a per-call alias on a different task…
    expect(manager.execute({ operations: [{ key: "k", op: "update", taskId: "2", addNote: "progress" }] }).status).toBe("succeeded");
    // …must not turn a retried create into a second task.
    const retried = manager.execute({ operations: [create("k", "Write the parser")] });
    expect((retried.results[0].data as any).task.id).toBe("1");
    expect(manager.snapshot().tasks).toHaveLength(2);
    expect(manager.execute({ operations: [create("k", "Something else")] }).results[0].error?.code).toBe("idempotency_conflict");
  });

  it("an alias used inside its own batch still resolves to the updated task", () => {
    const manager = new TaskManager();
    manager.execute({ operations: [create("k", "Write the parser"), create("o", "Write the lexer")] });
    const batch = manager.execute({ operations: [{ key: "k", op: "update", taskId: "2", addNote: "one" }, { key: "g", op: "get", taskId: { ref: "k" } }] });
    expect((batch.results[1].data as any).task.id).toBe("2");
  });

  it("a retried create still finds a task persisted before createKey when an alias hides it", () => {
    const manager = new TaskManager();
    manager.restore({ nextId: 3, keys: { k: "1" }, tasks: [
      { id: "1", subject: "Write the parser", status: "pending", priority: "medium", dependsOn: [], notes: [], questions, createdAt: "x", updatedAt: "x" },
      { id: "2", subject: "Write the lexer", status: "pending", priority: "medium", dependsOn: [], notes: [], questions, createdAt: "x", updatedAt: "x", createKey: "o" }] });
    manager.execute({ operations: [{ key: "k", op: "update", taskId: "2", addNote: "progress" }] });
    expect((manager.execute({ operations: [create("k", "Write the parser")] }).results[0].data as any).task.id).toBe("1");
    expect(manager.snapshot().tasks).toHaveLength(2);
  });

  it("an atomic batch that fails leaves create keys as they were", () => {
    const manager = new TaskManager();
    manager.execute({ operations: [create("k", "Write the parser")] });
    const failed = manager.execute({ mode: "atomic", operations: [create("n", "Write the lexer"), { key: "x", op: "update", taskId: "999", addNote: "no" }] });
    expect(failed.status).toBe("failed");
    expect(manager.snapshot().tasks).toHaveLength(1);
    expect((manager.execute({ operations: [create("n", "Write the lexer")] }).results[0].data as any).task.id).toBe("2");
  });
});

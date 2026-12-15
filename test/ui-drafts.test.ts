import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { answerKey, clearDraft, loadDraft, mergeDraft, pruneAnswerDrafts, saveDraft } from "../ui/src/drafts.ts";

/** A Map behind the Storage interface: node has no localStorage. */
function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
  };
}

describe("answer drafts", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", { value: memoryStorage(), configurable: true });
  });
  afterEach(() => {
    Reflect.deleteProperty(globalThis, "localStorage");
  });

  it("restores saved answers over the fresh form, but only for fields the form still has", () => {
    const base = { amount: "", note: "preset", nested: { a: "", b: "" } };
    const saved = { amount: "42", gone: "x", nested: { a: "typed", c: "x" }, note: 7 };
    expect(mergeDraft(base, saved)).toEqual({ amount: "42", note: "preset", nested: { a: "typed", b: "" } });
    // A field that changed shape keeps its fresh value.
    expect(mergeDraft({ nested: { a: "" } }, { nested: "flat" })).toEqual({ nested: { a: "" } });
    expect(mergeDraft(base, undefined)).toBe(base);
    expect(mergeDraft(base, ["x"])).toBe(base);
  });

  it("saves what was typed, forgets an untouched form, and clears after sending", () => {
    const key = answerKey("a1");
    saveDraft(key, { q: "half" }, { q: "" });
    expect(loadDraft(key)).toEqual({ q: "half" });
    saveDraft(key, { q: "" }, { q: "" });
    expect(loadDraft(key)).toBeUndefined();
    saveDraft(key, { q: "again" }, { q: "" });
    clearDraft(key);
    expect(loadDraft(key)).toBeUndefined();
  });

  it("prunes answers for items no longer open, and leaves other keys alone", () => {
    saveDraft(answerKey("open"), { q: "1" }, { q: "" });
    saveDraft(answerKey("done"), { q: "2" }, { q: "" });
    localStorage.setItem("rudimentary-review-done", "{}");
    pruneAnswerDrafts(["open"]);
    expect(loadDraft(answerKey("open"))).toEqual({ q: "1" });
    expect(loadDraft(answerKey("done"))).toBeUndefined();
    expect(localStorage.getItem("rudimentary-review-done")).toBe("{}");
  });

  it("works without storage at all", () => {
    Reflect.deleteProperty(globalThis, "localStorage");
    expect(loadDraft(answerKey("x"))).toBeUndefined();
    expect(() => {
      saveDraft(answerKey("x"), { q: "1" }, { q: "" });
      clearDraft(answerKey("x"));
      pruneAnswerDrafts([]);
    }).not.toThrow();
  });
});

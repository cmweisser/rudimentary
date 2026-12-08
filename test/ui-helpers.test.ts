import { describe, expect, it } from "vitest";
import { journalKey, stateColor } from "../ui/src/names.ts";

describe("dashboard helpers", () => {
  it("gives a state name the same colour every time, and spreads names over the palette", () => {
    expect(stateColor("gate")).toBe(stateColor("gate"));
    expect(stateColor("gate")).toMatch(/^var\(--color-[a-z]+-500\)$/);
    const names = ["ci", "ci-triage", "offer-rerun", "rerun", "conflicts", "gate", "prepare", "merge", "test-sense", "code-review", "decide", "post", "reviewed", "closed"];
    expect(new Set(names.map(stateColor)).size).toBeGreaterThanOrEqual(6);
  });

  it("reads a journal key's phase, operation and name", () => {
    expect(journalKey("run/2:step:agent:factorio#2063 ci-triage")).toEqual({ phase: "run", op: "step", name: "agent:factorio#2063 ci-triage" });
    expect(journalKey("enter/0:step:sessions")).toEqual({ phase: "enter", op: "step", name: "sessions" });
    expect(journalKey("run/1:wait:signal:ci-triage").op).toBe("wait");
    expect(journalKey("odd")).toEqual({ phase: "", op: "", name: "odd" });
  });
});

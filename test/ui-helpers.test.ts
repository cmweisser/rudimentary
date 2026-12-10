import { describe, expect, it } from "vitest";
import { dataDiff, journalKey, parseTranscript, promptLegend, stateColor } from "../ui/src/names.ts";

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

  it("reads ais's transcript into blocks of text, tool calls and results; anything else is not parsed", () => {
    const t = ["", "── you  11:32:26", "# Check the plan", "", "Read it.", "", "── agent  11:35:56", "  → read {\"path\":\"plan.md\"}", "  ← # Plan", "Verdict: reject.", ""].join("\n");
    expect(parseTranscript(t)).toEqual([
      { who: "you", at: "11:32:26", items: [{ kind: "text", text: "# Check the plan\n\nRead it." }] },
      {
        who: "agent",
        at: "11:35:56",
        items: [
          { kind: "call", text: 'read {"path":"plan.md"}' },
          { kind: "result", text: "# Plan" },
          { kind: "text", text: "Verdict: reject." },
        ],
      },
    ]);
    expect(parseTranscript("just a log line\nanother")).toBeNull();
  });

  it("says which top-level keys of the data changed", () => {
    expect(dataDiff({ a: 1, b: [1], c: "x" }, { a: 1, b: [1, 2], d: true })).toEqual([
      { key: "b", kind: "changed", before: [1], after: [1, 2] },
      { key: "c", kind: "removed", before: "x" },
      { key: "d", kind: "added", after: true },
    ]);
    expect(dataDiff("x", "y")).toEqual([{ key: "(data)", kind: "changed", before: "x", after: "y" }]);
  });

  it("lists a prompt's templates in order, with their variables", () => {
    expect(
      promptLegend([{ text: "a", template: "t" }, { text: "b", template: "t", var: "brief" }, { text: "\n" }, { text: "c", template: "rudimentary: maker protocol", var: "signal" }]),
    ).toEqual([
      { template: "t", vars: ["brief"] },
      { template: undefined, vars: [] },
      { template: "rudimentary: maker protocol", vars: ["signal"] },
    ]);
  });
});

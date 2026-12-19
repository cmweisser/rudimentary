import { describe, expect, it } from "vitest";
import { describeWorkflow } from "../src/core/queries.ts";
import { contractResearch } from "../examples/contract-research.ts";
import type { AnyWorkflow } from "../src/core/define.ts";
import type { Workflow } from "../ui/src/workflow.ts";
import { exitNames, fieldFlow, kindLabel, marksFor, uncontracted } from "../ui/src/flow.ts";

// The dashboard reads the workflow as /api/workflows serves it.
const wf = JSON.parse(JSON.stringify(describeWorkflow(contractResearch as unknown as AnyWorkflow))) as Workflow;
const field = (key: string) => fieldFlow(wf).find((f) => f.key === key);

describe("the workflow page's data flow", () => {
  it("lists input fields first, then data fields, each with the states that write and read it", () => {
    const keys = fieldFlow(wf).map((f) => f.key);
    expect(keys.slice(0, 3)).toEqual(["input.question", "input.market", "input.mode"]);
    expect(field("data.criteria")).toMatchObject({ source: "data", writers: ["scope"] });
    expect(field("data.criteria")?.readers).toContain("lanes");
    expect(field("input.question")?.writers).toEqual([]);
  });

  it("counts a state that writes a field and declares reading it as both", () => {
    const fb = field("data.feedback");
    expect(fb?.writers.length).toBeGreaterThan(0);
    expect(fb?.readers).toContain("scope");
    expect(fb?.note).toBeNull();
  });

  it("flags an input field no state reads", () => {
    expect(field("input.mode")?.note).toMatch(/no state declares reading it/);
  });

  it("names a move by its exits, and says what a state without a contract is", () => {
    expect(exitNames(wf, "scope", "lanes")).toEqual(["ready"]);
    expect(exitNames(wf, "done", "scope")).toEqual([]);
    const byName = (n: string) => wf.states.find((s) => s.name === n);
    expect(kindLabel(byName("scope") ?? wf.states[0]!)).toBe("agent step");
    expect(kindLabel(byName("done") ?? wf.states[0]!)).toBe("final");
    expect(uncontracted(wf)).toEqual([]);
  });

  it("marks writers over readers on the map", () => {
    const m = marksFor(wf, "data.criteria");
    expect(m.get("scope")).toBe("write");
    expect(m.get("lanes")).toBe("read");
  });
});

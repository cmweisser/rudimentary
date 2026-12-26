import { describe, expect, it } from "vitest";
import type { Json, Session, Visit } from "../ui/src/shapes.ts";
import { agentRuns, asked, fieldHistory, foldPath, heldBy, pathStops, reasonText, startedChildren, visitChanges } from "../ui/src/story.ts";

function visit(n: number, state: string, o: Partial<Visit> = {}): Visit {
  return {
    visit: n, state, current: false, enteredAt: n, enteredFrom: null, enteredBecause: "", enteredBy: "workflow", leftAt: null, leftTo: null,
    leftBecause: null, leftBy: null, enteredExit: null, leftExit: null, endedAt: null, enteredData: null, leftData: null, history: [], journal: [],
    waits: [], sessions: [], documents: [], attention: [], ...o,
  };
}

const session = (id: string, at: number, tags: Record<string, string> = {}): Session =>
  ({ id, routineId: "r", visit: 1, runner: "ais", description: `desc ${id}`, mode: "batch", status: "ended", exitCode: 0, attention: null, attentionAt: null, attachHint: null, startedAt: at, updatedAt: at, profile: "p", model: null, modelRequested: null, forkOf: null, resumes: null, tags, usage: null });

const signal = (id: string, key: string, data?: Json) => ({
  id, key, kind: "event", topic: "routine.signal", spec: { where: { name: id } }, status: "resolved", progress: null, createdAt: 0, resolvedAt: 1,
  result: { timedOut: false, value: { topic: "routine.signal", payload: { routineId: "r", name: id, ...(data === undefined ? {} : { data }) } } },
});

describe("the story view's derivations", () => {
  it("strips the exit (and a loop's name) from a reason", () => {
    expect(reasonText("broken: n is not positive", "broken", null)).toBe("n is not positive");
    expect(reasonText("approve", "approve", null)).toBe("");
    expect(reasonText("calibrate: approve", "approve", { kind: "loop", reads: [], writes: [], requires: null, exits: [], loop: { name: "calibrate", maxRounds: 2 } })).toBe("");
    expect(reasonText("by hand", null, null)).toBe("by hand");
  });

  it("diffs a visit's data, against the data now for the current visit", () => {
    expect(visitChanges(visit(1, "a", { enteredData: { x: 1 }, leftData: { x: 2 } }), {})).toEqual([{ key: "x", kind: "changed", before: 1, after: 2 }]);
    expect(visitChanges(visit(2, "b", { current: true, enteredData: { x: 2 } }), { x: 2, y: "new" })).toEqual([{ key: "y", kind: "added", after: "new" }]);
    expect(visitChanges(visit(3, "c", { enteredData: null, leftData: { x: 1 } }), {})).toBeNull();
  });

  it("tells, per field, which visits wrote it", () => {
    const visits = [
      visit(1, "a", { enteredData: { x: 0 }, leftData: { x: 1 } }),
      visit(2, "b", { enteredData: { x: 1 }, leftData: { x: 1, y: true } }),
      visit(3, "a", { current: true, enteredData: { x: 1, y: true } }),
    ];
    const h = fieldHistory(visits, { x: 5, y: true });
    expect(h.get("x")?.map((s) => [s.visit, s.kind, s.value])).toEqual([[0, "start", 0], [1, "changed", 1], [3, "changed", 5]]);
    expect(h.get("y")?.map((s) => s.visit)).toEqual([2]);
  });

  it("marks loops on the path", () => {
    expect(pathStops([visit(1, "a"), visit(2, "b"), visit(3, "a", { current: true })]).map((s) => [s.state, s.nth, s.again, s.current])).toEqual([
      ["a", 1, false, false], ["b", 1, false, false], ["a", 2, true, true],
    ]);
  });

  it("uses only explicit result links, even for an empty or null payload", () => {
    const v = visit(1, "loop", {
      sessions: [session("s1", 1, { role: "maker", round: "1" }), session("s2", 2, { role: "maker", round: "1" }), session("s3", 3, { role: "checker" })],
      journal: [
        { key: "run/3:step:agent:maker/id", result: "s1", at: 0 },
        { key: "run/3:step:agent:maker", result: "s1", at: 0 },
        { key: "run/4:step:agent:maker again", result: "s2", at: 0 },
        { key: "run/6:step:agent:checker", result: "s3", at: 0 },
      ],
      waits: [signal("w1", "run/2:wait:signal:maker-1", { findings: [] }), signal("w2", "run/5:wait:signal:checker-1")],
      agentResults: [
        { session: "s3", waitId: "w1", received: true },
        { session: "s1", waitId: "w1", received: false },
        { session: "s2", waitId: "w2", received: true },
      ],
      documents: [{ routineId: "r", name: "critique", version: 1, createdAt: 0, sha256: "", state: "loop", visit: 1, meta: { session: "s3" } }],
    });
    const runs = agentRuns(v, null);
    expect(runs.map((r) => [r.session.id, r.role, r.round, r.report])).toEqual([
      ["s1", "maker", "1", { status: "missing" }],
      ["s2", "maker", "1", { status: "received", signal: "w2", value: null }],
      ["s3", "checker", null, { status: "received", signal: "w1", value: { findings: [] } }],
    ]);
    delete v.agentResults;
    expect(agentRuns(v, null).map((r) => r.report.status)).toEqual(["unknown", "unknown", "unknown"]);
    expect(runs[2]?.documents.map((d) => d.name)).toEqual(["critique"]);
  });

  it("finds who answered a question, and the routines a visit started", () => {
    const v = visit(1, "ask", {
      attention: [{ id: "a1", routineId: "r", waitId: "w", kind: "approval", title: "Go?", body: "", options: ["yes", "no"], spec: null, status: "resolved", response: { decision: "yes", comment: "fine" }, createdAt: 0 }],
      history: [{ id: 1, at: 0, kind: "log", from: null, to: null, message: "Go?: yes — fine", by: "api:me" }],
      journal: [{ key: "run/0:step:start:lane:r/1", result: "child1", at: 0 }],
    });
    expect(asked(v)).toMatchObject([{ decision: "yes", comment: "fine", by: "api:me" }]);
    expect(startedChildren(v)).toEqual(["child1"]);
  });
});

describe("the path, folded", () => {
  const stops = (states: string[]) => states.map((state, i) => ({ visit: i + 1, state, nth: 1, current: i === states.length - 1, again: false }));
  const shape = (states: string[]) => foldPath(stops(states)).map((p) => (p.kind === "stop" ? p.stop.state : `(${p.states.join(" ")})x${String(p.rounds)}`));

  it("folds a run of states that repeats back to back into one loop", () => {
    expect(shape(["fetch", "ci", "conflicts", "tests", "ci", "conflicts", "tests", "ci", "conflicts", "tests", "review", "verdict"])).toEqual(["fetch", "(ci conflicts tests)x3", "review", "verdict"]);
  });

  it("keeps a path without returns as it is", () => {
    expect(shape(["plan", "review", "implement"])).toEqual(["plan", "review", "implement"]);
  });

  it("folds rounds that differ, and counts the rounds by the most-visited state", () => {
    expect(shape(["fetch", "ci", "tests", "add tests", "push", "fetch", "ci", "tests", "review", "verdict"])).toEqual(["(fetch ci tests add tests push)x2", "review", "verdict"]);
    expect(shape(["a", "b", "a", "b", "a", "done"])).toEqual(["(a b)x3", "done"]);
    expect(shape(["pr", "pr", "pr", "merge"])).toEqual(["(pr)x3", "merge"]);
    expect(shape(["plan", "pr", "merge", "pr", "handoff", "done"])).toEqual(["plan", "(pr merge)x2", "handoff", "done"]);
  });
});

describe("who held it", () => {
  it("splits the time between you, the agents and the rest, you first where they overlap", () => {
    // 0..100: you 10..30 and 25..40; agents 20..50 and 90..95.
    expect(heldBy([[10, 30], [25, 40]], [[20, 50], [90, 95]], 0, 100)).toEqual({ you: 30, agents: 15, other: 55 });
    expect(heldBy([[-5, 5]], [], 0, 10)).toEqual({ you: 5, agents: 0, other: 5 });
  });
});

import { describe, expect, it } from "vitest";
import { agentRows, effective, harnessesFor, mergeSeen, parseOverride, ranBySlot, sameModel, visitStates, withOverride } from "../ui/src/agents.ts";
import type { AgentManifest, SeenAgent, StateInfo } from "../ui/src/workflow.ts";

const at = (n: number) => ({ sessionId: `s${String(n)}`, routineId: "r", routineTitle: "R", visit: 1, at: n });
function seen(o: Partial<SeenAgent> & Pick<SeenAgent, "role">): SeenAgent {
  return {
    state: "plan",
    loop: null,
    slot: null,
    sessions: 1,
    routines: 1,
    setups: [{ profile: "claude-sandbox", model: "sonnet", runner: "local", count: 1 }],
    templates: [],
    starts: { new: 1, resume: 0, fork: 0 },
    latest: at(1),
    latestNew: at(1),
    ...o,
  };
}
const decl = (role: string, o: Partial<AgentManifest> = {}): AgentManifest => ({ role, label: null, profile: "claude-sandbox", model: "sonnet", fallback: [], templates: [], does: null, continues: null, ...o });
const state = (agents: AgentManifest[]): StateInfo => ({ name: "plan", title: "Plan", description: "", next: [], terminal: false, manual: false, agents });

describe("a state's agent rows", () => {
  it("puts what ran under the declared agent it was: by slot, by name, or the only one", () => {
    const ran = [
      seen({ role: "plan: planner", loop: { name: "plan", side: "maker" }, slot: "maker", latest: at(5) }),
      seen({ role: "plan: reviewer", loop: { name: "plan", side: "checker" }, slot: "checker" }),
      seen({ role: "helper", setups: [{ profile: "pi", model: "x", runner: "local", count: 2 }] }),
      seen({ role: "earlier", setups: [{ profile: "(not recorded)", model: "default", runner: "ais", count: 3 }] }),
      seen({ role: "other", state: "elsewhere" }),
    ];
    const rows = agentRows(state([decl("maker", { label: "planner" }), decl("checker", { model: "opus" }), decl("helper")]), ran);
    expect(rows.map((r) => [r.name, r.side, r.declared?.role ?? null, r.seen?.role ?? null])).toEqual([
      ["planner", "maker", "maker", "plan: planner"],
      ["checker", "checker", "checker", "plan: reviewer"],
      ["helper", null, "helper", "helper"],
      ["earlier", null, null, "earlier"],
    ]);
    const only = agentRows(state([decl("coder")]), [seen({ role: "turn" }), seen({ role: "coder again", slot: "coder", latest: at(9) })]);
    expect(only).toHaveLength(1);
    expect(only[0]?.seen?.sessions).toBe(2);
    expect(only[0]?.seen?.latest.at).toBe(9);
  });

  it("lists what ran without a declaration as its own rows, and declared agents that did not run", () => {
    const rows = agentRows(state([decl("a"), decl("b")]), [seen({ role: "c" })]);
    expect(rows.map((r) => [r.name, r.seen === null])).toEqual([
      ["a", true],
      ["b", true],
      ["c", false],
    ]);
  });

  it("merges groups of one agent: counts added, setups and templates combined", () => {
    const m = mergeSeen([
      seen({ role: "x", templates: [{ name: "t", count: 1 }], latestNew: at(2) }),
      seen({ role: "x", sessions: 2, starts: { new: 0, resume: 2, fork: 0 }, templates: [{ name: "t", count: 2 }], latest: at(4), latestNew: null }),
    ]);
    expect(m).toMatchObject({ sessions: 3, starts: { new: 1, resume: 2, fork: 0 }, templates: [{ name: "t", count: 3 }], setups: [{ count: 2 }], latestNew: { at: 2 }, latest: { at: 4 } });
  });
});

describe("choosing an agent's harness and model", () => {
  const profiles = [
    { name: "claude-research", harness: "claude", family: "research" },
    { name: "pi-research", harness: "pi", family: "research" },
    { name: "pi-ledger", harness: "pi", family: "ledger" },
  ];
  const slot = (key: string, profile: string) => ({ ...decl("x", { profile }), key, workflow: "w", state: "s", stateTitle: "S", via: null });

  it("offers the harnesses its profile's family has", () => {
    expect(harnessesFor(slot("s.x", "claude-research"), { profiles })).toEqual(["claude", "pi"]);
    expect(harnessesFor(slot("s.x", "pi-ledger"), { profiles })).toEqual(["pi"]);
    expect(harnessesFor(slot("s.x", "claude"), { profiles })).toEqual([]);
  });

  it("reads and sets choices; the agent's own wins over every agent's", () => {
    expect(parseOverride("pi/gpt-6.2-sol")).toEqual({ harness: "pi", model: "gpt-6.2-sol" });
    expect(parseOverride("")).toBeNull();
    const all = { "*": { harness: "claude", model: "opus" } };
    const both = withOverride(all, "s.x", { harness: "pi", model: "default" });
    expect(effective(slot("s.x", "pi-research"), both)).toEqual({ override: { harness: "pi", model: "default" }, from: "s.x" });
    expect(effective(slot("s.y", "pi-research"), both).from).toBe("*");
    expect(withOverride(both, "s.x", null)).toEqual(all);
  });
});

describe("what a routine's agents ran on", () => {
  it("numbers visits back from the current one, and counts sessions by agent", () => {
    // Newest first, as the API serves it; the oldest entries cut off.
    const states = visitStates(
      [
        { kind: "transition", to: "turn" },
        { kind: "log", to: null },
        { kind: "transition", to: "implement" },
      ],
      7,
    );
    expect([...states.entries()]).toEqual([
      [7, "turn"],
      [6, "implement"],
    ]);
    const s = (visit: number, slot: string, model: string, override = false) => ({ visit, profile: "pi-sandbox", model, modelRequested: model, tags: { slot, ...(override ? { override: "pi/x" } : {}) } });
    const ran = ranBySlot([s(6, "maker", "gpt-6.2-sol"), s(6, "maker", "gpt-6.2-sol"), s(7, "coder", "gpt-6-luna", true), s(5, "maker", "lost")], states);
    expect(ran.get("implement.maker")).toEqual([{ profile: "pi-sandbox", model: "gpt-6.2-sol", count: 2, override: false }]);
    expect(ran.get("turn.coder")).toEqual([{ profile: "pi-sandbox", model: "gpt-6-luna", count: 1, override: true }]);
    expect(ran.size).toBe(2);
  });
});

describe("sameModel", () => {
  it("matches what the harness reports against what was asked for", () => {
    expect(sameModel("gpt-6.2-sol", "openai/gpt-6.2-sol")).toBe(true);
    expect(sameModel("deepseek-flash", "deepseek/deepseek-flash")).toBe(true);
    expect(sameModel("mistral/deepseek-v4-1-flash-1017", "mistral/deepseek-v4-1-flash-1017")).toBe(true);
    expect(sameModel("openai/gpt-6.2-sol", "gpt-6.2-sol")).toBe(true);
    expect(sameModel("opus", "claude-opus-5-5")).toBe(true);
    expect(sameModel("sonnet", "sonnet")).toBe(true);
    expect(sameModel("deepseek-flash:high", "deepseek/deepseek-flash")).toBe(true);
  });

  it("still flags a fallback, and a provider that was asked for must match", () => {
    expect(sameModel("gpt-6.2-terra", "openai/gpt-6.1-terra")).toBe(false);
    expect(sameModel("deepseek/deepseek-v4-1-flash-1017", "mistral/deepseek-v4-1-flash-1017")).toBe(false);
    expect(sameModel("deepseek-flash", "mistral/deepseek-v4-1-flash-1017")).toBe(false);
    expect(sameModel("opus", "claude-sonnet-5-5")).toBe(false);
    expect(sameModel("sol", "openai/gpt-6.2-solar")).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { agentsSeen, EARLIER, roleOf } from "../src/core/agentsseen.ts";
import type { SessionRecord } from "../src/core/model.ts";
import type { PromptPart } from "../src/core/prompt.ts";

function session(p: Partial<SessionRecord> & Pick<SessionRecord, "id" | "visit" | "description">): SessionRecord {
  return {
    routineId: "r",
    runner: "local",
    ref: null,
    mode: "batch",
    status: "ended",
    exitCode: 0,
    attention: null,
    attentionAt: null,
    attachHint: null,
    startedAt: 0,
    updatedAt: 0,
    resumes: null,
    takeover: false,
    forkOf: null,
    profile: "claude-sandbox",
    model: null,
    modelRequested: null,
    cwd: null,
    usage: null,
    tags: {},
    ...p,
  };
}

describe("roleOf", () => {
  it("drops the routine's label and the round", () => {
    expect(roleOf("Rename the terms · plan: planner r2")).toBe("plan: planner");
    expect(roleOf("ledger 2026/10 · investigate 2")).toBe("investigate");
    expect(roleOf("review backend#62 · review")).toBe("review");
    expect(roleOf("coverage")).toBe("coverage");
  });
});

describe("agentsSeen", () => {
  const prompts: Record<string, PromptPart[]> = {
    p1: [{ text: "Plan ", template: "plan" }, { text: "x", template: "plan", var: "url" }, { text: "fmt", template: "formats/plan-loop" }],
    p2: [{ text: "Again ", template: "plan-recheck" }],
    c1: [{ text: "Check", template: "plan-check" }],
  };
  const seen = agentsSeen(
    [
      {
        id: "a",
        title: "Ticket A",
        visitStates: ["plan", "review", "turn"],
        sessions: [
          session({ id: "p1", visit: 1, description: "Ticket A · plan: planner r1", tags: { loop: "plan", role: "maker", round: "1" }, modelRequested: "sonnet", startedAt: 1 }),
          session({ id: "c1", visit: 1, description: "Ticket A · plan: reviewer r1", tags: { loop: "plan", role: "checker", round: "1" }, modelRequested: "opus", startedAt: 2 }),
          session({ id: "p2", visit: 1, description: "Ticket A · plan: planner r2", tags: { loop: "plan", role: "maker", round: "2" }, modelRequested: "sonnet", resumes: "p1", startedAt: 3 }),
          session({ id: "t", visit: 3, description: "Ticket A · coder", profile: "pi-sandbox", model: "gpt-6.2-sol", startedAt: 4 }),
          session({ id: "t2", visit: 3, description: "Ticket A · the coder again", profile: "pi-sandbox", tags: { slot: "coder" }, startedAt: 4.5 }),
          session({ id: "x", visit: 3, description: "take-over", takeover: true, startedAt: 5 }),
          session({ id: "o1", visit: 3, description: "turn Ticket A", profile: "", startedAt: 6 }),
          session({ id: "o2", visit: 3, description: "Ticket A", profile: "", startedAt: 7 }),
        ],
      },
      {
        id: "b",
        title: "Ticket B",
        visitStates: ["plan"],
        sessions: [session({ id: "p3", visit: 1, description: "Ticket B · plan: planner r1", tags: { loop: "plan", role: "maker", round: "1" }, modelRequested: "opus", startedAt: 10 })],
      },
    ],
    (id) => prompts[id] ?? null,
  );

  it("groups the sessions by state and role, a loop's maker first, and leaves take-overs out", () => {
    expect(seen.routines).toBe(2);
    expect(seen.agents.map((a) => [a.state, a.role, a.sessions, a.routines])).toEqual([
      ["plan", "plan: planner", 3, 2],
      ["plan", "plan: reviewer", 1, 1],
      ["turn", "coder", 1, 1],
      ["turn", "the coder again", 1, 1],
      ["turn", EARLIER, 2, 1],
    ]);
  });

  it("says what each role ran on and which templates its prompts were made of", () => {
    const planner = seen.agents[0];
    expect(planner?.setups.map((s) => [s.profile, s.model, s.count])).toEqual([
      ["claude-sandbox", "sonnet", 2],
      ["claude-sandbox", "opus", 1],
    ]);
    expect(planner?.templates).toEqual([
      { name: "plan", count: 1 },
      { name: "formats/plan-loop", count: 1 },
      { name: "plan-recheck", count: 1 },
    ]);
    expect(planner?.starts).toEqual({ new: 2, resume: 1, fork: 0 });
    expect(planner?.latest).toMatchObject({ sessionId: "p3", routineId: "b", visit: 1 });
    expect(seen.agents[1]?.latestNew).toMatchObject({ sessionId: "c1" });
    // A session with a slot is that declared agent, whatever its description; a loop's side is its slot.
    expect(seen.agents.map((a) => a.slot)).toEqual(["maker", "checker", null, "coder", null]);
    // No model asked for: the one it ran on.
    expect(seen.agents[2]?.setups[0]).toMatchObject({ profile: "pi-sandbox", model: "gpt-6.2-sol" });
  });
});

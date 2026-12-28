import { describe, expect, it } from "vitest";
import { eventBins, family, groupJobs, topicFlow } from "../ui/src/sysdata.ts";

const H = 3_600_000;

describe("the System pages' data", () => {
  it("groups jobs that are the same poll on different targets", () => {
    const job = (name: string, job = "github-pulls", space: string | null = null) => ({ name, job, description: "poll PRs", schedule: { every: "10m" }, space });
    const groups = groupJobs([job("a"), job("board", "github-project", "acme"), job("b"), job("c"), job("d", "github-pulls", "acme")]);
    expect(groups.map((g) => g.map((j) => j.name))).toEqual([["a", "b", "c"], ["board"], ["d"]]);
  });

  it("counts events per hour and family, oldest first", () => {
    const now = 10 * H;
    const bins = eventBins(
      [
        { topic: "routine.signal", at: now - 10 },
        { topic: "routine.transition", at: now - H - 5 },
        { topic: "github.pr", at: now - 10 },
        { topic: "github.pr", at: now - 5 * H },
      ],
      now,
      3,
    );
    expect(Object.fromEntries(bins)).toEqual({ routine: [0, 1, 1], github: [0, 0, 1] });
    expect(family("session.ended")).toBe("session");
  });

  it("draws who publishes and who listens, folding many jobs of one kind into one source", () => {
    const kinds = new Map([
      ["prs-a", "github-pulls"],
      ["prs-b", "github-pulls"],
      ["prs-c", "github-pulls"],
      ["acme:board", "github-project"],
    ]);
    const f = topicFlow(
      [
        { name: "github.pr", emittedBy: ["prs-a", "prs-b", "prs-c"].map((name) => ({ kind: "job", name })), consumedBy: [{ kind: "workflow", name: "review-pr" }] },
        { name: "github.ticket", emittedBy: [{ kind: "job", name: "acme:board" }], consumedBy: [{ kind: "workflow", name: "work-ticket" }] },
        { name: "github.issue", emittedBy: [], consumedBy: [] },
        { name: "job.failed", emittedBy: [{ kind: "job", name: "prs-a" }], consumedBy: [] },
      ],
      kinds,
    );
    expect(f.sources).toEqual([
      { key: "jobs:github-pulls", label: "github-pulls", count: 3 },
      { key: "job:acme:board", label: "acme:board", count: 1 },
    ]);
    expect(f.topics).toEqual(["github.pr", "github.ticket"]);
    expect(f.sinks.map((s) => s.label)).toEqual(["review-pr", "work-ticket"]);
    expect(f.edges).toContainEqual({ from: "jobs:github-pulls", to: "topic:github.pr" });
    expect(f.edges).toContainEqual({ from: "topic:github.ticket", to: "workflow:work-ticket" });
    expect(f.edges).toHaveLength(4);
    expect(f.quiet).toEqual(["job.failed"]);
  });
});

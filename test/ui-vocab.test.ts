import { describe, expect, it } from "vitest";
import { ageLevel, askKind, decisionIntro, groupWaits, hourBins, leadOf, optionNotes, routineTone, shortAge, shortLink } from "../ui/src/vocab.ts";

const H = 3_600_000;
const D = 24 * H;

describe("the dashboard's vocabulary", () => {
  it("ages: quiet under a day, warm up to a week, stale after", () => {
    expect(ageLevel(11 * H)).toBe("fresh");
    expect(ageLevel(4 * D)).toBe("warm");
    expect(ageLevel(20 * D)).toBe("stale");
    expect([shortAge(49 * 60_000), shortAge(11 * H), shortAge(4 * D + H)]).toEqual(["49m", "11h", "4d"]);
  });

  it("says what an item asks of you", () => {
    expect(["review", "input", "approval", "failure"].map((k) => askKind(k as "review"))).toEqual(["read", "answer", "decide", "failed"]);
  });

  it("gives a routine one tone: status first, then whose turn it is", () => {
    const r = (status: string, waits: string[], running = false) => ({ status, waiting: waits.map((kind) => ({ kind })), sessions: running ? [{ status: "running" }] : [] });
    expect(routineTone(r("failed", []))).toBe("bad");
    expect(routineTone(r("done", []))).toBe("ok");
    expect(routineTone(r("cancelled", []))).toBe("off");
    expect(routineTone(r("active", ["event", "input"]))).toBe("you");
    expect(routineTone(r("active", ["event"], true))).toBe("run");
    expect(routineTone(r("active", []))).toBe("run");
    expect(routineTone(r("active", ["event"]))).toBe("idle");
  });

  it("counts waits with the same label, yours first", () => {
    const g = groupWaits([
      { kind: "event", label: "event github.pr", since: 5 },
      { kind: "event", label: "event review.pr", since: 6 },
      { kind: "event", label: "event github.pr", since: 3 },
      { kind: "input", label: "your answers", since: 9 },
    ]);
    expect(g).toEqual([
      { label: "your answers", yours: true, count: 1, since: 9 },
      { label: "event github.pr", yours: false, count: 2, since: 3 },
      { label: "event review.pr", yours: false, count: 1, since: 6 },
    ]);
  });

  it("shortens GitHub links to repo and number", () => {
    expect(shortLink("https://github.com/gpwsoi/backend/pull/69")).toBe("backend #69");
    expect(shortLink("https://github.com/cmweisser/whatnow/issues/76")).toBe("whatnow #76");
    expect(shortLink("https://example.com/a")).toBe("example.com/a");
  });

  it("reads a body's first line as a link and a sentence", () => {
    expect(leadOf("[https://github.com/gpwsoi/backend/pull/69](https://github.com/gpwsoi/backend/pull/69) · The tests do not cover what the PR is for.\n\nmore")).toEqual({
      link: { href: "https://github.com/gpwsoi/backend/pull/69", label: "backend #69" },
      text: "The tests do not cover what the PR is for.",
    });
    expect(leadOf("## Heading\n\nJust **text** here")).toEqual({ link: null, text: "Just text here" });
  });

  it("takes each option's explanation from the body's bullets and leaves the rest", () => {
    const body = "Link · no CI\n\nNew commits start over. Or:\n\n- **go on without CI**: carry on as if CI were green.\n- **stop**: end this review.\n- other bullet";
    const { notes, rest } = optionNotes(body, ["go on without CI", "start over", "stop"]);
    expect(notes).toEqual({ "go on without CI": "carry on as if CI were green.", stop: "end this review." });
    expect(rest).toBe("Link · no CI\n\nNew commits start over. Or:\n\n- other bullet");
    expect(optionNotes("plain", ["a"])).toEqual({ notes: {}, rest: "plain" });
  });

  it("bins times into the last hours, oldest first", () => {
    const now = 100 * H;
    expect(hourBins([now - 10, now - H - 1, now - 3 * H, now - 30 * H, now + 5], now, 4)).toEqual([1, 0, 1, 1]);
  });

  it("trims a decision's intro to what the row does not already say", () => {
    expect(decisionIntro("[https://github.com/o/r/pull/1](https://github.com/o/r/pull/1) · no CI\n\nNew commits start over on their own. Or:")).toBe("New commits start over on their own.");
    expect(decisionIntro("Something went wrong.\n\nPick one.")).toBe("Something went wrong.\n\nPick one.");
  });
});

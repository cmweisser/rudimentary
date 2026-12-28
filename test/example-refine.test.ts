// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { describe, expect, it } from "vitest";
import { Assessment, MAX_ROUNDS, refineTicket, withBlock } from "../examples/refine-ticket.ts";
import { workflowSuite, type SuiteSpec } from "../src/app/suite.ts";
import { FakeExec, FakeRunner, scenario, testRuntime } from "../src/app/testing.ts";
import { githubWorld } from "../src/modules/github/testing/index.ts";
import { defineModule } from "../src/sdk/index.ts";

const URL = "https://github.com/acme/shop/issues/12";
const world = () => githubWorld({ issues: [{ url: URL, title: "Faster checkout", body: "Make checkout faster." }] });
const unclear = { verdict: "unclear", summary: "No acceptance criteria.", questions: [{ id: "target", question: "How fast is fast enough?", options: ["1s", "2s"] }] };
const clear = { verdict: "clear", summary: "Ready." };
const assessed = (questions = unclear.questions) => Assessment.parse({ ...unclear, questions });

const spec: SuiteSpec = {
  cases: {
    assess: [
      { name: "clear: schedule", answers: { turn: clear }, expect: { exit: "clear", patched: { round: 1 } } },
      { name: "unclear with rounds left: ask", data: { round: MAX_ROUNDS - 1 }, answers: { turn: unclear }, expect: { exit: "unclear", patched: { round: MAX_ROUNDS } } },
      { name: "unclear with the rounds used up: go ahead, flagged", data: { round: MAX_ROUNDS }, answers: { turn: unclear }, expect: { exit: "roundsUsedUp", patched: { flagged: true } } },
      { name: "unclear without questions: nothing to ask, go ahead", answers: { turn: { ...unclear, questions: [] } }, expect: { exit: "roundsUsedUp", patched: { flagged: true } } },
    ],
    questions: [
      {
        name: "the questions land in the issue and the answers in the data",
        data: { round: 1, assessment: assessed() },
        exec: world().exec,
        expect: { exit: "answered", runs: [`gh issue edit ${URL} --body-file -`] },
        // The explorer fills the form from its schema, so the answer varies by path; the question it answers must not.
        check: (paths) =>
          paths.flatMap((p) => {
            const answers = (p.patched as { answers?: { question: string }[] }).answers ?? [];
            return answers[0]?.question === "How fast is fast enough?" ? [] : [`answers recorded without the question: ${JSON.stringify(answers)}`];
          }),
      },
    ],
    schedule: [
      { name: "the assessment goes on the issue", data: { assessment: assessed() }, exec: world().exec, expect: { exit: "scheduled", runs: [`gh issue comment ${URL} --body-file -`] } },
      { name: "a flagged ticket says so", data: { assessment: assessed(), flagged: true }, exec: world().exec, expect: { exit: "scheduled", runs: [/rounds ran out/] } },
    ],
  },
  sampled: {
    questions: "it reads and edits the issue: the case says what GitHub holds",
    schedule: "it comments on the issue: the cases say what GitHub holds",
  },
};

describe("refine-ticket: the suite", () => {
  for (const t of workflowSuite(refineTicket, spec).tests()) {
    it.skipIf(t.skip !== undefined)(t.name, () => t.run(), 60_000);
  }
});

describe("refine-ticket: helpers", () => {
  it("the refinement block is replaced, not appended twice", () => {
    const once = withBlock("Body.", "round 1");
    expect(withBlock(once, "round 2")).toBe(withBlock("Body.", "round 2"));
  });
});

describe("refine-ticket: a story", () => {
  it("asks once, you answer, the second assessment is clear, and the issue says so", async () => {
    const gh = githubWorld({ issues: [{ url: URL, title: "Faster checkout", body: "Make checkout faster." }], writes: "apply" });
    const runner = new FakeRunner();
    const rt = testRuntime({ modules: [defineModule({ name: "story", workflows: [refineTicket] })] }, { adapters: { runners: [runner], exec: new FakeExec(gh.exec, { strict: true }) } });
    rt.start();
    try {
      const run = scenario(rt, "one round of questions");
      const r = run.start(refineTicket, { url: URL, title: "Faster checkout" });

      const first = await run.agent(r.id, "assessor");
      run.signal(r.id, "turn", unclear);
      runner.end((first.ref as { id: string }).id);
      await run.transition(r.id, { from: "assess", exit: "unclear", to: "questions" });

      run.answer(await run.attention(r.id, "input"), { values: { target: "1s", notes: "" } });
      await run.transition(r.id, { from: "questions", exit: "answered", to: "assess" });
      expect(gh.posted.bodies[0]?.body).toContain("How fast is fast enough?");

      // The second assessor is told your answer.
      const second = await run.agent(r.id, "assessor");
      expect(runner.started.at(-1)?.prompt).toContain("How fast is fast enough?: 1s");
      run.signal(r.id, "turn", clear);
      runner.end((second.ref as { id: string }).id);
      await run.transition(r.id, { from: "schedule", exit: "scheduled", to: "done" });
      expect(gh.posted.comments).toEqual([{ url: URL, body: "Ready to plan.\n\nReady." }]);
    } finally {
      await rt.stop();
    }
  }, 30_000);
});

// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { blocks, defineWorkflow, RetryableError, z } from "../src/sdk/index.ts";

// The README's minimal workflow: an agent plans, you decide. Its test is test/example-plan.test.ts.
const Input = z.object({ issue: z.string().describe("The issue to plan") });
const Data = z.object({ plan: z.string().default("") });
type State = "plan" | "review" | "done" | "dropped";
const b = blocks<State, z.infer<typeof Input>, z.infer<typeof Data>>();
const hasPlan = z.object({ plan: z.string().min(1) });

export const planIssue = defineWorkflow({
  name: "plan-issue",
  input: Input,
  data: Data,
  initial: "plan",
  states: {
    plan: b.agentStep({
      role: "planner",
      output: z.object({ plan: z.string().min(1) }),
      retry: { max: 2, backoff: "5m" },
      contract: {
        reads: ["input.issue"],
        writes: ["plan"],
        exits: { planned: { to: "review", label: "a plan to review", ensures: hasPlan } },
      },
      agent: (ctx) => ({ profile: "claude", mode: "batch", prompt: `Plan the work for ${ctx.input.issue}.` }),
      then: (out) => {
        if (!out) throw new RetryableError("the planner sent no plan"); // retried, with backoff
        return { exit: "planned", patch: { plan: out.plan } };
      },
    }),
    review: b.decision({
      title: "Plan ready",
      contract: { reads: ["data.plan"], requires: hasPlan }, // without it, the explorer finds a card with nothing to decide on
      reason: (ctx) => ctx.data.plan,
      options: {
        go: { to: "done", consequence: "accepts the plan" },
        drop: { to: "dropped", consequence: "stops here" },
      },
    }),
    done: { terminal: true },
    dropped: { terminal: true },
  },
});

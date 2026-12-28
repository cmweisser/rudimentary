// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { describe, it } from "vitest";
import { planIssue } from "../examples/plan-issue.ts";
import { workflowSuite } from "../src/app/suite.ts";

// The README's test, as written there.
describe("plan-issue", () => {
  const suite = workflowSuite(planIssue, {
    cases: {
      plan: [{ name: "a plan goes to review", answers: { turn: { plan: "1. Add an index" } }, expect: { exit: "planned", patched: { plan: "1. Add an index" } } }],
    },
  });
  for (const t of suite.tests()) it(t.name, () => t.run(), 60_000);
});

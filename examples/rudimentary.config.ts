// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import github, { githubIssues, issueTopic } from "../src/modules/github/index.ts";
import { defineConfig, eventTrigger, job, pool } from "../src/sdk/index.ts";
import examples from "./workflows.ts";

/**
 * Example configuration. Copy it to ~/.rudimentary/config.ts (or pass
 * --config) and adapt. Everything here is code loaded from disk; the HTTP API
 * can start routines and answer approvals but never add code.
 */
export default defineConfig({
  modules: [github, examples],
  // One poller per repository; every routine and trigger reads its events from the bus.
  // Off unless RUDIMENTARY_GH_REPO=owner/name is set.
  jobs: process.env["RUDIMENTARY_GH_REPO"]
    ? [job("gh-issues", githubIssues, { config: { repo: process.env["RUDIMENTARY_GH_REPO"], search: "label:ready" }, schedule: { every: "2m" } })]
    : [],
  triggers: [
    // An issue labeled "ready" starts a plan-implement routine, once per issue.
    eventTrigger({
      name: "ready-issue-to-plan",
      workflow: "plan-implement",
      on: { event: issueTopic, where: { change: "labeled", added: ["ready"] } },
      start: (e) => ({
        key: `${e.payload.repo}#${e.payload.number}`,
        input: { repo: `${process.env["HOME"] ?? ""}/git/${e.payload.repo.split("/")[1] ?? ""}`, task: e.payload.url },
      }),
    }),
  ],
  pools: [
    pool("agents", { limit: 2, perHour: 6, description: "agent sessions running at once" }),
    pool("demo", { limit: 1, description: "one demo draft at a time" }),
  ],
  server: { host: "127.0.0.1", port: 7317 },
});


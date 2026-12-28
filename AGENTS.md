# Working on rudimentary

A durable workflow engine: `src/core` (engine, contracts, blocks), `src/app`
(CLI, server, testing tools), `src/modules` (github, jira, …), `src/sdk` (the
public API), `ui/` (dashboard). `docs/architecture.md` explains the layers;
`npm run deps` enforces them.

## Read before changing

- The SDK or anything exported: `docs/api.md`. Every SDK export must be
  described there (`test/docs.test.ts` fails otherwise).
- Contracts, the explorer, suites, `githubWorld`, `rudimentary test` or
  `rudimentary mutate`: `docs/testing.md` (how users test their workflows) and
  `docs/design-testing.md` (why). Change the docs with the code, and keep
  `examples/pr-gate.ts` and its tests (`test/workflow-suite.test.ts`,
  `test/github-world.test.ts`, `test/cli-test.test.ts`) a working example of
  what the docs say.
- The other `docs/design-*.md` cover their area (loops, turns, executors,
  spaces, ask, chat).
- The CLI, config or runners: `docs/getting-started.md`. The README stays a
  one-page overview; its workflow is `examples/plan-issue.ts`, tested in
  `test/example-plan.test.ts`.
- `examples/refine-ticket.ts` and `examples/review-panel.ts` have suites and
  stories in `test/example-*.test.ts`: keep them passing.

## Rules

- Examples in docs and `examples/` use made-up names (acme/shop), never a real
  person, organisation or repository.
- Engine changes need a test in `test/`; testing-tool changes need one that
  shows the bug they catch, not only the happy path.
- `npm run check` (typecheck, lint, dependency layers, tests) passes before a
  commit.

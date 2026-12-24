# Testing workflows: contracts, explored paths, cases, stories

Status: built. The how-to with examples is
[testing.md](testing.md); the API reference is
[api.md](api.md#testing-workflows). This note is the why.

## What we learned

The contract explorer (see [design-contracts.md](design-contracts.md)) was
used on a real installation of eleven workflows. We planted 17 one-line bugs
in them — limits off by one, a merged PR handled as open, a verdict posted
after new commits, approve and request-changes swapped, a push allowed to
someone else's PR — and ran the test suites against each:

| | bugs caught |
|---|---|
| explorer suites (generated paths, hand-written fixtures) | 8 / 17 |
| end-to-end stories (fake GitHub, scripted agents) | 5 / 17 |
| both | 11 / 17 |
| a prototype: explorer with **cases that state what must happen** (≈60 lines more) | 13 / 17 |
| the suites as built (every flow a decision table), checked by an independent run | **16 / 17** |

The one left (a fallback after `??` whose left side the schema makes
required) cannot run at all, so no test can see it: 16 of the 16 that can.
The end-to-end tests, rewritten as stories, still catch the same 5; every
gain came from cases.

Two things stood out.

1. **The explorer checks structure, not behaviour.** It proves a state keeps
   its contract on every path it can drive, and that every declared exit is
   taken somewhere. It catches a semantic bug only by accident, when the bug
   makes an exit unreachable in the paths it explored. A rerun limit changed
   from `>=` to `>` passed everything: the one fixture that reached the limit
   used `reruns: 99`.
2. **Most fixture code worked around the explorer, not the workflow.** Of 34
   reasoned exceptions, about 20 were the explorer's limits: samples the
   workflow's own schema refuses (a regex, a cross-field rule), agents that
   end without their result in a state whose retry policy runs it again,
   sessions it could not resume. Fakes for `gh` and `git` were closures over
   argument positions, repeated per suite. A generic harness of 230 lines
   lived in the installation, not in the platform.

## The model

A workflow's tests have four layers. Each catches what the one before cannot,
and each costs more per line, so a good suite has many of the first, a table
of the third, and few of the fourth.

| layer | written by | catches |
|---|---|---|
| **contracts** — reads, writes, requires, exits with `ensures` | you, in the workflow | undeclared reads and writes, exits without what they promise, entries without what a state needs: at run time, in production too (warn mode) |
| **explored paths** — every branch of every wait, per state | the platform | crashes, contract breaches, stuck states, exits no path takes |
| **cases** — a state, a starting point, the world, the answers, and what must happen | you, as a table | the wrong exit, a missing or forbidden command, wrong data: the behaviour |
| **stories** — a routine across states, races between waits and events | you, as scenarios | what only shows over several states: a form dismissed when a new head arrives |

A **case** is the unit this design adds. It reads like a row of a decision
table:

```ts
{ name: "after two reruns it gives up", data: { reruns: 2 }, exec: commands({ "gh pr view": json(redPr) }), expect: "rerunsUsedUp" },
```

The explorer still drives every path from that starting point (every agent
answer, every option of a card); the expectation must hold on all of them.
`answers` pins what an agent sends when the case is about one answer ("an L1
assessment with questions in round 3 still asks them").

## What the platform does so suites stay small

- **The suite is the platform's.** `workflowSuite(flow, { cases, waive })`
  builds one test per state, framework-agnostic (`suite.tests()` gives names
  and functions for node:test, vitest or anything else). `suiteCoverage(workflows,
  suites)` lists an installed workflow or a contracted exit has no suite.
- **Exceptions are a vocabulary with reasons**: `skip`, `fails`,
  `unreachable`, `partial`, `truncates`, `uncontracted`. Each needs a `why`;
  one that no longer applies fails as stale, so the list cannot rot.
- **The explorer stops charging its own limits to the workflow.** A sampled
  answer the workflow's own schema refuses is pruned, not a failure (a real
  agent would be told and send again); an answer a case pins itself and the
  schema refuses is the case's mistake, and fails it. A state that throws a
  `RetryableError`
  with a retry policy ends a path as `retried`. Entry data that names a
  stored session gets a fake one, so `resume` and `fork` can be explored.
- **Examples on schemas are the workflow's own test data.** An `examples`
  entry on an agent's output schema (`.meta({ examples })`) is sampled first.
  It documents the output for the agent too, and is how a coherent answer
  reaches the explorer. Because the agent reads it, an example must not
  steer it: when one would (a verdict with a blocker for a reviewer), pin the
  answer in a case with `answers` instead.
- **The world is declared, not scripted.** `commands({ "gh pr merge": { code:
  1 } })` answers commands by prefix. `rudimentary/modules/github/testing`
  models pull requests and issues (`githubWorld`) for any flow that uses the
  github module, and records what was posted.
- **Each path records its effects**: the commands it ran and the data it
  changed, so a case can say `runs`, `never` and `patched`.
- **Preconditions are audited.** `entriesFrom: "predecessors"` enters a state
  with what its incoming exits guarantee (their `ensures`) instead of its own
  `requires`. A state that fails there needs something no predecessor
  promises: declare it (`requires`, `ensures`) or handle it.

## Tooling

- `rudimentary test --config <file>` explores every installed workflow with
  no hand-written fixture, in a scratch directory, and prints the report:
  what each state does, which exits it never took, which samples it could
  not answer. `--scaffold <dir>` writes a suite skeleton per workflow, with
  every gap as a TODO exception to resolve.
- `rudimentary mutate --files <glob> -- <test command>` plants one-line bugs
  (comparisons, boolean operators, early returns, exit names) in copies of
  the project and runs the test command against each. Surviving mutants are
  where the suite has no case that says what must happen.

## What stays out

- Random data. Samples are one per branch the code is likely to switch on.
- Inferring behaviour. Only a case knows that green checks on an old head
  are not green. The platform makes such a row one line, not zero.
- Intercepting `node:fs` or network calls in state code: keep effects
  behind `ctx.exec`, `ctx.readFile`/`writeFile` and module helpers, or keep
  the state out of exploration (`skip`, with why).

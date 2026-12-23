# Testing workflows

How to test a workflow, what the tooling does for you, and what a good suite
looks like. The API reference is [api.md](api.md#testing-workflows); why it
works this way is [design-testing.md](design-testing.md).

Every example here is from [`examples/pr-gate.ts`](../examples/pr-gate.ts), a
small flow that waits for green CI on a pull request (an agent fixes red CI at
most twice), asks you, and merges. Its whole suite is
[`test/workflow-suite.test.ts`](../test/workflow-suite.test.ts).

## The model: four layers

| layer | who writes it | what it catches |
|---|---|---|
| **contracts** | you, in the workflow | a state reading or writing what it did not declare, leaving without what the exit promises, being entered without what it needs. Checked whenever the state runs, in tests and in production |
| **explored paths** | the platform | crashes, contract breaches, stuck states, and exits that no path takes, on every branch of every wait: each agent answer, each option of a card, each form value, crashes and timeouts if you ask |
| **cases** | you, as a table per state | the behaviour: the wrong exit, a command run that must not be, data written wrong |
| **stories** | you, as scenarios | what only shows across several states, or in a race between a wait and an event |

The explorer alone proves that a state keeps its contract. It cannot know
that green checks on an older commit are not green, or that the limit is two
fixes and not three. **A case is the one line that says so.** Write many
cases, few stories.

## A suite in one page

```ts
import { test } from "node:test";                      // or vitest's `it`, or any runner
import { commands, json, workflowSuite } from "rudimentary/testing/contracts";
import { MAX_FIXES, prGate } from "../workflows/pr-gate.ts";

// The world, declared: what `gh pr view` says (open, head h1, one passing check), unless told otherwise.
const pr = (over = {}) => json({ state: "OPEN", headRefOid: "h1", statusCheckRollup: [{ name: "tests", conclusion: "SUCCESS" }], ...over });
const red = { statusCheckRollup: [{ name: "tests", conclusion: "FAILURE" }] };
const github = (view: ReturnType<typeof pr>, merge = {}) => commands({ "gh pr view": view, "gh pr merge": merge });

const suite = workflowSuite(prGate, {
  cases: {
    checks: [
      { name: "green on the head under review", data: { head: "h1" }, exec: github(pr()), expect: "green" },
      { name: "merged on GitHub", exec: github(pr({ state: "MERGED" })), expect: "merged" },
      { name: "green on an older head is not green", data: { head: "h2" }, exec: github(pr()), expect: "pending" },
      { name: "red with fixes left", data: { fixes: MAX_FIXES - 1 }, exec: github(pr(red)), expect: { exit: "red", patched: { failing: "tests" } } },
      { name: "red with the fixes used up", data: { fixes: MAX_FIXES }, exec: github(pr(red)), expect: "stillRed" },
      // …
    ],
    fix: [
      { name: "a pushed fix is counted", data: { failing: "tests", fixes: 1 },
        answers: { turn: { outcome: "pushed", head: "h2", summary: "s" } },
        expect: { exit: "pushed", patched: { head: "h2", fixes: 2 } } },
    ],
    merge: [
      { name: "merges with a merge commit", exec: github(pr()), expect: { exit: "merged", runs: ["gh pr merge https://github.com/acme/shop/pull/7 --merge"] } },
      { name: "a refused merge goes back to you", exec: github(pr(), { code: 1, stderr: "branch protection" }), expect: { exit: "failed", patched: { note: "branch protection" } } },
    ],
  },
  sampled: { checks: "it polls GitHub: the cases say what GitHub answers", merge: "it calls GitHub: the cases say what GitHub answers" },
});

for (const t of suite.tests()) test(t.name, { skip: t.skip ?? false }, (ctx) => t.run((line) => ctx.diagnostic(line)));
```

That is the whole test of the flow. `fix`, `stuck` and `approval` have no
other cases: the explorer drives them from sampled entries, every agent answer
and every option of their cards.

### What one state's test does

`suite.tests()` gives one test per state with code. Each one:

1. explores the state from **sampled entries** (input and data sampled from
   the schemas and the state's `requires`), unless `sampled` says why not;
2. explores it once per **case**, from the case's starting point, with the
   case's world and answers;
3. fails when any path breaks the contract, throws, or gets stuck; when a
   case's expectation does not hold on one of its paths; when an exit was
   taken by no path at all; or when an exception in `waive` no longer applies.

Each path ends where the state leaves. Every other state is a stand-in with
no code (its `requires` kept), so the next state's behaviour is not charged
to this one, and leaving with data the next state refuses fails the path.

### Reading a failure

Plant a bug (`fixes > MAX_FIXES` instead of `>=`) and the test says:

```
pr-gate · checks
  case "red with fixes left": 1 path(s) · exits red ×1
  case "red with the fixes used up": 1 path(s) · exits red ×1
case "red with the fixes used up": expected exit stillRed, got exit red
      path: entry: enter with input {"url":"https://github.com/acme/shop/pull/7"}, data {"fixes":2}
exit stillRed is never taken: add a case that takes it, or list it in unreachable with why
```

Each line is a case and what its paths did; each problem names the case and
the path, step by step (what the agent sent, which option you picked).

## Cases

A case is a row of a decision table: where the state starts, what the world
and the agents say, and what must happen.

| field | what it is |
|---|---|
| `name` | what the row shows, in a few words. The names together should read as the state's behaviour |
| `input`, `data` | the starting point, merged over a sampled input and the data defaults. It must satisfy the schemas and the state's `requires` |
| `exec` | what commands answer (see [The world](#the-world)). With `exec`, a command it does not answer fails the path (`strictExec`) |
| `answers` | what agents send, by signal name: `{ turn: {...} }` for an `agentStep`, the signal's name for `agentTurn`; a list for several branches |
| `decisions` | the options a person picks on cards, when the case is about one of them |
| `events` | `eventExample(topic, payload)` offered to the state's event waits: new commits while a form is open |
| `files` | what `ctx.readFile` finds |
| `expect` | what must happen on every path (below) |
| `check` | your own check, `(paths) => string[]`, for effects that do not go through commands, such as writes to a fake the workflow closes over |
| `setup` | run before the case: reset that fake |
| `workflow` | the same workflow built with other settings (a workspace with a feature on) |
| `options` | anything else the explorer takes (`maxPaths`, `faults`, `targetGuards`…) |

### Expectations

```ts
expect: "merged"                                   // the exit
expect: ["merge", "rework", "dropped"]             // one of these (a person decides which)
expect: {
  exit: "posted",
  runs: [/^gh pr review \S+ --request-changes/],   // commands it must run (prefix string or pattern)
  never: ["git push --force"],                     // commands it must not run
  patched: { reruns: 1 },                          // data it must write (a subset of what it changed)
}
```

An expectation holds on **every** path of the case. With an agent wait in the
state, that is every sampled answer; pin the answer with `answers` when the
case is about one of them. Paths that end in an error are judged by the
suite's `fails` exceptions, not by the expectation.

### Cases worth writing

- **Every limit, at both sides.** If the limit is 2, write the case at 1 and at
  2. A case at 99 lets an off-by-one through.
- **Every guard against stale input.** A head that moved, a PR closed
  meanwhile, a form answered after the world changed.
- **Every effect.** If the state's job is to push, comment, merge or write a
  file, say it with `runs` and `patched`. Say what must not happen with
  `never`, especially for the paths that stop: nothing posted when the PR
  moved, no force push ever.
- **Each exit**, by the most natural situation that leads there. If an exit
  has no case, the explorer must reach it from samples, or the suite says so.

### The world

Effects go through `ctx.exec` (inside `ctx.step`), `ctx.readFile` and
`ctx.writeFile`, so the explorer can fake them. A case declares what they
answer:

```ts
import { commands, json } from "rudimentary/testing/contracts";

commands({
  "gh pr view": json(view),                                  // matched by prefix on "command arg arg…"
  "gh pr merge": { code: 1, stderr: "branch protection" },
  "git push": (line, stdin) => (line.includes("--force") ? { code: 1 } : {}),
});
```

The longest matching prefix wins. `json(value)` is a result whose stdout is
that JSON.

For flows that use the github module, **`githubWorld`** models pull requests,
issues and a project board, and answers every `gh` command the module sends:

```ts
import { githubWorld } from "rudimentary/modules/github/testing";

const gh = githubWorld({
  prs: [{ url: "https://github.com/acme/shop/pull/7", state: "open", head: "h1", checks: "failure" }],
  issues: [{ url: "https://github.com/acme/shop/issues/3", title: "Faster checkout", body: "…" }],
  fallback: commands({ "git push": {} }),
});
{ name: "red CI is triaged", exec: gh.exec, expect: "red" }
```

Writes (comments, reviews, merges, status changes) are recorded in
`gh.posted` without changing the world, so explored paths stay independent.
In a story, `githubWorld({ …, writes: "apply" })` lets a later step see them,
and `gh.pr(url).set({ head: "h2" })` changes the world between steps.

### When a state cannot be explored from samples

Every state is also explored from sampled entries. Opt out per state, with a
reason, when samples cannot run it: it calls a command whose answer the
samples do not know, or it only waits for an event.

```ts
sampled: { checks: "it polls GitHub: the cases say what GitHub answers" },
```

## Exceptions

What the explorer cannot do goes into `waive`, each with a reason. An
exception that no longer applies fails the test, so the list cannot rot.

| exception | meaning | stale when |
|---|---|---|
| `skip: { state: why }` | not explored at all | — (keep these rare) |
| `fails: { state: [{ match, why }] }` | an error the state raises on purpose, matched by message | no path raised it |
| `unreachable: { state: { exit: why } }` | an exit no path the explorer can drive takes | a path takes it |
| `partial: { state: why }` | explored only up to `maxPaths` (critique loops multiply) | every path was explored |
| `truncates: { state: why }` | a loop a person can keep going, cut at `maxDepth` | no path was cut |
| `uncontracted: { states, why }` | states with code but no contract yet | one of them has a contract |

Before you add one, check whether the workflow should change instead:

- An agent that may end without its result: throw `RetryableError` (from
  `rudimentary/sdk`) in a state with a retry policy. The explorer ends that
  path as `retried`; no exception needed.
- An exit that needs a coherent agent answer the sampler cannot guess (a
  verdict with a blocker finding): put that answer in the output schema's
  `examples` (`.meta({ examples: [...] })`). The sampler tries examples first,
  and the agent reads the same example in its format.
- A state that throws when data is missing: declare it in `requires`, or make
  the exits into it `ensure` it.
- A sampled answer the schema refuses (a regex, a cross-field rule) is pruned
  automatically: never an exception.
- A state that resumes or forks a stored session: give the session id in the
  case's data (`session`, any field ending in `Session`, or name it with
  `options.sessions`); the explorer stores a fake session under it.

## Contracts that test well

The explorer can only test what the workflow tells it. These make a workflow
easy to test, and they are good design anyway:

- **Declare preconditions.** `requires` on a state, `ensures` on the exits
  into it. `entriesFrom: "predecessors"` (and `rudimentary test --entries
  predecessors`) enters each state with only what its predecessors promise,
  and shows where a state needs more.
- **Enums over strings** for what code switches on: the sampler tries each
  value.
- **Examples on agent output schemas** for the answers that matter.
- **Effects through `ctx`**: `ctx.exec` in `ctx.step`, `ctx.readFile`,
  `ctx.writeFile`. A state that calls `node:fs` or the network directly
  touches the real machine when explored: keep it under a temp directory or
  `skip` it, and say so.
- **`RetryableError`** for a failure that running the state again may fix.

## Covering an installation

An installation checks that every installed workflow, and every contracted
exit, has a suite. Suites may build workflows with test settings (temp
directories, fake boards); `suiteCoverage` compares shapes:

```ts
import { suiteCoverage } from "rudimentary/testing/contracts";

test("every installed workflow has a suite", () => {
  assert.deepEqual(suiteCoverage(config.modules.flatMap((m) => m.workflows ?? []), suites, ["chat", "ask", "change"]), []);
});
```

## Stories

A story drives a routine across states through the real engine, like a
person and the agents would: start it, publish events, answer cards, send
signals. Write one for what a case cannot show: a form dismissed when new
commits arrive, the order of several routines, a whole happy path once.

```ts
import { FakeExec, FakeRunner, exitCoverage, scenario, testRuntime } from "rudimentary/testing";
import { githubWorld } from "rudimentary/modules/github/testing";

const gh = githubWorld({ prs: [{ url, head: "h1", checks: "failure" }], writes: "apply" });
const runner = new FakeRunner();
const rt = testRuntime(config, { adapters: { runners: [runner], exec: new FakeExec(gh.exec, { strict: true }) } });
rt.start();
const run = scenario(rt, "red, fixed, refused, merged");
const r = run.start(prGate, { url });
await run.transition(r.id, { from: "checks", exit: "red", to: "fix" });

// The fixer pushes h2, and CI passes on it.
const fixer = await run.agent(r.id, "fixer");
gh.pr(url).set({ head: "h2", checks: "success" });
run.signal(r.id, defineSignal({ name: "turn", schema: FixOut }), { outcome: "pushed", head: "h2", summary: "fixed the test" });
runner.end(fixer.ref.id);
await run.transition(r.id, { from: "checks", exit: "green", to: "approval" });

// GitHub refuses the first merge: the card comes back.
gh.refuse("pr merge", "branch protection");
run.answer(await run.attention(r.id, "approval"), { decision: "merge" });
const refused = await run.transition(r.id, { from: "merge", exit: "failed", to: "approval" });
gh.refuse("pr merge");
run.answer(await run.attention(r.id, "approval"), { decision: "merge" });
await run.transition(r.id, { from: "merge", exit: "merged", to: "done", after: refused.id });

expect(gh.posted.merges).toEqual([{ url, method: "merge" }]);
```

A story's transitions are witnesses too: `exitCoverage(flow, run.witnesses(r.id))`.

## Tooling

<!-- TOOLING -->

## What a good suite looks like

- **One case per behaviour, named for it.** Reading the names of a state's
  cases tells you what the state does.
- **Expectations on the cases, not just coverage.** A case without `expect`
  is there to reach a path; say why in its name.
- **Limits tested at the boundary**, stale-input guards tested, effects tested
  with `runs`/`never`/`patched`.
- **Few exceptions, each with a true reason.** Most go away by declaring
  more in the workflow (a precondition, an example, `RetryableError`).
- **The world declared** with `commands()` or `githubWorld`, not closures
  over argument positions.
- **Few stories**, each for something only a story shows.
- **A mutation run without survivors** in the code that matters: every
  surviving mutant is a behaviour no case states.

Things to avoid:

- `targetGuards: false` to get a partial entry past the next state's
  `requires`. Give the full entry, or fix the contract.
- Exploring a state with real side effects: keep effects behind `ctx`.
- Asserting on log text or transition reasons. Assert on exits, commands and
  data.

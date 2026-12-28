# rudimentary

A durable workflow engine for AI agent routines. You write a workflow as a
TypeScript state machine; rudimentary runs it as long as it takes, through
agent sessions, waits on GitHub and on you, crashes and restarts, in one
process with one SQLite file and a dashboard.

## Why

A coding agent can do much of a ticket's work. The routine around it is the
hard part: plan, have it checked, ask you, implement, wait for CI, fix, ask
you again, merge. That routine runs for hours or days, waits on people and
other systems, and must not lose its place when the machine restarts or an
agent dies. Writing it as a shell script loses state; a workflow cluster
(Temporal and the like) is a lot to run for one person's agents.

rudimentary is the small version: plain async TypeScript made durable by
replay, agents run in turns that hold no process while they wait, and every
question for you lands in one "Needs you" queue. Because each state declares
a contract, the platform can also **test your workflows for you**.

## A workflow

```ts
import { blocks, defineWorkflow, RetryableError, z } from "rudimentary/sdk";

const Input = z.object({ issue: z.string() });
const Data = z.object({ plan: z.string().default("") });
const hasPlan = z.object({ plan: z.string().min(1) });
const b = blocks<"plan" | "review" | "done" | "dropped", z.infer<typeof Input>, z.infer<typeof Data>>();

export const planIssue = defineWorkflow({
  name: "plan-issue",
  input: Input,
  data: Data,
  initial: "plan",
  states: {
    plan: b.agentStep({                          // one agent turn with a typed result
      role: "planner",
      output: z.object({ plan: z.string().min(1) }),
      retry: { max: 2, backoff: "5m" },
      contract: { reads: ["input.issue"], writes: ["plan"], exits: { planned: { to: "review", label: "a plan", ensures: hasPlan } } },
      agent: (ctx) => ({ profile: "claude", mode: "batch", prompt: `Plan the work for ${ctx.input.issue}.` }),
      then: (out) => {
        if (!out) throw new RetryableError("the planner sent no plan");
        return { exit: "planned", patch: { plan: out.plan } };
      },
    }),
    review: b.decision({                         // a card in "Needs you"; the routine waits, durably
      title: "Plan ready",
      contract: { reads: ["data.plan"], requires: hasPlan },
      reason: (ctx) => ctx.data.plan,
      options: { go: { to: "done", consequence: "accepts the plan" }, drop: { to: "dropped", consequence: "stops here" } },
    }),
    done: { terminal: true },
    dropped: { terminal: true },
  },
});
```

And its whole test:

```ts
import { workflowSuite } from "rudimentary/testing/contracts";

const suite = workflowSuite(planIssue, {
  cases: { plan: [{ name: "a plan goes to review", answers: { turn: { plan: "1. Add an index" } }, expect: { exit: "planned", patched: { plan: "1. Add an index" } } }] },
});
for (const t of suite.tests()) test(t.name, () => t.run());
```

The suite explores every state on every branch of every wait: each answer
the agent could send, each option of the card. Leave out `requires` on
`review` and it fails: a path enters `review` with no plan and puts up a card
with nothing to decide on. This file is [`examples/plan-issue.ts`](examples/plan-issue.ts).

## Concepts

- **Workflow, routine, state.** A workflow is a template with an input
  schema; a routine is one running instance, keyed by what it is about (an
  issue URL) so a trigger never starts two. Each state's `run` is ordinary
  async code that leaves through a declared exit.
- **Durability by replay.** Effects go through `ctx` (`step`, `patch`,
  `wait.*`, `agent.*`) and are journaled. After a restart the current state
  runs again from the top; journaled calls return their recorded results, so
  the routine arrives back where it was. If changed code would take another
  path, the visit fails instead of doing the wrong thing.
- **Waits.** Events, signals, timers, files, agent sessions, child routines,
  and people: decision cards, forms, line-by-line reviews of documents and
  diffs. Every wait is a row; a waiting routine holds no process.
- **Agents in turns.** A turn is one headless run of a harness (Claude Code,
  pi); the agent ends it with a typed signal. The next turn resumes the same
  conversation, so a routine can ask you something between turns without
  keeping a process alive. `critiqueLoop` pairs a maker and a checker on
  different models; `agentTurns` runs several agents side by side.
- **Blocks and contracts.** `agentStep`, `decision`, `loop`, `fanOut` and
  `state` build states that declare what they read, write, require, and
  where they can leave with what guarantee. The contract is checked while the
  state runs, drawn on the dashboard, diffed between versions, and tested.
- **Testing.** Four layers: contracts (in the workflow), explored paths (the
  platform drives every branch), cases (your decision table of what must
  happen), stories (a routine across states). `rudimentary test` shows what
  the explorer sees before you write anything, `rudimentary mutate` plants
  bugs to show what your suite misses, and `githubWorld` fakes GitHub for all
  of it. See [docs/testing.md](docs/testing.md).
- **Events, triggers, jobs.** Pollers (GitHub issues, PRs, project boards,
  Jira) are jobs that publish typed events; triggers start routines from
  events or schedules.
- **Pools and spaces.** Pools limit how many agents run at once or per hour;
  a routine waiting for you holds no slot. Spaces keep several projects apart
  in one instance.

```mermaid
flowchart LR
  subgraph you[your repo]
    W[workflows, prompts] --> C[config.ts]
  end
  C -->|loads| E
  subgraph one[one process]
    E[engine: routines, journal, waits] --- B[event bus] --- S[scheduler: jobs, triggers, pools]
    H[HTTP API + dashboard]
  end
  E --> DB[(SQLite)]
  E -->|runner port| R[agent runners: local sandbox, ais]
  H --- E
  CLI[CLI and agents' signals] --> H
```

## Quickstart

Node 24 or later. Developed and run on Linux.

```
npm install
npm run build                    # the dashboard
node src/app/cli.ts start --config examples/rudimentary.config.ts
open http://127.0.0.1:7317       # start the "demo" workflow: it needs no agents
```

See what the explorer makes of the examples, and run their suites:

```
node src/app/cli.ts test --config examples/rudimentary.config.ts --workflow pr-gate
npx vitest run test/workflow-suite.test.ts
```

Agents run on the built-in `local` runner by default (Linux: one systemd
unit per turn, in a bubblewrap sandbox); give its profiles the tokens they
need. Your own workflows live in a repository of your own. Both are in
[docs/getting-started.md](docs/getting-started.md).

## Examples

| file | what it shows |
|---|---|
| [`plan-issue.ts`](examples/plan-issue.ts) | the minimal workflow above |
| [`workflows.ts`](examples/workflows.ts) | `demo`, without agents: a form, a pool, a line-by-line review; and plan → review → implement with plain states |
| [`pr-gate.ts`](examples/pr-gate.ts) | the testing reference: wait for green CI, an agent fixes red CI at most twice, you approve, merge |
| [`refine-ticket.ts`](examples/refine-ticket.ts) | an agent assesses an issue, its questions become a form, bounded rounds, an event handler |
| [`review-panel.ts`](examples/review-panel.ts) | three reviewers side by side, a verifier, your decision, a guard against new commits |
| [`critique.ts`](examples/critique.ts) | critique loops on two models, escalation, learning from the sessions afterwards |
| [`contract-research.ts`](examples/contract-research.ts) | built only from blocks, with child routines (`fanOut`) |

Each has a test in `test/` (`workflow-suite`, `example-*`, `contract-explore`).

## Documentation

- [Getting started](docs/getting-started.md): your workflows repo, config, runners, CLI.
- [The workflow API](docs/api.md): everything `rudimentary/sdk` exports.
- [Testing workflows](docs/testing.md): contracts, the explorer, cases, stories, `rudimentary test`, `rudimentary mutate`.
- [Architecture](docs/architecture.md): layers, durability model, events, sessions, pools.
- Design notes, the why behind each area: [testing and contracts](docs/design-testing.md),
  [agents in turns](docs/design-turns.md), [critique loops](docs/design-loops.md),
  [executors and the sandbox](docs/design-executors.md), [spaces](docs/design-spaces.md),
  [chat](docs/design-chat.md), [ask](docs/design-ask.md).

## Status

Early, and built for one person running their own agents on their own
machine. The API still changes. The package is not on npm: depend on a
checkout (`"rudimentary": "file:../rudimentary"`).

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).

# rudimentary

Durable workflow state machines for AI agent routines, in one process.

A **workflow** is a template: a finite state machine written in TypeScript,
with a typed input schema. A **routine** is a running instance of one. Each
state can act when it is entered, while it is current, and when it is left;
it decides where to go next, and the engine checks that move against the
states it declared. Routines survive restarts. A routine whose agent session
died, or whose step failed, is retried or put in front of you; it is never
silently lost.

Agents run through [ais](../ais). Batch runs are headless; a workflow
works with an agent in turns, each turn resuming the same conversation, and
asks you what it needs through the dashboard in between. The dashboard shows
each session's transcript. Interactive sessions open in tmux
(`ais run --tmux-session`), and any conversation can be taken over in a
terminal with `ais restart <id>`, the fallback when something unexpected
happens. See [docs/design-turns.md](docs/design-turns.md).
The runner sits behind a port, so containers, systemd units or a macOS
runner can replace it without touching workflows.

```
npm install
npm run build                     # the dashboard
node src/app/cli.ts start --config examples/rudimentary.config.ts
open http://127.0.0.1:7317
```

## What you get in v1

| | |
|---|---|
| one process | [engine](docs/architecture.md#engine-seams), scheduler, event bus, HTTP API and dashboard; `rudimentary start` |
| durable state | SQLite (`~/.rudimentary/rudimentary.db`); routines, waits, approvals, events and job state reload on start |
| state machines | `onEnter` / `run` / `onExit` per state, declared `next` moves, entry `guard`s, retry policies, manual moves from the UI |
| durable coroutines | `run` is plain `async` code; durable calls replay without redoing completed work. If the recorded sequence diverges, the visit fails rather than running the wrong operation. See the [in-flight policy](docs/api.md#changing-a-workflow-with-routines-in-flight). |
| waits | `event`, `signal`, `sleep`, `until`, `file`, `process`, agent `session`, human `approval`, and custom kinds contributed by modules; all with timeouts |
| pub/sub | every event is validated against its topic's schema and stored; triggers consume it from a durable cursor |
| triggers | events (`eventTrigger`), schedules (`scheduleTrigger`, cron or interval), API/UI and CLI; deduplicated by key |
| jobs | scheduled background work with state kept on disk, e.g. the GitHub issues poller that turns issue changes into `github.issue` events |
| agent turns | `ctx.agent.start({ resume })` continues a session's conversation; batch runs are headless; transcripts in the dashboard; `agentTurn` runs one turn, batch or as an interactive take-over in tmux |
| models | each agent session names its harness (ais profile) and model; strict, or with fallbacks (`"default"`: the harness's own). ais checks availability before it starts anything; a missing strict model fails the routine at once. The dashboard shows what ran |
| critique loops | `critiqueLoop`: a maker and a checker, each its own harness, model and conversation, in rounds; the checker's critique is the maker's next prompt; the final round must approve or reject; the workflow routes `approve`, `reject` and `stalled`. Round and phase show on the dashboard |
| artifacts | `ctx.artifacts`: immutable, versioned outputs (critiques, summaries, loop records) kept with the routine, with who wrote them |
| looking back | `ctx.sessions` lists a routine's sessions by tag and reads their transcripts; `fork` branches a conversation without touching it; `agentTurns` runs several turns side by side, replay-safe; `renderPrompt` fills templates. See [docs/design-loops.md](docs/design-loops.md) and `examples/critique.ts` |
| Jira | `rudimentary/modules/jira`: a REST client (read, transition, comment, create, link) and a `jira-issues` poller |
| "Needs you" | one queue for documents to review (comments on lines, approve / rework), forms to fill in, failed routines (retry / cancel) and agent sessions that sent an unseen notification |
| pools | concurrency and rate limits (`limit`, `perHour`, `perDay`, per-workspace families) that states hold while they run; queued routines show why they wait |
| inspecting a routine | click a state for what happened inside it, one visit at a time (‹ ›), as a timeline with each session's prompt and transcript and each artifact a click away; click a move or an arrow for the data it handed on. A prompt made with `renderParts` shows the template's text apart from each value filled in (its variable, and where it came from) |
| spaces | several projects in one instance: each space has its own routines, events, triggers and pool limits, sees global events but never another space's, and gets its own view in the dashboard next to an overview of all of them ([docs/design-spaces.md](docs/design-spaces.md)) |
| security | code is loaded only from disk (config and modules); the API accepts data (inputs, decisions, events on topics marked `external`), binds to localhost, and takes `RUDIMENTARY_TOKEN` for a bearer token |

## Writing a workflow

```ts
import { defineWorkflow, z } from "rudimentary/sdk";

export const planImplement = defineWorkflow({
  name: "plan-implement",
  input: z.object({ repo: z.string(), task: z.string() }),
  data: z.object({ plan: z.string().optional(), feedback: z.array(z.string()).default([]) }),
  initial: "plan",
  retry: { max: 2, backoff: "30s" },
  states: {
    plan: {
      next: ["review"],
      async run(ctx) {
        await ctx.agent.run({ profile: "claude", mode: "batch", cwd: ctx.input.repo,
          description: "plan", prompt: `Write a plan for ${ctx.input.task} to plan.md` });
        await ctx.patch({ plan: await ctx.step("read", () => ctx.readFile(`${ctx.input.repo}/plan.md`)) });
        return "review";
      },
    },
    review: {
      next: ["implement", "plan"],
      async run(ctx) {
        const a = await ctx.wait.approval({ title: "Plan", body: ctx.data.plan, options: ["approve", "rework"] });
        if (a.comment) await ctx.patch({ feedback: [...ctx.data.feedback, a.comment] });
        return a.decision === "approve" ? "implement" : "plan";
      },
    },
    implement: {
      next: ["done"],
      guard: (ctx) => (ctx.data.plan ? true : "no approved plan"),
      async run(ctx) {
        await ctx.agent.start({ profile: "claude", mode: "interactive", worktree: true, cwd: ctx.input.repo,
          description: "implement", prompt: `${ctx.data.plan}\n\nWhen done run: ${ctx.signalCommand("done")}` });
        await ctx.wait.signal("done"); // a name alone is enough when there is no payload to parse
        return "done";
      },
    },
    done: { terminal: true },
  },
});
```

Pass topic and workflow definitions to `ctx.publish`, `ctx.wait.event` and
`ctx.routines.start` to check payloads, filters and inputs. For a signal that
carries data, pass a `defineSignal({ name, schema })` handle to both
`ctx.signalCommand` and `ctx.wait.signal` to share its name and schema. See
[Typed handles](docs/api.md#typed-handles).

Rules for `run`, the price of durability:

- Anything with an effect goes through `ctx` (`step`, `patch`, `publish`,
  `agent.start`, `notify`, `log`). Those run once per visit; on replay they
  return their recorded result.
- Between those calls, code must be deterministic: same input, same calls in
  the same order. Read `ctx.data` and `ctx.input`; don't read the clock or
  random numbers outside a `step`.
- Steps are at-least-once: a crash between the effect and its journal entry
  repeats it. Make them idempotent where it matters.
- A state without `run` waits for a human (or the API) to move it.

`examples/workflows.ts` has a complete demo (no agents) and the plan →
review → implement workflow; `examples/critique.ts` codes and critiques in a
cheap loop, escalates to a stronger one, and learns from both after the merge.

## Configuration

The config is a TypeScript module, found at `--config`,
`$RUDIMENTARY_CONFIG`, `./rudimentary.config.ts` or
`~/.rudimentary/config.ts`:

```ts
import github, { githubIssues, type IssueEvent } from "rudimentary/modules/github";
import { defineConfig, eventTrigger, job } from "rudimentary/sdk";
import mine from "./my-workflows.ts";

export default defineConfig({
  modules: [github, mine],
  jobs: [job("gh-backend", githubIssues, { config: { repo: "me/backend", search: "label:ready" }, schedule: { every: "2m" } })],
  triggers: [
    eventTrigger<IssueEvent>({
      name: "ready-issue",
      workflow: "plan-implement",
      on: { event: "github.issue", where: { change: "labeled", added: ["ready"] } },
      start: (e) => ({ key: `${e.payload.repo}#${e.payload.number}`, input: { repo: "/home/me/git/backend", task: e.payload.url } }),
    }),
  ],
});
```

Keep your workflows and config in a repo of your own and depend on
rudimentary with `"rudimentary": "file:../rudimentary"`. npm links the
directory, so Node sees the sources outside `node_modules` and strips their
types; a copied install does not work yet. The package exports
`rudimentary/sdk`, `rudimentary/modules/*` and `rudimentary/testing`, and
nothing else.

A **module** (`defineModule`) bundles topics, workflows, jobs, wait providers
and runners. Built-in modules live in `src/modules/`; your own can live
anywhere on disk. Modules import only `src/sdk` (enforced).

Several projects share one instance as **spaces**. Top-level jobs, triggers
and pools are global; a space declares its own:

```ts
spaces: [
  space("backend", {
    color: "teal",
    jobs: [job("issues", githubIssues, { config: { repo: "me/backend" }, schedule: { every: "2m" } })],
    triggers: [/* start routines in this space on its own (and global) events */],
    pools: [pool("agents", { limit: 2 })], // at most 2 of the global agents for this project
  }),
],
```

A space's routines and triggers see its own events and global ones, never
another space's. See [docs/design-spaces.md](docs/design-spaces.md).

## CLI

```
rudimentary start [--config FILE] [--data DIR] [--host H] [--port N]
rudimentary status [--space S]             # what needs you, what is running, by space
rudimentary run WORKFLOW --input JSON [--key KEY] [--space S]
rudimentary show ROUTINE                   # state, what it waits for, documents, sessions
rudimentary signal ROUTINE NAME [--data JSON | --data-file F|-]   # agents call this
rudimentary doc ROUTINE NAME [--version N] # e.g. the plan under review
rudimentary limit [POOL limit=N perHour=N --for 3h | POOL --clear]
rudimentary priority ROUTINE N
rudimentary emit TOPIC JSON [--space S]    # external topics only
```

`RUDIMENTARY_URL`, `RUDIMENTARY_TOKEN` (or `RUDIMENTARY_TOKEN_FILE`), `RUDIMENTARY_HOME` (data dir),
`RUDIMENTARY_NOTIFY=0` (no `ais notify` banners), `RUDIMENTARY_SPACE` (default `--space`).

## Development

```
npm run check      # tsc (server + ui), eslint (strict-type-checked), dependency-cruiser, vitest
npm run dev:ui     # vite dev server proxying /api to :7317
```

Node ≥ 24 runs the TypeScript sources directly (type stripping), so the
server has no build step; `erasableSyntaxOnly` keeps the code compatible.
See [docs/architecture.md](docs/architecture.md) for the design.

# The workflow API

Everything a workflow, job, trigger or module can use comes from one import:

```ts
import { defineWorkflow, defineModule, z, type StateContext } from "rudimentary/sdk";
```

`src/sdk/index.ts` is the whole public surface. dependency-cruiser fails the
build if a module or an example imports anything else from `src/`, so what is
on this page is what you can rely on; the engine behind it can change.
`test/docs.test.ts` fails if something is exported from the sdk and not
described here.

Contents: [Building blocks](#building-blocks) ·
[Workflows](#workflows) · [The state context](#the-state-context-ctx) ·
[Waits](#waits) · [Agents](#agents) · [Durability rules](#durability-rules) ·
[Topics and events](#topics-and-events) · [Triggers](#triggers) ·
[Jobs](#jobs) · [Wait providers](#wait-providers) · [Runners](#runners) ·
[Modules](#modules) · [Config](#config) · [Types](#type-index)

## Building blocks

| block | what it is | defined with | registered by |
|---|---|---|---|
| workflow | a state machine template with an input schema | `defineWorkflow` | a module |
| routine | a running instance of a workflow | started by a trigger, the UI, the CLI or the API | — |
| topic | a named event type with a payload schema | `defineTopic` | a module |
| trigger | "start workflow W when …" | `eventTrigger`, `scheduleTrigger` | the config |
| job | scheduled background work with state on disk (pollers) | `defineJob`, configured with `job()` | kind: a module; instance: the config |
| wait provider | a custom kind of thing a routine can wait for | a `WaitProvider` object | a module |
| runner | something that runs agent sessions | an `AgentRunner` object | a module (built in: `ais`) |
| module | a bundle of the above | `defineModule` | the config |
| config | what one installation loads | `defineConfig` | the file `rudimentary start` finds |

The split between module and config is the split between *what can happen*
(reusable, shareable code) and *what does happen here* (which repos are
polled, which events start which workflows, how many agents run at once).

## Workflows

```ts
export const review = defineWorkflow({
  name: "review",                       // unique; used in the API, CLI and triggers
  title: "Review a document",           // optional, for the UI
  input: z.object({ doc: z.string() }), // validated on start; the UI renders a form from it
  data: z.object({ notes: z.array(z.string()).default([]) }), // routine-owned state
  initial: "draft",
  titleOf: (input) => input.doc,        // a routine's title in the UI
  retry: { max: 2, backoff: "30s" },    // default for states without their own
  states: {
    draft:  { next: ["review"], run: () => "review" },
    review: { next: ["done", "draft"], run: async (ctx) => { /* … */ return "done"; } },
    done:   { terminal: true },
  },
});
```

`defineWorkflow` checks at load time that every `next` names a real state, the
initial state exists, and terminal states have neither `run` nor `next`. State
names are a literal union, so `run` returning `"dnoe"` is a type error.

### `WorkflowDef`

| field | type | |
|---|---|---|
| `name` | `string` | unique across all loaded modules |
| `title`, `description` | `string?` | shown in the UI |
| `input` | `z.ZodType<I>` | the start input; rejected with 400 / an error if it does not match |
| `data` | `z.ZodType<D>?` | the routine's own state; checked on every `patch`. Defaults apply, so `z.array(...).default([])` starts empty |
| `initial` | `S` | |
| `states` | `{ [K in S]: StateDef }` | |
| `titleOf` | `(input: I) => string` | |
| `retry` | `RetryPolicy?` | `{ max, backoff? }`: attempts after the first failure, with exponential backoff from `backoff` |

### `StateDef`

| field | type | runs |
|---|---|---|
| `title`, `description` | `string?` | |
| `next` | `S[]` | where this state may move to. A move anywhere else throws (`cannot move`), unless forced from the UI |
| `terminal` | `boolean?` | entering it finishes the routine as `done` |
| `guard` | `(ctx) => true \| string` | before entering. Return a string to refuse the move with that reason |
| `onEnter` | `(ctx) => void` | once per visit, before `run` |
| `run` | `(ctx) => S \| Transition<S>` | the state's coroutine; its return value is the next state. **No `run`** means the state waits for a human (the UI's move buttons) or the API |
| `onExit` | `(ctx) => void` | once per visit, when the workflow itself moves on. Manual moves from the UI skip it, because the visit they abandon may be half done |
| `retry` | `RetryPolicy?` | overrides the workflow's |

A **visit** is one stay in a state. Entering a state increments
`ctx.routine.visit`; coming back to a state later is a new visit, so its steps
run again. That is what makes loops (`review → draft → review`) work.

When `run` throws, the state is retried per its policy (the attempt count is
stored, so a restart doesn't reset it). Steps that finished keep their
journaled results, so a retry does not redo them. When retries run out the
routine becomes `failed` and shows up under "Needs you" with Retry and Cancel.

Return `ctx.go("review", "plan written")` instead of `"review"` to put a
reason in the routine's history.

## The state context (`ctx`)

`StateContext<S, I, D>` is passed to `guard`, `onEnter`, `run` and `onExit`.

| member | journaled | |
|---|---|---|
| `routine` | — | `{ id, workflow, key, state, visit }` |
| `input` | — | the validated input (`I`) |
| `data` | — | data as of the start of this visit plus your own patches. Read-only; change it with `patch` |
| `signal` | — | an `AbortSignal`, aborted when someone else moves, retries or cancels the routine. Pass it to anything long-running |
| `step(name, fn)` | yes | runs `fn` once per visit and records its JSON result; on replay returns the record without calling `fn` |
| `patch(partial)` | yes | merges into `data`, validates against the `data` schema, saves it |
| `publish(topic, payload)` | yes | publishes on the bus (validated against the topic's schema) |
| `notify(message)` | yes | a desktop notification (`ais notify`) |
| `log(message)` | yes | a line in the routine's history in the UI |
| `wait.*` | yes | see [Waits](#waits) |
| `agent.start(spec)`, `agent.run(spec)` | yes | see [Agents](#agents) |
| `exec(cmd, args, {cwd, input})` | **no** | runs a process, returns `{ code, stdout, stderr }`. Wrap it in `step` |
| `readFile(path)`, `writeFile(path, text)` | **no** | wrap in `step` when the result decides what happens next |
| `signalCommand(name)` | — | the shell command an agent runs to signal this routine: `rudimentary signal <id> <name>` |
| `go(to, reason?)` | — | builds a `Transition` |

"Journaled" means: the call's outcome is written to the journal under a key
made of the phase (`enter`, `run`, `exit`), a counter and the call's name. On a
replay, after a restart, the call returns what it returned the first time.
That is why the order of those calls must not change between runs (see
[Durability rules](#durability-rules)).

## Waits

Every wait is stored as a row, survives restarts and is shown on the routine's
page while pending. Waits that can time out return a `WaitResult<T>`:

```ts
type WaitResult<T> = { timedOut: false; value: T } | { timedOut: true };
```

| call | resolves when | value |
|---|---|---|
| `wait.event<P>(topic, { where?, timeout? })` | an event on `topic` matches `where` | `EventRecord & { payload: P }` |
| `wait.signal(name, { timeout? })` | `rudimentary signal <routine> <name> [--data JSON]`, or `POST /api/routines/:id/signal` | the signal's `data` (`Json`) |
| `wait.sleep(duration)` | `duration` has passed | — |
| `wait.until(date \| ms)` | that time | — |
| `wait.file(path, { timeout? })` | the file exists | its contents |
| `wait.process(pid, { timeout? })` | the process has exited | `null` |
| `wait.session(sessionId, { timeout? })` | an agent session ended | `SessionResult` |
| `wait.approval({ title, body?, options? })` | a human decided in "Needs you" | `ApprovalResponse` `{ decision, comment }`; never times out |
| `wait.custom(kind, spec, { timeout? })` | a module's wait provider says so | the provider's result |

`Duration` is milliseconds or a string: `"90s"`, `"5m"`, `"1h30m"`, `"2d"`.

`where` is a `Where`: a partial shape of the payload. Scalars must be equal,
objects match field by field, and an array matches when the payload's array
contains every listed element (`{ labels: ["ready"] }`). It is plain data, so
it can be stored with the wait.

An event published *after the wait was first registered* counts, even if the
routine was not parked yet or the process was down: the wait records the bus
sequence number when it is created and catches up from there.

To wait for whichever comes first, start several waits and `Promise.race`
them. The losers are cancelled when the routine leaves the state:

```ts
const done = ctx.wait.signal("implemented");
const ended = ctx.wait.session(sessionId);
const first = await Promise.race([done.then(() => "signal"), ended.then(() => "ended")]);
```

## Agents

```ts
const sessionId = await ctx.agent.start({
  profile: "claude",          // an ais profile
  mode: "interactive",        // or "batch": runs the prompt to its end and exits
  description: "implement",   // the session's name; also the journal key, so keep it stable
  prompt: "…",
  cwd: "/home/me/git/repo",
  worktree: true,             // a git worktree of cwd
  repos: ["/home/me/git/a", "/home/me/git/b"], // or several repos, one worktree each
  group: "work",              // runner-specific; for ais, the tmux session to open a window in
  runner: "ais",              // optional; the config's defaultRunner otherwise
});
const result = await ctx.wait.session(sessionId); // { sessionId, status, exitCode }

// or both at once:
const res = await ctx.agent.run({ profile: "claude", mode: "batch", description: "plan", prompt: "…" });
```

The session is recorded with the routine. The scheduler asks each runner for
the status of all its open sessions in one call (for ais: one `ais state`),
stores it, and puts a session on the dashboard when the agent called
`ais notify` and you have not looked yet, with the command to switch to it.

Agents talk back with `ctx.signalCommand(name)` in their prompt. The agent
runs that command; the routine's `wait.signal(name)` resolves with the
`--data` it passed.

## Durability rules

`run` is ordinary async code, and the engine makes it durable by replaying
it: after a restart it runs the current state's `run` again from the top,
journaled calls return their recorded results instantly, and the coroutine
arrives back at the wait it was parked on. That works if you follow three
rules:

1. **Effects go through `ctx`.** Anything that changes the world, or whose
   result decides what happens next, is a `step`, `patch`, `publish`,
   `notify`, `log`, `wait` or `agent` call. A bare `fetch` or `exec` runs
   again on every replay.
2. **Deterministic in between.** Between those calls, the same input must lead
   to the same calls in the same order. Read `ctx.input` and `ctx.data`; take
   time, random numbers and file contents inside a `step`.
3. **At least once.** A crash between an effect and its journal entry repeats
   the effect. Make steps idempotent where it matters (check before you
   create; use keys).

## Topics and events

```ts
export const ticketChanged = defineTopic({
  name: "tracker.ticket",
  description: "A ticket changed",
  schema: z.object({ id: z.string(), status: z.string() }),
  external: false, // true: may be published through the API / `rudimentary emit`
});
```

Every event is validated against its topic's schema, appended to the event
log (`seq` orders everything), then delivered to waits and triggers. Topics
are internal unless marked `external`: the HTTP API refuses to publish on an
internal topic, so only code loaded from disk can.

An `EventRecord` is `{ seq, topic, payload, source, at }`.

Built-in topics:

| topic | payload | |
|---|---|---|
| `routine.started` | `{ routineId, workflow, key, by }` | |
| `routine.transition` | `{ routineId, workflow, from, to, reason, by }` | |
| `routine.finished` | `{ routineId, workflow, status }` | `done`, `failed` or `cancelled` |
| `routine.signal` | `{ routineId, name, data? }` | external; what `wait.signal` listens to |
| `routine.published` | any JSON | free-form events from routines |
| `job.failed` | `{ job, error }` | |
| `trigger.failed` | `{ trigger, seq, error }` | |

## Triggers

Triggers live in the config, because "this event starts that workflow" is a
decision about one installation.

```ts
eventTrigger<IssueEvent>({
  name: "ready-issue",
  workflow: "plan-implement",
  on: { event: "github.issue", where: { change: "labeled", added: ["ready"] } },
  // or where: (e) => e.payload.labels.includes("ready")
  start: (e) => ({ key: `${e.payload.repo}#${e.payload.number}`, input: { task: e.payload.url } }),
});

scheduleTrigger({
  name: "nightly",
  workflow: "digest",
  on: { schedule: { cron: "0 7 * * 1-5" } }, // or { every: "1h" }
  start: (at) => ({ key: new Date(at).toDateString(), input: {} }),
});
```

`start` returns a `StartRequest` `{ input, key?, title? }`, or `null` to skip
the event. **`key` deduplicates:** while a routine of that workflow with that
key is open, starting another returns the existing one. Use the thing the
routine is about (a ticket URL, a date) as the key.

Event triggers read the event log through a cursor stored on disk, so events
published while the process was down still start routines when it comes
back. A schedule slot missed while down fires once at startup.

A trigger that throws publishes `trigger.failed` and moves on.

## Jobs

A job is background work that is not a routine: no states, no approvals, just
"run this every two minutes and remember what you saw". Pollers are jobs, so
one poll serves every routine interested in the result.

```ts
export const pollTracker = defineJob({
  name: "tracker-poll",
  config: z.object({ project: z.string(), limit: z.number().default(100) }),
  async run(ctx: JobContext<{ seen: Record<string, string> }>, config) {
    const res = await ctx.exec("tracker", ["list", config.project, "--json"]);
    const before = ctx.state?.seen ?? {};
    // … compare, then:
    ctx.publish("tracker.ticket", { id: "T-1", status: "ready" });
    ctx.setState({ seen: { /* … */ } });
  },
});

// in the config: one instance per project
job("tracker-main", pollTracker, { config: { project: "main" }, schedule: { every: "2m" } });
```

`JobContext<St>`: `name`, `signal`, `state` (what `setState` saved last run;
`undefined` the first time), `setState`, `publish`, `exec`, `log`, `now`.
The config is validated against the job's `config` schema when the config
loads. A job that throws publishes `job.failed` and runs again at its next
slot. `runOnStart` (default `true`) runs it once right after startup.

The built-in `github-issues` job (`rudimentary/modules/github`) is an example.

## Wait providers

A wait kind resolved by polling. Modules contribute them; routines use them
with `ctx.wait.custom(kind, spec)`.

```ts
const prMerged: WaitProvider = {
  kind: "github.pr-merged",
  intervalMs: 60_000,
  async check(spec) {
    // spec is whatever the routine passed, as JSON
    const merged = /* … */ false;
    return merged ? { done: true, result: { merged: true } } : { done: false, progress: { checks: "pending" } };
  },
};
```

`check` returns a `PollOutcome`: `{ done: true, result }`, or
`{ done: false, progress? }` (shown on the routine's page). The built-in
`file`, `process` and `session` waits are providers of this kind.

## Runners

```ts
interface AgentRunner {
  readonly name: string;
  start(spec: AgentSpec): Promise<Json>;     // returns a handle; persisted
  status(refs: Json[]): Promise<SessionStatus[]>; // all open sessions of this runner, in one call
}
```

`SessionStatus` is `{ status: "starting" | "active" | "ended" | "unknown",
exitCode, attention: { message, at } | null, attachHint, ref? }`. Return a new
`ref` to replace the stored handle (the ais runner does that once it learns
the session id). Register a runner in a module's `runners`; select it per
agent call with `runner:` or for everything with the config's
`defaultRunner`.

## Modules

```ts
export default defineModule({
  name: "tracker",
  topics: [ticketChanged],
  workflows: [review],
  jobs: [pollTracker],            // job kinds; instances are configured in the config
  waitProviders: [prMerged],
  runners: [],
});
```

A module is a file (or package) that default-exports a `ModuleDef`. Names must
be unique across loaded modules; a clash fails at startup. Modules import
only `rudimentary/sdk` (and their own files and npm packages).

## Config

```ts
export default defineConfig({
  modules: [github, tracker, mine],
  jobs: [job("gh-backend", githubIssues, { config: { repo: "me/backend" }, schedule: { every: "2m" } })],
  triggers: [/* eventTrigger(…), scheduleTrigger(…) */],
  defaultRunner: "ais",
  server: { host: "127.0.0.1", port: 7317 },
});
```

`rudimentary start` finds it at `--config FILE`, `$RUDIMENTARY_CONFIG`,
`./rudimentary.config.ts` or `~/.rudimentary/config.ts`, imports it, and
registers everything. It is the only place code enters the system.

## Type index

Types exported from `rudimentary/sdk`, for annotations:

| type | |
|---|---|
| `WorkflowDef`, `StateDef`, `StateContext`, `Transition` | [Workflows](#workflows), [the state context](#the-state-context-ctx) |
| `Waits`, `WaitResult`, `ApprovalRequest`, `ApprovalResponse`, `SessionResult` | [Waits](#waits) |
| `AgentSpec`, `AgentRunner`, `SessionStatus` | [Agents](#agents), [Runners](#runners) |
| `TopicDef`, `EventRecord`, `Where` | [Topics and events](#topics-and-events) |
| `EventTrigger`, `ScheduleTrigger`, `TriggerDef`, `StartRequest`, `Schedule` | [Triggers](#triggers) |
| `JobDef`, `JobContext`, `JobInstance` | [Jobs](#jobs) |
| `WaitProvider`, `PollOutcome` | [Wait providers](#wait-providers) |
| `ModuleDef`, `Config` | [Modules](#modules), [Config](#config) |
| `Json`, `Duration`, `ExecResult` | JSON values, `"5m"`-style durations, `{ code, stdout, stderr }` |

Functions: `defineWorkflow`, `defineTopic`, `defineJob`, `job`,
`eventTrigger`, `scheduleTrigger`, `defineModule`, `defineConfig`, and `z`
(zod 4, re-exported so modules use the same instance as the engine).

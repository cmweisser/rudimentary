# The workflow API

Everything a workflow, job, trigger or module can use comes from one import:

```ts
import { defineWorkflow, defineModule, z, type StateContext } from "rudimentary/sdk";
```

`src/sdk/index.ts` is the whole public surface. dependency-cruiser fails the
build if a module or an example imports anything else from `src/` (other
modules aside), so what is
on this page is what you can rely on; the engine behind it can change.
`test/docs.test.ts` fails if something is exported from the sdk and not
described here.

Contents: [Building blocks](#building-blocks) ·
[Workflows](#workflows) · [The state context](#the-state-context-ctx) ·
[Waits](#waits) · [Forms and reviews](#forms-and-reviews) ·
[Agents](#agents) · [State contracts](#state-contracts) · [Pools](#pools-concurrency-and-rate-limits) ·
[Event handlers](#event-handlers) · [Child routines](#child-routines) ·
[Durability rules](#durability-rules) ·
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
| runner | something that runs agent sessions | an `AgentRunner` object | a module (built in: `local`, `ais`) |
| module | a bundle of the above | `defineModule` | the config |
| pool | a limit on how many routines hold a slot at once, or start per hour/day | `pool` | the config |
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
| `version` | `string?` | optional label for replay diagnostics |
| `title`, `description` | `string?` | shown in the UI |
| `input` | `z.ZodType<I>` | the start input; rejected with 400 / an error if it does not match |
| `data` | `z.ZodType<D>?` | the routine's own state; checked on every `patch`. Defaults apply, so `z.array(...).default([])` starts empty |
| `result` | `z.ZodType?` | what a finished routine's data holds, for the routines that start it. The [contract explorer](#testing-workflows) stands in for the workflow with a stub that returns samples of it |
| `initial` | `S` | |
| `states` | `{ [K in S]: StateDef }` | |
| `titleOf` | `(input: I) => string` | |
| `retry` | `RetryPolicy?` | `{ max, backoff? }`: attempts after the first failure, with exponential backoff from `backoff`. Throw a `RetryableError` (from `rudimentary/sdk`) for a failure that running the state again may fix, such as an agent that ended without its result: the engine retries it like any error, and the [contract explorer](#the-contract-explorer) ends such a path as `retried` instead of failing it |
| `uses` | `Uses<I, D>?` | pool slots held for the routine's whole life; see [Pools](#pools-concurrency-and-rate-limits) |
| `spaces` | `(string \| null)[]?` | the spaces its routines may run in (`null`: global). A start anywhere else is refused with 400 before a routine exists; the dashboard offers only these. Left out: any space and global |
| `on` | `EventHandler[]?` | react to events in any state; see [Event handlers](#event-handlers) |
| `emits` | optional list of topic definitions or names | topics `ctx.publish` may use; checked at startup, shown on the workflow's page. When given, publishing anything else fails |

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
| `uses` | `Uses<I, D>?` | pool slots held while in this state; the routine queues for them before `onEnter` |
| `contract` | `StateManifest?` | the state's declared contract as data; set by the [building blocks](#state-contracts), served on the workflow, read by the explorer |
| `retired` | `string[]?` | journaled operations the code no longer makes, as `"<op>:<name>"`; a visit recorded on older code passes over them on replay. See [Changing a workflow with routines in flight](#changing-a-workflow-with-routines-in-flight) |
| `agents` | `AgentDecl[]?` | the agents the state runs, for the dashboard: see [Declaring a state's agents](#declaring-a-states-agents) |
| `children` | `string[]?` | the workflows it starts routines of (`ctx.routines.start`), by name: their agents are this routine's to switch too (a `fanOut` names its own) |

#### Declaring a state's agents

The code that starts a state's agents is a function of the routine, so the
dashboard cannot tell from the definition which agents a state runs. A state
says so in `agents`, a list of `AgentDecl`:

| field | type | |
|---|---|---|
| `role` | `string` | its slot in the state, unique there: `"maker"`, `"coder"` |
| `label` | `string?` | what to call it, where the role is terse: `"planner"` |
| `profile` | `string` | the harness profile it runs with by default |
| `model` | `ModelChoice?` | its default model; none: the harness's own |
| `templates` | `string[]?` | the prompt templates its prompts are made of, by the names their parts carry (`renderParts`) |
| `does` | `string?` | what it does, in a few words |
| `continues` | `string?` | whose conversation it continues or branches from, in words ("the coder"): it runs on that one's harness, whatever `profile` says |

`GET /api/workflows` serves them on each state as `agents`
(`AgentManifest`: the model as its id, its `fallback` apart, absent fields
null), and `agentManifest(decl)` makes one. A session started for one says
which with `AgentStart.slot` (its role), kept as the session's `slot` tag; a
state that declares a single agent needs not, its sessions are that one.
`critiqueLoop` and `blocks().loop` declare `"maker"` and `"checker"` from
roles given as plain objects (profile, model, and `roles` as the label) and
merge what their own `agents` says, which a side given as a function of the
routine needs; their sessions carry the slot. `agentStep` gives its sessions
the slot `role`, and may declare only that role. A state that declares a
role twice fails `defineWorkflow`.

#### Switching a routine's agents to another harness or model

A routine can run its agents on another harness and model than the
workflow declares, without changing the workflow: chosen when it starts
(`POST /api/routines` with `agents`, `rudimentary run … --agent
KEY=HARNESS/MODEL`, the start form's "agents and models"), or while it runs
(`POST /api/routines/:id/agents` with the whole new set, `rudimentary
agents ROUTINE --set KEY=HARNESS/MODEL --clear KEY`, the routine's "Agents
and models" card). The routine keeps them as `agentOverrides`
(`AgentOverrides`): by key, an `AgentOverride` `{ harness, model }`
(`"default"`: the harness's own model). Keys:

- `"*"`: every agent;
- `"<state>.<role>"`: one declared agent (`StateDef.agents`, its role the
  session's `slot`);
- `"<workflow>/<state>.<role>"`: an agent of a workflow a state starts
  (`children`, `fanOut`), e.g. a research lane's researcher.

The most specific applies. Child routines inherit their parent's
overrides as they are when the child starts. Checked when set: a key must
name an agent, the harness one a runner offers, the model one offered for
it (`GET /api/agent-choices?workflow=W`: `AgentChoices`, the harnesses and models, profiles,
and the workflow's agents as `AgentSlot`s; `rudimentary agents W --list`).

An override applies when an agent session starts, never to one already
running. A new conversation on another harness takes the profile of the
same family on it (`claude-research` → `pi-research`; see the local
runner's `family`); where there is none, the agent runs as declared. A
session continuing a conversation (resume, fork) keeps its harness, and
takes the override's model only when the override is for that harness.
Each start that applies an override (or cannot) is logged in the routine's
history, and the session is tagged `override` (`"pi/gpt-6.2-sol"`). The
override is read when the session starts, so replays start nothing anew.

A **visit** is one stay in a state. Entering a state increments
`ctx.routine.visit`; coming back to a state later is a new visit, so its steps
run again. That is what makes loops (`review → draft → review`) work.

When `run` throws, the state is retried per its policy (the attempt count is
stored, so a restart doesn't reset it). Steps that finished keep their
journaled results, so a retry does not redo them. When retries run out the
routine becomes `failed` and shows up under "Needs you" with Retry, Run
again from scratch and Cancel. **Retry** runs the state again in the same
visit, journal kept: right for a crash in plain code (a network error), but
an agent session the state started is the same ended session again.
**Run again from scratch** (`POST /api/routines/:id/rerun`, `engine.rerun`)
enters the state anew, a new visit with an empty journal, so its agents start
afresh; sessions of the old visit still running are stopped. It works on an
active routine too (the toolbar of the routine page's state machine).

### Pausing: step mode and breakpoints

A routine can stop for a person before it moves. In **step mode** it stops
before every move its workflow makes; with a **breakpoint** on a state it
stops before a move into that state. Set them on the routine page (the
toolbar, and a state's panel) or with `POST /api/routines/:id/control`
`{ step?, breakpoints? }` (`engine.setControl`). A held routine has finished
its state and chosen where to go: the move shows on the map, and
**Continue** (`POST /api/routines/:id/continue`) makes it. To go elsewhere,
move it by hand instead (a state's **Move here**). The hold is a wait of the
visit, so it survives a restart. Turning pausing off lets a held routine go
on at once. Moves made by event handlers (`on`) do not stop.

Return `ctx.go("review", "plan written")` instead of `"review"` to put a
reason in the routine's history.

## The state context (`ctx`)

`StateContext<S, I, D>` is passed to `guard`, `onEnter`, `run` and `onExit`.

| member | journaled | |
|---|---|---|
| `routine` | — | `{ id, workflow, key, state, visit, space }` |
| `space` | — | `{ name, settings }`: the routine's space (`name: null` when global) and the `settings` the config gave it; see [Spaces](#spaces) |
| `input` | — | the validated input (`I`) |
| `data` | — | data as of the start of this visit plus your own patches. Read-only; change it with `patch` |
| `signal` | — | an `AbortSignal`, aborted when someone else moves, retries or cancels the routine. Pass it to anything long-running |
| `step(name, fn)` | yes | runs `fn` once per visit and records its JSON result; on replay returns the record without calling `fn` |
| `patch(partial)` | yes | merges into `data`, validates against the `data` schema, saves it |
| `publish(topic, payload)` | yes | publishes in the routine's space. Pass a topic definition to check the payload against the schema's input type |
| `notify(message)` | yes | a desktop notification through `ais notify` when the config has `ais` (`ais: {}` is enough), none otherwise; `RUDIMENTARY_NOTIFY=0` turns them off |
| `log(message)` | yes | a line in the routine's history in the UI |
| `progress(value)` | no | where the state is, for the dashboard: on the routine page and under the state's node, until the routine moves. `{ label, round, of, phase }` reads "label · round 2/3 · phase"; anything else shows as JSON. Call it whenever it changes; a replay just says it again |
| `wait.*` | yes | see [Waits](#waits) |
| `agent.start(spec)`, `agent.run(spec)`, `agent.stop(id)` | yes | see [Agents](#agents) |
| `routines.start(workflow, request)` | yes | start a child routine. Pass a workflow definition to check `request.input`; see [Child routines](#child-routines) |
| `document(name, version?)` | yes | a version of a document stored on this routine (by `wait.review`): `{ version, body }` or `null` |
| `artifacts.put`, `.putFile`, `.get`, `.list` | yes | immutable, versioned outputs kept with the routine; see [Artifacts](#artifacts) |
| `sessions.list(filter?)`, `.get(id)`, `.transcript(id)` | yes | this routine's agent sessions and what they said; see [Looking back at sessions](#looking-back-at-sessions) |
| `exec(cmd, args, {cwd, input})` | **no** | runs a process, returns `{ code, stdout, stderr }`. Wrap it in `step` |
| `readFile(path)`, `writeFile(path, text)` | **no** | wrap in `step` when the result decides what happens next |
| `signalCommand(signal)` | — | the shell command an agent runs to signal this routine: `rudimentary signal <id> <name>`. Takes a signal definition or name |
| `inspectCommand()` | — | the shell command an agent runs, followed by a subcommand, to read the instance without changing it: `rudimentary inspect` with the server's address and its read-only token. See [Ask](#ask-questions-about-the-installation) |
| `cliCommand()` | — | the shell command an agent runs, followed by a subcommand, to use the instance with full rights (`run`, `signal`, `emit`, `show`, `inspect`): the CLI with the server's address and its full token, never the read-only one. Only for agents that act for the person. See [Chat](#chat-conversations-with-an-agent) |
| `workDir` | — | a directory for this routine's files, e.g. what its agents write for it (under the data directory) |
| `go(to, reason?)` | — | builds a `Transition` |

"Journaled" means: the call's outcome is written to the journal under a key
made of the phase (`enter`, `run`, `exit`), a counter and the call's name. On a
replay, after a restart, the call returns what it returned the first time.
That is why the order of those calls must not change between runs (see
[Durability rules](#durability-rules)).

## Typed handles

The objects returned by `defineTopic` and `defineWorkflow` are handles as
well as definitions. Pass the topic to `ctx.publish` (in workflows and
jobs) and `ctx.wait.event`, or pass the workflow to `ctx.routines.start`.
Publishing and starting use the schemas' input types, so fields with
defaults may be omitted. Waiting for an event infers the payload from the
topic schema's output type. Use JSON-compatible outputs for topic schemas:
the bus stores and delivers JSON, not JavaScript objects such as `Date`.

A helper that starts workflows it is given can take a
`WorkflowRef<Sent>`, where `Sent` is the input it starts them with. It
accepts any workflow whose input accepts every `Sent` (fields it does not
send may be optional or defaulted), and rejects one that needs more than
`Sent` has:

```ts
type LaneStart = { slug: string; instruction: string };
async function startLane(ctx: StateContext<string, unknown, unknown>, lane: WorkflowRef<LaneStart>, l: LaneStart) {
  return ctx.routines.start(lane, { input: l });
}
```

To start a workflow defined somewhere you cannot import the definition
from (built inside another module's factory, say), make a reference from its
name and input schema with `workflowRef(name, schema)`. The input type comes
from the schema. A hand-built `{ name, input }` object is not a
`WorkflowRef`: it carries no input type to check against.

Use `defineSignal({ name, schema, description? })` to share a name and a
schema between `ctx.wait.signal` and `ctx.signalCommand`. The definition
is not registered; the wait returns the parsed schema output.

String forms of `publish`, `wait.event` and `routines.start` are deprecated
but still work. Signal names remain supported as strings, including for
computed names or waits without a schema.

## Waits

Every wait is stored as a row, survives restarts and is shown on the routine's
page while pending. Waits that can time out return a `WaitResult<T>`:

```ts
type WaitResult<T> = { timedOut: false; value: T } | { timedOut: true };
```

| call | resolves when | value |
|---|---|---|
| `wait.event(topic, { where?, timeout?, after? })` | an event on `topic` matches `where` | `EventRecord & { payload: P }`, with `P` inferred from the topic |
| `wait.signal(signal, { timeout? })` or `wait.signal(name, { timeout?, schema? })` | `rudimentary signal <routine> <name> [--data JSON]`, or `POST /api/routines/:id/signal` | the signal's `data`, parsed by its schema if given. Data that does not match is refused: the sender's command fails with the reason |
| `wait.sleep(duration)` | `duration` has passed | — |
| `wait.until(date \| ms)` | that time | — |
| `wait.file(path, { timeout? })` | the file exists | its contents |
| `wait.process(pid, { timeout? })` | the process has exited | `null` |
| `wait.session(sessionId, { timeout? })` | an agent session ended | `SessionResult` |
| `wait.decision({ title, reason, evidence?, options })` | a human picked an option on the decision card in "Needs you" | `DecisionResponse` `{ option, decision, comment, by }`; never times out. See [Decisions](#decisions) |
| `wait.approval({ title, body?, options? })` | a human decided in "Needs you" | `ApprovalResponse` `{ decision, comment, by? }`; never times out. Prefer `wait.decision` |
| `wait.input({ title, body?, schema, initial? })` | a human filled in a form in "Needs you" | the values, parsed by `schema` |
| `wait.review({ title, document, body, format?, description?, options?, replies?, meta? })` | a human reviewed the document, line by line | `ReviewResponse` |
| `wait.routine(id, { timeout? })` | that routine is `done` or `cancelled` | `RoutineResult` `{ routineId, status, data }`; with a `timeout`, a `WaitResult<RoutineResult>` (the routine keeps running when the wait times out) |
| `wait.custom(kind, spec, { timeout? })` | a module's wait provider says so | the provider's result |

`Duration` is milliseconds or a string: `"90s"`, `"5m"`, `"1h30m"`, `"2d"`.
`parseDuration(d)` turns one into milliseconds (and throws on an invalid one),
for a workflow that counts with its own durations.

`where` is a partial shape of the payload (`WhereOf<P>` for a topic handle,
`Where` for a string topic name). Scalars must be equal,
objects match field by field, and an array matches when the payload's array
contains every listed element (`{ labels: ["ready"] }`). It is plain data, so
it can be stored with the wait.

An event published *after the wait was first registered* counts, even if the
routine was not parked yet or the process was down: the wait records the bus
sequence number when it is created and catches up from there. Events before
that do not count, so **register a wait before you cause what it waits
for**. A signal is the exception at the start of a state: a wait for a
signal also counts one sent since the routine entered the state, before
the state's code registered the wait (someone who sees the routine idle
and sends a follow-up is not lost), except one that an earlier wait for
the same signal in this visit already took. Calling `ctx.wait.signal(…)`
registers it right away; you can await the promise later:

```ts
const planSignal = defineSignal({ name: "plan", schema: z.object({ text: z.string() }) });
const session = await ctx.agent.start({ /* … */ prompt: ctx.signalCommand(planSignal) });
const sent = ctx.wait.signal(planSignal);   // registered now
const ended = ctx.wait.session(session);
const first = await Promise.race([sent, ended.then(() => null)]);
```

To go through a stream of events one at a time, skipping some, pass the
last one's `seq` as `after`: the next wait counts everything after it, even
events published before that wait was registered.

```ts
import { prTopic } from "rudimentary/modules/github";

let after: number | undefined;
for (;;) {
  const r = await ctx.wait.event(prTopic, { where: { url }, ...(after === undefined ? {} : { after }) });
  if (r.timedOut) break;
  after = r.value.seq;
  if (isMine(r.value.payload)) continue; // skip it; nothing after it is lost
  break;
}
```

To wait for whichever comes first, start several waits and `Promise.race`
them. The losers are cancelled when the routine leaves the state:

```ts
const done = ctx.wait.signal("implemented");
const ended = ctx.wait.session(sessionId);
const first = await Promise.race([done.then(() => "signal"), ended.then(() => "ended")]);
```

The winner of the race is not recorded. If a losing wait also resolves
before a restart, replay can pick a different winner (with equally ready
promises, array order breaks the tie). If this changes which durable
operation comes next, the visit fails with `non-deterministic replay` rather
than running the wrong branch.

## Decisions

`wait.decision` puts a **decision card** in "Needs you": what went wrong,
the evidence, and every option with what it does. It is the way to ask a
person to choose; `wait.approval` is the same wait with a free-form body.

```ts
const a = await ctx.wait.decision({
  title: `Research lanes need a decision`,
  reason: `Lane **prices** did not pass its audit: ${lane.summary}`,
  evidence: [
    { label: "lane prices", ref: { routine: lane.routineId }, note: `outcome ${lane.outcome}` },
    { label: "its report", ref: { document: "lanes/prices/attempt-1" } },
    { label: "the auditor", ref: { session: auditor } },
    { label: "the ticket", ref: { url: ticketUrl } },
    "Two other lanes passed.",
  ],
  options: {
    retry: { consequence: "runs this lane again; your comment is added to its instruction" },
    continue: { label: "go on without it", consequence: "the report names it as an unverified gap" },
  },
});
if (a.option === "retry") { /* a.comment … */ }
```

- `reason` (Markdown) says what went wrong, from data. It **may not be empty**:
  a card with nothing to decide on is a bug, and the call throws (a
  `ContractViolation` in a contracted state) instead of putting it up.
- `evidence` is a list of `Evidence`: free text, or `{ label, ref?, note? }`
  where an `EvidenceRef` is `{ routine }` (its page), `{ routine, visit }`
  (one visit in its story), `{ document, routine?, version? }` (a document
  on a routine, this one by default), `{ session }` (its transcript),
  `{ workflow, state?, field? }` (a workflow's page, on a state's card or a
  field's flow), `{ repo, sha, path, line? }` (a source file at a commit;
  `repo` is a build's name from `/api/about`) or `{ url }`. The dashboard
  renders refs as links. `evidenceRefSchema` is the same as a zod schema,
  for refs that come from outside (an agent's answer); `refText(ref)` is one
  in words, as the CLI prints it.
- `options` maps each option's name (what the routine gets back) to a
  `DecisionOption`: `consequence`, what happens when it is picked (required,
  not empty), and `label`, its button (default the name). They show in order.
  An option left out or `undefined` is not offered, so a card can offer one
  only when it applies (`...(missing.length ? { except } : {})`).
- The result is a `DecisionResponse`: `option`, the same value as `decision`,
  the `comment` from the card's comment box, and `by`, who answered.

The card is stored as the item's `spec` (a `DecisionSpec`: `reason`,
`evidence`, `options`), and as Markdown in its `body` for the CLI. It is an
approval wait with the title as its key, exactly like `wait.approval`, so a
routine parked on `wait.approval` resumes on `wait.decision` with the same
title (and the same option names) after a restart: its card stays as the old
body until it is answered.

A contracted state lists its decisions in `contract.decides` (`DecidesDef`:
`{ title, options }`); see [State contracts](#state-contracts).

## Forms and reviews

Both put an item in "Needs you" and park the routine until a human answers.

**Forms.** `wait.input` takes a zod schema; the dashboard renders a form from
its JSON schema (strings, numbers, booleans, enums, arrays of strings, nested
objects) and the server validates the answer against the zod schema before
the routine sees it, so the value is typed and checked. An array of strings is
a text box with one entry per line; an array of fixed values
(`z.array(z.enum([…]))`) is a checkbox per value instead, labelled with the
value, and `z.array(z.union([z.literal("lint").describe("Style only"), …]))`
adds each literal's description under its box. Either way the answer is the
array of entries, in the schema's order for checkboxes, and `initial` or the
default pre-ticks them.
An object whose properties each pick one of a few strings
(`z.object({ "1": z.enum(["fix now", "file as ticket", "ignore"]), "2":
z.enum(["file as ticket", "ignore"]) })`) is a grid of radios: a row per
property, labelled by its description (else its key), a column per value. A
row that allows fewer values leaves those cells empty, so one choice per row
is all an answer can say. A column is labelled by its value, or by a
literal's description (`z.union([z.literal("fix").describe("Fix now"), …])`).
`initial` or each property's default picks a row's starting value, and the
answer is the object of picked values.

```ts
const answers = await ctx.wait.input({
  title: "Refinement questions for #12",
  body: "The ticket does not say which database to use.",
  schema: z.object({
    database: z.enum(["postgres", "sqlite"]).describe("Which database?"),
    notes: z.string().default(""),
  }),
});
```

`.describe()` on a field becomes its label.

**Open choices.** An enum is a closed list. When there are a few likely
answers but any other is fine too, use `suggest(options, field?)`: a string
field whose form shows the options in a menu, with **other…** to type a value
instead. The options travel as `suggestions` in the field's JSON schema; the
server accepts any string the field's own schema accepts.

```ts
schema: z.object({
  category: suggest(["bug", "feature", "chore"]).default("bug").describe("What kind of ticket is **#12**?"),
}),
```

**Questions from agents.** An agent that needs a decision sends questions in
its signal as `agentQuestion` (`AgentQuestion`): `{ id, question, why?,
options?, default? }`, `options` being its suggested answers and `default` the
one it would pick. `questionFields(questions)` turns them into form fields keyed
by `id`: a menu of the options (with **other…**) where it gave any, a text
field otherwise, preset to its default or else required.

```ts
const turn = z.object({ summary: z.string(), questions: z.array(agentQuestion).default([]) });
// … the agent signalled `turn` …
const answers = await ctx.wait.input({ title: "The agent asks", schema: z.object(questionFields(t.questions)) });
```

**Reviews.** `wait.review` stores `body` as a new version of the named
document on the routine and asks for a decision on it. The reviewer can
comment on single lines or line ranges as well as on the whole document.
`meta` is kept on that version (next to `review: true`): say where the
document came from, e.g. `{ loop: "plan", record: 2, summary: 3 }` for a plan
a critique loop produced.

```ts
const review = await ctx.wait.review({
  title: "Plan for #12",
  document: "plan",          // versions: plan v1, v2, … on this routine
  body: planMarkdown,
  options: ["approve", "rework"],
  replies,                   // the agent's answers to the previous round's threads
});
```

`ReviewResponse` is:

```ts
{
  decision: "rework",
  comment: "Close. Two things.",            // on the review as a whole
  document: "plan",
  version: 2,
  threads: [                                 // ReviewThread[]
    { id: "t1", anchor: { start: 14, end: 16, quote: "the text of lines 14–16" }, body: "Use the kv table." },
    { id: "t2", anchor: null, body: "Add a rollback section." },
  ],
}
```

An anchor (`ReviewAnchor`) holds the 1-based, inclusive line numbers *in that
version* and the text of those lines, so a comment still makes sense after
the document changed.

To hand a review to an agent, `renderReview(review)` turns it into Markdown:
the decision, the overall comment, then each comment with the lines it is
about quoted, in document order, and a closing instruction to answer every
thread. Write it next to the document and point the agent at it.

The agent answers with `ThreadReply[]` (`{ thread, status: "addressed" |
"declined" | "question", note }`), usually as part of a typed signal;
`threadRepliesSchema` is the zod schema for that list. Pass the replies to the
next `wait.review` call and the dashboard shows each earlier comment with the
agent's answer next to it, alongside a diff from the previous version.

**Reviewing code.** With `format: "diff"`, `body` is a unified diff
(`git diff`, `gh pr diff`; `pulls.diff` below fetches a PR's) and the
dashboard shows it file by file instead of as Markdown. `description` is
Markdown shown above it (works for documents too), e.g. the PR link and what
the agent says it changed. A comment's anchor then also says where it is in
the code: `file`, `side` (`"new"` for added and unchanged lines, `"old"` when
every line is a removed one) and that side's `line` and `endLine`; `start`,
`end` and `quote` still point at lines of the diff text. `renderReview`
names the file and line and quotes the lines as a `diff` block.

```ts
const { diff, truncated } = await ctx.step("diff", () => pulls.diff(ctx, prUrl));
const review = await ctx.wait.review({
  title: `PR: ${title}`,
  document: "pr",            // a version per round, like a plan
  body: diff,
  format: "diff",
  description: `[${prUrl}](${prUrl})${truncated ? " (diff cut short: the rest is on GitHub)" : ""}`,
  options: ["merge", "rework", "drop"],
});
```

The review lives in rudimentary, not on GitHub: GitHub does not let you
approve a PR opened under your own account, which is what an agent using
your `gh` does.

## Agents

```ts
const sessionId = await ctx.agent.start({
  profile: "claude",          // a profile of the runner: one of `local.profiles`, or an ais profile
  mode: "interactive",        // or "batch": runs the prompt to its end and exits
  description: "implement",   // the session's name; also the journal key, so keep it stable
  prompt: "…",
  cwd: "/home/me/git/repo",
  worktree: true,             // a git worktree of cwd
  repos: ["/home/me/git/a", "/home/me/git/b"], // or several repos, one worktree each
  read: ["/home/me/git/c"],   // read-only (the local runner's sandbox; ais ignores it)
  group: "work",              // runner-specific; for ais, the tmux session to open a window in
  runner: "ais",              // optional; the config's defaultRunner otherwise
});
const result = await ctx.wait.session(sessionId); // { sessionId, status, exitCode }

// or both at once:
const res = await ctx.agent.run({ profile: "claude", mode: "batch", description: "plan", prompt: "…" });
```

`ctx.agent.start` takes an `AgentStart`: the runner's `AgentSpec` plus
`runner`, `resume`, `fork`, `tags`, `slot`, `uses` and `queueWarningAfter`.
`slot` says which of the state's declared agents the session is (see
[Declaring a state's agents](#declaring-a-states-agents)).
`uses: ["agents"]` on an agent start acquires global and space slots for that
session only. Admission waits do not start its execution timeout. Slots remain
reserved until the runner confirms exit, even if stop fails or the routine is
cancelled. Do not also hold the same pool through state or workflow `uses`.
`queueWarningAfter: "15m"` sends one warning per prolonged admission wait.

**Models.** `model` picks the model a session runs, a `ModelChoice`:

```ts
model: "gpt-6.1-terra"                                  // strict: not available, the start fails
model: { id: "fable", fallback: ["opus", "default"] }   // the first available; "default": the harness's own
```

The ais runner passes it as `ais run --model … --model-fallback …`; ais
checks availability with the profile's `model.check` before it starts
anything (the local runner does not check: an unknown model fails the
turn). When nothing allowed is available the runner
throws `ModelUnavailableError`, and the engine fails the routine **without
retrying**, whatever the retry policy: it shows in "Needs you" with the
models tried, and Retry once the model is back. A resume or fork keeps its
source's model unless it names one. Each session records `profile`, `model`
(what ran; `"default"` for the harness's own) and `modelRequested`, and the
dashboard shows them, so a fallback is visible.

**Forks.** `fork: sessionId` starts a new conversation branched from an ended
session's, in its directory, on its runner, with `prompt` as the next
message; the original is left as it was. Forks are not writers of the
original conversation, so several can run at once (e.g. the same
retrospective question to the coder's conversation with different models).
A fork waits for sessions still running in the source's conversation, like a
resume. Harnesses do not mix: a fork or resume runs in its source's harness.

**Tags.** `tags: { loop: "cheap", role: "maker" }` labels a session for
finding it later.

### Looking back at sessions

```ts
const makers = await ctx.sessions.list({ tags: { loop: "cheap", role: "maker" } }); // also { visit, status }
const text   = await ctx.sessions.transcript(makers[0].id);   // null when the runner has none
const one    = await ctx.sessions.get(id);                    // null when it is not this routine's
```

`SessionInfo` is `{ id, description, mode, status, exitCode, visit, profile,
model, modelRequested, resumes, forkOf, takeover, cwd, tags, startedAt,
usage }` (`usage`: see `SessionUsage` under Runners),
oldest first. Each call is journaled, so a replay sees the list and the
transcript as they were. Only the routine's own sessions are listed.

### Prompts

`renderPrompt(template, vars)` fills `{{name}}` and keeps
`{{#name}}…{{/name}}` when `name` is truthy (`{{^name}}…{{/name}}` when it is
not). A placeholder with no entry in `vars` throws, so a typo shows at once
instead of reaching the agent. Values are strings, numbers, booleans or
`null` (empty).

```ts
renderPrompt("Round {{round}} of {{max}}.{{#final}} Decide now: approve or reject.{{/final}}", { round: 3, max: 3, final: true });
```

**Prompts with parts.** Wherever a prompt goes (`agent.start`, `agentTurn`,
a loop role's `prompt` and `next`), a `PromptInput` is accepted: a string, or
a `Prompt`, `{ parts: PromptPart[] }`, where a `PromptPart` is `{ text,
template?, var?, source? }`. The agent gets the text either way; the parts
are kept with the session (`GET /api/sessions/:id/prompt`), and the
dashboard shows the template's text apart from the values filled into it,
each with its variable and, when the code says, where it came from.

`GET /api/workflows/:name/agents?limit=30` gathers what the workflow's
latest routines (default 30, newest first) started, per state and role: the
profiles and models the sessions ran on, the templates their prompts were
made of, how often each started a new conversation, continued or forked
one, and the latest session (whose prompt shows what the role is told). A
role is a loop's side (its `loop` and `role` tags), or else the session's
description after the last " · ", without a trailing round or counter.
Take-overs are left out. The workflow page shows it on each state card,
since a block's agents are functions of the routine and the definition
cannot say which.

- `renderParts(name, template, vars)` is `renderPrompt` that keeps the
  parts: the template's text is tagged `name`, each value `name` and its
  variable. A value may be a `PartValue`: plain, or `{ value, source }`
  (`source`: "artifact plan/critique v3", "file brief.md").
- `joinPrompts(...pieces)` puts prompts and strings one after the other.
- `promptText(p)` is the text, `promptParts(p)` the parts (a string is one
  part with no template), `isPrompt(x)` tells a `Prompt` from anything else.

`critiqueLoop` keeps its own additions apart: the protocols, the default
revision request and the nudge are parts of templates named
`rudimentary: …`, and the critique in a revision request names its artifact
(`critiqueSource(rounds)` gives that label for your own `next`).

```ts
prompt: (t) => joinPrompts(renderParts("plan-check", tpl.check, { summary: { value: t.summary ?? "", source: "the planner's summary" } }), "\n")
```

**Turns.** `resume` is the id of an earlier session (what `agent.start`
returned): the new session continues that conversation, in its directory
(its worktree included), with `prompt` as the next message. `cwd`,
`worktree` and `repos` do not apply then, and the session runs on the same
runner. That is how a workflow works with an agent in turns: a batch run
ends when the agent is done or needs you, the routine asks you (a form, a
review), and the next turn resumes the conversation with your answer.

```ts
const first = await ctx.agent.start({ profile: "claude", mode: "batch", description: "implement", prompt: plan, cwd, worktree: true });
// … the agent signalled a question; you answered a form …
const next = await ctx.agent.start({ profile: "claude", mode: "batch", description: "implement, turn 2", prompt: answers, resume: first });
```

A conversation has one writer at a time: a resume first waits for every
session still running in the same conversation (sessions that lead back,
`resume` by `resume`, to the same first one: a take-over you have open, say)
to end. The routine's history says what it waits for.

With the ais runner, batch sessions run headless (`ais run --headless`,
in the background, no tmux pane) and interactive ones open a tmux window.
The dashboard shows each session's transcript (`ais log --full`; for a
resumed one that is the whole conversation) and the command to take it
over in a terminal (`ais restart <id>`) or follow it (`ais log <id> -f`).
**Take over** on an ended session (`POST /api/sessions/:id/takeover`) does
the same from the dashboard: the runner resumes the conversation in a new
interactive session, recorded with the same routine. The ais runner opens
it in the tmux session the work's runs named (`group`), even when they ran
headless. It is
refused while the routine has a session running, and a turn the routine
starts on that conversation meanwhile waits for the take-over to end, so a
conversation never has two writers. Unknown writer status blocks resuming too:
a lost connection does not confirm exit. Take-overs reserve global and space
agent capacity; when full or already queued they refuse visibly rather than
jumping the queue or exceeding the limit. The routine carries on as it was; the agent's signal (e.g.
`turn`) moves it on when you are done. When the take-over ends, `session.ended` (with `takeover: true`)
is published, so a workflow can notice one that ended without its signal and
resume the conversation to ask for it.

The session is recorded with the routine. The scheduler asks each runner for
the status of all its open sessions in one call (for ais: one `ais state`),
stores it, and puts a session on the dashboard when the agent called
`ais notify` and you have not looked yet, with the command to switch to it.

**`agentTurn`** wraps one turn: it registers the signal wait, starts (or
resumes) the session, and waits for whichever comes first, the signal or the
session's end. After the signal it waits for the session to close: up to
`settle` (default 10m for batch, then it stops the session), or for as long as
the human keeps an interactive pane open. A session must have ended before the
next turn can resume it, which is why it waits.

```ts
const turn = z.object({ outcome: z.enum(["done", "question"]), summary: z.string() });
const r = await agentTurn(ctx, {
  profile: "claude", mode: "batch", description: `turn ${n}`, resume: ctx.data.session,
  prompt: `… When you are done, run: ${ctx.signalCommand("turn")} --data '{"outcome":"done","summary":"…"}'`,
  schema: turn,                 // TurnSpec<T>: AgentStart + signal? (default "turn"), schema, settle?
});
// TurnResult<T>: { session, value: T | null, exitCode }; value null: it ended without signalling
```

**Crashed sessions are run again.** A session that exits non-zero without
its signal crashed: the harness hit a usage limit, could not reach its API,
failed to start. That is not an agent that ended its turn and forgot the
signal (exit 0), so `agentTurn` waits and runs the same turn again (same
prompt, resuming or forking the same source), `backoff` doubling each time,
at most `max` times; then it gives `value: null` as before. `crashRetry`
(`CrashRetry`: `{ max, backoff }`) on the spec changes it, `false` turns it
off; the default is `DEFAULT_CRASH_RETRY`, 5 times from 5m (5, 10, 20, 40,
80 minutes). The waits are durable, and a signal sent by hand meanwhile
still counts. Critique loops use `agentTurn` for every turn (`crashRetry` on
the loop), so a usage limit pauses a loop instead of stalling it.

**A time limit.** `timeout` (a `Duration`) bounds each attempt: a session
still running after it is stopped and the result is `{ value: null,
timedOut: true }`, without another attempt (a slow agent is not a crashed
one). Default: no limit. The limit also bounds the settling time after the
signal, but a session that sent its signal keeps its value: if it is still
running at the limit it is stopped and the result carries
`stoppedAfterSignal: true`.
A stop request is followed by a confirmed-exit wait (`cleanupTimeout`, default
30s); failure raises `cleanup blocked`, retaining the session's capacity.
`agentTurns` does not take one.

A shared `ExecutionBudget` (`{ limitMs, usedMs }`) passed as `budget` charges
confirmed session runtimes across turns and retries. Admission waits and retry
backoff are excluded. Session runtimes are journaled (`ctx.agent.elapsed(id)`),
so replay reconstructs the same cumulative spend. Budgeted turns also journal
the race between signal and exit for each attempt, so a later retry's signal
cannot rewrite an earlier crash after restart. `ctx.now()` provides a
journaled engine-clock time for deadline calculations.

**`agentTurns(ctx, specs)`** runs several turns at once, the agents side by
side: the same question to several models, or several prompts to one
conversation's forks. Each spec needs its own `signal`; the results come back
in the order of `specs`. Use it instead of `Promise.all` over `agentTurn`:
journal keys follow the order of calls and agents finish in any order, so a
replay after a restart could hand a result to the wrong turn. `agentTurns`
registers the signals, starts the sessions one after the other (each start
returns at once) and collects the results in order.

```ts
const rs = await agentTurns(ctx, ["opus", "gpt-6.2-sol"].map((m) => ({
  profile: m === "opus" ? "claude" : "pi", model: m, mode: "batch", description: `learn ${m}`,
  fork: makerSession, prompt: "…", signal: `learn-${m}`, schema,
})));
```

The same call with `mode: "interactive"` and `resume` is a **take-over**:
the conversation so far opens in a tmux window (ais), you talk to the agent,
and the routine moves on when it sends the signal and you close the pane.
Offer it as an option on any approval, review or form that sits between two
turns.

`ctx.agent.stop(sessionId)` stops a session if its runner can (the ais runner
closes its tmux pane). Cancelling a routine stops all its open sessions.

Agents talk back with `ctx.signalCommand(name)` in their prompt. The agent
runs that command; the routine's `wait.signal(name)` resolves with the
`--data` it passed.

## Critique loops

`critiqueLoop` is a state that alternates a **maker** (does the work) and a
**checker** (judges it), each in its own conversation, harness and model, for
at most `maxRounds` rounds. The checker's critique is the maker's next prompt.
The state ends with an outcome, and the workflow must route every one:

| outcome | when |
|---|---|
| `approve` | the checker approved |
| `reject` | the checker rejected (it cannot be fixed, or the final round fell short) |
| `stalled` | a turn ended without its signal twice (it is nudged once) |

```ts
import { critiqueLoop, loopRecord, renderPrompt } from "rudimentary/sdk";

states: {
  cheap: critiqueLoop<Input, Data>({            // the type arguments type ctx in the prompts
    name: "cheap",
    maxRounds: 3,
    maker: (ctx) => ({
      profile: "pi", model: "gpt-6.1-terra", cwd: ctx.input.repo, worktree: true,
      prompt: (t) => renderPrompt(tpl.code, { task: t.ctx.input.task }),
      // next: (t) => …  later rounds; default: "address this critique" with t.critique
    }),
    checker: {
      profile: "claude", model: { id: "sonnet", fallback: ["default"] },
      prompt: (t) => renderPrompt(tpl.check, { task: t.ctx.input.task, summary: t.summary ?? "" }),
      next: (t) => renderPrompt(tpl.recheck, { summary: t.summary ?? "" }),   // default: prompt again
    },
    on: { approve: "pr", reject: "strong", stalled: "ask" },
  }),
  strong: critiqueLoop<Input, Data>({
    name: "strong",
    maxRounds: 2,
    maker: async (ctx) => {
      const cheap = await loopRecord(ctx, "cheap");                 // what the cheap loop left
      return { profile: "claude", model: "opus", from: { resume: cheap?.maker ?? "" }, prompt: () => "…" };
    },
    checker: { profile: "pi", model: "gpt-6.2-sol", prompt: () => "…" },
    on: { approve: "pr", reject: "ask", stalled: "ask" },
  }),
  …
}
```

Each round:

1. **The maker works.** Round 1 starts it with `prompt` (or continues `from`,
   an earlier session to `resume` or `fork`); later rounds resume its
   conversation with `next`, which gets the last critique as `t.critique`.
2. **The checker judges**, in the maker's directory (no worktree of its own).
   Round 1 starts it with `prompt`; later rounds resume its own conversation
   with `next`, so it can hold the maker to its earlier asks. It never sees
   the maker's transcript: only the task, the work, the maker's summary
   (`t.summary`) and its own critiques.
3. The checker sends `approve`, `revise` (another round) or `reject`. In the
   final round `revise` is refused: the signal fails and says so, and the
   agent has to decide.

The loop appends the protocol to each prompt: which files to write (in
`ctx.workDir`), and the signal to run. Your prompts only say what to do and
what "good" means: that is where the incentives go. `t` is a `LoopTurn`:
`{ ctx, name, round, maxRounds, final, critique, summary, makerCwd, rounds }`.
A role (`LoopRole`) takes `profile`, `model`, `mode`, `cwd`, `worktree`,
`repos`, `read`, `write`, `group`, `runner`, `from`, `prompt`, `next` and `settle`, or is a
function of `ctx` (sync or async) that returns one.

**Pool-aware execution.** A loop's `uses: ["agents"]` is session-scoped:
each researcher/checker turn queues separately and retry backoff holds no
agent slot. Other `uses` pools retain their state-scoped semantics (for example,
a planning-start rate limit). Optional `execution: LoopExecution` bounds all
roles, revisions, retries and nudges together:

```ts
execution: { budget: "60m", attemptTimeout: "20m", queueWarningAfter: "15m", cleanupTimeout: "30s" }
```

Durations must be positive and finite; invalid values fail workflow creation.
A timeout stalls the loop with `LoopRecord.timedOut: true` and `usedMs`;
it is not an auditor rejection and never triggers a nudge or another attempt.
Shutdown confirmation may exceed the execution budget; it cannot free capacity
until the writer has actually stopped.

**Output: what the maker sends.** By default the maker ends a turn with
`{ summary }`. To get more out of it (a plan and the repos it touches), give
the maker an `output` (`LoopOutput`): `{ schema, format, summary }`. The
agent is told `format` (Markdown: show it the JSON), its signal is checked
against `schema`, and `summary(value)` is what the checker is told about
the round. Each round's value is in `LoopRound.maker.output`, the last one in
`LoopRecord.output`; parse it with the same schema.

**Session names.** Sessions are described `<name> maker r<round>` and
`<name> checker r<round>`. `roles: { maker: "planner", checker: "reviewer" }`
names the sides for people: "plan: planner r2" (tags, signals and the record
keep `maker` and `checker`, so code can rely on them). `label(ctx)` (e.g. the
ticket's title) goes in front. ais names a session's worktree and branch
after its description, so a label keeps two routines' loops from naming
theirs alike. `phases: { maker: "resolving", checker: "verifying" }` is what
the dashboard's progress badge says each side is doing (default "coding" and
"checking").

**Plugging it in.** `onFinish(ctx, record, ref)` runs when the loop has
decided, before the routine moves on: patch the routine's data from the
record (the maker's output, its sessions). `ref` is the record's artifact
version, so what the workflow does with the output can say which run it
came from (e.g. `meta` on the review of a plan). On the way in, a role function reads
whatever it needs from `ctx`: data, artifacts, an earlier loop's record. A
state that runs the loop again (a rework) can fork the last visit's
conversations, `from: { fork: (await loopRecord(ctx, name)).maker }`, so each
visit has conversations of its own and the earlier ones stay as they were.

```ts
plan: critiqueLoop<Input, Data>({
  name: "plan",
  maxRounds: 2,
  maker: { profile: "claude", model: "sonnet", prompt: …,
           output: { schema: Plan, format: "```json\n{\"plan\": \"…\", \"repos\": [\"…\"]}\n```", summary: (p) => p.plan } },
  checker: { profile: "claude", model: "opus", prompt: (t) => `Judge this plan:\n\n${t.summary}` },
  on: { approve: "review", reject: "review", stalled: "review" },
  onFinish: (ctx, r) => ctx.patch({ plan: r.output ? Plan.parse(r.output).plan : ctx.data.plan }),
}),
```

**What it leaves behind.** Every critique is a version of the artifact
`<name>/critique` (meta: round, session, verdict), every maker summary of
`<name>/summary`, and at the end `<name>/record` holds the `LoopRecord`:
`{ name, outcome, maxRounds, rounds, maker, checker, makerCwd, stalled, output }`,
where `maker` and `checker` are the last sessions of each side (resume or
fork them to carry on) and each `LoopRound` has both sides' sessions,
summary, verdict and the critique's ref. `loopRecord(ctx, name)` reads the
latest one. Sessions are tagged `{ loop, role, round }`.

**What the dashboard shows.** The loop reports `ctx.progress({ label: name,
round, of, phase: "coding" | "checking" })`, so the routine page and the state
map say "cheap · round 2/3 · checking".

A model that is not available (with no fallback) fails the routine at once,
as for any agent start. The loop is durable like any state: after a restart it
replays to where it was without starting a turn twice.

## State contracts

A state built with the blocks declares its **contract**: what it reads, what it
writes, what must hold when it is entered, and every way it can leave, each
with what holds then. The code stays code; the contract is data the platform
can check, draw and test.

```ts
import { blocks, defineWorkflow, z } from "rudimentary/sdk";

type State = "scope" | "lanes" | "scopeDecision" | "dropped";
const { state, agentStep, decision, fanOut } = blocks<State, Input, Data>();

scope: agentStep({
  role: "scoper",
  output: z.object({ verdict: z.enum(["clear", "unclear"]), criteria: z.array(z.string()), note: z.string() }),
  contract: {
    reads: ["input.question", "data.feedback"],
    writes: ["criteria", "scopeNote"],
    exits: {
      ready:   { to: "lanes", label: "criteria to research", ensures: z.object({ criteria: z.array(z.string()).min(1) }) },
      unclear: { to: "scopeDecision", label: "the scoper could not settle them" },
    },
  },
  agent: (ctx) => ({ profile: "claude", mode: "batch", prompt: `Settle the criteria for ${ctx.input.question}` }),
  then: (out) => out?.verdict === "clear" && out.criteria.length
    ? { exit: "ready", patch: { criteria: out.criteria } }
    : { exit: "unclear", patch: { scopeNote: out?.note || "no result" } },
}),
```

| block | what it is | its contract adds |
|---|---|---|
| `state({ contract, run })` | any code: the escape hatch. `run` gets `ctx.exit(name, reason?)` instead of `ctx.go` | — |
| `agentStep({ contract, role, output, agent, then })` | one agent turn with a typed result (`agentTurn` underneath); `then(result \| null, ctx, turn)` picks the exit and the patch. `turn` is an `AgentStepTurn`, `{ session, exitCode, timedOut }`: keep `session` to `resume` the conversation in a later turn | the role and the output schema |
| `decision({ title, reason, evidence?, options, commentTo?, contract? })` | a question only a person can answer, when it is the whole state: the same card as [`wait.decision`](#decisions). Every option is an exit and must say what happens (`consequence`), may have a `label` (its button), and may `patch` data when picked (declare those fields in `writes`); `reason` is required and may not be empty; `evidence` returns `Evidence`; the comment goes to `commentTo`. `title` may be a function of `ctx` for a card that names the run's subject; the manifest then shows `manifestTitle` | the options with their consequences, and the card in `decides` |
| `loop({ contract, name, maxRounds, maker, checker, onFinish?, … })` | a [critique loop](#critique-loops) (`critiqueLoop` underneath, same options but `on`). Its exits are its outcomes, `approve`, `reject` and `stalled`, so `contract.exits` names all three; the prompt functions and `onFinish` get the checked context | the loop's name and rounds |
| `fanOut({ contract, workflow, result, items, then })` | one child routine per item, side by side, all awaited (failures included); `then` gets each child's parsed `result` (null when it failed or does not match) | the child workflow and its result schema |

`blocks<S, I, D>()` types every block for one workflow, so exit targets,
`reads` (`"input.x"` / `"data.y"`) and `writes` are checked by the compiler.

**`Contract`**: `{ reads?, writes?, requires?, exits, decides? }`. `decides`
lists the [decisions](#decisions) the code puts up with `ctx.wait.decision`,
each a `DecidesDef` `{ title, options }` (the title may describe one that
names the run's subject), so the manifest and the state card show them; when
it is given, a decision whose option names are not all those of one declared
decision is a breach. `ExitDef` is
`{ to, label, ensures? }`; `ExitChoice` is what `then` returns:
`{ exit, patch?, reason? }`. `ReadKey` is the type of a `reads` entry;
`ContractContext` is the `ctx` a block's functions get. Helpers shared
between states should take a `StateView` (the context without `go`), so a
contracted `ctx` and a plain one both fit; `agentTurn` and `agentTurns` take
one.

What is enforced while the state runs (a breach throws `ContractViolation`,
whose message starts with `contract:`, and the state fails like any error):

- reading an `input` or `data` field not in `reads` (fields in `writes` may be read);
- patching a field not in `writes`;
- leaving through an exit not declared, by `ctx.go`, or with data that does not satisfy the exit's `ensures`;
- entering a state whose `requires` does not hold: `requires` is the state's `guard`;
- putting up a decision with an empty reason, an option without a consequence, or options `decides` does not declare.

**Warn mode.** That is the `"enforce"` mode, the default of `createRuntime`
(and so of tests and the contract explorer). `rudimentary start` runs in
`"warn"` mode unless given `--contracts enforce` (`RuntimeOptions.contracts`):
a breach is recorded once per visit as an `error` entry in the routine's
history (`contract: … (warn mode: the state went on)`), logged and notified,
and the state carries on as if it were allowed: the read returns the value,
the patch applies, the exit is taken. A decision with an empty reason is
raised with a placeholder saying so. Two breaches still fail in warn mode,
since there is nothing to carry on with: an exit name the contract does not
declare, and a `requires` that does not hold. Warnings are not journaled
calls, so switching modes never breaks replay.

The contract is on `StateDef.contract` as a `StateManifest` (JSON Schemas
instead of zod), and on `GET /api/workflows` with each state.

The exit taken is recorded with the move. `ctx.exit` returns a `Transition`
whose `exit` is the exit's name and whose reason is `"<exit>: <reason>"` (or
just `"<exit>"`). The engine keeps the name on the transition's history entry
(`HistoryEntry.exit`) and in the `routine.transition` event. The visits API
(`GET /api/routines/:id/visits`) gives each visit's `enteredExit` and
`leftExit`, and the moves API (`GET /api/routines/:id/moves`) gives each
move's `exit`. Moves by hand, by event handlers and by `ctx.go` have none
(null). For moves recorded before exits were kept, the name is read back from
the reason when the state left declares that exit and it leads where the
routine went.

### Comparing two versions: the contract diff

Because contracts are data, two versions of a workflow can be compared state
by state, and the routines that ran can be replayed against the new one.

**`diffWorkflows(before, after)`** takes two lists of workflow descriptions
(`WorkflowDescription`: what `GET /api/workflows` serves, `describeWorkflow`
underneath) and returns a `ContractDiff`:

```ts
type ContractDiff = { workflows: WorkflowDiff[] };
type WorkflowDiff = { name: string; status: DiffStatus; changes: Change[]; states: StateDiff[] };
type StateDiff = { state: string; status: DiffStatus; changes: Change[] };
type DiffStatus = "added" | "removed" | "changed" | "same";
type Change = { path: string; before: unknown; after: unknown };   // absent on a side: null
```

Workflows are matched by name, states by name: the after version's order,
then removed ones. An added or removed state has no `changes` (its whole
description is on its side). `WorkflowDiff.changes` holds `title`, `initial`,
`input`, `data` and `result`. A state's `Change.path` is one of:

| path | what changed |
|---|---|
| `title`, `description`, `terminal`, `manual`, `kind` | the state itself |
| `reads`, `writes`, `retired` | the list (compared as a set; `before`/`after` are the lists) |
| `requires` | the JSON Schema of what must hold on entry |
| `exits.<name>` | an exit added or removed (`before` or `after` is the exit) |
| `exits.<name>.to`, `.label`, `.ensures` | an exit's target, label or guarantee |
| `agent.role`, `agent.output` | an `agentStep`'s role or result schema |
| `decision.title`, `decision.commentTo` | a `decision` block's card (its options are its exits) |
| `decides.title`, `decides.options.<o>`, `decides.options.<o>.label`, `.consequence` | the decision the state can put up; with several, `decides.<title>.…` |
| `fanOut.workflow`, `fanOut.result` | a `fanOut`'s child workflow or its result schema |
| `loop.name`, `loop.maxRounds` | a `loop` |
| `contract`, `next` | a state that gained or lost its contract: the manifest as a whole, and its declared moves |
| `agent`, `decision`, `fanOut`, `loop` | the block kind's part added or removed as a whole |

`diffState(before, after)` gives one state's changes; `changedStates(workflowDiff)`
the names of its changed and removed states.

**`previewRouting(workflow, after, visits, only?)`** replays recorded visits
(`RecordedVisit`: a visit as the visits API gives it, with its `routineId`)
against the new version `after` (null when the workflow is gone) and returns
a `RoutingItem` `{ routineId, visit, state, current, kind, reason, exit }`
for each one it would route differently. `kind` (`RoutingKind`) and `reason`:

| kind | reason | when |
|---|---|---|
| `state-removed` | `state removed` (`workflow W removed`) | the visit's state is gone |
| `exit-removed` | `exit removed` | the exit it left through is gone |
| `exit-retargeted` | `exit now leads to X` | the exit now leads elsewhere |
| `requires` | `requires not met: <path>: <problem>; …` | the new `requires` rejects the data it came in with (`schemaProblem`) |
| `move-undeclared` | `no longer moves to X` | its code moved on without an exit (`ctx.go`), to a state the new version does not declare |

`only.states` limits it to visits in those states (use `changedStates`);
`only.before` limits the `requires` check to states whose `requires`
differs from it, so visits from before a guard was enforced are not
reported. `current` marks a visit still in progress: a routine parked in a
changed state.

**Over HTTP.** `GET /api/contracts/diff?from=<rev>&to=<rev>[&workflow=W][&repo=R][&limit=N]`
(read-only, so the read token may call it). A rev is a commit sha (or a
branch or tag) of the installation's repo (the config's checkout, e.g. `my-workflows`;
`repo` defaults to it), or `running`: the workflows the server has loaded.
The commit is resolved in that checkout, so an unpushed commit on a branch of
another worktree of the same repository works. Its tree is unpacked into a
temporary directory (`git archive`; the repository is not touched) with the
checkout's `node_modules` linked in, and a child process imports its config
(`rudimentary describe`), so that code never runs in the server. The result
is kept by commit in memory and under `<data dir>/contracts/`. The
installation's code at that commit runs against the rudimentary the server
runs. The answer:

```ts
{
  from: DiffSide; to: DiffSide;          // { rev, repo, sha, running, dirty }
  diff: ContractDiff;
  preview: { workflow: string; routines: number; items: (RoutingItem & { title: string; status: string })[] }[];
}
```

`preview` has one entry per changed or removed workflow: its latest `limit`
routines (30) replayed against the `to` version, limited to changed states.
A commit the repo lacks, another repo, or a config that does not load is a
400 with the reason. From the CLI: `rudimentary inspect diff --from <rev|running> --to <rev> [--workflow W] [--repo R]`
prints it as Markdown. On the workflow page, **compare with…** takes a commit
and shows the changed states' cards before and after, and the preview.

## Artifacts

An artifact is a named, versioned text kept with the routine: a critique, a
summary, a loop's record. Versions are only ever added; once written, a
version never changes, so a reference to `critique` v2 always means the same
text. Documents put up for review are artifacts too.

```ts
const ref = await ctx.artifacts.put("cheap/critique", body, { round: 2, session });
const ref = await ctx.artifacts.putFile("cheap/critique", "/tmp/…/critique.md", meta); // a file an agent wrote
const a   = await ctx.artifacts.get("cheap/critique");      // latest, or get(name, 2); null if none
const all = await ctx.artifacts.list({ prefix: "cheap/" }); // every version, by name then version, no bodies
```

`ArtifactRef` is `{ name, version, sha256, state, visit, meta, createdAt }`
(`state` and `visit`: who wrote it); `Artifact` adds `body`. All four calls
are journaled: a replay returns the same refs and writes nothing. Agents do
not write artifacts themselves: tell the agent which file to write, and
store it with `putFile` once it signals. The routine page lists every
artifact with its versions, writer and meta.

## Pools: concurrency and rate limits

A pool limits how many routines hold one of its slots at once (`limit`) and
how many slots it hands out in any sliding hour or day (`perHour`, `perDay`).
Pools are declared in the config, because they are about this machine and
this person's attention; workflows refer to them by name:

```ts
// config
pools: [
  pool("agents", { limit: 4, perHour: 4, perDay: 16, description: "agent sessions at once" }),
  pool("agents/*", { limit: 3 }),   // a family: agents/shop, agents/docs, … each get limit 3
  pool("refine", { limit: 1, perHour: 6 }),
],

// workflow
implement: {
  next: ["done"],
  uses: (ctx) => ["agents", `agents/${ctx.input.workspace}`],
  async run(ctx) { /* runs only while holding both */ },
},
```

`sessionUses` on a state reserves its named pools for each session started in
that state, overriding matching state `uses`. A critique loop automatically
scopes its `agents` pool this way. For other pools, `uses` on a state holds the
slots while the routine is in that state: it
queues for them before `onEnter` and gives them back when it moves on, so a
routine waiting for your review in another state holds nothing. `uses` on
the workflow holds them for the routine's whole life. Either can be a list or
a function of `{ input, data }`.

How slots are handed out:

- **All or nothing.** A routine gets every slot it asks for at once, or none,
  so two routines never each hold half of what the other needs.
- **Order.** Higher `priority` first (set on start, `StartRequest.priority`,
  or later from the dashboard), then oldest first. A routine stuck on a full
  pool does not hold up routines that only need other pools.
- **Durable.** Slots are rows in the database; a restart keeps them.
- **Released** when the routine leaves the state (for state slots), and when
  it finishes, fails or is cancelled, but never before its writers confirm exit.
  Session slots are released on confirmed session exit. Unknown status retains
  capacity. A start that fails before the runner is asked (or with model
  unavailable) frees its slot at once; a runner start that fails without
  saying whether it spawned anything holds the slot for 5 minutes, then frees
  it and notifies you to check for a stray agent. Retrying a failed routine
  queues again.
- **Visible.** A queued routine shows why it waits ("agents: 4 of 4 in use",
  "agents: 4 of 4 starts in the last hour") and its place in line.

Limits can be overridden for a while without touching the config, from the
dashboard or `rudimentary limit agents limit=2 --for 3h`. An override on a
family (`agents/*`) applies to its members unless one has its own.

A name in a static `uses` list that no pool declares fails at startup; a
computed one fails the state with `unknown pool`.

In a space, a name stands for two pools: the global one and the space's own
pool of that name (declared in `space(…, { pools })`), whichever exist. A
routine needs a slot in each, so `pool("agents", { limit: 4 })` globally and
`pool("agents", { limit: 2 })` in a space means "four at once, at most two of
them for this project". The space's pool is shown and overridden as
`<space>:agents`.

## Event handlers

Some events matter whatever state a routine is in: the ticket was closed, or
moved back to the backlog. Declare them once on the workflow instead of
racing every wait against them:

```ts
on: [
  { event: "github.ticket", where: (ctx) => ({ url: ctx.input.url, state: "closed" }), goto: "done", reason: "ticket closed" },
  { event: "github.ticket", where: (ctx) => ({ url: ctx.input.url, status: "Todo" }), cancel: true, in: ["queued", "plan"] },
],
```

An `EventHandler` names an `event` (topic), an optional `where` (a `Where`, or
a function of `{ input, data, routineId }`), the states it is active `in` (default: all
but terminal ones), and exactly one of `goto` or `cancel`. When it fires, the
current state is abandoned the way a manual move abandons it: its coroutine
is cancelled and `onExit` does not run. Events published since the visit
began count, so nothing slips through between two states.

With `goto`, an optional `patch: (event, { input, data }) => Partial<data>`
is merged into the routine's data before it moves, so the state it goes to
knows what happened, e.g. which session ended:

```ts
{ event: "session.ended", where: (ctx) => ({ routineId: ctx.routineId, takeover: true }), in: ["pr"], goto: "wrap-up",
  patch: (e) => ({ tookOver: (e.payload as { sessionId: string }).sessionId }) },
```

## Child routines

```ts
// refineTicket is a definition returned by defineWorkflow.
const id = await ctx.routines.start(refineTicket, { input: { url }, key: url });
const result = await ctx.wait.routine(id); // { routineId, status: "done" | "cancelled", data }
const r = await ctx.wait.routine(id, { timeout: "2h" }); // { timedOut: true } or { timedOut: false, value: result }
```

A timeout only ends the wait: the child keeps running. Cancel it from the
dashboard if it should stop too.

With `owned: true` on `ctx.routines.start`, the child belongs to the visit
that started it: it is cancelled (with its owned descendants) when the parent
is cancelled or leaves that visit, by moving on, running the state again from
scratch, or being moved by hand. A retry stays in the visit and keeps it.
`owned: "routine"` cancels it only with the parent, so it may outlive the
state that started it. `ctx.routines.cancel(id, reason?)` may cancel
only an owned child. Routine waits resolve only after the child's writers and
owned descendants have stopped. `ctx.wait.routine(id, { failures: true })` also
returns a failed child once its writers have stopped, with `status: "failed"`;
without this option a failed child still waits for human recovery. Cancellation
cleanup is retried after a server restart. Children are unowned by default, so
cancelling an epic does not implicitly cancel independently released work.

The child is linked to its parent (the dashboard shows both ways). The start
is journaled and deduplicated by key like any other start, so a replay does
not start a second one.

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
   time, random numbers and file contents inside a `step`. See
   [Changing a workflow with routines in flight](#changing-a-workflow-with-routines-in-flight).
3. **At least once.** A crash between an effect and its journal entry repeats
   the effect. Make steps idempotent where it matters (check before you
   create; use keys).

### Changing a workflow with routines in flight

A visit resumes on the workflow code that is currently loaded. For each durable
operation, the engine records its phase, position, operation and name before
running it, then checks the sequence on replay. If the sequence still matches,
the routine can continue. If it differs, the routine fails with
`non-deterministic replay` before executing the mismatched operation. An
unfinished step can run again; the sequence after it is not binding because
its result can legitimately lead to a different branch. Older visits without
these records adopt the current definition and record operations as they run.

Each visit keeps the declared `version` (if any) and a fingerprint of the
workflow name, version, initial state, state edges, terminal flags, and the
source of `run`, `onEnter`, `onExit` and `guard`. The fingerprint does not cover
helpers the hooks call or values they capture. Neither a version nor a
fingerprint change blocks replay by itself, and a change to a step body under
the same name does not invalidate its recorded result.

To drop a journaled operation from a state that routines are parked in (a
wait that was raced against another, say), list it in the state's `retired`
as `"<op>:<name>"`: `"wait:signal:turn"`, `"step:PR now"`. A visit that
recorded it passes over it on replay, and the operations after it keep their
positions; a wait it left pending stays pending, unanswered, until the visit
ends. New visits never make it, so the entry can go once no routine is
parked on a visit from before the change.

The failure message shows the recorded and running versions. **Retry** keeps
the same journal and does not resolve a mismatch. **Run again from scratch**
re-enters the state on the new code with a fresh journal, so its effects can
run again. The engine does not keep old code or migrate visits between versions.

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
| `routine.transition` | `{ routineId, workflow, from, to, reason, by, exit? }` | `exit`: the contract exit taken, when the state left with `ctx.exit` |
| `routine.finished` | `{ routineId, workflow, status }` | `done`, `failed` or `cancelled` |
| `routine.signal` | `{ routineId, name, data? }` | external; what `wait.signal` listens to |
| `routine.published` | any JSON | free-form events from routines |
| `session.ended` | `{ routineId, sessionId, mode, takeover, resumes, exitCode, startedAt }` | published in the routine's space when the runner reports a session ended; `takeover` marks one started by **Take over** |
| `job.failed` | `{ job, error }` | |
| `trigger.failed` | `{ trigger, seq, error }` | |

## Triggers

Triggers live in the config, because "this event starts that workflow" is a
decision about one installation. In `eventTrigger`, pass a topic definition
as `on.event` to infer the payload in `start` and in a function-valued
`where`. A string name still works.

```ts
import { issueTopic } from "rudimentary/modules/github";

eventTrigger({
  name: "ready-issue",
  workflow: "plan-implement",
  on: { event: issueTopic, where: { change: "labeled", added: ["ready"] } },
  // or where: (e) => e.payload.labels.includes("ready")
  start: (e) => ({ key: `${e.payload.repo}#${e.payload.number}`, input: { task: e.payload.url } }),
});

scheduleTrigger({
  name: "nightly",
  workflow: "digest",
  on: { schedule: { cron: "0 7 * * 1-5", timezone: "Europe/Berlin" } }, // or { every: "1h" }; timezone defaults to local time
  start: (at) => ({ key: new Date(at).toDateString(), input: {} }),
});
```

`start` returns a `StartRequest` `{ input, key?, title?, priority?, space?, replaceFailed? }`,
or `null` to skip the event. **`key` deduplicates:** while a routine of that
workflow with that key is open in the same space, starting another returns the
existing one. Use the thing the routine is about (a ticket URL, a date) as the
key. A failed routine counts as open; with `replaceFailed: true` it is
cancelled and a new one starts instead (for an event that means "do it
again", like a card moved back to ready).

A trigger declared in a space sees that space's events and global ones and
starts routines in its space; returning another `space` fails it. A global
trigger sees global events only and starts routines where its `space` says
(global when left out), which makes it a router; see [Spaces](#spaces).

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
  emits: [ticketChanged],
  async run(ctx: JobContext<{ seen: Record<string, string> }>, config) {
    const res = await ctx.exec("tracker", ["list", config.project, "--json"]);
    const before = ctx.state?.seen ?? {};
    // … compare, then:
    ctx.publish(ticketChanged, { id: "T-1", status: "ready" });
    ctx.setState({ seen: { /* … */ } });
  },
});

// in the config: one instance per project
job("tracker-main", pollTracker, { config: { project: "main" }, schedule: { every: "2m" } });
```

Declare what a job publishes with `emits: [ticketChanged]` (string names
also work). The names are checked against the loaded topics at startup, the dashboard shows each
job's topics with their schemas, and publishing a topic that is not listed
fails the run. Leave it out and the job may publish anything, but the
dashboard cannot say what to expect from it.

`JobContext<St>`: `name`, `space`, `signal`, `state` (what `setState` saved last run;
`undefined` the first time), `setState`, `publish`, `exec`, `log`, `now`.
A job declared in a space publishes into it; a global one publishes global
events, which every space sees. `stateFrom: "<old full name>"` on `job(…)`
lets a renamed or moved job start from the old one's state, so a poller does
not report everything it sees as new.
The config is validated against the job's `config` schema when the config
loads. A job that throws publishes `job.failed` and runs again at its next
slot. `runOnStart` (default `true`) runs it once right after startup.

The built-in `github-issues` job (`rudimentary/modules/github`) is an example.

### GitHub Projects boards

`rudimentary/modules/github` also has a `github-project` job for Projects
(v2) boards. One paginated GraphQL query per poll reads every ticket's
status, open/closed state, open blockers, sub-issue progress and parent, and
each change becomes a `github.ticket` event (`TicketEvent`): `appeared`,
`status` (with `previousStatus`), `edited`, `closed`, `reopened` or `gone`.
With `present: ["ready", …]` in its config, an open ticket in one of those
statuses that did not change is announced as `present` on every poll: a level
signal, so triggers that match it (deduplicated by key) start what is missing
however the routines got out of step with the board.

```ts
import github, { board, githubProject, type TicketEvent } from "rudimentary/modules/github";

const shop = board({ owner: "acme", number: 1 });                  // ownerType "user" by default
jobs: [job("shop-board", githubProject, { config: shop.config, schedule: { every: "10m" } })], // each poll is a GraphQL query per 100 items

// in a state: writes, each one `gh` call, wrapped in steps
await ctx.step("in progress", () => shop.setStatus(ctx, ctx.input.itemId, "In Progress"));
await ctx.step("hand-off", () => shop.comment(ctx, ctx.input.url, summary));
const ticket = await ctx.step("read", () => shop.read(ctx, ctx.input.url)); // title, body, state, comments
```

### Pull requests

The `github-pulls` job polls a repository's most recently updated PRs
with one `gh pr list` and publishes `github.pr` events (`PrEvent`):
`appeared` (first seen; nothing before it is replayed), `review` (a
submitted review: `author`, `body`, `at`, `reviewState`), `comment` (on
the PR's conversation), `checks` (the head commit's combined CI result
became `success` or `failure`, with `head` and the `failing` checks),
`merged`, `closed` and `reopened`. The first poll after the job is
configured only learns what is there.

```ts
import { githubPulls, prTopic, pulls } from "rudimentary/modules/github";

jobs: [job("backend-prs", githubPulls, { config: { repo: "me/backend" }, schedule: { every: "2m" } })],

// in a state
const e = await ctx.wait.event(prTopic, { where: { url: prUrl } });
await ctx.step("merge", () => pulls.merge(ctx, prUrl, "merge")); // or "squash", "rebase"
const pr = await ctx.step("view", () => pulls.view(ctx, prUrl));  // state, head, checks, failing, mergeable
const d = await ctx.step("diff", () => pulls.diff(ctx, prUrl));    // { diff, files, truncated }; maxLines (6000) cuts at a whole file
```

A PR loop that should work for any repository, without a `github-pulls`
job per repo, waits on the **`github.pr-activity`** wait instead (one `gh
pr view` a minute while it waits):

```ts
import { prSnapshot, OWN_MARKER, type PrActivity } from "rudimentary/modules/github";

const snap = await ctx.step("snapshot", () => prSnapshot(ctx, prUrl));     // { seen, checks, state }
const r = await ctx.wait.custom("github.pr-activity", { url: prUrl, seen: snap.seen, after: turnEndedAt });
const { events, seen } = (r.timedOut ? { events: [], seen: snap.seen } : r.value) as PrActivity;
```

It resolves with the `PrEvent`s since `seen`: reviews and comments, except
those carrying `OWN_MARKER` (`<!-- rudimentary -->`, which the agent puts on
what it writes) or older than `after`; CI results; merged, closed, reopened.

### Jira

`rudimentary/modules/jira` talks to Jira Cloud's REST API (v2, so
descriptions and comments are wiki-markup strings) with an API token:
`JIRA_EMAIL` and `JIRA_API_TOKEN`, or `JIRA_API_TOKEN_FILE` naming a file
that holds the token (for a server started by launchd, which has no shell
environment).

```ts
import jiraModule, { jira, jiraIssues, renderIssue, type JiraIssueEvent } from "rudimentary/modules/jira";

const j = jira({ site: "acme.atlassian.net" });
const issue = await ctx.step("read", () => j.issue("SHOP-7"));   // description, parent, subtasks, links (with status), comments
const prompt = renderIssue(issue);                              // the same as Markdown, for an agent
await ctx.step("start", () => j.transition("SHOP-7", "In Progress")); // a transition's name or its target status
await ctx.step("hand-off", () => j.comment("SHOP-7", markdown));  // converted to wiki markup
const key = await ctx.step("follow-up", () => j.create({ project: "SHOP", type: "Task", summary, description }));
await ctx.step("link", () => j.link("Relates", key, "SHOP-7"));
await ctx.step("label", () => j.labels("SHOP-7", { add: ["auto"], remove: ["later"] })); // the other labels stay

const hits = await ctx.step("search", () => j.search("parent = SHOP-1", 50)); // key, status, assignee, updated, parent, links (with status)

// a poller: one JQL, jira.issue events (appeared, status, updated, gone)
jobs: [job("my-tickets", jiraIssues, { config: { site: "acme.atlassian.net", jql: "assignee = currentUser() AND updated >= -30d" }, schedule: { every: "5m" } })],
```

`JiraIssueEvent` carries `statusCategory` (`new`, `indeterminate`, `done`),
which is the same across projects, so `where: { key, statusCategory: "done" }`
works whatever a project calls its statuses.

### Chat: conversations with an agent

`rudimentary/modules/chat` adds the `chat` workflow: a conversation with an
agent harness from the dashboard, in a space's repos, one headless turn per
message. Where it is loaded it supersedes Ask: ⌘K and the "ask about this"
links start a chat. Design and limits: [design-chat.md](design-chat.md).

```ts
import { chat } from "rudimentary/modules/chat";

modules: [chat({
  harnesses: [
    { profile: "claude", models: ["opus", "sonnet", "default"] },
    { profile: "pi", label: "pi", models: ["gpt-6-luna"] },
    { profile: "claude-sandbox", label: "claude (sandbox)", runner: "local", models: ["default"] }, // a local profile
  ],
  repos: { shop: { backend: "/home/me/git/backend" } },  // each space's repos by short name
  pool: "agents", timeout: "2h", idle: "30d",
})],
```

| state | block | what it does | exits |
|---|---|---|---|
| `turn` | `state` | one batch turn: the first starts the conversation (in worktrees of the picked repos, in place, or in `<workDir>/chat`), later ones resume it; a `stop` signal stops it | `replied`, `stopped`, `failed` (crashed or ran out of `timeout`), all to `idle` |
| `idle` | `state` | waits for the `message` signal (`messageSignal`: `{ text, model? }`) or `close` (`closeSignal`) | `message` → `turn`; `closed` → `done`, also after `idle` without a message |

Input: `{ message, context, profile?, model?, repos, worktree }`, with
`ChatContext` the same fields as `AskContext`; `profile` must be one of the
`harnesses` (`ChatHarness`: `{ profile, label?, models }`; default
`DEFAULT_HARNESSES`, claude with its aliases). The choices travel in the
input schema as `x-chat` (`chatChoices(options)`), so `GET /api/workflows`
gives the dashboard its pickers. Each message becomes a `ChatMessage` in
`data.messages`: `{ text, at, model, session, status, note, endedAt }`; the
replies themselves are the harness's own conversation
(`GET /api/sessions/:id/transcript`, the newest session holds all of it).
The first prompt puts its instructions before `MESSAGE_MARKER`, and the
dashboard shows only what follows. `stopSignal` stops a turn.
`chatWorkflow(options)` is the workflow alone (`ChatOptions`); `contextText`
says the context as the prompt does; `CHAT_WORKFLOW` is its name.

The agent gets `ctx.cliCommand()`: it reads with `inspect` and starts
routines (`run WORKFLOW --space S --input-file F`), sends signals and
publishes events when the person asks. `inspect workflow NAME` prints the
input's JSON Schema so it can fill one in.

### Ask: questions about the installation

`rudimentary/modules/inspect` adds the `ask` workflow: a question about a
run, a workflow or the whole installation, answered by an agent from the
real data, read-only, with links to its sources. The dashboard asks it from
a routine's page, a workflow's state card or data flow, and its own Ask
page. Design and limits: [design-ask.md](design-ask.md).

```ts
import { ask } from "rudimentary/modules/inspect";

modules: [ask({ profile: "claude", pool: "agents", timeout: "20m", idle: "7d" })],  // or the default export: ask()
```

| state | block | what it does | exits |
|---|---|---|---|
| `answer` | `agentStep` | one batch turn in the routine's work directory (`<workDir>/ask`, no worktree); a follow-up resumes the last session's conversation | `answered`, `failed` (no answer: crashed, timed out, or ended without one), both to `idle` |
| `idle` | `state` | waits for the `ask` signal (`followUp`: `{ question, context? }`) | `asked` → `answer`; `closed` → `done` after `idle` without one |

Input: `AskInput`, `{ question, context }`, where `AskContext` is what the
person was looking at: `{ routineId?, visit?, workflow?, state?, field?,
space? }`. The agent answers with `AskAnswer`, `{ answer, sources }`:
Markdown and `AskSource`s, `{ label, ref, note? }` with `ref` an
`EvidenceRef` (checked by `evidenceRefSchema`; a bad one is refused and the
agent told why). Each question becomes an `AskTurn` in `data.turns`:
`{ question, context, askedAt, answeredAt, answer, sources, session, ok }`.
`askWorkflow(options)` is the workflow alone (`AskOptions`: `profile`,
`model`, `pool`, `runner`, `timeout`, `idle`); `contextText(context)` is
the context as the prompt says it; `ASK_WORKFLOW` is its name.

The agent reads through `ctx.inspectCommand()`: `rudimentary inspect`
(`routine`, `visits`, `visit`, `transcript`, `prompt`, `doc`, `routines`,
`workflows`, `workflow`, `attention`, `events`, `about`, `builds`,
`source`; `rudimentary inspect --help`), compact Markdown, summaries
first. `rudimentary start` gives the server a read-only token, new on every
start, in `<data>/read-token`: requests carrying it get GETs only and a 403
for anything else, with or without `RUDIMENTARY_TOKEN`. The source a visit
ran comes from `GET /api/builds` (each start's commits, remembered across
restarts) and `GET /api/source/file|grep|before` (the builds' checkouts at a
commit, by build name: nothing else on disk).

### Change: flow changes from the dashboard

`rudimentary/modules/change` adds the `change` workflow: a change to the
installation's workflows, asked for from the dashboard (under an Ask answer:
"propose a change"), made by an agent in its own worktree, checked by the
platform, reviewed by a person as the contracts before and after plus the
code diff, and opened as a pull request. Nothing is merged or restarted for
you. It is a separate workflow so `ask` stays read-only.

```ts
import { change } from "rudimentary/modules/change";

modules: [change({ checkout: `${home}/git/my-workflows`, repo: "acme/my-workflows", pool: "agents" })],
```

| state | block | what it does | exits |
|---|---|---|---|
| `draft` | `agentStep` | one batch turn in a worktree of `checkout` (it reads the Ask conversation first, if `input.ask` names one); a revision resumes the session with the reviewer's comment and the failed checks; it records the worktree, branch, base (merge base with `base`) and head | `drafted`, `failed` (no result), both to `check` |
| `check` | `state` | links the checkout's `node_modules`, runs each check in the worktree, once per visit | `checked` → `review`; `empty` → `empty` (no worktree, branch or commits) |
| `review` | `decision` | the card: the agent's description and the checks; its evidence links the change routine (whose page shows the contract diff, routing preview and code diff), the session and the ask | `approve` → `pr`, `revise` → `draft`, `discard` → `discarded` |
| `empty` | `decision` | the agent left no commits: no approve | `revise` → `draft`, `discard` → `discarded` |
| `pr` | `state` | pushes the branch and opens the PR (or takes the branch's open one), once | `opened` → `done` |

Input: `ChangeInput`, `{ request, context, ask? }`. The agent sends
`ChangeDraft`, `{ summary, description, states }` (`states`: each
`{ workflow, state }` it changed). `ChangeOptions`: `checkout`, `repo`,
`base` (default `main`), `source` (the checkout's name for
`/api/source/*`, default `flows`), `checks` (default `npm run check`, then
`replayCheckCommand()`; each `{ name, command, args, timeout? }`, default
15 minutes), `profile`, `model`, `pool`, `runner`, `timeout` (one round,
default 1h).

`rudimentary replay-check [--config FILE] [--data DIR] [--json]` answers
"would the parked routines survive this config?": it copies the database
read-only (`VACUUM INTO`), starts the config on the copy with fake runners
and a fake `exec`, writes kept in memory and no jobs or triggers, lets
every active and failed routine replay its journal, and lists any that
would fail, move or wait on something else (exit 1 if one would).
(`replayCheck(config, dataDir)` in `src/app/replaycheck.ts` is the same as
a function; it is not part of the package's exports.)

`GET /api/source/diff?repo&from&to` is the code diff between two commits of
a build's checkout: `{ files: [{ path, additions, deletions }], patch,
clipped }`, read-only like the other source endpoints. A change's commits
live in its worktree, which shares the checkout's object store, so the
server reads them before anything is pushed.

`ctx.exec` takes `timeoutMs` (default two minutes) and is not journaled:
wrap a command with an effect, or a slow one, in `ctx.step`.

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
  stop?(ref: Json): Promise<void>;           // optional: end a session
  transcript?(ref: Json): Promise<string | null>; // optional: the conversation as text, for the dashboard
  choices?(): AgentChoices;                 // optional: harnesses, models and profiles a routine may switch agents to
}
```

A runner that supports turns takes `AgentSpec.resume`: the handle of an
earlier session of its own whose conversation to continue (the engine looks
it up from the session id a workflow passes); one that can fork takes
`AgentSpec.fork` the same way. `AgentSpec.model` is the `ModelChoice`; a
runner that can start none of the allowed models throws
`ModelUnavailableError`.

`SessionStatus` is `{ status: "starting" | "active" | "ended" | "unknown",
exitCode, attention: { message, at } | null, attachHint, ref?, model?,
modelRequested?, cwd?, usage? }`; the last four, once known, are stored on
the session. `usage` (`SessionUsage`) is what an ended session used: `{ input,
output, cacheRead, cacheWrite, context, messages, costUsd }`, tokens added
up over its own turns, `context` the size of its last prompt, `costUsd` null
unless the harness records a cost (pi does, Claude Code does not). The ais
runner gets it from `ais state`, which reads the harness's transcript when
the session ends; the dashboard shows it in the session list. Return a new
`ref` to replace the stored handle (the ais runner does that once it learns
the session id). Register a runner in a module's `runners`; select it per
agent call with `runner:` or for everything with the config's
`defaultRunner`.

### The local runner

`runner: "local"`, the default runner: rudimentary starts
claude or pi headless itself, one transient systemd user unit per turn, in a
bubblewrap sandbox unless the profile says `sandbox: false`. Batch turns only
(interactive sessions stay on ais). `profile` names one of `local.profiles`,
a `LocalAgentProfile`; without `local`, the profiles are `claude` and `pi`,
each the harness as it is, sandboxed:

```ts
local: {
  worktreeBase: "~/.rudimentary/worktrees",   // the default: <data dir>/worktrees/<session name>/<repo>
  models: { claude: ["default", "opus", "sonnet"], pi: ["default", "gpt-6.2-sol"] }, // what routines may switch agents to
  profiles: {
    "claude-sandbox": {
      harness: "claude",                      // or "pi"
      family: "sandbox",                      // the default: the name without "claude-"; same family, other harness = its twin
      instructions: ["./agents/rules.md"],    // the agent's CLAUDE.md / AGENTS.md, and nothing else
      skills: ["./agents/skills/review"],     // copied into the agent's home; no other skill exists
      env: {                                  // AgentEnvValue: a string, { file }, or { command }, read each turn
        CLAUDE_CODE_OAUTH_TOKEN: { file: "~/.config/rudimentary/claude-oauth-token" },
        GH_TOKEN: { command: ["gh", "auth", "token"] },
      },
      shared: { ".pi/agent/auth.json": "~/.config/rudimentary/pi/auth.json" }, // one file all sessions share (a login)
      ro: [], rw: [],                         // more paths the sandbox shows
      memoryMax: "8G", runtimeMax: "2h",      // systemd limits per turn
    },
  },
} satisfies LocalRunnerConfig
```

The sandbox shows `/usr`, `/etc` and `/opt` read-only; the session's
worktrees (or its checkout, or a scratch directory) read-write at their own
paths; each repository's git directory read-write but its `hooks` and
`config` read-only (`git push -u` pushes but cannot record the upstream); `read` paths read-only and `write` directories read-write (each role declares its own, inherited on resume/fork); the routine's work directory; the
CLI's checkout and token files (so agents can signal). `/home` and `/tmp` are
empty; the agent's home is its own. The network is open. `local` is a
`LocalRunnerConfig`; each `env` value an `AgentEnvValue`. Design:
[design-executors.md](design-executors.md).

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

## Spaces

A space keeps one project apart from the others in the same instance: its
routines, the events its jobs and routines publish, its triggers and its own
pool limits. The dashboard shows one space at a time, and all of them on an
overview.

```ts
spaces: [
  space("shop", {
    title: "shop", color: "teal",
    settings: { repos: { backend: "~/git/shop" } },   // ctx.space.settings
    jobs: [job("board", githubProject, { config: { owner: "me", number: 1 }, schedule: { every: "10m" } })],
    triggers: [eventTrigger({ name: "ready", workflow: "work-ticket", /* … */ })],
    pools: [pool("agents", { limit: 2 })],
  }),
],
```

The rules:

| | |
|---|---|
| routines | each runs in one space, or is global (`space: null`). Children run in their parent's space. Keys deduplicate per space |
| events | published in a space or globally. A job's and a routine's events land in their own space; engine events (`routine.*`, `job.failed`, `trigger.failed`) in the space they are about; the API names one or publishes globally |
| who sees what | a space's triggers, waits and event handlers see its own events and global ones, never another space's. Global triggers and global routines see global events only |
| triggers | a space's trigger starts routines in its space; a global trigger picks one with `start(…).space` |
| pools | a name means the global pool and the space's pool of that name; a slot needs room in each |
| names | jobs, triggers and pools in a space get its name in front: `shop:board`. Space names are lowercase letters, digits and dashes; `global` is reserved |

Spaces are for keeping work apart, not a security boundary: every space runs
as the same user, with the same files, credentials and API token. Use a
separate instance (its own `--data` directory, port and token) for that.

`SpaceDef` is what `space(name, def)` returns; `SpaceInfo` is `ctx.space`.
`ctx.space.waitingOnYou()` counts the items open in "Needs you" for the
space's routines right now (e.g. to hold back new work while the review queue
is full); wrap it in `ctx.step` so a replay decides the same way.
`legacySpace: "shop"` in the config moves routines started before spaces
existed into that space, once.

## Config

```ts
export default defineConfig({
  modules: [github, tracker, mine],
  jobs: [job("gh-backend", githubIssues, { config: { repo: "me/backend" }, schedule: { every: "2m" } })],
  triggers: [/* eventTrigger(…), scheduleTrigger(…) */],
  pools: [pool("agents", { limit: 4 })],
  spaces: [/* space(…), see Spaces */],
  legacySpace: undefined,
  defaultRunner: "local",                     // the default
  server: { host: "127.0.0.1", port: 7317 },
  // extra harness arguments for interactive ais sessions and take-overs, by profile
  ais: { interactiveArgs: { claude: ["--remote-control"] } },
  // agent profiles for the local runner (see Runners)
  local: { profiles: { /* … */ } },
});
```

Top-level `jobs`, `triggers` and `pools` are global. `ais.interactiveArgs`
reaches only the sessions rudimentary starts interactively (and take-overs,
by the profile of the session taken over); batch turns and the sessions you
start with `ais` yourself keep the profile as it is.

`rudimentary start` finds it at `--config FILE`, `$RUDIMENTARY_CONFIG`,
`./rudimentary.config.ts` or `~/.rudimentary/config.ts`, imports it, and
registers everything. It is the only place code enters the system.

## Testing workflows

How to test a workflow, with examples and what a good suite looks like, is
[testing.md](testing.md). This section is the reference.

### Workflow suites

`rudimentary/testing/contracts` builds a workflow's tests:

```ts
import { commands, json, workflowSuite, suiteCoverage } from "rudimentary/testing/contracts";

const suite = workflowSuite(flow, {
  options,                       // ExploreOptions for every state and case: config, children, …
  cases: { checks: [ { name: "merged on GitHub", exec: commands({ "gh pr view": json(view) }), expect: "merged" } ] },
  sampled: { checks: "it polls GitHub: the cases say what it answers" },   // states not also explored from samples, and why
  sampledOptions: { plan: { maxPaths: 24 } },
  waive: { skip, fails, unreachable, partial, truncates, uncontracted },  // each with why; stale ones fail
});
for (const t of suite.tests()) test(t.name, { skip: t.skip ?? false }, () => t.run());
```

`suite.tests()` returns `SuiteTest`s, `{ name, skip?, run(log?) }`, one per state
with code plus one that every such state declares its contract; `run` throws an
`Error` holding the report. A state's test explores it from sampled entries
(unless `sampled` names it) and once per case, then fails on any failing path,
a case's `expect` or `check` not holding, an exit no path took (unless
`unreachable`), or a stale exception.

| type | fields |
|---|---|
| `Case` | `name`, `input?`, `data?` (the entry), `exec?` + `strictExec?` (default true with `exec`), `answers?` (by signal name: a value or a list), `decisions?`, `events?`, `files?`, `setup?`, `workflow?` (another build, same name), `options?`, `expect?`, `check?: (paths) => string[]` |
| `Expect` | an exit name, a list of exit names, or `ExpectSpec` `{ exit, runs?, never?, patched? }`: commands matched by prefix string or `RegExp` against `command arg…` (stdin after `⏎`), `patched` a subset of the data the path changed |
| `Waivers` | `skip: { state: why }`, `fails: { state: [{ match, why }] }`, `unreachable: { state: { exit: why } }`, `partial: { state: why }`, `truncates: { state: why }`, `uncontracted: { states, why }` |
| `SuiteSpec` | `{ options?, cases?, sampled?, sampledOptions?, waive? }` |
| `WorkflowSuite` | `{ workflow, tests() }` |

`checkExpect(expect, paths)` returns the breaches as lines. `suiteCoverage(workflows,
suites, ignore?)` lists installed workflows without a suite and contracted exits
a suite's build lacks. `codedStates(workflow)` names the states with code.
`commands(table, fallback?)` answers commands by longest prefix (a result, or a
function of the line and stdin); `json(value)` is a result with that JSON as
stdout; `inSpace(workflow, name)` runs a workflow in a space. `ExecFake` is the
type of `ExploreOptions.exec`.

`rudimentary/modules/github/testing` exports `githubWorld(spec)`: pull requests,
issues and a project board, answering the `gh` commands the github module sends
(`exec`), recording writes (`posted`), changed between steps with
`pr(url).set(...)` / `issue(url).set(...)` and `refuse(words, stderr?)`. Writes
change the world only with `writes: "apply"`; `fresh()` copies it.

| `WorldSpec` field | meaning |
|---|---|
| `prs`, `issues`, `project` | the world (`PrSpec`, `IssueSpec`, `ProjectSpec`) |
| `repo` | the repository of the working directory: `gh pr list/create`, `gh issue list/create`, `gh repo view` and `gh run rerun` without `-R`/`--repo` use it |
| `repos` | `{ [owner/name]: { defaultBranch? } }` for `gh repo view`; the repos of `repo`, the PRs and the issues are known too, on `main` |
| `ci` | the checks of a pushed head and of a PR `gh pr create` opens, unless the push says. Default `"pending"` |
| `viewer` | who gh is logged in as (`gh api user`; the author of applied writes). Default `me` |
| `writes`, `refuse`, `fallback` | `"record"` or `"apply"`; gh words → stderr; asked for everything else |

| `GithubWorld` member | |
|---|---|
| `push(branch, head, { repo?, checks?, diff?, lag? })` | the branch's open PR moves to `head` with `checks`; a PR opened from the branch later starts there (else at `<branch>-head`). `lag`: that many reads of the PR's `headRefOid` still show the head before. Returns the PR's URL, if any |
| `pr(url)` | `{ get(), set(patch), lag() }`: `lag()` is the stale reads left |
| `ticketEvent(url, change, over?)` | a `TicketEvent` from the world (project `owner/number`, item `PVTI_<owner>/<repo>#<n>`, `updatedAt` now) |
| `prEvent(url, change, over?)` | a `PrEvent` from the world (`checks`: the head, result and failing checks; by the `viewer`, `at` now) |
| `posted.reruns` | `{ run, repo, failed }` per `gh run rerun` |

Besides the github module's commands it answers `gh repo view [<repo>] --json
…`, `gh api user`, `gh api repos/<o>/<r>/issues/<n>` (with `--jq ".pull_request
!= null"`) and `gh run rerun <id> [--failed]`.

### Runtimes and fakes

`rudimentary/testing` runs workflows in memory with fakes, so a workflow's
whole path can be driven from a test without agents or GitHub:

```ts
import { FakeExec, FakeRunner, testRuntime, until } from "rudimentary/testing";

const runner = new FakeRunner();                       // sessions run until you end() them
const exec = new FakeExec((cmd, args) => (args[0] === "issue" ? { stdout: "{…}" } : undefined));
const rt = testRuntime(config, { adapters: { runners: [runner], exec } });
rt.start();
rt.bus.publish("github.ticket", { /* … */ }, "test");
const r = await until(() => rt.store.routines.list()[0], "routine started");
rt.engine.signal(r.id, "plan", { plan: "…", repos: ["backend"] }, "test"); // what the agent would send
rt.engine.answer(itemId, { decision: "approve" }, "test");                // what you would click
```

`testRuntime` uses an in-memory database, a 20 ms tick, no notifications, and
the `FakeRunner` as default runner. Pass a `FakeExec` to replace command execution.
`FakeExec.calls` records every command; pass `{ strict: true }` as its second
argument to reject any command the fixture didn't explicitly answer.

### Scenarios and transition witnesses

`scenario(rt, name)` drives a test runtime through the normal start, publish,
and answer commands. Starts and events use their typed handles; `signal(id,
signal, data)` takes a typed handle or a signal's name (a loop's
`plan-maker-1`). `attention(id, kind)` selects a routine's open form;
`agent(id, who)` the running session of its current visit in the declared
agent slot `who`, else one whose description contains `who`, or, given a
function, the first that passes it; never one its `FakeRunner` has ended. And
`transition` finds a recorded edge even if the routine has since moved on.
Use `after: previous.id` to wait for another occurrence of a repeated edge.

```ts
import { scenario, exitCoverage } from "rudimentary/testing";

const run = scenario(rt, "the draft changes while the form is open");
const r = run.start(flow, { subject: "draft" }, { space: "team" });
const oldForm = await run.attention(r.id, "input");
await run.eventWait(r.id, draftChanged);
run.publish(draftChanged, { subject: "draft" }, { space: "team" });
await run.transition(r.id, { from: "review", exit: "moved", to: "restart" });
expect(() => run.answer(oldForm, { values: { note: "stale" } })).toThrow(/dismissed/);

const witnesses = run.witnesses(r.id);
const { covered, missing } = exitCoverage(flow, witnesses, { states: ["review"] });
```

Coverage matches the workflow, source state, recorded exit name, and target.
An unnamed move by hand or by an event handler is not evidence that a named
exit ran. Reports say which scenarios supplied evidence; missing means no
witness, not unreachable. Explorer paths provide `transitions` of the same
type, so callers can combine scenario and exploration evidence.

### The contract explorer

For states built from [blocks](#state-contracts), `rudimentary/testing/contracts`
writes the tests itself. It starts a routine *in* each state, with input and
data sampled from the schemas and the state's `requires`, and answers every
wait from what the wait records: an agent turn's result schema, a decision's
options, a form's schema, a child workflow's `result`. Each place with more
than one answer is a branch; it walks them all, depth first.

```ts
import { exploreState, formatReport } from "rudimentary/testing/contracts";

for (const name of ["intake", "scope", "lanes", "laneDecision"]) {
  it(name, async () => {
    const r = await exploreState(flow, name, { children: [lane] });
    expect(formatReport([r])).not.toContain("✗");   // the report lists each failing path, step by step
  });
}
```

A path ends where the state leaves: every other state is a stand-in with no
code (its guard kept, so the target's `requires` is still checked), so the
next state's behaviour is not charged to this one. Retry policies are
dropped, so a throw fails the path at once. A path cut off at `maxDepth` (a
retry someone can repeat forever) is counted in `truncated`, not as a
failure. Each path gets its own temporary work directory (`ctx.workDir`),
removed afterwards. A path fails on a contract
violation, any other error, or getting stuck; a declared exit no path takes
is reported as unreached. Samples are one per
branch code is likely to switch on (each enum value, empty and non-empty
arrays, an optional field left out and put in), not random data. Options:
`children` (workflows a `fanOut` starts, stood in for by stubs), `faults`
(also crashed sessions, timeouts and failed children), `maxPaths` (64),
`maxDepth` (24), `files` (what the in-memory file system holds), `config`
(an installation's config, for its topics, pools, spaces and wait providers;
its workflows, jobs, triggers and runners are left out), `exec` (what
commands answer: `(command, args, input) => ({ stdout, code })`; default
success with no output, or use `strictExec: true` to fail an unmocked
command even if the workflow caught the error), `entries` (by state, starting
points to use instead of sampled ones: `{ input?, data? }`, merged over a
sampled input and the data defaults; one the schemas or the state's `requires`
refuse is reported). State exploration uses the workflow's first non-global
allowed space, or global if it has none.

More options: `answers` (by signal name, the values agents send instead of
samples), `decisions` (only these card options), `sessions` (entry data fields
holding a stored session's id: a fake session is stored under each, so a state
can resume or fork it; `session` and fields ending in `Session` by default),
`targetGuards` (false: the next state's `requires` is not checked, for a
deliberately partial entry), `entriesFrom` (`"predecessors"`: enter with what
the exits into the state ensure instead of its own `requires`, to find
preconditions no predecessor promises).

A path's outcome is an `exit`, `finished`, `violation`, `error`, `stuck`,
`truncated`, `pruned` (a sampled answer the workflow's own schema refused: not a
path the workflow can see) or `retried` (a `RetryableError` in a state with a
retry policy). Each `PathResult` has its `steps`, `transitions`, `calls` (the
commands it ran), `patched` (the data it changed) and `agents` (the `AgentSpec`
of each session it started: its `cwd`, `read`, `write`); a `StateReport` counts
`pruned` paths.

Use `events: [eventExample(topic, payload, { label?, space? })]` to offer typed
events to matching waits alongside the other branches. Register the topic in
`config`. If `space` is omitted, the event is published in the waiting routine's
space. The fixture is not published to a different space or used to invent an
answer for a filter it does not match. This does not generate arbitrary events
for handlers that may be active when there is no corresponding event wait.

`exploreWorkflow` runs every non-terminal state. `clean(reports)` is true only
when states are contracted, all required exits were witnessed, no path failed,
and no search budget was exhausted. Missing exits remain visible on incomplete
reports; they are not proof that the exits cannot be reached.

### Explore from a real start

```ts
import { eventExample, exploreFromStart } from "rudimentary/testing/contracts";

const report = await exploreFromStart(flow, { subject: "draft" }, {
  config, space: "team", maxTransitions: 8, maxPaths: 32, strictExec: true,
  events: [eventExample(draftChanged, { subject: "draft" })],
});
expect(report.failures).toEqual([]);
```

This mode starts through the engine and runs the actual states, carrying the
routine's data across visits. It tries earlier forks first under the path
budget and reports `coverage`, `incomplete`, and `truncated` separately. It
stops a non-terminal path at `maxTransitions` (default 12) before running
another state's body, including a loop with no waits. A state can still
execute arbitrary TypeScript: command and file adapters are fake, but direct
`node:fs`, subprocess, or network calls are not intercepted. Only explore flows
whose direct effects you have confined to the test's own fixtures.

## Type index

Types exported from `rudimentary/sdk`, for annotations:

| type | |
|---|---|
| `WorkflowDef`, `StateDef`, `StateContext`, `Transition` | [Workflows](#workflows), [the state context](#the-state-context-ctx) |
| `Waits`, `WaitResult`, `ApprovalRequest`, `ApprovalResponse`, `SessionResult`, `RoutineResult` | [Waits](#waits) |
| `DecisionRequest`, `DecisionResponse`, `DecisionOption`, `DecisionSpec`, `Evidence`, `EvidenceRef`, `DecidesDef` | [Decisions](#decisions) |
| `InputRequest`, `AgentQuestion`, `ReviewRequest`, `ReviewResponse`, `ReviewThread`, `ReviewAnchor`, `ThreadReply` | [Forms and reviews](#forms-and-reviews) |
| `PoolDef`, `Uses` | [Pools](#pools-concurrency-and-rate-limits) |
| `EventHandler` | [Event handlers](#event-handlers) |
| `AgentStart`, `AgentSpec`, `AgentRunner`, `SessionStatus`, `SessionUsage`, `TurnSpec`, `TurnResult`, `CrashRetry`, `ModelChoice` | [Agents](#agents), [Runners](#runners) |
| `Artifacts`, `Artifact`, `ArtifactRef` | [Artifacts](#artifacts) |
| `LoopExecution`, `ExecutionBudget` | [Pool-aware execution](#critique-loops) |
| `Contract`, `ContractContext`, `StateView`, `ExitDef`, `ExitChoice`, `ReadKey`, `StateManifest` | [State contracts](#state-contracts) |
| `ContractDiff`, `WorkflowDiff`, `StateDiff`, `Change`, `DiffStatus`, `WorkflowDescription`, `StateDescription`, `RecordedVisit`, `RoutingItem`, `RoutingKind` | [The contract diff](#comparing-two-versions-the-contract-diff) |
| `CritiqueLoopDef`, `LoopStateDef`, `LoopRole`, `LoopOutput`, `LoopTurn`, `LoopRecord`, `LoopRound`, `LoopOutcome`, `Verdict` | [Critique loops](#critique-loops) |
| `Sessions`, `SessionInfo`, `PromptValue`, `PromptInput`, `Prompt`, `PromptPart`, `PartValue` | [Looking back at sessions](#looking-back-at-sessions), [Prompts](#prompts) |
| `TopicDef`, `EventRecord`, `Where` | [Topics and events](#topics-and-events) |
| `SignalDef`, `WhereOf`, `WorkflowRef` | [Typed handles](#typed-handles), [Waits](#waits) |
| `EventTrigger`, `ScheduleTrigger`, `TriggerDef`, `StartRequest`, `Schedule` | [Triggers](#triggers) |
| `JobDef`, `JobContext`, `JobInstance` | [Jobs](#jobs) |
| `WaitProvider`, `PollOutcome` | [Wait providers](#wait-providers) |
| `ModuleDef`, `Config` | [Modules](#modules), [Config](#config) |
| `SpaceDef`, `SpaceInfo` | [Spaces](#spaces) |
| `Json`, `Duration`, `ExecResult` | JSON values, `"5m"`-style durations, `{ code, stdout, stderr }` |

Functions: `defineWorkflow`, `defineTopic`, `defineSignal`, `workflowRef`, `defineJob`, `job`,
`eventTrigger`, `scheduleTrigger`, `defineModule`, `defineConfig`, `pool`, `space`,
`renderReview`, `agentTurn`, `agentTurns`, `renderPrompt`, `renderParts`, `joinPrompts`, `promptText`, `promptParts`, `isPrompt`, `critiqueLoop`, `critiqueSource`, `loopRecord`, `blocks`, `diffWorkflows`, `diffState`, `changedStates`, `previewRouting`, `schemaProblem`, `ModelUnavailableError` and `ContractViolation` (classes), and `z`. Constants: `LOOP_OUTCOMES`, `DEFAULT_CRASH_RETRY` (zod 4, re-exported so modules use the same instance
as the engine). Schemas: `threadRepliesSchema`.

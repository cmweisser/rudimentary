# Architecture

## Shape

```
              driving adapters                     driven adapters (ports)
        ┌────────────────────────┐          ┌──────────────────────────────┐
 UI ───►│ http (Fastify, SSE)    │          │ Store      ← sqlite          │
 CLI ──►│                        │          │ AgentRunner← ais (tmux)      │
        └──────────┬─────────────┘          │ Exec, FileSystem, Clock,     │
                   ▼                        │ Notifier   ← system, ais     │
        ┌──────────────────────────────┐    └──────────────▲───────────────┘
        │ core                          │                  │
        │  Engine     routines, journal,├──────────────────┘
        │             waits, transitions│
        │  Bus        durable pub/sub   │◄──── modules (via sdk):
        │  Scheduler  timers, polls,    │        workflows, jobs, topics,
        │             jobs, triggers    │        triggers, wait providers,
        │  Registry   what is loaded    │        runners
        │  Queries    read models       │
        └──────────────────────────────┘
                   ▲
        app: config loading + composition root (the only place that
             picks concrete adapters)
```

`.dependency-cruiser.cjs` enforces it: `core` does no I/O and imports only
`zod` and `croner` at runtime; `ports` are interfaces; adapters do not know
each other, the app or modules; modules and examples see only `src/sdk`; the
UI reaches the server over HTTP only.

## The platform and your workflows

This repository is the platform. Your workflows, prompts and settings belong
to an installation, and they live outside it:

| what | where | why |
|---|---|---|
| engine, store, scheduler, HTTP API, dashboard, CLI | this repo, `src/core`, `src/adapters`, `src/app`, `ui/` | the same everywhere |
| the public API (`rudimentary/sdk`) | this repo, `src/sdk` | the only thing your code may import |
| generic modules: the GitHub pollers and client, the ais runner | this repo, `src/modules/*` (`rudimentary/modules/<name>`) | reusable, with nothing personal in them |
| your workflows, their prompts, your own topics, jobs and wait providers | a repo of your own, for example `~/git/flows` | your process, not the platform's |
| the config: which modules, which repos to poll, triggers, pool limits, paths | that same repo (`config.ts`), or `~/.rudimentary/config.ts` | one per installation |
| state: routines, journal, events, approvals | `~/.rudimentary/rudimentary.db` | per machine, never in git |

A work machine is the same platform with a different config and a different
flows repo. Nothing in this repo needs to change for it.

The boundary is enforced twice. Inside this repo, dependency-cruiser
(`npm run deps`) fails if a module imports anything but `src/sdk`. Outside
it, the package's `exports` map only lists `rudimentary/sdk` and
`rudimentary/modules/*`, so Node refuses any deeper import from your repo.

## Engine seams

`src/core/engine.ts` is the command facade used by the app and scheduler.
It wires together the parts in `src/core/engine/`:

| Part | Owns |
|---|---|
| `RoutineDriver` | Visit loop, handlers, guards, failures and retry policy |
| `RoutineLifecycle` | Durable transitions, completion, failure and cancellation of owned children |
| `WaitRegistry` | Parking and resolving waits, in-memory validators, event matching and catch-up |
| `SessionManager` | Lease reconciliation, session launch and take-over, stops, transcripts and conversation writers |
| `Admission` | Pool grants, queued admission and cleanup warnings |
| `ctx/` | Visit journal and the workflow-facing facets for waits, agents, artifacts, sessions and routines |

Dependencies point toward the lower layers, never back to the facade.
Both agent starts and take-overs use `SessionManager.launch` after admission:
a workflow queues for a slot, while take-over reserves one immediately or
refuses. Their existing failure notifications and admission nudges stay distinct.

`npm run lint` (also part of `npm run check`) caps each core TypeScript file
at 520 lines; split growing files by responsibility. Across `src/**/*.ts`,
it allows only one access that resolves to the `AgentRunner.start` port
method, in `SessionManager.launch`.
New launch paths should prepare their request and call `sessions.launch(...)`
instead of accessing the runner's start method directly.

## Durability model

Everything that matters is a row in SQLite, and the engine holds no state
that cannot be rebuilt from those rows.

- **Routine**: workflow, current state, `visit` (incremented on every state
  entry), input, data, status (`active | failed | done | cancelled`),
  attempts, last error.
- **Journal** `(routine, visit, key) → result`: effect results use
  `<phase>/<n>:<op>:<name>`. Completed `enter`, `run` and `exit` hooks have
  their own entries, so a completed `run` is not re-entered after a crash
  between it and the transition. Automatic guards use a `guard:<target>`
  phase; manual guards keep their original keys and are not sequence-checked.
  The engine writes `__op/<phase>/<n>` with `{ op, name }` before the
  operation (including waits, whose results are in the waits table). It
  compares the entry before reusing a result or running an effect. If a
  recorded step has no result and must run again, the engine clears the
  recorded suffix so a changed outcome can take a different path, even
  across a second restart. `__version` keeps the declared version (or
  `null`) and a fingerprint per visit for diagnosis. Both are internal
  journal records, not a schema change.
- **Wait**: a pending condition with a kind (`event`, `timer`, `approval`,
  `file`, `session`, …), a spec, an optional deadline, and the bus sequence
  number when it was created.
- **Event**: append-only log; `seq` orders everything.

A state's `run` is an ordinary coroutine. On the live path a wait parks it
on an in-memory promise, which the engine resolves when the condition is met.
After a restart nothing is in memory, so the engine runs each active
routine's current state again from the top. Journaled calls return their
recorded results immediately, waits find their existing row (resolved or
still pending), and the coroutine arrives back where it was. This is the
Temporal/Restate model, cut down to what one process and one SQLite file
need.

Convergence: a failing state is retried per its `retry` policy (attempts are
persisted, so restarts do not reset them); when retries run out the routine
becomes `failed` and a failure item appears under "Needs you". Retry keeps
the journal, so finished steps are not redone. A sequence mismatch skips
normal retries and fails the visit; see the
[in-flight policy](api.md#changing-a-workflow-with-routines-in-flight).
An agent session that never shows up in `ais state` counts as ended after
a grace period, so a routine waiting on it moves on instead of hanging.

## Events and triggers

`Bus.publish` validates the payload against the topic's zod schema, appends
it, then fans out. Event waits are matched on publish, and also caught up at
registration by scanning events after the wait's `createdSeq`, so an event
published between registration and parking is not lost. Event triggers read
from a durable cursor (`kv.trigger-cursor`), so events published while the
process was down still start routines. A trigger's `key` deduplicates: while
one routine for `(workflow, key)` is open, another start returns it.

Pollers are jobs, not routines: one `github-issues` job per repository polls
`gh`, diffs against its state on disk and publishes `github.issue` events.
Fifty routines interested in issues subscribe to the bus; GitHub sees one
poll.

## Spaces

A routine and an event each carry a `space` column; null means global. The
isolation is enforced in two places in `core`, and nowhere else:

- `WaitRegistry.accepts` (every event wait, event handler and signal wait, on
  publish and on catch-up) drops events from a space other than the
  routine's.
- `Scheduler.dispatch` (event triggers) does the same for the trigger's
  space, and a space's trigger can only start routines in its space.

Everything that publishes knows its space: jobs from where they are
declared, routines from their row, the engine's own events from the routine
they are about. The bus stores what it is told. Names declared in a space are
qualified (`whatnow:board`), so job state, schedules and pool leases need no
extra column. A pool name used in a space resolves to the global pool and
the space's pool of that name, and a routine takes a slot in each in the
same all-or-nothing admission as before. See
[design-spaces.md](design-spaces.md) for the reasoning.

## Agent sessions

`ctx.agent.start(spec)` calls the runner port and records a session row. The
scheduler refreshes all open sessions with one `runner.status(refs)` call per
runner (one `ais state` for every session), and stores status, exit code and
the latest unseen ais notification. That last one is what puts an
interactive session on the dashboard: the agent called `ais notify` and you
have not looked yet. Switching to it is `ais select <id>`, shown with a
copy button.

Batch sessions run headless: the ais runner starts `ais run --headless` in
the background (it outlives the server) and reads the session id it prints.
`spec.resume` names an earlier session; the engine hands its handle to the
runner, which runs `ais run --resume <ais id>`, a new run of the same
conversation in the same directory. That makes turns: a workflow parks
between them on a form or a review, and no process waits with it. The
dashboard reads transcripts through `runner.transcript(ref)` (`ais log
--full`). See [design-turns.md](design-turns.md).

Topic, workflow and signal handles resolve to their names at the context
edge. The bus and engine still look up registered definitions by name, and
the stored wait specs and journal keys keep the same string names. A signal
handle supplies the wait's schema without registering a new definition.

The `sdk/prefer-handles` rule in `npm run lint` keeps production code and
examples on the typed side of that boundary. Pass `ticketTopic` rather than
`ticketTopic.name` to `ctx.wait.event`, and let the handle infer the payload
instead of supplying a type argument or casting the result. For a fixed
signal with a schema, pass the same `defineSignal` handle to `wait.signal`
and `signalCommand`. Computed signal names and waits without a schema may
still use strings; the internal bus and the public CLI/API still route by name.

Agents tell a routine something with `rudimentary signal <routine> <name>`,
which publishes on the `routine.signal` topic. `ctx.signalCommand(name)`
gives the exact command to put in a prompt: it names node and the CLI by
absolute path, so agents need nothing on their PATH. A signal waited for
with a schema is checked when it is sent; the agent's command fails with the
reason and it can fix its output and send it again.

## Pools

Admission control is a `slot` wait. Before a state's `onEnter`, the engine
works out the pools the workflow and the state use and parks the routine on a
slot wait. `Pools.admit` (on every release and every scheduler tick) walks the
queue by priority and age and grants a routine all its slots in one
transaction, or none. Leases are rows, released when the state is left or the
routine ends; rate limits count leases acquired in the last hour or day.

## Security

- Code enters only through the config module and the modules it imports,
  from disk. There is no API to add or change workflows, jobs or triggers.
  Lint bans `eval` and `new Function`.
- The API takes data: workflow inputs (validated by the workflow's schema),
  approval decisions (validated against the offered options), signals, and
  events on topics explicitly marked `external`.
- It binds to 127.0.0.1 by default; `RUDIMENTARY_TOKEN` enables bearer-token
  auth (the dashboard takes it as `#/?token=…` once and keeps it in session
  storage). Agent sessions do not inherit the server's environment, so the
  server writes the token to `<data dir>/token` (mode 0600) and the agents'
  signal command names that file in `RUDIMENTARY_TOKEN_FILE`.

## Decisions worth knowing

| decision | why | cost |
|---|---|---|
| Node ≥ 24 running `.ts` directly | no build step for the server; one process, one command | `erasableSyntaxOnly` (no enums or parameter properties); types are not stripped under `node_modules`, so installing as a dependency needs a link for now |
| `node:sqlite`, synchronous `Store` port | atomic read-modify-write without locks; zero native deps | a networked store would need an async port |
| Replay-based durable coroutines | workflows are plain async code, not a DSL | determinism rules for `run` (documented in the README) |
| ais as the first runner | reuses profiles, worktrees, notifications, resume flags and transcripts | an interactive session's identity comes from matching the pane id in `ais state` |
| Agents work in turns over a resumed conversation, not as live processes | a routine waiting for you holds no process and no slot, and survives restarts; works with any harness ais can resume | no live permission prompts or mid-turn steering; a take-over is `ais restart` in a terminal |
| Manual moves skip `onExit` | an abandoned visit may be mid-wait; running its exit hook could act on half-done work | exit hooks only run on workflow-chosen moves |
| Pool slots belong to states, not to sessions | a routine waiting for a human holds nothing, so review time does not block other work | an implementation starts a fresh agent session instead of continuing the planning one; the plan and review travel as files |
| Plans are documents on the routine, reviewed in the dashboard | comments on lines, versions and diffs without draft PRs and plan commits to clean up | the record lives in rudimentary; workflows post what matters (assessment, hand-off) to the ticket |
| Waits see events from when they are registered; signal waits from when the routine entered the state | a second wait for the same signal does not fire on the first one's event; a signal sent once the state shows is not lost before its code registers the wait | register a wait before causing what it waits for (documented in the API) |

## Not in v1

- Webhook triggers (the topic and trigger model already fits: a webhook
  adapter publishes on an external topic).
- Editing trigger and job configuration from the UI (they are code in the
  config today). Adding them as data, validated by the job's schema, is the
  natural next step.
- Diagram layout for state machines (the UI shows states and their `next`).
- The local runner (systemd units, bubblewrap, agent profiles) is built in:
  [design-executors.md](design-executors.md). Container or macOS runners:
  implement `AgentRunner` in a module and register it under `runners`.
- Durable job runs (a job interrupted by a restart simply runs again at its
  next slot).

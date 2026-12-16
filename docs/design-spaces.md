# Spaces

One instance, several projects. Before spaces, every routine, event, trigger
and pool lived in one flat namespace: two projects on one instance could
start each other's routines by accident, the dashboard mixed their work, and
per-project limits were spelled out by hand (`agents/${workspace}`).

## Why not one instance per project

Separate instances isolate perfectly, but they split what should be shared:

| shared thing | why it must be shared |
|---|---|
| agent capacity | "4 agents at once" is a limit of the machine and the subscription, not of a project |
| pollers | a repository used by two projects should be polled once |
| "Needs you" | one queue of what waits for you, not one tab per project |
| operations | one service, one port, one token |

Separate instances remain the answer for a trust boundary (work and private
accounts, different GitHub credentials): spaces share the user, the files,
the credentials and the API token.

## The model

- **A routine runs in one space, or globally.** Children run in their
  parent's space. Keys deduplicate per space.
- **An event is published in one space, or globally.** A job publishes where
  it is declared; a routine in its own space; the engine's `routine.*`,
  `job.failed` and `trigger.failed` in the space they are about; the API and
  CLI name one or publish globally.
- **Visibility is one rule:** a subscriber in space S sees events from S and
  global events. Global subscribers see global events only. Events never
  cross from one space into another.
- **Triggers:** a space's trigger starts routines in its own space. A global
  trigger may name a space in `start()`, which makes it a router: one global
  poller, routed by repository, label or board to the right space.
- **Pools nest:** a pool name used in a space is the global pool and the
  space's pool of that name; a slot needs room in both. "4 agents, at most 2
  for this project" is two declarations, not a computed name.
- **Settings:** `space(name, { settings })` is `ctx.space.settings` for the
  workflows running there, so a workflow needs no `workspace` input to find
  its project's repos.

## Where it is enforced

In `WaitRegistry.accepts` (event waits, handlers, signals; live and on catch-up)
and `Scheduler.dispatch` (event triggers). Workflows do not filter for their
space and cannot get it wrong. A trigger or child routine that tries to
start something in another space fails with a reason.

## The dashboard

The space lives in the URL (`#/s/<space>/…`). "All spaces" is an overview
rather than a merged list: one "Needs you" queue (each item tagged with its
space), one row per space with what runs, queues, fails and waits for you
there, and the failing jobs and full pools across spaces. Routines are
looked at inside a space. In a space, shared global jobs and pools are shown
too, tagged `global`.

## Moving an existing instance over

`legacySpace: "<space>"` moves every routine from before spaces into that
space on the first start with it set, once. Renamed jobs take over their
old state with `job(…, { stateFrom: "<old name>" })`, so a poller does not
report everything it sees as new. A routine that was holding pool slots when
the pools changed queues again for the new ones when its state is next run.

## Not yet

- Sending an event out of a space on purpose (an `exports` list per space).
- Per-space API tokens or read-only views.
- Modules loaded only in one space; workflows are global templates.

# Getting started

How to set up an installation of your own: where your workflows live, the
config, how agents run, and the CLI. The API itself is [api.md](api.md).

## Your workflows live in your own repository

This repository is the platform. Your workflows, prompts, config and agent
profiles are an installation, in a repository of your own:

```
my-workflows/
  package.json          "dependencies": { "rudimentary": "file:../rudimentary" }
  config.ts             the config: modules, jobs, triggers, pools, runners
  workflows/*.ts        defineWorkflow(...), defineModule(...)
  prompts/*.md
  test/*.test.ts        a workflowSuite per workflow
```

npm links the directory, so Node sees the sources outside `node_modules` and
strips their types; a copied install does not work yet. The package exports
`rudimentary/sdk`, `rudimentary/modules/*`, `rudimentary/testing` and
`rudimentary/testing/contracts`, nothing deeper. Inside this repository,
`npm run deps` enforces the same for `src/modules` and `examples`.

Run it with `node node_modules/rudimentary/src/app/cli.ts start --config
config.ts` (or `bin/rudimentary.js`). There is no build step for the
server: Node 24 runs the TypeScript sources directly.

## The config

A TypeScript module, found at `--config`, `$RUDIMENTARY_CONFIG`,
`./rudimentary.config.ts` or `~/.rudimentary/config.ts`. It is the only way
code enters the system; the HTTP API accepts data, never code.

```ts
import github, { githubIssues, issueTopic } from "rudimentary/modules/github";
import { defineConfig, eventTrigger, job, pool } from "rudimentary/sdk";
import mine from "./workflows/index.ts";

export default defineConfig({
  modules: [github, mine],
  jobs: [job("shop-issues", githubIssues, { config: { repo: "acme/shop", search: "label:ready" }, schedule: { every: "2m" } })],
  triggers: [
    eventTrigger({
      name: "ready-issue",
      workflow: "refine-ticket",
      on: { event: issueTopic, where: { change: "labeled", added: ["ready"] } },
      start: (e) => ({ key: e.payload.url, input: { url: e.payload.url, title: e.payload.title } }),
    }),
  ],
  pools: [pool("agents", { limit: 2, perHour: 6 })],
});
```

A **module** (`defineModule`) bundles workflows, topics, jobs, wait providers
and runners: what *can* happen. The config says what *does* happen here:
which repositories are polled, which events start which workflows, how many
agents run at once. Several projects can share one instance as
[spaces](design-spaces.md), each with its own routines, events, triggers and
pool limits.

State lives in `~/.rudimentary/rudimentary.db` (`--data DIR` or
`$RUDIMENTARY_HOME` to move it).

## Running agents

A workflow names a `profile` and a `mode` for each agent; a **runner** turns
that into a process. Two are built in, behind the `AgentRunner` port; a
module can register more (a container runner, say).

**`local`** (Linux). rudimentary starts Claude Code or pi itself, one
transient systemd user unit per turn, in a bubblewrap sandbox that sees only
the session's worktrees, the paths the profile names, and the tokens it
lists. Profiles live in the config, versioned with your workflows:

```ts
local: {
  profiles: {
    claude: {
      harness: "claude",
      instructions: ["./agents/rules.md"],
      env: { CLAUDE_CODE_OAUTH_TOKEN: { file: "~/.config/rudimentary/claude-token" }, GH_TOKEN: { command: ["gh", "auth", "token"] } },
    },
  },
},
```

It is the default runner; without `local`, its profiles are `claude` and
`pi`, sandboxed with nothing but the session's worktrees, so give them their
tokens in `env` as above. Batch turns only. Details: [api.md](api.md#the-local-runner),
[design-executors.md](design-executors.md).

**`ais`**. An adapter for ais, a separate command-line tool that starts
agent harnesses with named profiles, in tmux or headless, and can resume and
take over their conversations. Optional: a workflow uses it with
`runner: "ais"` (or the config with `defaultRunner: "ais"`), and it is the
one for interactive sessions and take-overs. Notifications go through `ais
notify` when the config has `ais` (`ais: {}` is enough); without it there
are none. `RUDIMENTARY_NOTIFY=0` turns them off either way.

Agents talk back with `rudimentary signal <routine> <name> --data JSON`;
`ctx.signalCommand(...)` gives the exact command to put in a prompt.

## CLI

```
rudimentary start [--config FILE] [--data DIR] [--host H] [--port N] [--contracts warn|enforce]
rudimentary status [--space S]             # what needs you, what is running
rudimentary run WORKFLOW --input JSON [--key KEY] [--space S] [--agent KEY=HARNESS/MODEL]
rudimentary show ROUTINE                   # state, waits, documents, sessions
rudimentary signal ROUTINE NAME [--data JSON | --data-file F|-]
rudimentary doc ROUTINE NAME [--version N]
rudimentary agents ROUTINE [--set KEY=HARNESS/MODEL] [--clear KEY]
rudimentary limit [POOL limit=N perHour=N --for 3h | POOL --clear]
rudimentary priority ROUTINE N
rudimentary emit TOPIC JSON [--space S]    # external topics only
rudimentary describe [--config FILE]       # the workflows a config defines, as JSON
rudimentary replay-check [--config FILE]   # would the parked routines survive this config?
rudimentary test [--config FILE] …         # explore every workflow: docs/testing.md
rudimentary mutate --files … -- TEST CMD   # plant bugs, see what the tests miss: docs/testing.md
rudimentary inspect WHAT …                 # read-only views, for agents
```

`rudimentary --help` has the details. Client commands talk to
`$RUDIMENTARY_URL` (default `http://127.0.0.1:7317`) and send
`$RUDIMENTARY_TOKEN` (or the contents of `$RUDIMENTARY_TOKEN_FILE`). The
server binds to localhost; set `RUDIMENTARY_TOKEN` before exposing it.
`$RUDIMENTARY_SPACE` is the default `--space`.

## Developing rudimentary

```
npm run check      # tsc (server + ui), eslint, dependency-cruiser, vitest
npm run dev:ui     # vite dev server proxying /api to :7317
```

Read [AGENTS.md](../AGENTS.md) first: which docs change with which code.

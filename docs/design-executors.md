# Design: agent executors, and the local runner

Status: first version built on branch `chat-time-rethink-how` (rudimentary,
flows). 2026-12-20. API: [api.md](api.md#the-local-runner).

## Problem

Every agent rudimentary runs went through ais, with Claude Code or pi:

- **Everything on the machine.** Agents ran as you, with every file, key
  and tool. Useful sometimes; an unnecessary risk for most flows.
- **Guessing.** The ais runner learned what happened by reading another
  program: polling a file for a session id, matching tmux pane ids (which
  are reused), a grace period for sessions ais marks dead at birth, claude's
  private session files for transcripts (pi had none), a paid request to
  check a model, and turns that died with `flows.service`.
- **Your setup leaks in.** Headless claude loaded `~/.claude/CLAUDE.md`,
  your skills, ais's hooks: whatever was there for your own sessions. Skills
  kicked in that no flow asked for.

## Executors are runners; agents are profiles

The `AgentRunner` port already made runners pluggable. This adds a second
runner, `local`, and separates two questions:

- **What the agent is**: a *profile* in the config (versioned with the
  flows): harness, instructions, skills, environment (tokens), extra mounts,
  limits. Nothing else reaches the agent.
- **Where it runs**: `sandbox: true` (default) in bubblewrap, or `false` on
  the host with the whole machine (the profile's config still replaces
  yours, through `CLAUDE_CONFIG_DIR` / `PI_CODING_AGENT_DIR`).

| runner | for |
|---|---|
| `ais` | interactive sessions, take-overs, anything that needs a tmux pane |
| `local`, sandboxed | most flows |
| `local`, `sandbox: false` | flows that need the machine |

## One turn

Still one process per turn, as in [turns](design-turns.md): it runs to its
end, the next turn resumes the conversation. What changed is who owns it.

```
start:  worktrees ─► private home ─► turns/<t>/{prompt.md, env, run.sh}
        systemd-run --user --unit rudimentary-<key>-<t> /bin/sh run.sh
run.sh: bwrap <mounts> -- sh -c '. env; exec claude -p --output-format stream-json --session-id <ours>'
        < prompt.md  >> events.jsonl  2>> stderr.log ;  echo $? > exit
status: systemctl --user show (active?) ─► exit file (code) ─► events.jsonl (model, usage, verdict)
```

- **We choose the conversation id** (`--session-id`, both harnesses), so
  nothing is read back to know it. Resume: `--resume <id>` (claude), the
  same `--session-id` (pi). Fork: copy the home, branch the conversation.
- **systemd owns the process**: it outlives the server (tested: killed the
  server mid-turn, the turn finished, the routine moved on after the restart),
  says whether it runs, stops it, and takes `MemoryMax`/`RuntimeMaxSec`.
- **The transcript is our file**: the harness's event stream (claude
  `stream-json`, pi `--mode json`), which is a documented, machine-facing
  format, not a private session file. A conversation is its turns' files in
  order; pi transcripts work now.
- **`run.sh` is the record** of exactly what the agent could see: one mount
  per line. Secrets are in `env` (0600, mounted read-only, sourced inside,
  deleted when the turn ends), never in an argv.

## The sandbox

Same paths inside as outside, so git's absolute worktree pointers resolve
and transcripts name real paths.

| path | access |
|---|---|
| `/usr`, `/etc`, `/opt`, DNS | read-only |
| `/home`, `/tmp`, `/run` | empty |
| `/home/agent` | the session's private home: the profile's instructions and skills, a git config (your identity, `gh` for GitHub, ssh remotes rewritten to https) |
| the session's worktrees: `~/.rudimentary/worktrees/<key>/<repo>`, several side by side | read-write |
| each repository's git directory | read-write (commits land), but `hooks` and `config` read-only, so nothing planted runs later on the host |
| `read` paths | read-only, except the paths above inside them: a clone read for reference still takes the commits of its worktree here |
| the routine's work directory | read-write |
| the CLI's checkout and token files | read-only, so agents can signal and inspect |
| the network | open |

Worktrees are made by the runner (`git worktree add --no-track -b <key>`
from the remote's default branch), not by ais, under rudimentary's data
directory (`~/.rudimentary/worktrees`; `local.worktreeBase` overrides), apart
from ais's `~/wt`.

**Logins the harness refreshes** (pi's ChatGPT OAuth) cannot be copied in:
a refresh inside the sandbox would invalidate yours. A profile's `shared`
links a file in the agent's home to one rudimentary keeps, e.g.
`~/.config/rudimentary/pi/auth.json`, a login of its own made once with
`PI_CODING_AGENT_DIR=~/.config/rudimentary/pi pi` and `/login`. Its
directory is mounted read-write, so pi's lock next to the file works across
sessions running at once.

**Tokens are only what a profile names.** The sandbox starts with an empty
environment and no view of `~/.config/gh` or `~/.ssh`; a profile without
`GH_TOKEN` in its `env` has no GitHub access. The git config in the agent's
home always routes GitHub through `gh`, which uses that variable.

## What it does not do yet

- **Network**: open. An agent can send what it can read, including its
  tokens, anywhere. Next: an outbound proxy with an allowlist.
- **Tokens are as broad as you give them.** `GH_TOKEN` from `gh auth token`
  is your full token; a fine-grained one per profile is the fix.
- **The agent's rudimentary token** is still the full one.
- **Claude auth**: the sandbox needs `CLAUDE_CODE_OAUTH_TOKEN` (from
  `claude setup-token`); it must not share or refresh your login.
- **`git push -u`** pushes but cannot record the upstream (config is
  read-only); the profile's instructions say to `git push origin HEAD`.
- **Cleanup**: worktrees and session homes stay; `ais prune` does not know
  them. Nothing removes them yet.
- **No take-over, no interactive mode, no live chat**: batch turns only. A
  long-lived process per conversation (claude `--input-format stream-json`,
  pi `--mode rpc`) would give steering and messages mid-turn; it can come
  as an optimisation for chat, falling back to resume.
- **No model check or fallback**: an unknown model fails the turn.
- **Linux only** (bubblewrap, systemd).

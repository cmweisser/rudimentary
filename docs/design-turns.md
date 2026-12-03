# Design: agents in turns, the PR loop on GitHub

Status: accepted, implemented on branch `agent-harness-interaction`
(rudimentary, flows, ais). 2026-12-01.

## Problem

A ticket goes refine → plan → review → implement → PR iterations → merge
(→ deploy, later). Rudimentary drives most of that through "Needs you":
refinement questions are forms, the plan is reviewed line by line,
failures are approvals. Two parts still need the terminal:

- **Implementing** runs an interactive agent in a tmux pane. When it needs
  a decision it calls `ais notify`, and the only way to answer is to
  switch to the pane.
- **PR iterations** are not in the flow at all: you read the PR on GitHub,
  then go back to the pane and tell the agent what to change.

Goal: the terminal is the fallback for the unexpected, not the way you do the
normal work. Everything normal happens in the dashboard or on GitHub, and
the UI shows what an agent did (the whole transcript), so you never have to
switch to a pane just to look.

Not goals: replacing the harness (claude, pi), driving it through a
protocol (ACP, Agent SDK, pi RPC), live chat with a running agent, deploy.

## 1. Agents work in turns over one conversation

A **turn** is one headless batch run of the harness. It ends when the agent
has finished or needs you. The next turn **resumes the same conversation**
in the same directory, so the agent keeps its context and its worktree.

```
 start turn ──► agent works ──► signal "turn" ──┬─ done ─────────► next state
     ▲                                          └─ question ─► form in "Needs you"
     │                                                              │
     └──────────── resume the conversation with the answers ◄───────┘
```

Between turns no process is alive. That suits durable waits: a routine
parked on your answer holds no pool slot and no process, and
survives restarts. The other choice, keeping a live agent waiting on
stdin, does not survive a restart and holds an agent slot while you
think.

### What the agent sends

A turn ends with one typed signal, `turn`:

```ts
{ outcome: "done", summary, pr }                       // finished
{ outcome: "question", summary, questions: [{ id, question, why, options? }] }
```

A question becomes a `wait.input` form built from the questions, the same
way refinement does it. The answers become the prompt of the next turn.
A turn that ends without a signal goes to the existing `stalled`
approval: resume it (with your comment as the prompt), call it done, or
drop it.

### What each layer needs

| layer | change |
|---|---|
| **ais** | `ais run --resume <ais-id>` continues that session's conversation, in its directory, with the profile's own `session.resume` flags, so no caller has to know a harness's flags. A headless run prints its session id on stdout first, so a caller that starts it in the background knows what it started. |
| **runner port** | `AgentSpec.resume`: the handle of an earlier session whose conversation to continue. Optional `transcript(ref)`: the session's conversation as text. |
| **sdk** | `ctx.agent.start({ …, resume: sessionId })`, where `sessionId` is what an earlier `agent.start` returned (same runner). |
| **ais runner** | batch runs are headless (`ais run --headless`, started detached, so they outlive the server, with no tmux pane). `transcript` is `ais log <id> --full` (falls back to the plain log). `stop` sends TERM to a headless session's process. Interactive runs still open in tmux: that is the fallback. |
| **HTTP + UI** | `GET /api/sessions/:id/transcript`. The routine page lists its sessions, each with its transcript (refreshed while it runs) and how to take it over. |

### Looking, and taking over

- **Look**: the routine page shows each turn's transcript. Each resumed
  turn's transcript holds the whole conversation so far, because it is the same
  conversation.
- **Take over** (the fallback): `ais restart <id>` in any terminal opens
  the conversation interactively. The dashboard shows the command with a
  copy button, and a "take over" button that does the same in a new tmux
  window (`ais run --resume`), recorded with the routine. With
  `ais: { interactiveArgs: { claude: ["--remote-control"] } }` in the config,
  that window (and every interactive session rudimentary starts) is
  reachable from the Claude app too. When you are done, tell the agent to send its `turn`
  signal: the waiting states (`question`, `stalled`) also accept the
  signal, so the routine moves on from wherever it was waiting.

### Why not a protocol (ACP, Agent SDK, pi RPC)

They give live permission prompts and streaming, and need a process to stay
alive for the length of a conversation. With
`--dangerously-skip-permissions` in a worktree there are no permission
prompts to route, and turns give questions-and-answers without a live
process. A protocol runner can still be added later behind the same
`AgentRunner` port if live control turns out to be needed.

## 2. The PR loop happens on GitHub

After the implementing turn reports a PR, the routine waits on the PR, not on
the ticket. The agent addresses your feedback without you returning to a
terminal:

```
            ┌──────────── your review / comment on GitHub ───────────┐
            │             or "rework" in the dashboard               ▼
 implement ─► pr (waiting) ─── checks failed (≤ N rounds) ──────► revise (a turn, resumed)
                 │   ▲                                                │
                 │   └────────────────────────────────────────────────┘
                 ├─ "merge" in the dashboard ─► gh pr merge ─┐
                 └─ merged on GitHub ────────────────────────┴─► handoff ─► done (ticket closes)
```

- A **`github-pulls` job** (rudimentary's GitHub module) polls the open and
  recently closed PRs of a repo with one `gh pr list` and publishes
  `github.pr` events: `opened`, `review`, `comment`, `checks` (the head's
  combined result changed), `merged`, `closed`, `reopened`. Like the board
  poller, one poll serves every routine.
- The **`pr` state** waits for whichever comes first: a `github.pr` event
  for its PR, or your decision on a "PR ready" item in "Needs you"
  (`merge`, `rework` with a comment, `drop`).
  - review or comment → `revise`: a turn that resumes the implementing
    conversation and tells it which feedback to read (`gh pr view`, review
    threads through `gh api`), to push fixes and to reply on the threads.
  - checks failed → `revise` with the failing checks, at most
    `autoFixRounds` times in a row (default 2); after that it waits for you.
  - merge in the dashboard → `gh pr merge --<method>` (workspace setting,
    default squash), then the hand-off.
  - merged on GitHub → the hand-off.

### Telling your feedback from the agent's

PRs are opened with your `gh` login, so GitHub cannot tell the agent's
comments from yours, and it does not let you *approve* or *request changes*
on your own PR. Hence:

- Your feedback is any submitted review (Comment) or PR comment. You merge
  on GitHub or from the dashboard.
- Everything the agent writes on a PR carries the marker
  `<!-- rudimentary -->`; events whose body carries it are ignored.
- Events from before the last turn ended are ignored too, so replies the
  agent posted during a turn never start another one.

## Escalation order

1. The dashboard's "Needs you" (forms, plan reviews, PR ready, stalled), and
   GitHub for PR feedback. A notification says that something is waiting.
2. The transcript, when you want to see what happened.
3. `ais restart <id>`, when only talking to the agent will do.

## Known limits

- `ais log --full` finds Claude transcripts only. A pi session shows its
  plain log (the last answer) until ais learns pi's session files.
- A turn the routine starts while a take-over from the dashboard is open
  waits for the take-over to end (one writer per conversation). A take-over
  with `ais restart <id>` in a terminal is not recorded with the routine, so
  nothing waits for it: CI or GitHub feedback can start a turn on the same
  conversation meanwhile. Prefer the button.
- The Claude login on this machine says it can expire before 2026-12-04, and
  suggests `claude setup-token` for unattended jobs. Headless turns hit
  that too.

# Chat: a conversation with an agent, from the dashboard

Status: built on branch `interactive-claude-sessions-all`. The API is in
[api.md](api.md#chat-conversations-with-an-agent). Supersedes
[Ask](design-ask.md).

## What it is

Rudimentary drives agents through workflows. Some work is not a workflow
yet: planning a feature, breaking it into tickets, deciding what to do next,
changing the flows themselves. Before chat, that meant a terminal. Chat
brings the conversation to the dashboard, without becoming a harness: the
agent is claude, pi or any ais profile, with everything it has in a terminal
(skills, `gh`, the repos), and rudimentary only carries the messages.

```
turn (one headless run) ─replied/stopped/failed─► idle ─message─► turn
                                                    └─closed─► done
```

The dashboard opens the chat list on **Active**, with a count of open chats
(including any marked failed), most recently updated first. **Closed** shows
recent finished and cancelled chats. The title and space filter applies to
whichever tab is selected.

## One turn per message

Each message is `ais run … --headless`: the first starts the conversation,
later ones `ais run --resume <id>`. Between messages no process is alive, no
pool slot is held, and the conversation survives restarts, the same choice
as [turns](design-turns.md). The price is the harness's start-up per message
(a few seconds) and no token streaming: the page polls the harness's own
conversation file while a turn runs, so steps show as they happen.

A turn needs no signal: its reply is the agent's last message, and a turn
that exits 0 is done. A resumed claude run appends to the same conversation
file, so the newest session's transcript holds the whole conversation; the
page draws it from there. The first prompt's instructions come before a
marker and are not shown.

A `stop` signal stops the running turn. A crashed first turn leaves no
conversation, so the next message starts afresh with the instructions again.

## Where it works

A chat runs in a space. The config names each space's repos
(`chat({ repos })`); the person picks none (a scratch directory under the
routine's work directory), one or several (ais worktrees, side by side, on a
branch named after the chat), or works in place in their own checkout
(`worktree: false`, with the instruction not to commit or discard). The
worktrees outlive the chat; `ais prune` cleans them like any other.

## Harnesses and models

The config lists what may be picked: `harnesses: [{ profile, label?, models }]`.
The list travels in the workflow's input schema (`x-chat`), so the dashboard
needs no endpoint of its own. A model can change with any message (a resume
takes `--model`); the harness cannot, since a conversation belongs to one.
Listing models live from the harnesses (pi has `--list-models`, claude has
nothing comparable) is left for later.

## Acting on rudimentary

The agent gets `ctx.cliCommand()`, the CLI with the full token: `inspect` to
read, `run`, `signal` and `emit` to act. The prompt says to act only when the
person asked or agreed, and to say what it did. This is a rule, not a
boundary: the same holds for any agent with a shell, and Ask's read-only
token never was one either (see design-ask.md, "The read-only boundary").
A token that may only start routines and send signals, or confirmations in
the page, would be the next step if a chat ever needs less trust.

## Why it supersedes Ask

A chat started from "ask why" gets the same context and the same tools,
plus the repos and the right to act. Ask's typed sources become Markdown
links into the dashboard (`#/routines/ID?visit=N`, `#/workflows/NAME?state=S`).
The `ask` workflow stays loadable so that asks still open finish and old ones
stay readable at `/ask/<id>`; the dashboard starts chats where `chat` is
loaded.

## Not yet

- Live model lists from the harnesses.
- Attachments and images.
- Sending a message while a turn runs (it is typed meanwhile, sent after).
- pi transcripts render once ais finds pi's conversation files (as for any session).

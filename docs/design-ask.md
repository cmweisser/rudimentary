# Ask: an agent that answers questions about the installation

Status: built on branch `ask-agent`. The API is in
[api.md](api.md#ask-questions-about-the-installation). Superseded by
[chat](design-chat.md) where that is loaded: the dashboard's Ask entry points
start chats, and asks from before stay readable.

## What it is

"Research lanes need a decision" was on the dashboard and nobody could say
what had gone wrong. The data was all there (the visit, its exit, the
agent's transcript, the code that ran), spread over five views and a git
log. Ask is the general answer: from the dashboard you ask "why is this
routine stuck?", "what does state X do?", "which runs failed this week and
why?" or "where does field Y come from?", and an agent answers from the
real data, read-only, with links to what it read.

It is a workflow, `ask` in `rudimentary/modules/inspect`, so it runs like any
other routine: visible on the dashboard, on the ais runner, in a pool slot,
durable across restarts.

```
answer (agentStep) ─answered / failed─► idle ─asked─► answer
                                          └─closed (after 7d)─► done
```

- **answer** runs one batch agent turn in the routine's work directory
  (`<workDir>/ask`, no worktree). The prompt carries the question, what the
  person was looking at (routine, visit, workflow, state, field), the tools,
  the read-only rule and the answer's shape. The agent writes a new file per
  turn (`answer-1.json`, `answer-2.json`: a first trial reused one file, the
  shell's noclobber kept the old answer, and the follow-up was answered with
  it) and sends it with `--data-file`; the answer is Markdown plus sources, each
  an `EvidenceRef`, the same shape decision cards use for their evidence,
  checked by schema (a bad ref is refused, and the agent is told why).
- **idle** waits for a follow-up (the `ask` signal). A follow-up resumes the
  last session's conversation, so the agent keeps what it already read.
- Each question and answer is an `AskTurn` in `data.turns`; a turn without an
  answer (crash, timeout, no signal) is recorded too, with a link to the
  session, and the conversation stays open.

The dashboard asks from a routine's page ("ask why"), a workflow's page, a
state card, the data flow with a field picked, and the Ask page. The Ask
page lists earlier asks; a conversation shows each answer with its sources
as links (a visit opens the run's story at that visit, a workflow ref a state
card or a field's flow, a source file opens in place at the line), the agent
at work with its live transcript, and the follow-up box.

## The tools

`rudimentary inspect`, given to the agent as `ctx.inspectCommand()` (the CLI
by absolute path, the server's address, the read-only token's file). Every
subcommand is a GET, and prints compact Markdown, summaries first, each
ending with the command for the next level of detail:

| command | what it shows |
|---|---|
| `routine ID` | where it is and why (the exit it came through), what it waits on, what is asked of a person, its visits one line each, sessions, documents, children, data |
| `visits ID [--state S]` / `visit ID N` | visits one line each; one visit in full: how it came and left, data changed, history and errors, waits, sessions, documents, decisions, journal, and the commits it ran |
| `transcript SESSION`, `prompt SESSION` | what an agent was told and said: the last turns, tool calls and results clipped; `--full` for all |
| `doc ROUTINE NAME` | a stored document |
| `routines --workflow --status --since --text` | finding runs |
| `workflows`, `workflow NAME [--state S \| --field F]` | the contracts: reads, writes, requires, exits and what each ensures, agent roles, decision options; who writes and reads a field |
| `attention`, `events` | what needs a person; recent events |
| `about`, `builds`, `source` | what runs, each start's commits, and the code at a commit |

**The code a visit ran.** The server remembers each start's commits
(`GET /api/builds`, in the store, so it survives restarts). `inspect visit`
names the start before the visit and any restart during it. The agent then
reads the file at that commit through the server
(`inspect source PATH --repo flows --at SHA`, `--grep TEXT`), which runs
`git show` and `git grep` in the builds' own checkouts and nowhere else, or
with `git -C <checkout> show SHA:PATH` itself. Visits older than the first
remembered start get the last commit before them (`/api/source/before`), an
approximation the output labels as such.

## The read-only boundary

What is enforced:

1. **The API.** `rudimentary start` makes a read-only token on every start
   (`<data>/read-token`, mode 0600). A request carrying it gets GETs and a
   403 for anything else, whether or not `RUDIMENTARY_TOKEN` is set. The
   inspect command carries this token, so nothing the agent does through its
   tools can signal, answer, move, retry, cancel or start a routine.
2. **The code.** The source endpoints read the builds' checkouts by name,
   with a commit and a path checked for shape (no `..`, no options); they
   cannot reach other files or change anything.
3. **The working directory** is the routine's own work directory, not the
   flows checkout; no worktree is made.

What is not, and why: the agent is a coding harness with a shell, running
as the same user as the server. Nothing stops it from reading
`<data>/token` (when `RUDIMENTARY_TOKEN` is set) or calling the API without
a token (when it is not: then the server accepts writes from anyone on its
address), running `rudimentary signal`, or editing files elsewhere. The
prompt forbids all of that and the tools never need it, so a mistake would
have to be deliberate. A hard boundary needs the harness or the OS:

- an ais profile for the ask agent that allows only `Bash(<inspect>:*)`,
  `Bash(git show:*)`, `Bash(git log:*)`, `Bash(git grep:*)`, `Read` and
  `Write` in its directory, without `--dangerously-skip-permissions`; pass
  it as `ask({ profile: "claude-readonly" })`;
- or a sandbox (a container or `systemd-run --user -p ProtectHome=read-only
  -p ReadWritePaths=<workDir>`) with only the server's address reachable.

Neither is built: the first is ais configuration (the user's), the second a
runner. Both slot in without changing the workflow.

The answer itself cannot change anything: the workflow only stores it.

## Flow-change proposals

Built as the `change` workflow (`rudimentary/modules/change`; API in
[api.md](api.md#change-flow-changes-from-the-dashboard)). What follows is the
design it came from; where the build differs, it says so.

- **Not a fork of the ask's session.** A fork runs in its source's directory,
  and the change needs a worktree; the change agent starts fresh in its
  worktree and reads the conversation with `inspect routine <ask>`.
- **The platform runs the checks**, not only the agent: `npm run check` and
  `rudimentary replay-check` (the parked routines of a read-only copy of the
  live database, replayed with the changed config).
- **A round with no commits** gets its own card without approve (the contract
  explorer found approving nothing was possible).

The original sketch:

- **Read** is this: the agent already finds the state, its contract and its
  code at the commit that ran.
- **Write** is a second workflow, not a mode of this one, so ask stays
  read-only: `propose` takes an ask's conversation (its routine and last
  session) and starts a worktree session on the flows repo (`worktree: true`,
  `fork:` the ask's session so it keeps what it read), a turn that ends with
  a PR. The person starts it from an answer ("propose a fix"), so a write is
  always asked for.
- **Review** is the contract diff: load both commits' workflows (the explorer
  already loads a workflow outside the server), compare their manifests
  (states, exits, reads, writes, ensures), and run the contract explorer on
  the changed states of the proposed version. The dashboard shows the
  manifest diff and the explorer's report beside the PR's diff, as a
  decision card whose evidence links both.
- `EvidenceRef`'s source-file ref already names a file at a commit; a
  proposal's card adds the PR as a `url` ref.

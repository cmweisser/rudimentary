# Design: models, artifacts, forks and critique loops

Status: implemented on branch `rudimentary-harness-model` (rudimentary,
ais). 2026-12-07. Where the build differs from the first draft, this note
says what was built; the API is in [api.md](api.md).

## Problem

A workflow should be able to say "code this with GPT 6.1 Terra in pi, have
Sonnet in Claude Code check it, go back and forth at most three times", and
then decide what happens with the result: open the PR, ask you, or try again
with stronger models. After the work is done, another step should be able to
look back at everything those sessions said and produced, and learn from it.

What exists: each `agent.start` names an ais profile (the harness), and a
session can be resumed. What is missing:

1. **A model per session.** `AgentSpec` has no model, and nothing says what
   happens when the model is not available.
2. **Outputs that later steps can rely on.** Agents write files; nothing keeps
   them with the routine, versioned, unchangeable, with who wrote them.
3. **Sessions as material.** A later step can resume a session, but cannot
   list the routine's sessions, read their transcripts, or fork one.
4. **A bounded maker/checker loop** whose prompts the workflow controls, whose
   progress the dashboard shows, and whose outcomes the workflow must route.

Not goals: moving a conversation from one harness to another (each session
stays in the harness it started in; maker and checker may use different ones),
live chat with a running agent.

## 1. Model per session, with a policy for when it is missing

```ts
ctx.agent.start({ profile: "pi", model: "gpt-6.1-terra", … })                        // strict
ctx.agent.start({ profile: "claude", model: { id: "sonnet", fallback: ["default"] }, … })
ctx.agent.start({ profile: "claude", model: { id: "fable", fallback: ["opus", "default"] }, … })
```

- `model` is a string (strict) or `{ id, fallback }`. `fallback` is tried in
  order; `"default"` means the harness's own default model (no model flag).
  No fallback means **strict**: an unavailable model fails the start.
- **ais does the check**, because it knows the harness. A profile says how
  to pass a model and how to ask whether one is available:

  ```toml
  [profile.pi.model]
  flag  = ["--model", "{model}"]
  # exit 0: available. pi --list-models exits 0 even when nothing matches, so look for the id.
  check = ["sh", "-c", "pi --list-models \"${AIS_MODEL%%:*}\" 2>/dev/null | awk 'NR>1{print $2; print $1\"/\"$2}' | grep -qxF \"${AIS_MODEL%%:*}\""]

  [profile.claude.model]
  flag  = ["--model", "{model}"]
  check = ["claude", "-p", "--model", "{model}", "reply with: ok"]   # a real (tiny) request
  ```

  The check gets the model as `{model}` and in `$AIS_MODEL`. A model found
  available is remembered for `cache` (default 10m), so a loop's turns do
  not pay for a check each.

  `ais run --model X [--model-fallback a,b,default]` checks X, then each
  fallback, and starts the harness with the first available one. Nothing
  available, or a strict model that is not: ais exits non-zero before it
  starts anything, saying which models it tried. A profile without `check`
  passes the model through unchecked (the harness fails it at run time).
- The session record (ais) keeps `model_requested` and `model` (what ran;
  empty for the harness default). `ais state` reports both; rudimentary
  stores them on the session and the dashboard shows them, so a fallback is
  never silent.
- **Resume and fork keep the model** of the session they continue, unless
  `model` is given again (`--model` on `ais run --resume`).
- **Strict failure stops the workflow.** The runner throws a
  `ModelUnavailable` error; the engine does not retry it (no retry policy can
  make a model appear) and fails the routine at once: it shows up in "Needs
  you" with the models tried, and Retry once the model is back.

Both harnesses exit 1 at once for an unknown model, but so do many other
failures; that is why the check runs before the session, not after it.

## 2. Artifacts: immutable, versioned outputs

An **artifact** is a named, versioned text stored with the routine:
critiques, plans, summaries, loop records. The documents that `wait.review`
stores are artifacts too (`ctx.document` keeps working).

```ts
const ref = await ctx.artifacts.put("cheap/critique", body, { session, round: 2 });
const ref = await ctx.artifacts.putFile("cheap/critique", path, meta);   // the agent wrote it
const a   = await ctx.artifacts.get("cheap/critique");                    // latest; or ("…", 2)
const all = await ctx.artifacts.list({ prefix: "cheap/" });               // refs, no bodies
```

- Insert only. A version, once written, never changes; `put` writes the next
  version. The store has no update or delete for them.
- Each version records `sha256` of its body, `createdAt`, the state and visit
  that wrote it, and free-form `meta` (session, round, verdict, model…).
- Journaled like everything else: a replay returns the same ref and writes
  nothing.
- Agents never write the store. They write a file the workflow names; the
  workflow ingests it with `putFile`. One writer, and no new API surface.
- The routine page lists artifacts by name, each version with its producer
  and body.

## 3. Sessions as material: list, transcript, fork, tags

```ts
ctx.agent.start({ …, fork: sessionId, prompt })        // branch a conversation; the original stays as it is
ctx.agent.start({ …, tags: { loop: "cheap", role: "maker", round: "2" } })
const ss = await ctx.sessions.list({ tags: { loop: "cheap" } })   // id, profile, model, state, visit, resumes, forkOf, tags, status
const t  = await ctx.sessions.transcript(ss[0].id)                // text, journaled
```

- **Fork** starts a new conversation from an ended session's, in its
  directory, on its runner, with its harness. Forks are not writers of the
  original conversation, so any number may run side by side. ais learns to
  fork headless with a prompt (`ais run --fork ID --headless --prompt-file`)
  and to name the fork's conversation itself (`{new}` in `session.fork`), so a
  fork can be resumed in turn.
- **Tags** are strings attached at start; `sessions.list` filters on them.
- The session record also keeps the profile and the directory it ran in
  (`cwd`, from `ais state`): a checker runs in the maker's worktree.

**Prompt templates** move from flows into the SDK:
`renderPrompt(template, vars)` fills `{{name}}` and keeps
`{{#name}}…{{/name}}` when `name` is truthy (`{{^name}}` when not); an
unknown placeholder is an error, so a typo shows at once. Reading template
files stays with the workflow (no `promptFile`): where they live is its
business.

**Several turns at once.** `agentTurns(ctx, specs)` runs turns side by side
(the learn step's fan-out). `Promise.all` over `agentTurn` is not safe:
journal keys follow the order of calls and agents finish in any order, so a
replay could give a result to the wrong turn. `agentTurns` makes every
journaled call in a fixed order.

**Where agents write.** `ctx.workDir` is a directory per routine (under the
data directory) for the files agents write for it: critiques, verdicts.

## 4. `critiqueLoop`: one state, maker and checker

```ts
states: {
  cheap: critiqueLoop<Input, Data>({      // type arguments: TypeScript cannot infer them through a state factory
    name: "cheap",
    maxRounds: 3,
    maker: (ctx) => ({
      profile: "pi", model: "gpt-6.1-terra", cwd: ctx.input.repo, worktree: true,
      prompt: (t) => renderPrompt(tpl.code, { task: ctx.input.task }),
      revise: (t) => renderPrompt(tpl.revise, { critique: t.critique, round: t.round }),
    }),
    checker: (ctx) => ({
      profile: "claude", model: { id: "sonnet", fallback: ["default"] },
      prompt: (t) => renderPrompt(tpl.check, { task: ctx.input.task, summary: t.summary ?? "" }),
      next: (t) => renderPrompt(tpl.recheck, { summary: t.summary ?? "" }),
    }),
    on: { approve: "pr", reject: "strong", stalled: "ask" },
  }),
  …
}
```

`critiqueLoop` returns a state (`LoopStateDef`, which fits any workflow's
`states`; `next` is taken from `on`). A role is an object or a function of
`ctx`, sync or async, so it can read what an earlier loop left. Each round:

1. **Maker turn.** Round 1 starts the maker with `prompt` (or continues
   `from`, an earlier session to resume or fork). Later rounds resume the
   maker's conversation with `revise`, which gets the last critique.
2. **Checker turn.** Round 1 starts the checker in the maker's directory
   (no worktree of its own) with `prompt`; later rounds resume the checker's
   own conversation with `next` (default: `prompt`), so it can check its
   earlier asks. The maker's later rounds use its `next` too (default: the
   critique, to address). The checker never sees the maker's transcript; it sees the
   task, the code and its own critiques.
3. The checker writes its critique to a file the loop names and sends
   `{ verdict: "approve" | "revise" | "reject", summary }`. The loop appends
   the protocol (where to write, how to signal, which verdicts are allowed)
   to the checker's prompt (round N of M; in the final round, that it must
   decide), so the workflow's prompt only says what to judge. It also sets
   the bar for later rounds: round 1 must list every blocking problem; from
   round 2 on the checker judges against its earlier critiques and blocks
   only on points still open, problems the revision introduced, or serious
   errors. Minor issues it notices late go under "Caveats" in an approving
   critique, not into another round or a reject.
4. `revise` goes to the next round. In the final round `revise` is refused
   (the signal fails and tells the agent so): the checker must decide.

Outcomes, and the workflow must route every one (`on` is a
`Record<Outcome, State>`: a missing key does not compile, and is refused at
startup):

| outcome | when |
|---|---|
| `approve` | the checker approved |
| `reject` | the checker rejected, in any round |
| `stalled` | a turn ended twice without its signal (once nudged) |

**Incentives** are the prompts: the maker is told to satisfy the critique,
the checker what "good" means and that it is accountable for what it lets
through. Both are the workflow's text; the loop adds only the protocol.

**What it leaves behind.** Every critique is an artifact
(`<name>/critique`, a version per round), as is each maker summary
(`<name>/summary`). At the end the loop writes `<name>/record`: a JSON
artifact with every round's sessions, verdicts and artifact refs, the maker's
directory and the outcome. `loopRecord(ctx, "cheap")` reads it back, so the
next state (a stronger loop, a human, a learn step) decides what to use.

**What the dashboard shows.** `ctx.progress(value)` is a general way for a
state to say where it is, shown on the routine page and its node in the
state map, and cleared when the state is left. The loop reports
`{ loop: "cheap", round: 2, of: 3, phase: "coding" | "checking" | "nudging" }`.

## 5. What this enables

```
 cheap (pi/terra ⇄ claude/sonnet, ≤3) ──approve──► pr ──merged──► learn ──► done
     │ reject                                                 ▲
     ▼                                                        │
 strong (claude/opus ⇄ pi/sol, ≤2, seeded from cheap/record) ─┘ approve
     │ reject / stalled
     ▼
 ask (Needs you: the critiques, accept / retry / drop)
```

- **Escalation**: `strong`'s maker prompt is built from
  `loopRecord(ctx, "cheap")`: the last critique, the summaries, the
  directory. Its maker either resumes the cheap maker's session (`from:
  { resume }`, same harness, another model) or, in another harness, starts
  fresh in the same worktree, told what happened (what the example does).
- **Learn**: after the merge, fork the maker and checker sessions with a
  retrospective prompt (forks leave the originals as they were), read the PR
  review events, and fan the same prompt out to several models or prompt
  variants in parallel. Each answer is an artifact; a last turn merges them.

## Order of work

1. ais: `--model`, `--model-fallback`, model on the record, fork headless with a prompt.
2. rudimentary: `model` on `AgentSpec`, ais runner passes it, session keeps profile/model/cwd, `ModelUnavailable` fails without retry.
3. Artifacts.
4. Sessions: tags, list, transcript, fork; `renderPrompt`.
5. `ctx.progress` and the dashboard.
6. `critiqueLoop`, `loopRecord`.
7. Example workflow (escalation, learn with fan-out) and the API docs.

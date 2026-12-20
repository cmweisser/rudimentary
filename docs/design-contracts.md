# State contracts and the contract explorer

Status: prototype on branch `what-wrong-here`. The API is in
[api.md](api.md#state-contracts); this note is the why, what the prototype
showed, and what is still missing.

## The problem

Almost everything a state does lives in its `run` function, which the
platform only sees as a closure. So the dashboard can draw the graph but not
say what a state reads, writes, asks or decides. A routine's visit is a dump
of journal and data. And nothing checks that a state can leave only the ways
the graph shows, with the data the next state needs. The "Research lanes
need a decision" card, with nothing to decide on, was that gap showing.

## The idea

Workflows stay code. Building blocks make every state **declare its contract**,
and the platform enforces it while the state runs:

- `reads`, `writes`: the fields the code uses and changes;
- `requires`: what must hold to enter (the state's guard);
- `exits`: every way out, each with a label and what it `ensures`.

Blocks derive the rest: `agentStep` records the role and output schema,
`decision` its options and what each does, `fanOut` the child workflow and its
result schema. `state` is the escape hatch: any code, but the contract is
still declared, and `ctx.go` is replaced by `ctx.exit(name)`.

Because the contract is data, the platform can draw it, compare two
versions of it, and test the code against it.

## Testing: the contract explorer

The contract and the waits already hold everything a test needs:

| to test a state you need | where it comes from |
|---|---|
| a valid way in | the input and data schemas, and the state's `requires` |
| every answer the world can give | each pending wait's own spec: a signal's JSON schema, an approval's options, a form's schema, a child workflow's `result` |
| what counts as correct | the contract: declared reads, writes and exits, each exit's `ensures`, the target's `requires` |

The explorer (`rudimentary/testing/contracts`) starts a routine in the state,
in an in-memory runtime with a fake runner. At each step it looks at the open
waits, offers every sampled answer as a branch, and walks the branches depth
first. Child routines are replaced by stubs that return samples of their
`result`. Samples are one per branch the code is likely to switch on, not
random data: each enum value, both booleans, empty and filled arrays, optional
fields with and without a value, and the schema's `examples`. When one
routine has several waits open (a crashed agent's backoff timer and a late
signal), which one comes first is a branch too.

A state's whole test is one line per state:

```ts
for (const name of stateNames) it(name, async () => expect(formatReport([await exploreState(flow, name)])).not.toContain("✗"));
```

## What the prototype showed

`examples/contract-research.ts` is the purchase-research lane shape built
only from blocks: intake, scope (agent), lanes (child routines), the lane
decision, report (agent), and two more decisions. It has 7 states and a child
workflow.

- **Without faults:** 50 paths, about 4 s, every declared exit taken.
- **With faults** (crashes, timeouts, failed children): 230 paths, about 43 s, mostly from the platform's crash retries (up to 5 attempts).

It found two real bugs in the example as first written, before any mutant was
planted:

1. The lane decision could be entered with every lane approved, so its card had an empty reason. That is the incident's failure, caught by a test nobody wrote.
2. `retry` led from the lane decision to `lanes`, whose `requires` (criteria exist) the decision never promised. The two contracts did not connect.

Each planted bug in `test/contract-explore.test.ts` is found, with the path
that triggers it as a readable list of steps:

- an exit taken without what it `ensures`;
- an undeclared write;
- an undeclared read;
- a declared exit no path takes;
- a decision raised with nothing to decide;
- a free-text gate in plain code, reported as uncontracted.

A decision without a reason, or an option without a consequence, does not
compile.

## Limits, as of this prototype

- **Side effects in steps are real.** The explorer gives `ctx.readFile`/`ctx.writeFile` an in-memory file system, but a `ctx.step` that uses `node:fs` writes to the real disk. Today's flows do that, for example writing into the notes repo, so **do not point the explorer at them before their file access goes through `ctx`** or a sandbox directory.
- **Samples are structural.** Strings are `"x"` unless the schema lists `examples`. Code that parses or matches agent text is only exercised through examples.
- **`reads` is checked at the top level of `input`/`data` only.** Nested fields are not tracked, and `JSON.stringify(ctx.data)` counts as reading everything.
- **The exit name is read back from the transition's reason** (`"ready: …"`). The platform should record it as a field; the run story view needs that anyway.
- **Different routines' waits are not interleaved.** That is deliberate, and right for fan-out. A state that races two children against each other would need it.
- **`critiqueLoop` has no contract yet.** Its `on` table maps cleanly to exits, so an adapter is small, but the existing loops get no manifest until it exists.
- **Sessions to resume** are not created: a state that resumes a stored session cannot be explored yet.
- **Errors a state raises on purpose** (bad input it can only check at run time) are failures to the explorer; a test lists them by message.
- **Speed:** about 100 ms a path (a fresh runtime, then settling). Fine for CI. Faults mode belongs in a slower job.

## Rules for agents writing flows

To go into the flows repo's `AGENTS.md` once the blocks are released:

1. Write every new state with a block: `agentStep` for one agent turn, `critiqueLoop` for maker and checker, `decision` for anything a person decides, `fanOut` for child routines. Use `state` only when none fits, and say why in a comment.
2. Never call `ctx.wait.approval` or `ctx.go` in new code. A decision that is the whole state is a `decision` block; one in the middle of a state (raced against an event, or one of several) is `ctx.wait.decision`, listed in the contract's `decides`. Either way its `reason` says what went wrong, from data, its `evidence` links the child routine, document or session behind it, and each option says what happens next.
3. Declare the smallest `reads` and `writes`. Put an `ensures` on every exit for what the next state needs, and a `requires` on every state that needs it.
4. Do file I/O through `ctx.readFile`/`ctx.writeFile`, not `node:fs` in a step, so the explorer can run the state in a sandbox.
5. Add `.meta({ examples })` to output fields whose content the code switches on.
6. Run the explorer on every state you touch. A failing path is a bug in the code or in the contract: fix whichever is wrong. Never weaken an `ensures` just to make it pass without saying so in the PR.

## Next

1. Record the exit name on the transition; serve manifests on the workflow page (state cards).
2. Add a contract adapter for `critiqueLoop`. (`wait.decision` for approvals inside a bigger state is done: the same approval wait with a structured card, so parked routines replay onto it; `contract.decides` puts them in the manifest.)
3. Move file access in the flows behind `ctx`, then migrate one flow (purchase-research) and run the explorer on it in the flows CI.
4. ~~Add a manifest diff between two versions~~: done (#38). `diffWorkflows` compares two commits' manifests state by state and `previewRouting` replays recent visits against the new one ([api.md](api.md#comparing-two-versions-the-contract-diff)). Another commit's config is loaded in a child process from a `git archive` of the installation's checkout, with its `node_modules` linked in, and cached by commit: a temporary tree, not a `git worktree`, so the repository is never touched. It runs against the rudimentary the server runs, so a commit whose config needs another rudimentary does not load (the diff says why). Not yet: comparing two rudimentary commits, and running the explorer on the changed states.

# Design: contracts, explored paths, cases, stories

Why workflows are tested the way [testing.md](testing.md) describes. The API
is in [api.md](api.md#state-contracts) and
[api.md](api.md#testing-workflows).

## The problem

Almost everything a state does lives in its `run` function, which the
platform only sees as a closure. So the dashboard could draw the graph but
not say what a state reads, writes, asks or decides, and nothing checked that
a state leaves only the ways the graph shows, with the data the next state
needs. The incident that started this: a decision card "Research lanes need a
decision" came up with nothing to decide on, because the state that raised it
could be entered with every lane approved.

## Contracts

Workflows stay code, but building blocks make every state declare its
contract, and the platform enforces it while the state runs:

- `reads`, `writes`: the fields the code uses and changes;
- `requires`: what must hold to enter (the state's guard);
- `exits`: every way out, each with a label and what it `ensures`.

Blocks derive the rest: `agentStep` records the role and output schema,
`decision` its options and what each does, `fanOut` the child workflow and
its result schema, `loop` its rounds. `state` is the escape hatch: any code,
with the contract still declared. Because the contract is data, the platform
can draw it, compare two versions of it, replay recorded visits against a
new version, and test the code against it.

In production a breach is a warning by default (`--contracts warn`): logged,
notified and shown on the routine, while the state carries on, so a contract
can be tightened on a live installation without stopping its routines.

## The explorer

The contract and the waits hold everything a test needs:

| to test a state you need | where it comes from |
|---|---|
| a valid way in | the input and data schemas, and the state's `requires` |
| every answer the world can give | each pending wait's own spec: a signal's schema, a card's options, a form's schema, a child workflow's `result` |
| what counts as correct | the contract: declared reads, writes and exits, each exit's `ensures`, the target's `requires` |

So the explorer starts a routine *in* a state, in an in-memory runtime with a
fake runner, offers every sampled answer to every open wait as a branch, and
walks the branches depth first. Samples are one per branch code is likely to
switch on (each enum value, both booleans, empty and filled arrays, optional
fields with and without a value, the schema's `examples`), not random data.
Each path ends where the state leaves; the next state is a stand-in, so its
behaviour is not charged to this one.

## What we learned, and what cases add

The explorer was used on a real installation of eleven workflows. We
planted 17 one-line bugs (limits off by one, a merged PR handled as open, a
verdict posted after new commits, approve and request-changes swapped) and
ran the suites against each:

| | bugs caught |
|---|---|
| explorer suites (generated paths, hand-written fixtures) | 8 / 17 |
| end-to-end stories (fake GitHub, scripted agents) | 5 / 17 |
| both | 11 / 17 |
| the suites as built, every flow a decision table of cases | **16 / 17** |

The one left cannot run at all (a fallback whose left side the schema makes
required), so no test can see it. Two things stood out:

1. **The explorer checks structure, not behaviour.** It proves a state keeps
   its contract on every path it can drive, and that every exit is taken
   somewhere. A rerun limit changed from `>=` to `>` passed everything: the
   one fixture that reached the limit used `reruns: 99`.
2. **Most fixture code worked around the explorer, not the workflow**:
   samples the workflow's own schema refuses, agents that end without a
   result in a state that would retry, `gh` fakes written as closures over
   argument positions, repeated per suite.

Hence the **case**: a row of a decision table that names a starting point,
the world, the answers, and what must happen. The explorer still drives
every path from there; the expectation must hold on all of them. And the
platform took over what suites had worked around:

- the suite builds one test per state, framework-agnostic, and refuses an
  expectation that checks nothing or that no path reaches;
- exceptions are a vocabulary with reasons (`skip`, `fails`, `unreachable`,
  `partial`, `truncates`, `uncontracted`), and one that no longer applies
  fails, so the list cannot rot;
- a sample the schema refuses is pruned, a `RetryableError` in a state with a
  retry policy ends the path as `retried`, a session named in the entry data
  is faked so `resume` and `fork` can be explored;
- the world is declared (`commands()`, `githubWorld`), and each path records
  the commands it ran and the data it changed, for `runs`, `never` and
  `patched`;
- `entriesFrom: "predecessors"` enters a state with only what the exits into
  it ensure, to find preconditions nobody promises.

`rudimentary test` shows the explorer's view of an installation before any
suite exists, and `rudimentary mutate` measures the suites: every surviving
mutant is a behaviour no case states.

## What stays out

- Random data. Samples are one per branch.
- Inferring behaviour. Only a case knows that green checks on an old head
  are not green. The platform makes such a row one line, not zero.
- Intercepting `node:fs`, subprocesses or the network in state code: keep
  effects behind `ctx.exec`, `ctx.readFile`/`writeFile` and module helpers,
  or keep the state out of exploration (`skip`, with why).
- Interleaving different routines' waits. Right for fan-out; a state that
  races two children against each other would need it.
- `reads` is checked at the top level of `input` and `data` only.

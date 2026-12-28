// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { z } from "zod";
import type { AgentDecl, AgentStart, ArtifactRef, StateContext, StateDef, Uses, RetryPolicy } from "./define.ts";
import type { Json } from "./json.ts";
import { joinPrompts, renderParts, type PromptInput } from "./prompt.ts";
import { agentTurn, type CrashRetry, type ExecutionBudget, type TurnSpec } from "./turns.ts";
import { parseDuration, type Duration } from "./duration.ts";
import type { ModelChoice } from "../ports/runner.ts";

/** How a critique loop ends. A workflow says where each one goes. */
export type LoopOutcome = "approve" | "reject" | "stalled";
export const LOOP_OUTCOMES: readonly LoopOutcome[] = ["approve", "reject", "stalled"];

export type Verdict = "approve" | "revise" | "reject";

/** One round: the maker's turn and the checker's verdict on it. */
export interface LoopRound {
  round: number;
  /** `output`: what the maker sent, when the loop gives the maker an output schema. */
  maker: { session: string; summary: string | null; summaryRef: ArtifactRef | null; output?: Json };
  /** Absent when the round stalled before the checker decided. */
  checker?: { session: string; verdict: Verdict; summary: string; critique: ArtifactRef | null };
}

/** What a loop leaves behind (artifact `<name>/record`): enough for a later state to pick up from. */
export interface LoopRecord {
  name: string;
  outcome: LoopOutcome;
  maxRounds: number;
  rounds: LoopRound[];
  /** The last session of each side: resume or fork them to carry on. */
  maker: string | null;
  checker: string | null;
  /** Where the maker worked (its worktree): what the checker looked at. */
  makerCwd: string | null;
  /** Why it stalled, when it did. */
  stalled: string | null;
  /** The maker's last output (with an output schema), or null. Parse it with the same schema. */
  output: Json | null;
  /** Execution failure, distinct from an auditor verdict. */
  timedOut?: boolean;
  usedMs?: number;
}

/**
 * What the maker sends instead of `{ summary }`: anything the workflow needs
 * from it (a plan and the repos it touches, a PR title…). `format` tells the
 * agent what to write (Markdown, shown as is); `summary` is what the checker
 * is told about the round, from what the maker sent.
 */
export interface LoopOutput<T> {
  schema: z.ZodType<T>;
  format: string;
  summary: (value: T) => string;
}

/** What the prompt functions get: where the loop is and what has happened so far. */
export interface LoopTurn<S extends string, I, D> {
  ctx: StateContext<S, I, D>;
  name: string;
  round: number;
  maxRounds: number;
  /** The last round: the checker must approve or reject. */
  final: boolean;
  /** The checker's last critique (for the maker's revision, and the checker's own recheck); null in round 1. */
  critique: string | null;
  /** The maker's summary of the round's work (for the checker); null before the maker's first turn. */
  summary: string | null;
  /** The maker's directory, once it has run. */
  makerCwd: string | null;
  rounds: readonly LoopRound[];
}

/** One side of the loop: which harness and model, and what it is told. */
export interface LoopRole<S extends string, I, D> {
  profile: string;
  model?: ModelChoice;
  /** Default "batch". Interactive turns open in tmux; the loop moves on when the agent signals and the pane closes. */
  mode?: "batch" | "interactive";
  /** Where the maker works (the checker works where the maker did). */
  cwd?: string;
  worktree?: boolean;
  repos?: string[];
  /** Extra mounts for a fresh sandbox. The checker declares its own. */
  read?: string[];
  write?: string[];
  group?: string;
  runner?: string;
  /** Round 1 continues an earlier session instead of starting a new one, e.g. the maker of a cheaper loop. */
  from?: { resume: string } | { fork: string };
  /** Round 1's prompt: text, or a `Prompt` with parts (`renderParts`) for the dashboard. */
  prompt: (t: LoopTurn<S, I, D>) => PromptInput;
  /**
   * Later rounds' prompt, in the same conversation. Maker default: the
   * checker's critique, to address. Checker default: `prompt` again.
   */
  next?: (t: LoopTurn<S, I, D>) => PromptInput;
  /** After its signal, how long a batch turn may take to exit. Default 10m. */
  settle?: Duration;
  /** Maker only: what it sends at the end of each turn, instead of `{ summary }`. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  output?: LoopOutput<any>;
}

export interface LoopExecution {
  budget: Duration;
  attemptTimeout: Duration;
  queueWarningAfter?: Duration;
  cleanupTimeout?: Duration;
}

export interface CritiqueLoopDef<S extends string, I, D> {
  /** Names the loop's artifacts (`<name>/critique`, `<name>/summary`, `<name>/record`), sessions' tags and signals. */
  name: string;
  maxRounds: number;
  /** Active session budget, shared by every role, revision, retry and nudge. */
  execution?: LoopExecution;
  /** The role, or a function of the routine that gives it (it may read artifacts, e.g. an earlier loop's record). */
  maker: LoopRole<S, I, D> | ((ctx: StateContext<S, I, D>) => LoopRole<S, I, D> | Promise<LoopRole<S, I, D>>);
  checker: LoopRole<S, I, D> | ((ctx: StateContext<S, I, D>) => LoopRole<S, I, D> | Promise<LoopRole<S, I, D>>);
  /** Where each outcome goes. Every outcome must be routed. */
  on: Record<LoopOutcome, S>;
  title?: string;
  description?: string;
  guard?: StateDef<S, I, D>["guard"];
  retry?: RetryPolicy;
  uses?: Uses<I, D>;
  /**
   * Runs when the loop has decided, before the routine moves on: carry the
   * record (the maker's output, its sessions) into the routine's data.
   */
  onFinish?: (ctx: StateContext<S, I, D>, record: LoopRecord, ref: ArtifactRef) => Promise<void> | void;
  /**
   * Put in front of each session's description, e.g. the ticket's title.
   * ais names a session's worktree and branch after its description, so this
   * keeps two routines' loops from naming theirs alike.
   */
  label?: (ctx: StateContext<S, I, D>) => string;
  /**
   * What to call the two sides in session descriptions (and so in the
   * dashboard and `ais ls`): `{ maker: "planner", checker: "reviewer" }`
   * gives "plan: planner r2". Tags, signals and the record keep "maker" and
   * "checker", so code can rely on them.
   */
  roles?: { maker?: string; checker?: string };
  /**
   * What each side is doing, for the routine's progress badge ("cheap ·
   * round 1/2 · coding"). Default `{ maker: "coding", checker: "checking" }`;
   * a loop that resolves conflicts or triages logs says so.
   */
  phases?: { maker?: string; checker?: string };
  /** A turn whose session crashes (exits non-zero without its signal) is run again, with backoff. Default: agentTurn's. */
  crashRetry?: CrashRetry | false;
  /**
   * The maker and checker as the dashboard shows them (roles "maker" and
   * "checker"): their default profile and model, prompt templates, what
   * they do. A side given as a fixed role needs none (its profile and model
   * are known); one given as a function of the routine should declare them.
   */
  agents?: readonly AgentDecl[];
}

/**
 * What `critiqueLoop` returns: a state for any workflow with input `I` and
 * data `D`, whatever its state names; `defineWorkflow` checks at startup
 * that the states `on` names exist.
 */
export interface LoopStateDef<I, D> {
  title?: string;
  description?: string;
  readonly next: readonly never[];
  // The state names are the workflow's, which the loop cannot know: any state context will do.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (ctx: StateContext<any, I, D>) => Promise<never>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  guard?: (ctx: StateContext<any, I, D>) => Promise<true | string> | true | string;
  retry?: RetryPolicy;
  uses?: Uses<I, D>;
  sessionUses?: Uses<I, D>;
  agents?: readonly AgentDecl[];
}

const makerSignal = z.object({ summary: z.string() });
const checkerSignal = z.object({ verdict: z.enum(["approve", "revise", "reject"]), summary: z.string() });
const finalSignal = z.object({
  verdict: z.enum(["approve", "reject"], { error: "this is the final round: the verdict must be approve or reject" }),
  summary: z.string(),
});

const MAKER_PROTOCOL = `

---
When you are done with this turn:

1. {{write}}
2. Run \`{{signal}} --data-file {{file}}\`. If it fails, the message says why: fix the file and run it again.

Then stop.`;

const CHECKER_PROTOCOL = `

---
This is round {{round}} of {{maxRounds}}.{{^final}} List every problem that blocks approval now, not only the first ones you find: in the final round you may only reject for what you raised before, for problems a revision introduced, or for serious errors.{{/final}}{{#final}} It is the final round: you must decide now; asking for another revision is not possible.{{/final}}{{#later}}

Judge the work against your earlier critiques. Reject only if a point you raised is still not resolved, the revision introduced a new problem, or you find a serious error that makes the work wrong or unusable. A minor issue you notice only now, in work you saw before, is not a reason to {{block}}: approve, and list it under "Caveats" in your critique so later steps can apply it.{{/later}}

When you have checked the work:

1. Write your critique to \`{{critique}}\` (Markdown). If you ask for changes, say exactly what must change and why: it is all the author will see. If you approve, say why it meets the bar, and list any caveats.
2. Write \`{"verdict": "<verdict>", "summary": "<one paragraph>"}\` to \`{{file}}\`. The verdict is one of: {{verdicts}}.
3. Run \`{{signal}} --data-file {{file}}\`. If it fails, the message says why: fix the file and run it again.

Then stop. Do not change the code yourself.`;

const NUDGE = `You ended your turn without running the signal command, and the workflow is waiting for it. Do not start new work: finish the steps below for what you have done.`;

const DEFAULT_REVISE = `The reviewer checked your work (round {{previous}}) and asks for changes:

{{critique}}

Address every point, or say in your summary why you did not.`;

/**
 * Give the workflow's input and data types, so the prompt functions see them
 * typed: `critiqueLoop<Input, Data>({ … })`.
 *
 * A state that alternates a maker (who does the work) and a checker (who
 * judges it), each in its own conversation, harness and model, for at most
 * `maxRounds` rounds. The checker's critique is the maker's next prompt. The
 * state ends with an outcome, and the workflow routes each one (`on`).
 */
export function critiqueLoop<I = unknown, D = unknown>(def: CritiqueLoopDef<string, I, D>): LoopStateDef<I, D> {
  if (def.execution) {
    positiveDuration(def.execution.budget);
    positiveDuration(def.execution.attemptTimeout);
    if (def.execution.queueWarningAfter !== undefined) positiveDuration(def.execution.queueWarningAfter);
    if (def.execution.cleanupTimeout !== undefined) positiveDuration(def.execution.cleanupTimeout);
  }
  if (!Number.isInteger(def.maxRounds) || def.maxRounds < 1) throw new Error(`critiqueLoop ${def.name}: maxRounds must be a whole number of at least 1`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(def.name)) throw new Error(`critiqueLoop ${def.name}: name must be lowercase letters, digits and dashes`);
  for (const o of LOOP_OUTCOMES) {
    if (!(o in def.on)) throw new Error(`critiqueLoop ${def.name}: on.${o} is missing; route every outcome`);
  }
  const next = [...new Set(LOOP_OUTCOMES.map((o) => def.on[o]))];
  const state: StateDef<string, I, D> = {
    next,
    run: async (ctx) => {
      const { record: r, ref } = await runLoop(ctx, def);
      if (def.onFinish) await def.onFinish(ctx, r, ref);
      return ctx.go(def.on[r.outcome], `${def.name}: ${r.outcome}`);
    },
  };
  if (def.title !== undefined) state.title = def.title;
  state.description = def.description ?? `critique loop ${def.name}: at most ${String(def.maxRounds)} rounds`;
  const agents = loopAgents(def);
  if (agents.length) state.agents = agents;
  if (def.guard) state.guard = def.guard;
  if (def.retry) state.retry = def.retry;
  // Agent capacity belongs to sessions, not the loop's retry backoff or bookkeeping.
  if (def.uses) {
    state.uses = def.uses;
    state.sessionUses = (view) => (typeof def.uses === "function" ? def.uses(view) : def.uses ?? []).filter((p) => p === "agents");
  }
  return state as unknown as LoopStateDef<I, D>;
}

/**
 * A loop's agents: each side's fixed role (profile, model) merged with what
 * `agents` declares for it, named after `roles`.
 */
function loopAgents<S extends string, I, D>(def: CritiqueLoopDef<S, I, D>): AgentDecl[] {
  for (const a of def.agents ?? []) {
    if (a.role !== "maker" && a.role !== "checker") throw new Error(`critiqueLoop ${def.name}: agents are "maker" and "checker", not ${a.role}`);
  }
  const out: AgentDecl[] = [];
  for (const side of ["maker", "checker"] as const) {
    const r = def[side];
    const fixed = typeof r === "function" ? null : { profile: r.profile, ...(r.model === undefined ? {} : { model: r.model }) };
    const declared = def.agents?.find((a) => a.role === side);
    const label = def.roles?.[side];
    if (declared) out.push({ ...(label === undefined ? {} : { label }), ...fixed, ...declared });
    else if (fixed) out.push({ role: side, ...(label === undefined ? {} : { label }), ...fixed });
  }
  return out;
}

/** The record a loop left on this routine (its latest run), or null. */
export async function loopRecord(ctx: Pick<StateContext<string, unknown, unknown>, "artifacts">, name: string): Promise<LoopRecord | null> {
  const a = await ctx.artifacts.get(`${name}/record`);
  return a ? (JSON.parse(a.body) as LoopRecord) : null;
}

async function runLoop<S extends string, I, D>(ctx: StateContext<S, I, D>, def: CritiqueLoopDef<S, I, D>): Promise<{ record: LoopRecord; ref: ArtifactRef }> {
  const budget: ExecutionBudget | undefined = def.execution ? { limitMs: positiveDuration(def.execution.budget), usedMs: 0 } : undefined;
  const execution = {
    ...(budget ? { budget } : {}),
    ...(def.execution ? { timeout: positiveDuration(def.execution.attemptTimeout), cleanupTimeout: def.execution.cleanupTimeout ?? "30s" } : {}),
  };
  const uses = (typeof def.uses === "function" ? def.uses(ctx) : def.uses ?? []).filter((p) => p === "agents");
  const sessionPools = { ...(uses.length ? { uses: [...uses] } : {}), ...(def.execution?.queueWarningAfter === undefined ? {} : { queueWarningAfter: def.execution.queueWarningAfter }) };
  let timedOut = false;
  const maker = typeof def.maker === "function" ? await def.maker(ctx) : def.maker;
  const checker = typeof def.checker === "function" ? await def.checker(ctx) : def.checker;
  const name = def.name;
  const v = ctx.routine.visit;
  const label = def.label ? `${def.label(ctx)} · ` : "";
  const makerName = def.roles?.maker ? `${name}: ${def.roles.maker}` : `${name} maker`;
  const checkerName = def.roles?.checker ? `${name}: ${def.roles.checker}` : `${name} checker`;
  const file = (what: string) => `${ctx.workDir}/${name}-v${String(v)}-${what}`;
  const rounds: LoopRound[] = [];
  // Agents write their files here; make sure it exists.
  await ctx.step(`${name} work dir`, () => ctx.writeFile(file("started"), ""));
  const record = (outcome: LoopOutcome, stalled: string | null, makerCwd: string | null): LoopRecord => ({
    name,
    outcome,
    maxRounds: def.maxRounds,
    rounds,
    maker: rounds.at(-1)?.maker.session ?? null,
    checker: rounds.findLast((r) => r.checker)?.checker?.session ?? null,
    makerCwd,
    stalled,
    output: rounds.findLast((r) => r.maker.output !== undefined)?.maker.output ?? null,
    ...(budget ? { usedMs: budget.usedMs, timedOut } : {}),
  });
  const finish = async (r: LoopRecord) => {
    const ref = await ctx.artifacts.put(`${name}/record`, JSON.stringify(r, null, 2), { outcome: r.outcome, rounds: r.rounds.length });
    await ctx.log(`${name}: ${r.outcome} after ${String(r.rounds.length)} round(s)${r.stalled ? ` (${r.stalled})` : ""}`);
    return { record: r, ref };
  };

  let makerSession: string | null = null;
  let checkerSession: string | null = null;
  let makerCwd: string | null = null;
  let critique: string | null = null;
  let summary: string | null = null;

  for (let round = 1; round <= def.maxRounds; round++) {
    const final = round === def.maxRounds;
    const turn = (): LoopTurn<S, I, D> => ({ ctx, name, round, maxRounds: def.maxRounds, final, critique, summary, makerCwd, rounds });

    // The maker works.
    await ctx.progress({ label: name, round, of: def.maxRounds, phase: def.phases?.maker ?? "coding" });
    const mFile = file(`r${String(round)}-maker.json`);
    const mSignal = `${name}-maker-${String(round)}`;
    const write = maker.output
      ? `Write this JSON to \`${mFile}\`:\n\n${maker.output.format.trim()}\n`
      : `Write \`{"summary": "<what you did, and anything the reviewer should know>"}\` to \`${mFile}\`.`;
    const mProtocol = renderParts("rudimentary: maker protocol", MAKER_PROTOCOL, { file: mFile, signal: ctx.signalCommand(mSignal), write });
    const mText =
      round === 1
        ? maker.prompt(turn())
        : maker.next
          ? maker.next(turn())
          : renderParts("rudimentary: revise", DEFAULT_REVISE, { previous: round - 1, critique: { value: critique ?? "", source: critiqueSource(rounds) } });
    const mStart: AgentStart = {
      ...role(maker),
      ...sessionPools,
      description: `${label}${makerName} r${String(round)}`,
      prompt: joinPrompts(mText, mProtocol),
      tags: { loop: name, role: "maker", round: String(round) },
      slot: "maker",
      ...(round === 1 ? fromOf(maker) : { resume: required(makerSession) }),
      ...(round === 1 && !maker.from ? place(maker) : {}),
    };
    const mSchema: z.ZodType = maker.output ? maker.output.schema : makerSignal;
    const m = await turnWithNudge(ctx, mStart, mSignal, mSchema, mProtocol, maker.settle, def.crashRetry, execution);
    timedOut = m.timedOut === true;
    makerSession = m.session;
    makerCwd = (await ctx.sessions.get(m.session))?.cwd ?? makerCwd;
    if (m.value === null) {
      rounds.push({ round, maker: { session: m.session, summary: null, summaryRef: null } });
      return finish(record("stalled", `the maker ${timedOut ? "timed out" : "did not signal"} in round ${String(round)}`, makerCwd));
    }
    const output = maker.output ? (m.value as Json) : undefined;
    summary = maker.output ? maker.output.summary(m.value) : (m.value as { summary: string }).summary;
    const summaryRef = await ctx.artifacts.put(`${name}/summary`, summary, { round, session: m.session });
    const thisRound: LoopRound = { round, maker: { session: m.session, summary, summaryRef, ...(output === undefined ? {} : { output }) } };
    rounds.push(thisRound);

    // The checker judges, where the maker worked.
    await ctx.progress({ label: name, round, of: def.maxRounds, phase: def.phases?.checker ?? "checking" });
    if (makerCwd === null) throw new Error(`${name}: the runner did not say where the maker worked, so there is nothing to check`);
    const cFile = file(`r${String(round)}-verdict.json`);
    const cCritique = file(`r${String(round)}-critique.md`);
    const cSignal = `${name}-checker-${String(round)}`;
    const cProtocol = renderParts("rudimentary: checker protocol", CHECKER_PROTOCOL, {
      round,
      maxRounds: def.maxRounds,
      final,
      later: round > 1,
      block: final ? "reject" : "ask for another round",
      critique: cCritique,
      file: cFile,
      signal: ctx.signalCommand(cSignal),
      verdicts: final ? '"approve" or "reject"' : '"approve", "revise" (another round) or "reject" (it cannot be fixed)',
    });
    const cText = checkerSession === null ? checker.prompt(turn()) : (checker.next ?? checker.prompt)(turn());
    const cStart: AgentStart = {
      ...role(checker),
      ...sessionPools,
      description: `${label}${checkerName} r${String(round)}`,
      prompt: joinPrompts(cText, cProtocol),
      tags: { loop: name, role: "checker", round: String(round) },
      slot: "checker",
      ...(checkerSession === null ? { ...fromOf(checker), ...(checker.from ? {} : { ...mounts(checker), cwd: makerCwd, worktree: false }) } : { resume: checkerSession }),
    };
    const schema: z.ZodType<{ verdict: Verdict; summary: string }> = final ? finalSignal : checkerSignal;
    const c = await turnWithNudge(ctx, cStart, cSignal, schema, cProtocol, checker.settle, def.crashRetry, execution);
    timedOut = c.timedOut === true;
    checkerSession = c.session;
    if (c.value === null) return finish(record("stalled", `the checker ${timedOut ? "timed out" : "did not signal"} in round ${String(round)}`, makerCwd));
    const meta: Record<string, Json> = { round, session: c.session, verdict: c.value.verdict };
    const critiqueRef = (await ctx.step(`${name} critique written r${String(round)}`, () => ctx.readFile(cCritique).then(() => true, () => false)))
      ? await ctx.artifacts.putFile(`${name}/critique`, cCritique, meta)
      : await ctx.artifacts.put(`${name}/critique`, c.value.summary, { ...meta, missingFile: true });
    critique = (await ctx.artifacts.get(`${name}/critique`, critiqueRef.version))?.body ?? c.value.summary;
    thisRound.checker = { session: c.session, verdict: c.value.verdict, summary: c.value.summary, critique: critiqueRef };
    if (c.value.verdict === "approve" || c.value.verdict === "reject") return finish(record(c.value.verdict, null, makerCwd));
  }
  // The final round refuses "revise", so the loop always decides inside it.
  throw new Error(`${name}: ran out of rounds without a verdict`);
}

/** One turn; if it ends without its signal, one more turn in the same conversation asking for it. */
async function turnWithNudge<S extends string, I, D, T>(
  ctx: StateContext<S, I, D>,
  start: AgentStart,
  signal: string,
  schema: z.ZodType<T>,
  protocol: PromptInput,
  settle: Duration | undefined,
  crashRetry: CrashRetry | false | undefined,
  execution: Pick<TurnSpec<T>, "budget" | "timeout" | "cleanupTimeout">,
): Promise<{ session: string; value: T | null; timedOut?: boolean }> {
  const s = { ...(settle === undefined ? {} : { settle }), ...(crashRetry === undefined ? {} : { crashRetry }) };
  const first = await agentTurn(ctx, { ...start, signal, schema, ...s, ...execution });
  if (first.value !== null || "timedOut" in first) return first;
  // The same conversation again: where it runs and what it branched from come with it.
  const again = await agentTurn(ctx, {
    ...role(start),
    ...(start.uses ? { uses: start.uses } : {}),
    ...(start.queueWarningAfter === undefined ? {} : { queueWarningAfter: start.queueWarningAfter }),
    ...execution,
    description: `${start.description} (nudge)`,
    prompt: joinPrompts(renderParts("rudimentary: nudge", NUDGE, {}), protocol),
    resume: first.session,
    ...(start.tags === undefined ? {} : { tags: start.tags }),
    // Still the same agent: the nudge keeps its slot (overrides, run.agent and the dashboard find it by that).
    ...(start.slot === undefined ? {} : { slot: start.slot }),
    signal,
    schema,
    ...s,
  });
  return { session: again.session, value: again.value, ...("timedOut" in again ? { timedOut: true } : {}) };
}

function positiveDuration(value: Duration): number {
  const ms = parseDuration(value);
  if (!Number.isFinite(ms) || ms <= 0) throw new Error("execution durations must be finite and positive");
  return ms;
}

function role(r: { profile: string; mode?: "batch" | "interactive"; model?: ModelChoice; group?: string; runner?: string }): Pick<AgentStart, "profile" | "mode" | "model" | "group" | "runner"> {
  return {
    profile: r.profile,
    mode: r.mode ?? "batch",
    ...(r.model === undefined ? {} : { model: r.model }),
    ...(r.group === undefined ? {} : { group: r.group }),
    ...(r.runner === undefined ? {} : { runner: r.runner }),
  };
}

function mounts(r: Pick<AgentStart, "read" | "write">): Pick<AgentStart, "read" | "write"> {
  return {
    ...(r.read === undefined ? {} : { read: r.read }),
    ...(r.write === undefined ? {} : { write: r.write }),
  };
}

function place<S extends string, I, D>(r: LoopRole<S, I, D>): Pick<AgentStart, "cwd" | "worktree" | "repos" | "read" | "write"> {
  return {
    ...mounts(r),
    ...(r.cwd === undefined ? {} : { cwd: r.cwd }),
    ...(r.worktree === undefined ? {} : { worktree: r.worktree }),
    ...(r.repos === undefined ? {} : { repos: r.repos }),
  };
}

function fromOf<S extends string, I, D>(r: LoopRole<S, I, D>): Pick<AgentStart, "resume" | "fork"> {
  if (!r.from) return {};
  return "resume" in r.from ? { resume: r.from.resume } : { fork: r.from.fork };
}

/** The artifact the last critique is, for a prompt part's source. */
export function critiqueSource(rounds: readonly LoopRound[]): string {
  const c = rounds.findLast((r) => r.checker)?.checker?.critique;
  return c ? `artifact ${c.name} v${String(c.version)}` : "the checker's last critique";
}

function required(id: string | null): string {
  if (id === null) throw new Error("unreachable: no session to resume");
  return id;
}

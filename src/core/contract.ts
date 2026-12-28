// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { z } from "zod";
import type { AgentDecl, AgentStart, RetryPolicy, RoutineResult, StateContext, StateDef, StateManifest, StateView, Transition, Uses, WorkflowRef } from "./define.ts";

export type { StateView } from "./define.ts";
import { toJson, type Json } from "./json.ts";
import { decidesManifest, decisionProblem, offered, type DecidesDef, type DecisionOption, type DecisionRequest, type Evidence } from "./decision.ts";
import { joinPrompts } from "./prompt.ts";
import { critiqueLoop, LOOP_OUTCOMES, type CritiqueLoopDef, type LoopOutcome, type LoopRecord } from "./loop.ts";
import { agentTurn, type CrashRetry } from "./turns.ts";
import type { Duration } from "./duration.ts";

/**
 * State contracts and the building blocks that declare them.
 *
 * A state's code stays code, but its contract is data: what it reads, what it
 * writes, what must hold when it is entered, and every way it can leave, each
 * with what holds then. The blocks below derive most of it from what they are
 * given; `state` is the escape hatch for anything else, and still declares
 * its contract.
 *
 * The contract is enforced while the state runs (an undeclared read, write or
 * exit throws `ContractViolation`, and `requires` is the target's guard), so
 * the contract explorer (`rudimentary/testing`) can find violations by
 * driving every path through a state with fake agents and answers, without
 * any hand-written test.
 */

/**
 * How the engine's ctx takes a violation in "warn" mode: it records it and
 * returns true, and the state carries on. Absent, or returning false, the
 * violation throws. Not on the public ctx: only blocks call it.
 */
export const CONTRACT_WARN: unique symbol = Symbol.for("rudimentary.contractWarn");
type Sink = { [CONTRACT_WARN]?: (message: string) => boolean };

/** Throw `ContractViolation`, unless `ctx` is in warn mode and has recorded it. */
function violate(ctx: unknown, message: string): void {
  const sink = (ctx as Sink)[CONTRACT_WARN];
  if (typeof sink === "function" && sink.call(ctx, `contract: ${message}`)) return;
  throw new ContractViolation(message);
}

const NO_REASON = "_The workflow gave no reason for this decision (a contract violation, recorded on the routine). Look at the routine's history before choosing._";

export class ContractViolation extends Error {
  override name = "ContractViolation";
  constructor(message: string) {
    super(`contract: ${message}`);
  }
}

/** A field a state reads: `input.<key>` or `data.<key>`. */
export type ReadKey<I, D> = `input.${keyof I & string}` | `data.${keyof D & string}`;

export interface ExitDef<S extends string> {
  to: S;
  /** What taking this exit means, in words: the label on the edge. */
  label: string;
  /** What the data holds whenever the state leaves through this exit. Checked on every exit. */
  ensures?: z.ZodType;
}

export interface Contract<S extends string, I, D, E extends string> {
  /** Fields the state's code reads. Fields it writes may be read too. */
  reads?: readonly ReadKey<I, D>[];
  /** Data fields the state may change. */
  writes?: readonly (keyof D & string)[];
  /** What the data must hold for the state to be entered: the state's guard. */
  requires?: z.ZodType;
  /** Every way out. */
  exits: Record<E, ExitDef<S>>;
  /**
   * The decisions the state's code can put up with `ctx.wait.decision`, for
   * the manifest. When given, a decision whose option names are not all
   * those of one declared decision is a breach.
   */
  decides?: readonly DecidesDef[];
}

/** The context a contracted state's code gets: `exit` instead of `go`, and reads, writes and exits checked. */
export type ContractContext<S extends string, I, D, E extends string> = StateView<S, I, D> & {
  /** Leave through a declared exit. Its `ensures` is checked against the data first. */
  exit(name: E, reason?: string): Transition<S>;
};

type AgentAsk = Omit<AgentStart, "description" | "prompt"> & { description?: string; prompt: NonNullable<AgentStart["prompt"]> };

export type ExitChoice<D, E extends string> = { exit: E; patch?: Partial<D>; reason?: string };

/** What an `agentStep`'s `then` learns about the turn besides its result: the session (to resume later) and how it ended. */
export type AgentStepTurn = { session: string; exitCode: number | null; timedOut: boolean };

interface Common<I, D> {
  title?: string;
  description?: string;
  retry?: RetryPolicy;
  uses?: Uses<I, D>;
  /** See `StateDef.retired`. */
  retired?: readonly string[];
  /** See `StateDef.agents`. */
  agents?: readonly AgentDecl[];
  /** See `StateDef.children`. */
  children?: readonly string[];
}

function schemaJson(s: z.ZodType | undefined): Json {
  if (!s) return null;
  try {
    return toJson(z.toJSONSchema(s, { io: "input", unrepresentable: "any" }));
  } catch {
    return {};
  }
}

function manifestOf<S extends string, I, D, E extends string>(kind: StateManifest["kind"], c: Contract<S, I, D, E>): StateManifest {
  return {
    kind,
    reads: [...(c.reads ?? [])],
    writes: [...(c.writes ?? [])],
    requires: schemaJson(c.requires),
    exits: Object.entries<ExitDef<S>>(c.exits).map(([name, x]) => ({ name, to: x.to, label: x.label, ensures: schemaJson(x.ensures) })),
    ...(c.decides?.length ? { decides: c.decides.map(decidesManifest) } : {}),
  };
}

function guarded<T>(ctx: unknown, obj: T, allowed: ReadonlySet<string>, what: string, state: string): T {
  if (obj === null || typeof obj !== "object") return obj;
  return new Proxy(obj, {
    get(t, p, r) {
      if (typeof p === "string" && Object.hasOwn(t, p) && !allowed.has(p)) {
        violate(ctx, `state ${state} reads ${what}.${p}, which its contract does not declare`);
      }
      return Reflect.get(t, p, r) as unknown;
    },
  });
}

/**
 * Wrap `ctx` so the code sees only what the contract declares. Returns the
 * wrapped context and `check`, which the block calls on the transition the
 * code returned, to make sure it came from `exit`.
 */
function enforce<S extends string, I, D, E extends string>(ctx: StateContext<S, I, D>, c: Contract<S, I, D, E>, state: string, goAs?: (reason: string | undefined) => E | undefined) {
  const reads = c.reads ?? [];
  const writes = new Set<string>(c.writes ?? []);
  const inputKeys = new Set(reads.filter((k) => k.startsWith("input.")).map((k) => k.slice(6)));
  const dataKeys = new Set([...reads.filter((k) => k.startsWith("data.")).map((k) => k.slice(5)), ...writes]);
  const issued = new WeakSet<object>();
  const exit = (name: E, reason?: string): Transition<S> => {
    const x = (c.exits as Record<string, ExitDef<S> | undefined>)[name];
    if (!x) throw new ContractViolation(`state ${state} leaves through exit ${name}, which its contract does not declare`);
    if (x.ensures) {
      const r = x.ensures.safeParse(ctx.data);
      if (!r.success) violate(ctx, `state ${state} leaves through ${name}, which promises:\n${z.prettifyError(r.error)}`);
    }
    const t: Transition<S> = { ...ctx.go(x.to, reason ? `${name}: ${reason}` : name), exit: name };
    issued.add(t);
    return t;
  };
  const patch = (update: Partial<D>) => {
    const bad = Object.keys(update as object).filter((k) => !writes.has(k));
    if (bad.length) violate(ctx, `state ${state} writes ${bad.map((k) => `data.${k}`).join(", ")}, which its contract does not declare`);
    return ctx.patch(update);
  };
  // A decision card with nothing to decide on, or one the contract does not declare, is a breach.
  const decision = <O extends string>(asked: DecisionRequest<O>) => {
    let req = asked;
    // In warn mode an empty reason is recorded and the card goes up with a placeholder; anything else wrong with it still throws.
    if (!req.reason.trim()) {
      violate(ctx, `state ${state} puts up decision "${req.title}" with an empty reason`);
      req = { ...req, reason: NO_REASON };
    }
    const problem = decisionProblem(req);
    if (problem) throw new ContractViolation(`state ${state}: ${problem}`);
    const names = offered(req.options).map(([n]) => n);
    if (c.decides?.length && !c.decides.some((d) => names.every((n) => Object.hasOwn(d.options, n)))) {
      violate(ctx, `state ${state} puts up decision "${req.title}" with options ${names.join(", ")}, which its contract's decides does not declare`);
    }
    return ctx.wait.decision(req);
  };
  const waits = new Proxy(ctx.wait, {
    get(t, p) {
      if (p === "decision") return decision;
      const v = Reflect.get(t, p, t) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  const wrapped = new Proxy(ctx, {
    get(t, p) {
      if (p === "wait") return waits;
      if (p === "input") return guarded(t, t.input, inputKeys, "input", state);
      if (p === "data") return guarded(t, t.data, dataKeys, "data", state);
      if (p === "patch") return patch;
      if (p === "exit") return exit;
      if (p === "go") return (to: S, reason?: string) => {
        const name = goAs?.(reason);
        if (name !== undefined) return exit(name, reason);
        violate(t, `state ${state} calls ctx.go; a contracted state leaves with ctx.exit`);
        const g = t.go(to, reason);
        issued.add(g);
        return g;
      };
      const v = Reflect.get(t, p, t) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  }) as unknown as ContractContext<S, I, D, E>;
  const check = (t: Transition<S>): Transition<S> => {
    if (!issued.has(t)) violate(ctx, `state ${state} returned a transition that did not come from ctx.exit`);
    return t;
  };
  return { ctx: wrapped, check };
}

function finish<S extends string, I, D, E extends string>(
  kind: StateManifest["kind"],
  c: Contract<S, I, D, E>,
  common: Common<I, D>,
  body: (ctx: ContractContext<S, I, D, E>, raw: StateContext<S, I, D>) => Promise<Transition<S>>,
  extra: Partial<StateManifest> = {},
  goAs?: (reason: string | undefined) => E | undefined,
): StateDef<S, I, D> {
  const next = [...new Set(Object.values<ExitDef<S>>(c.exits).map((x) => x.to))];
  const def: StateDef<S, I, D> = {
    next,
    contract: { ...manifestOf(kind, c), ...extra },
    async run(raw) {
      const { ctx, check } = enforce(raw, c, raw.routine.state, goAs);
      return check(await body(ctx, raw));
    },
  };
  if (c.requires) {
    const req = c.requires;
    def.guard = (ctx) => {
      const r = req.safeParse(ctx.data);
      return r.success ? true : `requires:\n${z.prettifyError(r.error)}`;
    };
  }
  if (common.title !== undefined) def.title = common.title;
  if (common.description !== undefined) def.description = common.description;
  if (common.retry) def.retry = common.retry;
  if (common.uses) def.uses = common.uses;
  if (common.retired) def.retired = common.retired;
  if (common.agents?.length) def.agents = common.agents;
  if (common.children?.length) def.children = common.children;
  return def;
}

/**
 * The building blocks, typed for one workflow:
 * `const { state, agentStep, decision, fanOut } = blocks<State, Input, Data>();`
 */
export function blocks<S extends string, I, D>() {
  type Ctx<E extends string> = ContractContext<S, I, D, E>;

  /** Any code, with its contract declared. The escape hatch. */
  function state<E extends string>(def: Common<I, D> & { contract: Contract<S, I, D, E>; run: (ctx: Ctx<E>) => Promise<Transition<S>> | Transition<S> }): StateDef<S, I, D> {
    return finish("state", def.contract, def, async (ctx) => def.run(ctx));
  }

  /** One agent turn with a typed result, mapped to an exit. `then` gets null when the agent ended without sending one. */
  function agentStep<T, E extends string>(
    def: Common<I, D> & {
      contract: Contract<S, I, D, E>;
      /** What the agent is, for the dashboard: "researcher", "planner". */
      role: string;
      output: z.ZodType<T>;
      /** The session to start; `description` defaults to the role. */
      agent: (ctx: Ctx<E>) => AgentAsk | Promise<AgentAsk>;
      /** `turn`: the session that ran (to `resume` in a later turn) and how it ended. */
      then: (out: T | null, ctx: Ctx<E>, turn: AgentStepTurn) => ExitChoice<D, NoInfer<E>> | Promise<ExitChoice<D, NoInfer<E>>>;
      crashRetry?: CrashRetry | false;
      timeout?: Duration;
    },
  ): StateDef<S, I, D> {
    const other = def.agents?.find((a) => a.role !== def.role);
    if (other) throw new Error(`agentStep ${def.role}: it runs one agent, ${def.role}; it declares ${other.role}`);
    return finish(
      "agent",
      def.contract,
      def,
      async (ctx, raw) => {
        const spec = await def.agent(ctx);
        const protocol = `When you are done, send your result as JSON: ${raw.signalCommand("turn")} --data '<json>'`;
        const res = await agentTurn(raw, {
          ...spec,
          description: spec.description ?? def.role,
          slot: def.role,
          prompt: joinPrompts(spec.prompt, protocol),
          schema: def.output,
          ...(def.crashRetry === undefined ? {} : { crashRetry: def.crashRetry }),
          ...(def.timeout === undefined ? {} : { timeout: def.timeout }),
        });
        const c = await def.then(res.value, ctx, { session: res.session, exitCode: res.exitCode, timedOut: "timedOut" in res });
        if (c.patch) await ctx.patch(c.patch);
        return ctx.exit(c.exit, c.reason);
      },
      { agent:{ role: def.role, output: schemaJson(def.output) } },
    );
  }

  /**
   * A decision only a person can make. Every option is an exit and says
   * what happens if you pick it; the reason is required, so the card always
   * says what went wrong. The comment, if `commentTo` names a field, is kept
   * for the state it leads to.
   */
  function decision<O extends string>(
    def: Omit<Common<I, D>, "title"> & {
      /** The card's title; a function for one that names this run's subject. The manifest shows `manifestTitle` then. */
      title: string | ((ctx: Ctx<O>) => string | Promise<string>);
      manifestTitle?: string;
      contract?: Omit<Contract<S, I, D, O>, "exits">;
      reason: (ctx: Ctx<O>) => string | Promise<string>;
      /** Free text, or labelled links to routines, documents, sessions and URLs: see `Evidence`. */
      evidence?: (ctx: Ctx<O>) => readonly Evidence[] | Promise<readonly Evidence[]>;
      /** Each option is an exit; `patch` is what picking it writes (declare those fields in `contract.writes`). `label` is its button. */
      options: Record<O, { to: S; consequence: string; label?: string; ensures?: z.ZodType; patch?: (ctx: Ctx<O>) => Partial<D> | Promise<Partial<D>> }>;
      commentTo?: keyof D & string;
    },
  ): StateDef<S, I, D> {
    type Opt = { to: S; consequence: string; label?: string; ensures?: z.ZodType; patch?: (ctx: Ctx<O>) => Partial<D> | Promise<Partial<D>> };
    const opts = Object.entries(def.options) as [O, Opt][];
    const fixedTitle = typeof def.title === "string" ? def.title : (def.manifestTitle ?? "(set per run)");
    const exits = Object.fromEntries(opts.map(([n, o]) => [n, { to: o.to, label: o.consequence, ...(o.ensures ? { ensures: o.ensures } : {}) }])) as Record<O, ExitDef<S>>;
    const writes = [...(def.contract?.writes ?? []), ...(def.commentTo ? [def.commentTo] : [])];
    const cardOptions = Object.fromEntries(opts.map(([n, o]) => [n, { consequence: o.consequence, ...(o.label === undefined ? {} : { label: o.label }) }])) as Record<O, DecisionOption>;
    const contract: Contract<S, I, D, O> = { ...def.contract, writes, exits, decides: [{ title: fixedTitle, options: cardOptions }] };
    const title = typeof def.title === "string" ? def.title : def.manifestTitle;
    const common: Common<I, D> = { ...def, ...(title === undefined ? {} : { title }) } as Common<I, D>;
    if (title === undefined) delete common.title;
    return finish(
      "decision",
      contract,
      common,
      async (ctx, raw) => {
        let reason = await def.reason(ctx);
        if (!reason.trim()) {
          violate(raw, `decision ${fixedTitle}: the reason is empty`);
          reason = NO_REASON;
        }
        const evidence = def.evidence ? await def.evidence(ctx) : [];
        const title = typeof def.title === "string" ? def.title : await def.title(ctx);
        // The same card (and the same approval wait) as ctx.wait.decision.
        const a = await ctx.wait.decision({ title, reason, evidence, options: cardOptions });
        if (def.commentTo) await ctx.patch({ [def.commentTo]: a.comment } as Partial<D>);
        const picked = opts.find(([n]) => n === a.option)?.[1];
        if (picked?.patch) await ctx.patch(await picked.patch(ctx));
        return ctx.exit(a.option, a.comment || undefined);
      },
      { decision: { title: fixedTitle, options: opts.map(([n, o]) => ({ name: n, to: o.to, consequence: o.consequence })), commentTo: def.commentTo ?? null } },
    );
  }

  /** Child routines side by side, one per item, all awaited; `then` maps their results to an exit. */
  function fanOut<CI, R, E extends string>(
    def: Common<I, D> & {
      contract: Contract<S, I, D, E>;
      workflow: WorkflowRef<CI>;
      /** What a finished child's data holds: parsed from it, null when it does not match or the child failed. */
      result: z.ZodType<R>;
      items: (ctx: Ctx<E>) => { id: string; title: string; input: CI }[] | Promise<{ id: string; title: string; input: CI }[]>;
      then: (results: { id: string; title: string; routineId: string; status: RoutineResult["status"]; result: R | null }[], ctx: Ctx<E>) => ExitChoice<D, NoInfer<E>> | Promise<ExitChoice<D, NoInfer<E>>>;
    },
  ): StateDef<S, I, D> {
    const name = (def.workflow as unknown as { name: string }).name;
    const st = finish(
      "fanOut",
      def.contract,
      def,
      async (ctx, raw) => {
        const items = await def.items(ctx);
        const ids: string[] = [];
        for (const it of items) {
          ids.push(await raw.routines.start(def.workflow, { key: `${raw.routine.id}/${it.id}/v${String(raw.routine.visit)}`, title: it.title, owned: true, input: it.input }));
        }
        const done = await Promise.all(ids.map((id) => raw.wait.routine(id, { failures: true })));
        const results = [];
        for (const [i, r] of done.entries()) {
          const it = items[i];
          if (!it) continue;
          if (r.status === "failed") {
            await raw.routines.cancel(r.routineId, "retired after execution failure");
            await raw.wait.routine(r.routineId);
          }
          const parsed = r.status === "done" ? def.result.safeParse(r.data) : null;
          results.push({ id: it.id, title: it.title, routineId: r.routineId, status: r.status, result: parsed?.success ? parsed.data : null });
        }
        const c = await def.then(results, ctx);
        if (c.patch) await ctx.patch(c.patch);
        return ctx.exit(c.exit, c.reason);
      },
      { fanOut: { workflow: name, result: schemaJson(def.result) } },
    );
    st.children = [...new Set([...(def.children ?? []), name])];
    return st;
  }

  /**
   * A critique loop (maker ⇄ checker, `critiqueLoop`) with a contract. Its
   * exits are its outcomes: approve, reject and stalled. The maker's and
   * checker's prompt functions and `onFinish` get the checked context.
   */
  function loop(
    def: Omit<CritiqueLoopDef<S, I, D>, "on" | "onFinish"> & {
      contract: Omit<Contract<S, I, D, LoopOutcome>, "exits"> & { exits: Record<LoopOutcome, ExitDef<S>> };
      onFinish?: (ctx: Ctx<LoopOutcome>, record: LoopRecord, ref: Parameters<NonNullable<CritiqueLoopDef<S, I, D>["onFinish"]>>[2]) => Promise<void> | void;
    },
  ): StateDef<S, I, D> {
    const { contract, onFinish, ...rest } = def;
    const on = Object.fromEntries(LOOP_OUTCOMES.map((o) => [o, contract.exits[o].to])) as Record<LoopOutcome, S>;
    const inner = critiqueLoop<I, D>({
      ...(rest as unknown as CritiqueLoopDef<string, I, D>),
      on,
      ...(onFinish ? { onFinish: onFinish as unknown as NonNullable<CritiqueLoopDef<string, I, D>["onFinish"]> } : {}),
    }) as unknown as StateDef<S, I, D>;
    const run = inner.run;
    if (!run) throw new Error(`loop ${def.name}: critiqueLoop returned a state without run`);
    // critiqueLoop leaves with ctx.go(on[outcome], "<name>: <outcome>"); that becomes the outcome's exit.
    const prefix = `${def.name}: `;
    const goAs = (reason: string | undefined) => {
      const o = reason?.startsWith(prefix) ? reason.slice(prefix.length) : undefined;
      return LOOP_OUTCOMES.find((x) => x === o);
    };
    const common: Common<I, D> = { ...(inner.title === undefined ? {} : { title: inner.title }), ...(inner.description === undefined ? {} : { description: inner.description }) };
    if (def.retry) common.retry = def.retry;
    if (def.uses) common.uses = def.uses;
    const st = finish("loop", contract, common, async (ctx) => (await run(ctx as unknown as StateContext<S, I, D>)) as Transition<S>, { loop: { name: def.name, maxRounds: def.maxRounds } }, goAs);
    if (inner.sessionUses) st.sessionUses = inner.sessionUses;
    if (inner.agents) st.agents = inner.agents;
    if (def.guard) {
      const own = def.guard;
      const req = st.guard;
      st.guard = async (ctx) => {
        const first = req ? await req(ctx) : true;
        return first === true ? own(ctx) : first;
      };
    }
    return st;
  }

  return { state, agentStep, decision, fanOut, loop };
}

/**
 * An error a state throws on purpose when running it again may succeed: an agent that ended without its result,
 * a service that was briefly down. The engine treats it like any error (the state's retry policy decides); the
 * contract explorer ends the path as `retried` instead of failing it, when the state has a retry policy.
 */
export class RetryableError extends Error {
  override readonly name = "RetryableError";
}

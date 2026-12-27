import type { z } from "zod";
import type { Duration } from "./duration.ts";
import type { SignalDef, TopicDef, WorkflowRef } from "./handles.ts";
import type { Json } from "./json.ts";
import { jsonSchemaOf } from "./schema.ts";
import type { Where } from "./match.ts";
import type { EventRecord } from "./model.ts";
import type { StateContext, StartRequest, Transition } from "./context.ts";
import type { AgentRunner, ModelChoice } from "../ports/runner.ts";
import type { ExecResult } from "../ports/system.ts";

export type * from "./context.ts";
export type { SignalDef, TopicDef, WorkflowRef } from "./handles.ts";

/* --------------------------------------------------------- topics and signals */

export function defineTopic<P, PIn = P>(def: TopicDef<P, PIn>): TopicDef<P, PIn> {
  return def;
}

export function defineSignal<T>(def: SignalDef<T>): SignalDef<T> {
  return def;
}

export function refName(ref: string | { name: string }): string {
  return typeof ref === "string" ? ref : ref.name;
}

export function emitNames(def: { emits?: readonly (string | TopicDef)[] }): readonly string[] {
  return def.emits?.map(refName) ?? [];
}

/* --------------------------------------------------------------- workflows */

export interface RetryPolicy {
  /** Attempts after the first failure. */
  max: number;
  backoff?: Duration;
}

export interface StateDef<S extends string, I, D> {
  title?: string;
  description?: string;
  /** States this one may move to. Moving anywhere else is an error (or needs force from the UI). */
  next?: readonly S[];
  terminal?: boolean;
  onEnter?: (ctx: StateContext<S, I, D>) => Promise<void> | void;
  /**
   * The state's coroutine. Returns where to go next. A state without `run`
   * waits until a human or the API moves the routine on.
   */
  run?: (ctx: StateContext<S, I, D>) => Promise<S | Transition<S>> | S | Transition<S>;
  onExit?: (ctx: StateContext<S, I, D>) => Promise<void> | void;
  /** Entry criterion checked before moving into this state; return a string to refuse with a reason. */
  guard?: (ctx: StateContext<S, I, D>) => Promise<true | string> | true | string;
  retry?: RetryPolicy;
  /** Pool slots held while the routine is in this state; it queues until they are free. */
  uses?: Uses<I, D>;
  /** Pools reserved separately for each session started in this state. These override matching state `uses`. */
  sessionUses?: Uses<I, D>;
  /** The state's declared contract, as data. Set by the building blocks (`blocks()`); see contract.ts. */
  contract?: StateManifest;
  /**
   * Journaled operations this state's code no longer makes, as `"<op>:<name>"`
   * (`"wait:signal:turn"`, `"step:PR now"`). A visit recorded on older code
   * that made one skips it on replay instead of failing as non-deterministic;
   * a wait it left pending stays pending, unanswered, until the visit ends.
   */
  retired?: readonly string[];
  /**
   * The agents the state runs, each by its role (its slot in the state),
   * with what it runs on by default and the prompt templates it gets. For
   * the dashboard, which cannot see into the code that starts them; the
   * session a start makes for one says which (`AgentStart.slot`). Loops and
   * agent steps fill in what they know.
   */
  agents?: readonly AgentDecl[];
  /**
   * The workflows this state starts routines of (`ctx.routines.start`), by
   * name: their agents are this routine's to choose too (a lane's
   * researcher). A `fanOut` block names its own.
   */
  children?: readonly string[];
}

/** An agent a state runs, as declared on the state (`StateDef.agents`). */
export interface AgentDecl {
  /** Its slot in the state, unique there: "maker", "checker", "coder". Sessions started for it carry it (`AgentStart.slot`). */
  role: string;
  /** What to call it where the role is too terse: "planner". */
  label?: string;
  /** The harness profile it runs with by default. */
  profile: string;
  /** The model it runs by default; none: the harness's own. */
  model?: ModelChoice;
  /** The prompt templates its prompts are made of, by the names their parts carry (`renderParts`). */
  templates?: readonly string[];
  /** What it does, in a few words. */
  does?: string;
  /**
   * Whose conversation it continues or branches from, in words ("the
   * coder"): it then runs on that one's harness (and model, unless it asks
   * for another), whatever `profile` says.
   */
  continues?: string;
  output?: SignalDef<unknown>; // Pass the same typed result signal to the turn.
}

/** An agent declaration as data, for the dashboard. */
export interface AgentManifest {
  role: string;
  label: string | null;
  profile: string;
  /** null: the harness's default. */
  model: string | null;
  /** Models tried in order when `model` is not available. */
  fallback: string[];
  templates: string[];
  does: string | null;
  continues: string | null;
  output?: { signal: string; outputSchema: Json };
}

export function agentManifest(a: AgentDecl): AgentManifest {
  const model = a.model === undefined ? null : typeof a.model === "string" ? a.model : a.model.id;
  const fallback = a.model !== undefined && typeof a.model !== "string" ? [...(a.model.fallback ?? [])] : [];
  return {
    role: a.role, label: a.label ?? null, profile: a.profile, model, fallback,
    templates: [...(a.templates ?? [])], does: a.does ?? null, continues: a.continues ?? null,
    ...(a.output ? { output: { signal: a.output.name, outputSchema: jsonSchemaOf(a.output.schema) } } : {}),
  };
}

/** A state's contract as plain data: what the dashboard draws and the contract explorer reads. */
export interface StateManifest {
  kind: "state" | "agent" | "decision" | "fanOut" | "loop";
  reads: string[];
  writes: string[];
  /** JSON Schema of what the data must hold on entry, or null. */
  requires: Json;
  exits: { name: string; to: string; label: string; ensures: Json }[];
  agent?: { role: string; output: Json }; // Legacy agentStep contract; slot outputs live on AgentManifest.
  decision?: { title: string; options: { name: string; to: string; consequence: string }[]; commentTo: string | null };
  /** The decisions the state can put up (`wait.decision`), declared in its contract; a `decision` block's own one too. */
  decides?: { title: string; options: { name: string; label: string; consequence: string }[] }[];
  fanOut?: { workflow: string; result: Json };
  loop?: { name: string; maxRounds: number };
}

/** Pool names, fixed or computed from the routine (e.g. `agents/${ctx.input.workspace}`). */
export type Uses<I, D> = readonly string[] | ((ctx: { input: I; data: D }) => readonly string[]);

/**
 * React to an event in whatever state the routine is: move it, or cancel it.
 * The running state is abandoned the way a manual move abandons it (no onExit).
 */
export interface EventHandler<S extends string, I, D> {
  event: string;
  /** A `Where`, or a function of the routine (`routineId` for events about it, like `session.ended`). */
  where?: Where | ((ctx: { input: I; data: D; routineId: string }) => Where);
  /** States in which the handler is active. Default: every state but terminal ones. */
  in?: readonly S[];
  goto?: S;
  cancel?: boolean;
  reason?: string;
  /**
   * Data to merge in before moving on, from the event that fired the handler:
   * how the state it goes to learns what happened (e.g. which session ended).
   */
  patch?: (event: EventRecord, ctx: { input: I; data: D }) => Partial<D>;
}

export interface WorkflowDef<S extends string, I, D, IIn = I> {
  name: string;
  /** Optional version label recorded at each visit for replay diagnostics. */
  version?: string;
  title?: string;
  description?: string;
  input: z.ZodType<I, IIn>;
  data?: z.ZodType<D>;
  /**
   * What a finished routine's data holds: its outputs, for the routines that
   * start it. The contract explorer stands in for this workflow with a stub
   * that returns samples of it.
   */
  result?: z.ZodType;
  initial: NoInfer<S>;
  states: { [K in S]: StateDef<NoInfer<S>, I, D> };
  /** Human-readable title for a routine, e.g. from its input. */
  titleOf?: (input: I) => string;
  retry?: RetryPolicy;
  /** Pool slots held for the routine's whole life. */
  uses?: Uses<I, D>;
  /**
   * The spaces its routines may run in, by name; `null` for global. Starting
   * one anywhere else is refused before anything is created, and the
   * dashboard offers only these. Omitted: any space, and global.
   */
  spaces?: readonly (string | null)[];
  on?: readonly EventHandler<NoInfer<S>, I, D>[];
  /**
   * Topics this workflow publishes with `ctx.publish`. Checked against the
   * loaded topics at startup and shown in the dashboard; when given,
   * publishing any other topic is an error.
   */
  emits?: readonly (string | TopicDef)[];
}

/** Erased workflow, as the engine sees it. */
export type AnyWorkflow = WorkflowDef<string, unknown, unknown>;

export function defineWorkflow<const S extends string, I, D = Record<string, never>, IIn = I>(
  def: WorkflowDef<S, I, D, IIn>,
): WorkflowDef<S, I, D, IIn> & WorkflowRef<IIn> {
  for (const [name, st] of Object.entries<StateDef<S, I, D>>(def.states)) {
    for (const n of st.next ?? []) {
      if (!(n in def.states)) throw new Error(`workflow ${def.name}: state ${name} lists unknown next state ${n}`);
    }
    if (st.terminal && (st.run || st.next?.length)) {
      throw new Error(`workflow ${def.name}: terminal state ${name} cannot have run or next`);
    }
    const roles = (st.agents ?? []).map((a) => a.role);
    const twice = roles.find((r, i) => roles.indexOf(r) !== i);
    if (twice !== undefined) throw new Error(`workflow ${def.name}: state ${name} declares agent ${twice} twice`);
  }
  if (!(def.initial in def.states)) throw new Error(`workflow ${def.name}: unknown initial state ${def.initial}`);
  for (const h of def.on ?? []) {
    if ((h.goto === undefined) === (h.cancel !== true)) throw new Error(`workflow ${def.name}: handler for ${h.event} needs exactly one of goto or cancel`);
    for (const st of [...(h.in ?? []), ...(h.goto === undefined ? [] : [h.goto])]) {
      if (!(st in def.states)) throw new Error(`workflow ${def.name}: handler for ${h.event} names unknown state ${st}`);
    }
  }
  // The input type is a type-only marker on the returned definition; see WorkflowRef.
  return def as WorkflowDef<S, I, D, IIn> & WorkflowRef<IIn>;
}

/**
 * A workflow defined elsewhere, by its name and input schema: enough for
 * `ctx.routines.start` to check the input without building the workflow.
 */
export function workflowRef<IIn>(name: string, input: z.ZodType<unknown, IIn>): WorkflowRef<IIn> {
  // The input type is a type-only marker; see WorkflowRef.
  return { name, input } as unknown as WorkflowRef<IIn>;
}

/* -------------------------------------------------------------------- jobs */

export interface JobContext<St> {
  readonly name: string;
  /** The space the job is declared in (null: global). What it publishes lands there. */
  readonly space: string | null;
  readonly signal: AbortSignal;
  /** State persisted between runs (on disk). */
  readonly state: St | undefined;
  setState(state: St): void;
  publish<P, PIn>(topic: TopicDef<P, PIn>, payload: NoInfer<PIn>): void;
  /** @deprecated Pass the topic definition to check the payload type. */
  publish(topic: string, payload: Json): void;
  exec(command: string, args: string[], options?: { cwd?: string; input?: string }): Promise<ExecResult>;
  log(message: string): void;
  now(): number;
}

/** A reusable piece of background work, e.g. polling an issue tracker. */
export interface JobDef<C, St = Json, CIn = C> {
  name: string;
  description?: string;
  /** Schema of the job's config; defaults apply, so configs give the input shape. */
  config: z.ZodType<C, CIn>;
  /**
   * Topics this job publishes. Checked against the loaded topics at startup
   * and shown in the dashboard; when given, publishing any other topic is an error.
   */
  emits?: readonly (string | TopicDef)[];
  run(ctx: JobContext<St>, config: C): Promise<void>;
}

export function defineJob<C, St = Json, CIn = C>(def: JobDef<C, St, CIn>): JobDef<C, St, CIn> {
  return def;
}

/** An interval, or a cron expression read in `timezone` (an IANA name like "America/Sao_Paulo"; default: the process's local time). */
export type Schedule = { every: Duration } | { cron: string; timezone?: string };

/** A configured job instance: a job definition plus its config and schedule. */
export interface JobInstance {
  name: string;
  job: JobDef<never, never>;
  config: unknown;
  schedule: Schedule;
  /** Run once right after startup instead of waiting for the first slot. Default true. */
  runOnStart?: boolean;
  /**
   * The full name of a job whose state this one takes over on its first run,
   * e.g. after it was renamed or moved into a space (`"whatnow-board"`), so a
   * poller does not see everything as new.
   */
  stateFrom?: string;
}

export function job<C, St, CIn>(
  name: string,
  def: JobDef<C, St, CIn>,
  options: { config: CIn; schedule: Schedule; runOnStart?: boolean; stateFrom?: string },
): JobInstance {
  return { name, job: def as unknown as JobDef<never, never>, ...options };
}

/* ---------------------------------------------------------------- triggers */

interface TriggerBase {
  name: string;
  workflow: string;
  description?: string;
}

/** Start a routine when a matching event is published. */
export interface EventTrigger<P = Json> extends TriggerBase {
  on: { event: string | TopicDef<P, unknown>; where?: Where | ((event: EventRecord & { payload: P }) => boolean) };
  start: (event: EventRecord & { payload: P }) => StartRequest | null;
}

/** Start a routine on a schedule. */
export interface ScheduleTrigger extends TriggerBase {
  on: { schedule: Schedule };
  start: (at: number) => StartRequest | null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- payload types are erased in the registry
export type TriggerDef = EventTrigger<any> | ScheduleTrigger;

/** Start `workflow` for events on a topic. Pass the topic definition to infer the payload type. */
export function eventTrigger<P = Json>(def: EventTrigger<P>): EventTrigger<P> {
  return def;
}

export function scheduleTrigger(def: ScheduleTrigger): ScheduleTrigger {
  return def;
}

/* --------------------------------------------------------- wait providers */

export type PollOutcome = { done: true; result: Json } | { done: false; progress?: Json };

/**
 * A wait kind resolved by polling, e.g. "file exists" or "process ended".
 * Modules can contribute their own.
 */
export interface WaitProvider {
  kind: string;
  intervalMs: number;
  check(spec: Json): Promise<PollOutcome>;
}

/* ------------------------------------------------------------------- pools */

/**
 * A limit on how many routines may hold a slot at once (`limit`) and how many
 * slots may be handed out in a sliding hour or day (`perHour`, `perDay`).
 * A name ending in `/*` declares a family: `agents/*` gives every
 * `agents/<x>` its own pool with these limits.
 */
export interface PoolDef {
  name: string;
  description?: string;
  limit?: number;
  perHour?: number;
  perDay?: number;
}

export function pool(name: string, limits: Omit<PoolDef, "name">): PoolDef {
  return { name, ...limits };
}

/* ----------------------------------------------------------------- modules */

/** The unit a config loads: a bundle of definitions from a library or a local file. */
export interface ModuleDef {
  name: string;
  topics?: TopicDef<never>[];
  workflows?: WorkflowDef<never, never, never>[];
  jobs?: JobDef<never, never>[];
  waitProviders?: WaitProvider[];
  runners?: AgentRunner[];
}

export function defineModule(def: {
  name: string;
  topics?: TopicDef[];
  // The registry erases types used by the individual definitions.
  workflows?: WorkflowDef<any, any, any, unknown>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  jobs?: JobDef<any, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  waitProviders?: WaitProvider[];
  runners?: AgentRunner[];
}): ModuleDef {
  return def as unknown as ModuleDef;
}

/* ------------------------------------------------------------------ config */

/* ------------------------------------------------------------------ spaces */

/**
 * A space keeps one project's routines, events and limits apart from the
 * others' in the same instance. Its jobs publish into it; its triggers and its
 * routines see its own events and global ones, never another space's. Its
 * pools add to the global pools of the same name: a slot needs room in both.
 */
export interface SpaceDef {
  /** Lowercase letters, digits and dashes; "global" is reserved. */
  name: string;
  title?: string;
  description?: string;
  /** A CSS colour for the dashboard, e.g. "teal" or "#0a7". */
  color?: string;
  /** Anything the space's workflows need, as `ctx.space.settings`. */
  settings?: unknown;
  jobs?: JobInstance[];
  triggers?: TriggerDef[];
  pools?: PoolDef[];
}

export function space(name: string, def: Omit<SpaceDef, "name"> = {}): SpaceDef {
  return { name, ...def };
}

/* ------------------------------------------------------------------ config */

export interface Config {
  modules: ModuleDef[];
  /** Global jobs: what they publish every space sees. */
  jobs?: JobInstance[];
  /** Global triggers: they see global events only, and pick the space of what they start (`start` → `space`). */
  triggers?: TriggerDef[];
  /** Concurrency and rate limits that workflows refer to by name in `uses`; global, across spaces. */
  pools?: PoolDef[];
  spaces?: SpaceDef[];
  /**
   * The space that routines from before spaces existed belong to. They are
   * moved into it once, on the first start with this set.
   */
  legacySpace?: string;
  /** Runner used when a workflow does not name one. Default "ais". */
  defaultRunner?: string;
  server?: { host?: string; port?: number };
  /**
   * The ais runner. `interactiveArgs`: extra harness arguments for interactive
   * sessions (and take-overs), by ais profile, e.g. `{ claude: ["--remote-control"] }`.
   */
  ais?: { interactiveArgs?: Record<string, string[]> };
  /**
   * The local runner (`runner: "local"`): rudimentary starts the harness
   * itself, one systemd unit per turn, in a bubblewrap sandbox unless a
   * profile says otherwise, with nothing of the host's agent setup but what
   * the profile names. See docs/design-executors.md.
   */
  local?: LocalRunnerConfig;
}

/** A secret or setting for an agent's environment: a value, a file's contents, or a command's output (read at each turn's start). */
export type AgentEnvValue = string | { file: string } | { command: string[] };

/**
 * What an agent of the local runner is: its harness and everything it is
 * given. Nothing comes from the host's own agent setup (~/.claude, ~/.pi,
 * ~/.agents): the agent's home holds only these instructions and skills.
 */
export interface LocalAgentProfile {
  harness: "claude" | "pi";
  /**
   * Profiles of one family give an agent the same tools on different
   * harnesses: switching a routine's agent to another harness picks the
   * family's profile for it. Default: the name without its harness prefix
   * (`pi-research` → `research`).
   */
  family?: string;
  /** The harness's executable; default `claude` or `pi`. */
  command?: string;
  /** false: run on the host, with the whole machine (the profile's config still replaces yours). Default true: in a bubblewrap sandbox. */
  sandbox?: boolean;
  /** Files whose text becomes the agent's global instructions (CLAUDE.md, pi's AGENTS.md), in order. */
  instructions?: string[];
  /** Skill directories (each with a SKILL.md), copied into the agent's home; nothing else is a skill. */
  skills?: string[];
  /** The agent's environment beyond the basics: tokens (`GH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`), `PATH`. */
  env?: Record<string, AgentEnvValue>;
  /**
   * Files in the agent's home that every session of this profile shares, kept
   * outside the sessions: path in the home → file on the host, e.g.
   * `{ ".pi/agent/auth.json": "~/.config/rudimentary/pi/auth.json" }` for a
   * login of rudimentary's own that the harness refreshes. The home gets a
   * symlink; the file's directory is made if missing and mounted read-write
   * (where the harness locks it, and creates the file if it does not exist).
   */
  shared?: Record<string, string>;
  /** More paths the sandbox shows read-only, and read-write, at the same paths. */
  ro?: string[];
  rw?: string[];
  /** Extra harness arguments, after rudimentary's own. */
  args?: string[];
  /** systemd limits on each turn, e.g. "8G" and "2h". */
  memoryMax?: string;
  runtimeMax?: string;
}

export interface LocalRunnerConfig {
  /** By name: what a workflow puts in `profile` when it runs on `runner: "local"`. */
  profiles: Record<string, LocalAgentProfile>;
  /**
   * The models a routine's agents may be switched to, by harness ("default":
   * the harness's own). Default: claude's aliases; pi's own default only.
   */
  models?: Partial<Record<LocalAgentProfile["harness"], string[]>>;
  /** Where worktrees go: `<base>/<session name>/<repo>`. Default `<data dir>/worktrees` (`~/.rudimentary/worktrees`), apart from ais's. */
  worktreeBase?: string;
}

export function defineConfig(config: Config): Config {
  return config;
}

import type { z } from "zod";
import type { Duration } from "./duration.ts";
import type { Json } from "./json.ts";
import type { Where } from "./match.ts";
import type { EventRecord, SessionRecord } from "./model.ts";
import type { AgentRunner, AgentSpec } from "../ports/runner.ts";
import type { ExecResult } from "../ports/system.ts";

/* ------------------------------------------------------------------ topics */

export interface TopicDef<P = unknown> {
  name: string;
  schema: z.ZodType<P>;
  description?: string;
  /** May be published from outside (HTTP API, CLI). Off by default. */
  external?: boolean;
}

export function defineTopic<P>(def: TopicDef<P>): TopicDef<P> {
  return def;
}

/* --------------------------------------------------------------- workflows */

export interface Transition<S extends string> {
  to: S;
  reason?: string;
}

export interface ApprovalRequest {
  title: string;
  /** Markdown shown in the dashboard, e.g. the plan to review. */
  body?: string;
  /** Decisions the human can pick from. Default: approve, rework. */
  options?: string[];
}

export interface ApprovalResponse {
  decision: string;
  comment: string;
}

export type WaitResult<T> = { timedOut: false; value: T } | { timedOut: true };

export interface SessionResult {
  sessionId: string;
  status: SessionRecord["status"];
  exitCode: number | null;
}

export interface Waits {
  /** Wait for an event on the internal bus. Events published after the wait was first registered count. */
  event<P = Json>(topic: string, options?: { where?: Where; timeout?: Duration }): Promise<WaitResult<EventRecord & { payload: P }>>;
  /** Wait for `rudimentary signal <routine> <name>` (or an API call) addressed to this routine. */
  signal(name: string, options?: { timeout?: Duration }): Promise<WaitResult<Json>>;
  sleep(duration: Duration): Promise<void>;
  until(at: Date | number): Promise<void>;
  file(path: string, options?: { timeout?: Duration }): Promise<WaitResult<string>>;
  process(pid: number, options?: { timeout?: Duration }): Promise<WaitResult<null>>;
  /** Wait for an agent session started with `ctx.agent.start` to end. */
  session(sessionId: string, options?: { timeout?: Duration }): Promise<WaitResult<SessionResult>>;
  /** Put an item on the human's dashboard and wait for a decision. */
  approval(request: ApprovalRequest): Promise<ApprovalResponse>;
  /** Wait for a custom wait kind contributed by a module. */
  custom(kind: string, spec: Json, options?: { timeout?: Duration }): Promise<WaitResult<Json>>;
}

export interface StateContext<S extends string, I, D> {
  readonly routine: { id: string; workflow: string; key: string | null; state: S; visit: number };
  readonly input: I;
  /** Data as of now. Change it with `patch`, never by mutation. */
  readonly data: D;
  /** Aborted when the routine is moved, retried or cancelled by someone else. */
  readonly signal: AbortSignal;
  readonly wait: Waits;
  readonly agent: {
    /** Start an agent session. Journaled: a replay returns the same session. */
    start(spec: AgentSpec & { runner?: string }): Promise<string>;
    /** Start a session and wait for it to end. */
    run(spec: AgentSpec & { runner?: string }): Promise<SessionResult>;
  };
  /** Run `fn` once per visit; after a restart the recorded result is returned instead. */
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- steps may return nothing
  step<T extends Json | void>(name: string, fn: () => Promise<T> | T): Promise<T>;
  patch(update: Partial<D>): Promise<void>;
  publish(topic: string, payload: Json): Promise<void>;
  notify(message: string): Promise<void>;
  log(message: string): Promise<void>;
  exec(command: string, args: string[], options?: { cwd?: string; input?: string }): Promise<ExecResult>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, text: string): Promise<void>;
  /** Shell command an agent can run to send `name` to this routine. */
  signalCommand(name: string): string;
  go(to: S, reason?: string): Transition<S>;
}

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
}

export interface WorkflowDef<S extends string, I, D> {
  name: string;
  title?: string;
  description?: string;
  input: z.ZodType<I>;
  data?: z.ZodType<D>;
  initial: NoInfer<S>;
  states: { [K in S]: StateDef<NoInfer<S>, I, D> };
  /** Human-readable title for a routine, e.g. from its input. */
  titleOf?: (input: I) => string;
  retry?: RetryPolicy;
}

/** Erased workflow, as the engine sees it. */
export type AnyWorkflow = WorkflowDef<string, unknown, unknown>;

export function defineWorkflow<const S extends string, I, D = Record<string, never>>(
  def: WorkflowDef<S, I, D>,
): WorkflowDef<S, I, D> {
  for (const [name, st] of Object.entries<StateDef<S, I, D>>(def.states)) {
    for (const n of st.next ?? []) {
      if (!(n in def.states)) throw new Error(`workflow ${def.name}: state ${name} lists unknown next state ${n}`);
    }
    if (st.terminal && (st.run || st.next?.length)) {
      throw new Error(`workflow ${def.name}: terminal state ${name} cannot have run or next`);
    }
  }
  if (!(def.initial in def.states)) throw new Error(`workflow ${def.name}: unknown initial state ${def.initial}`);
  return def;
}

/* -------------------------------------------------------------------- jobs */

export interface JobContext<St> {
  readonly name: string;
  readonly signal: AbortSignal;
  /** State persisted between runs (on disk). */
  readonly state: St | undefined;
  setState(state: St): void;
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
  run(ctx: JobContext<St>, config: C): Promise<void>;
}

export function defineJob<C, St = Json, CIn = C>(def: JobDef<C, St, CIn>): JobDef<C, St, CIn> {
  return def;
}

export type Schedule = { every: Duration } | { cron: string };

/** A configured job instance: a job definition plus its config and schedule. */
export interface JobInstance {
  name: string;
  job: JobDef<never, never>;
  config: unknown;
  schedule: Schedule;
  /** Run once right after startup instead of waiting for the first slot. Default true. */
  runOnStart?: boolean;
}

export function job<C, St, CIn>(
  name: string,
  def: JobDef<C, St, CIn>,
  options: { config: CIn; schedule: Schedule; runOnStart?: boolean },
): JobInstance {
  return { name, job: def as unknown as JobDef<never, never>, ...options };
}

/* ---------------------------------------------------------------- triggers */

export interface StartRequest {
  input: unknown;
  key?: string;
  title?: string;
}

interface TriggerBase {
  name: string;
  workflow: string;
  description?: string;
}

/** Start a routine when a matching event is published. */
export interface EventTrigger<P = Json> extends TriggerBase {
  on: { event: string; where?: Where | ((event: EventRecord & { payload: P }) => boolean) };
  start: (event: EventRecord & { payload: P }) => StartRequest | null;
}

/** Start a routine on a schedule. */
export interface ScheduleTrigger extends TriggerBase {
  on: { schedule: Schedule };
  start: (at: number) => StartRequest | null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- payload types are erased in the registry
export type TriggerDef = EventTrigger<any> | ScheduleTrigger;

/** Start `workflow` for events on a topic. Pass the payload type for a typed `start`. */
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
  // Definitions are invariant in their type parameters; the registry erases them.
  topics?: TopicDef<any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  workflows?: WorkflowDef<any, any, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  jobs?: JobDef<any, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  waitProviders?: WaitProvider[];
  runners?: AgentRunner[];
}): ModuleDef {
  return def as unknown as ModuleDef;
}

/* ------------------------------------------------------------------ config */

export interface Config {
  modules: ModuleDef[];
  jobs?: JobInstance[];
  triggers?: TriggerDef[];
  /** Runner used when a workflow does not name one. Default "ais". */
  defaultRunner?: string;
  server?: { host?: string; port?: number };
}

export function defineConfig(config: Config): Config {
  return config;
}

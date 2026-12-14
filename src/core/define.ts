import type { z } from "zod";
import type { Duration } from "./duration.ts";
import type { Json } from "./json.ts";
import type { Where } from "./match.ts";
import type { EventRecord, SessionRecord } from "./model.ts";
import type { PromptInput } from "./prompt.ts";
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

/** A form in "Needs you": the human fills in `schema`, the routine gets the parsed value. */
export interface InputRequest<T> {
  title: string;
  /** Markdown shown above the form, e.g. the questions' context. */
  body?: string;
  schema: z.ZodType<T>;
  /** Values the form starts with. */
  initial?: Json;
}

/**
 * Lines of the document version a comment is about (1-based, inclusive), and their text then.
 * On a diff, also where they are in the code: the file, which side (`new` for added and
 * unchanged lines, `old` for removed ones) and that side's line numbers.
 */
export interface ReviewAnchor {
  start: number;
  end: number;
  quote: string;
  file?: string | undefined;
  side?: "old" | "new" | undefined;
  line?: number | undefined;
  endLine?: number | undefined;
}

export interface ReviewThread {
  id: string;
  /** null: a comment on the document as a whole. */
  anchor: ReviewAnchor | null;
  body: string;
}

/** How the author (usually an agent) answered a thread from the previous round. */
export interface ThreadReply {
  thread: string;
  status: "addressed" | "declined" | "question";
  note: string;
}

export interface ReviewRequest {
  title: string;
  /** Name of the document; each call stores a new version of it on the routine. */
  document: string;
  /** Markdown, or with `format: "diff"` a unified diff (`git diff`, `gh pr diff`). */
  body: string;
  /** How the dashboard shows `body`: rendered Markdown (the default) or a diff, file by file. */
  format?: "markdown" | "diff";
  /** Markdown shown above the document, e.g. links and what changed. */
  description?: string;
  /** Decisions offered. Default: approve, rework. */
  options?: string[];
  /** Answers to the previous round's threads, shown next to them. */
  replies?: ThreadReply[];
  /**
   * Kept on the stored document version, next to `review: true`: where the
   * document came from, e.g. `{ loop: "plan", record: 2, summary: 3 }`.
   */
  meta?: Record<string, Json>;
}

export interface ReviewResponse {
  decision: string;
  comment: string;
  document: string;
  version: number;
  threads: ReviewThread[];
}

export interface RoutineResult {
  routineId: string;
  status: "done" | "cancelled" | "failed";
  data: Json;
}

/** A version of an artifact, without its body. */
export interface ArtifactRef {
  name: string;
  version: number;
  sha256: string;
  /** The state and visit that wrote it (null: from before this was kept). */
  state: string | null;
  visit: number | null;
  meta: Record<string, Json>;
  createdAt: number;
}

export interface Artifact extends ArtifactRef {
  body: string;
}

/**
 * Named, versioned texts kept with the routine: critiques, summaries, plans,
 * loop records. A version never changes once written; `put` adds the next.
 * All journaled: a replay returns the same refs and writes nothing.
 */
export interface Artifacts {
  /** Store `body` as the next version of `name`. */
  put(name: string, body: string, meta?: Record<string, Json>): Promise<ArtifactRef>;
  /** Store the file at `path` (an agent wrote it) as the next version of `name`. Fails if there is no such file. */
  putFile(name: string, path: string, meta?: Record<string, Json>): Promise<ArtifactRef>;
  /** A version of `name`, the latest by default; null if there is none. */
  get(name: string, version?: number): Promise<Artifact | null>;
  /** Every version of every artifact (by name, then version); with `prefix`, only names starting with it. */
  list(filter?: { prefix?: string }): Promise<ArtifactRef[]>;
}

/** A session of this routine, as `ctx.sessions` shows it. */
export interface SessionInfo {
  id: string;
  description: string;
  mode: "interactive" | "batch";
  status: SessionRecord["status"];
  exitCode: number | null;
  /** The visit of the routine that started it. */
  visit: number;
  /** The harness profile and the model that ran ("default": the harness's own; null: not reported yet). */
  profile: string;
  model: string | null;
  modelRequested: string | null;
  /** The session whose conversation it continues, or branched from. */
  resumes: string | null;
  forkOf: string | null;
  takeover: boolean;
  cwd: string | null;
  tags: Record<string, string>;
  startedAt: number;
  /** What it used (tokens, context, cost where the harness records one), once it ended and the runner could tell. */
  usage: SessionRecord["usage"];
}

export interface Sessions {
  /** This routine's sessions, oldest first; filtered by tags (all must match), visit or status. */
  list(filter?: { tags?: Record<string, string>; visit?: number; status?: SessionRecord["status"] }): Promise<SessionInfo[]>;
  /** One of this routine's sessions; null if there is no such session. */
  get(sessionId: string): Promise<SessionInfo | null>;
  /** A session's conversation as text, from its runner (null: it has none). Read once, then journaled. */
  transcript(sessionId: string): Promise<string | null>;
}

export type WaitResult<T> = { timedOut: false; value: T } | { timedOut: true };

export interface SessionResult {
  sessionId: string;
  status: SessionRecord["status"];
  exitCode: number | null;
}

export interface Waits {
  /**
   * Wait for an event on the internal bus. Events published after the wait was first registered count;
   * with `after: seq`, every event after that sequence number counts, so a loop that handles one event
   * and waits again from its `seq` misses nothing.
   */
  event<P = Json>(topic: string, options?: { where?: Where; timeout?: Duration; after?: number }): Promise<WaitResult<EventRecord & { payload: P }>>;
  /**
   * Wait for `rudimentary signal <routine> <name>` (or an API call) addressed to this routine.
   * With a schema, signals whose data does not match are refused (the CLI call fails) and the
   * value is the parsed data.
   */
  signal<T = Json>(name: string, options?: { timeout?: Duration; schema?: z.ZodType<T> }): Promise<WaitResult<T>>;
  sleep(duration: Duration): Promise<void>;
  until(at: Date | number): Promise<void>;
  file(path: string, options?: { timeout?: Duration }): Promise<WaitResult<string>>;
  process(pid: number, options?: { timeout?: Duration }): Promise<WaitResult<null>>;
  /** Wait for an agent session started with `ctx.agent.start` to end. */
  session(sessionId: string, options?: { timeout?: Duration }): Promise<WaitResult<SessionResult>>;
  /** Put an item on the human's dashboard and wait for a decision. */
  approval(request: ApprovalRequest): Promise<ApprovalResponse>;
  /** Put a form on the dashboard and wait for it to be filled in. */
  input<T>(request: InputRequest<T>): Promise<T>;
  /** Put a document up for review, with comments on lines, and wait for a decision. */
  review(request: ReviewRequest): Promise<ReviewResponse>;
  /**
   * Wait for a routine (one this routine started, usually) to be `done` or `cancelled`.
   * With a timeout, the result is a `WaitResult` and the routine is left running when it times out.
   */
  /** `failures`: also return a failed child once all its writers have stopped. */
  routine(routineId: string, options?: { failures: true }): Promise<RoutineResult>;
  routine(routineId: string, options: { timeout: Duration; failures?: boolean }): Promise<WaitResult<RoutineResult>>;
  /** Wait for a custom wait kind contributed by a module. */
  custom(kind: string, spec: Json, options?: { timeout?: Duration }): Promise<WaitResult<Json>>;
}

/**
 * What `ctx.agent.start` takes: the runner's `AgentSpec`, which runner (the
 * config's `defaultRunner` otherwise), and `resume`: the id of an earlier
 * session (what `agent.start` returned) whose conversation to continue, in
 * its directory, with `prompt` as the next message. A resumed session runs
 * on the same runner as the one it continues.
 */
export type AgentStart = Omit<AgentSpec, "resume" | "fork" | "prompt"> & {
  /**
   * The first message: text, or a `Prompt` with parts (`renderParts`,
   * `joinPrompts`), which the dashboard shows with the template's text and
   * the filled-in values told apart. The agent gets the text either way.
   */
  prompt?: PromptInput;
  runner?: string;
  resume?: string;
  /**
   * The id of an earlier, ended session to fork: a new conversation that
   * starts from that one's, in its directory, on its runner, with `prompt`
   * as the next message. Any number of forks of one session may run at once.
   */
  fork?: string;
  /** Labels to find the session by later (`ctx.sessions.list({ tags })`), e.g. `{ loop: "cheap", role: "maker" }`. */
  tags?: Record<string, string>;
  /** Pools acquired for this session only, after any conversation wait; released only on confirmed exit. Do not also declare these in state `uses`. */
  uses?: string[];
  /** Warn once when pool admission takes this long; queueing has no execution deadline. */
  queueWarningAfter?: Duration;
};

export interface StateContext<S extends string, I, D> {
  readonly routine: { id: string; workflow: string; key: string | null; state: S; visit: number; space: string | null };
  /** The space this routine runs in (null: global) and that space's `settings` from the config. */
  readonly space: SpaceInfo;
  readonly input: I;
  /** Data as of now. Change it with `patch`, never by mutation. */
  readonly data: D;
  /** Aborted when the routine is moved, retried or cancelled by someone else. */
  readonly signal: AbortSignal;
  readonly wait: Waits;
  readonly agent: {
    /** Start an agent session. Journaled: a replay returns the same session. */
    start(spec: AgentStart): Promise<string>;
    /** Start a session and wait for it to end. */
    run(spec: AgentStart): Promise<SessionResult>;
    /** Stop a session (kill its process), if the runner can. */
    stop(sessionId: string): Promise<void>;
    /** Confirmed session runtime, journaled. Only call after it has ended. */
    elapsed(sessionId: string): Promise<number>;
  };
  readonly routines: {
    /** Start another routine, linked to this one as its parent. Journaled; deduplicated by key like any start. */
    start(workflow: string, request: StartRequest): Promise<string>;
    /** Cancel an owned child. The routine wait resolves only after its writers have stopped. */
    cancel(routineId: string, reason?: string): Promise<void>;
  };
  /** Journaled engine-clock time, for durable budget calculations. */
  now(): Promise<number>;
  /** Read a version of a document stored on this routine (the latest by default). Documents are artifacts; see `artifacts`. */
  document(name: string, version?: number): Promise<{ version: number; body: string } | null>;
  /** This routine's artifacts: immutable, versioned outputs of its states and agents. */
  readonly artifacts: Artifacts;
  /** This routine's agent sessions: to look back at, fork or resume. */
  readonly sessions: Sessions;
  /**
   * Say where this state is, for the dashboard: shown on the routine page and
   * on the state's node, until the routine moves on. `{ label, round, of,
   * phase }` reads as "label · round 2/3 · checking"; anything else is shown
   * as JSON. Not journaled; call it as often as it changes.
   */
  progress(value: Json): Promise<void>;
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
  /** A directory for this routine's files, e.g. what its agents write for it (made by `writeFile`; agents make it themselves). */
  readonly workDir: string;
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
  /** Pool slots held while the routine is in this state; it queues until they are free. */
  uses?: Uses<I, D>;
  /** Pools reserved separately for each session started in this state. These override matching state `uses`. */
  sessionUses?: Uses<I, D>;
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

export interface WorkflowDef<S extends string, I, D> {
  name: string;
  /** Optional version label recorded at each visit for replay diagnostics. */
  version?: string;
  title?: string;
  description?: string;
  input: z.ZodType<I>;
  data?: z.ZodType<D>;
  initial: NoInfer<S>;
  states: { [K in S]: StateDef<NoInfer<S>, I, D> };
  /** Human-readable title for a routine, e.g. from its input. */
  titleOf?: (input: I) => string;
  retry?: RetryPolicy;
  /** Pool slots held for the routine's whole life. */
  uses?: Uses<I, D>;
  on?: readonly EventHandler<NoInfer<S>, I, D>[];
  /**
   * Topics this workflow publishes with `ctx.publish`. Checked against the
   * loaded topics at startup and shown in the dashboard; when given,
   * publishing any other topic is an error.
   */
  emits?: readonly string[];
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
  for (const h of def.on ?? []) {
    if ((h.goto === undefined) === (h.cancel !== true)) throw new Error(`workflow ${def.name}: handler for ${h.event} needs exactly one of goto or cancel`);
    for (const st of [...(h.in ?? []), ...(h.goto === undefined ? [] : [h.goto])]) {
      if (!(st in def.states)) throw new Error(`workflow ${def.name}: handler for ${h.event} names unknown state ${st}`);
    }
  }
  return def;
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
  emits?: readonly string[];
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

export interface StartRequest {
  input: unknown;
  key?: string;
  title?: string;
  /** Higher goes first when routines queue for pool slots. Default 0. */
  priority?: number;
  /**
   * Only applies to ctx.routines.start. `true`: the child belongs to the visit
   * that started it; it is cancelled when the parent leaves that visit (moves
   * on, runs the state again from scratch, is moved by hand) or is cancelled.
   * `"routine"`: cancelled only with the parent, so it may outlive the state.
   */
  owned?: boolean | "routine";
  /**
   * With a key: if the open routine with that key has failed, cancel it and
   * start a new one, instead of returning it. For starts that mean "do this
   * again" (a card moved back to ready), not for ones that repeat on their own.
   */
  replaceFailed?: boolean;
  /**
   * The space to start the routine in. Only global triggers and the API may
   * choose; a trigger declared in a space starts routines in that space, and
   * a routine's children run in its space. Omitted: global (or the trigger's space).
   */
  space?: string;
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

export interface SpaceInfo {
  /** null: the routine is global. */
  name: string | null;
  settings: unknown;
  /**
   * How many items are open in "Needs you" for routines in this space (global
   * routines: global ones), read now. Wrap it in `ctx.step` to keep a replay
   * deciding the same way.
   */
  waitingOnYou(): number;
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
}

export function defineConfig(config: Config): Config {
  return config;
}

// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { z } from "zod";
import type { Duration } from "./duration.ts";
import type { SignalDef, TopicDef, WorkflowRef } from "./handles.ts";
import type { Json } from "./json.ts";
import type { Where } from "./match.ts";
import type { EventRecord, SessionRecord } from "./model.ts";
import type { PromptInput } from "./prompt.ts";
import type { DecisionRequest, DecisionResponse } from "./decision.ts";
import type { AgentSpec } from "../ports/runner.ts";
import type { ExecResult } from "../ports/system.ts";

/** Types shared by the workflow context and its callers. */

export interface Transition<S extends string> {
  to: S;
  reason?: string;
  /** The contract exit it leaves through; set by `ctx.exit`, kept on the transition's history entry. */
  exit?: string;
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
  /** Who answered (absent on answers from before this was recorded). */
  by?: string;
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

/** A partial payload shape; arrays match when they contain every listed element. */
export type WhereOf<P> = P extends readonly (infer E)[] ? readonly WhereOf<E>[]
  : P extends object ? { [K in keyof P]?: WhereOf<P[K]> } : P;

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
  event<P>(topic: TopicDef<P, unknown>, options?: { where?: WhereOf<NoInfer<P>>; timeout?: Duration; after?: number }): Promise<WaitResult<EventRecord & { payload: P }>>;
  /** @deprecated Pass the topic definition to infer the payload and filter types. */
  event<P = Json>(topic: string, options?: { where?: Where; timeout?: Duration; after?: number }): Promise<WaitResult<EventRecord & { payload: P }>>;
  /**
   * Wait for `rudimentary signal <routine> <name>` (or an API call) addressed to this routine.
   * With a schema, signals whose data does not match are refused (the CLI call fails) and the
   * value is the parsed data.
   */
  signal<T>(signal: SignalDef<T>, options?: { timeout?: Duration }): Promise<WaitResult<T>>;
  signal<T = Json>(name: string, options?: { timeout?: Duration; schema?: z.ZodType<T> }): Promise<WaitResult<T>>;
  sleep(duration: Duration): Promise<void>;
  until(at: Date | number): Promise<void>;
  file(path: string, options?: { timeout?: Duration }): Promise<WaitResult<string>>;
  process(pid: number, options?: { timeout?: Duration }): Promise<WaitResult<null>>;
  /** Wait for an agent session started with `ctx.agent.start` to end. */
  session(sessionId: string, options?: { timeout?: Duration }): Promise<WaitResult<SessionResult>>;
  /** Put an item on the human's dashboard and wait for a decision. Prefer `decision`, which says what went wrong and what each option does. */
  approval(request: ApprovalRequest): Promise<ApprovalResponse>;
  /**
   * Put a decision card on the dashboard: the reason (what went wrong; may not
   * be empty), the evidence as links, and every option with what it does.
   * The same wait as `approval` with the same title, so a routine parked on
   * one resumes on the other.
   */
  decision<O extends string>(request: DecisionRequest<O>): Promise<DecisionResponse<O>>;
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
export type AgentStart = Omit<AgentSpec, "resume" | "fork" | "prompt" | "workDir"> & {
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
  /**
   * Which of the state's declared agents (`StateDef.agents`) this session
   * is, by role. Kept as the session's `slot` tag. Loops and agent steps set
   * it; a state that declares one agent needs not.
   */
  slot?: string;
  /** Pools acquired for this session only, after any conversation wait; released only on confirmed exit. Do not also declare these in state `uses`. */
  uses?: string[];
  /** Warn once when pool admission takes this long; queueing has no execution deadline. */
  queueWarningAfter?: Duration;
};

/**
 * The context without `go`: what helpers shared between states take (and
 * `agentTurn`), so both a contracted state's `ctx` and a plain one fit.
 */
export type StateView<S extends string, I, D> = Omit<StateContext<S, I, D>, "go">;

export interface StateContext<S extends string, I, D> {
  readonly routine: { id: string; parentId: string | null; workflow: string; key: string | null; state: S; visit: number; space: string | null };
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
    /** Count this installation's sessions without confirmed exit. Journal this if it controls a state. */
    countOpen(filter?: { runner?: string; mode?: AgentSpec["mode"] }): number;
  };
  readonly routines: {
    /** Start another routine, linked to this one as its parent. Journaled; deduplicated by key like any start. */
    start<IIn>(workflow: WorkflowRef<IIn>, request: Omit<StartRequest, "input"> & { input: NoInfer<IIn> }): Promise<string>;
    /** @deprecated Pass the workflow definition to check the input type. */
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
  publish<P, PIn>(topic: TopicDef<P, PIn>, payload: NoInfer<PIn>): Promise<void>;
  /** @deprecated Pass the topic definition to check the payload type. */
  publish(topic: string, payload: Json): Promise<void>;
  notify(message: string): Promise<void>;
  log(message: string): Promise<void>;
  /**
   * Run a command (default limit two minutes; `timeoutMs` for a longer one).
   * Not journaled: a replay runs it again. Wrap a command with an effect
   * (a push, a PR, anything slow) in `step` so it runs once per visit.
   */
  exec(command: string, args: string[], options?: { cwd?: string; input?: string; timeoutMs?: number }): Promise<ExecResult>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, text: string): Promise<void>;
  /** Shell command an agent can run to send the named signal to this routine. */
  signalCommand(signal: string | { name: string }): string;
  /**
   * Shell command an agent runs, followed by a subcommand, to read this
   * instance without changing it (`… routine <id>`, `… visits <id>`; see
   * `rudimentary inspect --help`). It carries a read-only token when the server has one.
   */
  inspectCommand(): string;
  /**
   * Shell command an agent runs, followed by a subcommand, to use this
   * instance with full rights: start routines (`… run WORKFLOW --input …`),
   * send signals, publish events, and everything `inspect` reads (`… inspect …`).
   * It carries the full token when the server has one. Give it only to agents
   * that act for the person (the chat), never to ones that should only read.
   */
  cliCommand(): string;
  /** A directory for this routine's files, e.g. what its agents write for it (made by `writeFile`; agents make it themselves). */
  readonly workDir: string;
  go(to: S, reason?: string): Transition<S>;
}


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

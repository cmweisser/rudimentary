// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { Json } from "../core/json.ts";

/**
 * Which model a session uses. A string is strict: if that model is not
 * available, the start fails. `fallback` is tried in order instead;
 * `"default"` is the harness's own default model.
 */
export type ModelChoice = string | { id: string; fallback?: string[] };

/**
 * The runner could start none of the models a spec allowed. Not worth a
 * retry: the engine fails the routine at once, so it shows in "Needs you".
 */
export class ModelUnavailableError extends Error {
  override readonly name = "ModelUnavailableError";
}

/** What a workflow asks for when it wants an agent session. */
export interface AgentSpec {
  /** Harness profile, e.g. "claude" or "pi". */
  profile: string;
  description: string;
  prompt?: string;
  cwd?: string;
  /** Run in a git worktree of `cwd`. */
  worktree?: boolean;
  /** Several repositories, one worktree each. */
  repos?: string[];
  /** Repositories (or any directories) the agent may read but not change. Runners without a sandbox ignore it. */
  read?: string[];
  /** Extra writable directories scoped to this session (e.g. one research lane's archive). */
  write?: string[];
  /** The routine's work directory (files its agents write for it); set by the engine, not by workflows. */
  workDir?: string;
  /**
   * interactive: the session stays open for the human to take over.
   * batch: the prompt runs to its end and the session exits.
   */
  mode: "interactive" | "batch";
  /** Runner-specific grouping, e.g. the tmux session to open a window in. */
  group?: string;
  /** The model to run. A resume or fork keeps its source's model unless given one. */
  model?: ModelChoice;
  /**
   * The handle of an earlier session of this runner: continue its
   * conversation, in its directory, with `prompt` as the next message.
   * `profile`, `cwd`, `worktree` and `repos` do not apply then.
   */
  resume?: Json;
  /**
   * The handle of an earlier, ended session of this runner: start a new
   * conversation branched from its conversation, in its directory, with
   * `prompt` as the next message. The source is left as it was.
   */
  fork?: Json;
}

export interface SessionStatus {
  status: "starting" | "active" | "ended" | "unknown";
  exitCode: number | null;
  /** A message the agent sent that the human has not seen yet. */
  attention: { message: string; at: number } | null;
  /** How the human gets to the session (or takes it over), e.g. `ais select abc123`. */
  attachHint: string | null;
  /** A refined handle to persist, e.g. once the runner learned the session id. */
  ref?: Json;
  /** The model it runs ("default": the harness's own), once the runner knows. */
  model?: string;
  /** The model the start asked for, before any fallback. */
  modelRequested?: string | null;
  /** The directory it runs in (its worktree, if it has one). */
  cwd?: string | null;
  /** What it used, once it has ended and the runner can tell. */
  usage?: SessionUsage | null;
}

/**
 * What a session used, from the harness's own records: tokens, the size of
 * its last prompt (context), and a cost only where the harness records one.
 */
export interface SessionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  context: number;
  messages: number;
  costUsd: number | null;
}

/**
 * Driven port: something that runs agent sessions. The first adapter wraps
 * `ais run` in tmux; containers or systemd units would be others.
 */
export interface AgentRunner {
  readonly name: string;
  /** False for batch-only runners. */
  readonly supportsInteractive?: boolean;
  /** Start a session. The returned handle must be JSON; it is persisted. */
  start(spec: AgentSpec): Promise<Json>;
  /** Status of many sessions at once, so one poll serves every routine. */
  status(refs: Json[]): Promise<SessionStatus[]>;
  /** Stop a session. Optional: a runner that cannot leaves the session running. */
  stop?(ref: Json): Promise<void>;
  /**
   * The session's conversation so far, as readable text; `null` if there is
   * none (yet). Optional: the dashboard shows it when the runner has it.
   */
  transcript?(ref: Json): Promise<string | null>;
  /**
   * The same conversation as turns, with tool calls and results whole (the
   * text form may cut them short); `null` where the runner cannot read it.
   * Optional: the dashboard falls back to `transcript`.
   */
  conversation?(ref: Json): Promise<Conversation | null>;
  /**
   * What a routine may switch an agent to (`RoutineRecord.agentOverrides`):
   * the harnesses with the models offered for each, and the profiles with
   * their harness and family. Optional: a runner without it takes no
   * overrides.
   */
  choices?(): AgentChoices;
}

/**
 * The harnesses and models a runner offers, and its profiles. Profiles of one
 * family give an agent the same tools and mounts on different harnesses
 * (`claude-research`, `pi-research`): switching an agent's harness picks its
 * family's profile for the new one.
 */
export interface AgentChoices {
  harnesses: { name: string; models: string[] }[];
  profiles: { name: string; harness: string; family: string }[];
}

export type ConversationItem =
  | { kind: "text"; text: string }
  | { kind: "call"; name: string; input: Json }
  | { kind: "result"; text: string; error: boolean };

/** Turns of a conversation, oldest first. `at`: when the turn began (ISO), where known. */
export type Conversation = { who: "you" | "agent"; at: string | null; items: ConversationItem[] }[];

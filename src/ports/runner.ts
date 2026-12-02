import type { Json } from "../core/json.ts";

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
  /**
   * interactive: the session stays open for the human to take over.
   * batch: the prompt runs to its end and the session exits.
   */
  mode: "interactive" | "batch";
  /** Runner-specific grouping, e.g. the tmux session to open a window in. */
  group?: string;
  /**
   * The handle of an earlier session of this runner: continue its
   * conversation, in its directory, with `prompt` as the next message.
   * `profile`, `cwd`, `worktree` and `repos` do not apply then.
   */
  resume?: Json;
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
}

/**
 * Driven port: something that runs agent sessions. The first adapter wraps
 * `ais run` in tmux; containers or systemd units would be others.
 */
export interface AgentRunner {
  readonly name: string;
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
}

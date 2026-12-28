// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { blocks, defineModule, defineSignal, defineWorkflow, renderParts, z, type Duration } from "../../sdk/index.ts";

/**
 * Chat: a conversation with an agent harness (claude, pi, any ais profile)
 * from the dashboard, in a space, in that space's repositories (in a
 * worktree of its own, or in place), or in a scratch directory when no repo
 * is picked. Each message is one headless batch turn that resumes the same
 * conversation, so between messages nothing runs and nothing holds a slot.
 * The agent has the full harness (its skills, `gh`, the repos) and the
 * rudimentary CLI with full rights (`ctx.cliCommand()`): it reads the
 * instance with `inspect`, and starts routines and sends signals when the
 * person asks it to.
 *
 *   turn (agent) ─replied/stopped/failed─► idle ─message─► turn
 *                                            └─closed─► done
 *
 * It supersedes the read-only `ask` workflow: the dashboard's Ask entry points
 * (⌘K, "ask why", "ask about this state") start a chat with the same context.
 * Enable it with `modules: [chat({ harnesses, repos })]`. See docs/design-chat.md.
 */

export const CHAT_WORKFLOW = "chat";

/** A harness the person may pick, with the models offered for it. */
export interface ChatHarness {
  /** The ais profile, e.g. "claude" or "pi". */
  profile: string;
  /** Shown instead of the profile. */
  label?: string;
  /** Model ids or aliases the harness accepts, e.g. "opus"; "default" is the harness's own choice. The first is preselected. */
  models: string[];
  /** The runner for this one, e.g. "local" (then `profile` names a local agent profile); the chat's runner otherwise. */
  runner?: string;
}

export const DEFAULT_HARNESSES: ChatHarness[] = [{ profile: "claude", models: ["default", "opus", "sonnet", "haiku"] }];

export interface ChatOptions {
  /** The harnesses and models offered; the first is the default. Default: claude with its aliases. */
  harnesses?: ChatHarness[];
  /** Old input profile names, still accepted but not offered in the picker. */
  profileAliases?: Record<string, string>;
  /** Each space's repositories by short name (`{ acme: { backend: "/home/me/git/backend" } }`): a chat works in the ones picked. */
  repos?: Record<string, Record<string, string>>;
  /** Pools each turn takes a slot of, e.g. "agents". Default none. */
  pool?: string | string[];
  /** The runner; the config's default otherwise. */
  runner?: string;
  /** How long one turn may run before it is stopped. Default 2h. */
  timeout?: Duration;
  /** How long the conversation stays open without a message. Default 30d. */
  idle?: Duration;
}

/** What the person was looking at when they started the chat; all optional. The same fields as an ask's. */
export const ChatContext = z.object({
  routineId: z.string().min(1).optional(),
  visit: z.number().int().positive().optional(),
  workflow: z.string().min(1).optional(),
  state: z.string().min(1).optional(),
  field: z.string().min(1).optional(),
  space: z.string().min(1).optional(),
});
export type ChatContext = z.infer<typeof ChatContext>;

/** One message of the person's and how its turn went. */
export const ChatMessage = z.object({
  text: z.string(),
  /** When it was sent (null for the first: the routine's start). */
  at: z.number().nullable(),
  /** The model asked for (null: the harness's default, or the conversation's). */
  model: z.string().nullable(),
  session: z.string().nullable(),
  /** replied: the turn ran to its end; stopped: the person stopped it; failed: it crashed or ran out of time. */
  status: z.enum(["replied", "stopped", "failed"]),
  /** Why it failed, for the person. */
  note: z.string().nullable(),
  endedAt: z.number(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

const Pending = z.object({ text: z.string().min(1), at: z.number(), model: z.string().nullable() });

export const ChatData = z.object({
  messages: z.array(ChatMessage).default([]),
  /** A message waiting for its turn. */
  pending: Pending.nullable().default(null),
  /** The conversation's last session: the next turn resumes it. Null until a turn started one. */
  session: z.string().nullable().default(null),
});

/** The next message: the dashboard's message box, or `rudimentary signal <id> message --data '{"text":"…"}'`. */
export const messageSignal = defineSignal({
  name: "message",
  description: "The person's next message in the conversation",
  schema: z.object({ text: z.string().min(1).max(20_000), model: z.string().min(1).optional() }),
});
/** Stop the turn that is running; the conversation stays open. */
export const stopSignal = defineSignal({ name: "stop", description: "Stop the agent's turn", schema: z.object({}).default({}) });
/** End the conversation. */
export const closeSignal = defineSignal({ name: "close", description: "Close the conversation", schema: z.object({}).default({}) });

type State = "turn" | "idle" | "done";

/** The marker between the instructions and the person's first message: the dashboard shows only what follows it. */
export const MESSAGE_MARKER = "<!-- the person's message -->";

/** The context as sentences for the prompt. */
export function contextText(c: ChatContext): string {
  const lines = [
    c.routineId && `- routine \`${c.routineId}\`${c.visit ? `, visit #${String(c.visit)}` : ""} (\`{{cli}} inspect routine ${c.routineId}\`)`,
    c.workflow && `- workflow \`${c.workflow}\`${c.state ? `, state \`${c.state}\`` : ""}${c.field ? `, data field \`${c.field}\`` : ""}`,
    !c.workflow && c.state && `- state \`${c.state}\``,
    !c.workflow && c.field && `- data field \`${c.field}\``,
  ].filter((l): l is string => typeof l === "string" && l !== "");
  return lines.length ? `They started this chat while looking at:\n${lines.join("\n")}` : "";
}

const FIRST = `You are in a chat with a person, started from the dashboard of rudimentary, the durable workflow engine that runs their flows (routines move through the states of workflows, run agent sessions like you, and wait for people). They read your replies in the dashboard, one turn at a time: each of their messages starts a turn, and your last message of the turn is shown as your reply. There is no one at a terminal; nothing you print elsewhere is seen.

## Where you are

{{place}}

## Rudimentary

\`{{cli}}\` followed by a subcommand uses the running instance{{space}}:

- Read: \`{{cli}} inspect --help\` lists everything; \`inspect workflows\`, \`inspect workflow NAME\` (its states and the JSON Schema of its input), \`inspect routines --status active\`, \`inspect routine ID\`, \`inspect attention\`, \`inspect transcript SESSION\`, \`inspect source PATH --repo R\`.
- Act: \`{{cli}} run WORKFLOW --space S --input-file FILE\` starts a routine (write the input as JSON to a file first; \`inspect workflow NAME\` says what it takes) and prints its id; \`{{cli}} signal ROUTINE NAME --data-file FILE\` sends a signal (\`{{cli}} show ROUTINE\` says which ones it waits for); \`{{cli}} emit TOPIC JSON --space S\` publishes an event.

Read freely. Act (start, signal, emit) only when the person asked for it or agreed to it in this conversation, and say exactly what you did. Starting a routine can start agents, move tickets and open PRs.

Link what you mention so the person can open it: a routine \`[title](#/routines/ID)\`, one visit \`#/routines/ID?visit=N\`, a workflow \`#/workflows/NAME\` (\`?state=S\`, \`?field=F\`).

## How to reply

Markdown. Lead with the answer; be as short as the question allows. If you need a decision from the person, ask it plainly and end your turn: they answer in their next message. Do not send \`ais notify\`: the dashboard shows your reply.

{{context}}

${MESSAGE_MARKER}

{{message}}`;

const b = blocks<State, z.infer<typeof ChatInputBase>, z.infer<typeof ChatData>>();

const ChatInputBase = z.object({
  message: z.string().min(1).max(20_000).describe("The first message"),
  context: ChatContext.default({}),
  profile: z.string().min(1).optional().describe("The harness (ais profile); default: the first one offered"),
  model: z.string().min(1).optional().describe("The model; default: the harness's own"),
  repos: z.array(z.string().min(1)).default([]).describe("The space's repos to work in, by short name; none: a scratch directory"),
  worktree: z.boolean().default(true).describe("In a git worktree of its own (with repos)"),
});

/** The choices the dashboard offers, in the input schema's `x-chat` (so `GET /api/workflows` carries them). */
export function chatChoices(o: ChatOptions = {}) {
  return { harnesses: o.harnesses ?? DEFAULT_HARNESSES, repos: o.repos ?? {} };
}

const recorded = z.object({ messages: z.array(ChatMessage).min(1), pending: z.null() });

/** The `chat` workflow. */
export function chatWorkflow(o: ChatOptions = {}) {
  const pools = o.pool === undefined ? [] : typeof o.pool === "string" ? [o.pool] : o.pool;
  const choices = chatChoices(o);
  const profiles = choices.harnesses.map((h) => h.profile);
  const profileOf = (p: string) => Object.hasOwn(o.profileAliases ?? {}, p) ? (o.profileAliases?.[p] ?? p) : p;
  const input = ChatInputBase.refine((i) => i.profile === undefined || profiles.includes(profileOf(i.profile)), { error: `profile must be one of ${profiles.join(", ")}`, path: ["profile"] }).meta({ "x-chat": choices });
  return defineWorkflow({
    name: CHAT_WORKFLOW,
    title: "Chat",
    description: "A conversation with an agent in a space's repos: plan, break down tickets, change flows, start routines",
    input,
    data: ChatData,
    initial: "turn",
    titleOf: (i) => firstLine(i.message, 90),
    states: {
      turn: b.state({
        title: "Agent's turn",
        description: "One headless turn of the harness: the first starts the conversation, later ones resume it",
        contract: {
          reads: ["input.message", "input.context", "input.profile", "input.model", "input.repos", "input.worktree", "data.pending", "data.session", "data.messages"],
          writes: ["messages", "pending", "session"],
          exits: {
            replied: { to: "idle", label: "the agent's turn ran to its end", ensures: recorded },
            stopped: { to: "idle", label: "the person stopped the turn", ensures: recorded },
            failed: { to: "idle", label: "the turn crashed or ran out of time", ensures: recorded },
          },
        },
        async run(ctx) {
          const msg = ctx.data.pending ?? { text: ctx.input.message, at: null, model: ctx.input.model ?? null };
          const resume = ctx.data.session ?? undefined;
          const profile = profileOf(ctx.input.profile ?? profiles[0] ?? "claude");
          const runner = choices.harnesses.find((h) => h.profile === profile)?.runner ?? o.runner;
          const description = `chat: ${firstLine(ctx.input.message, 60)}`;
          let place: Record<string, unknown> = {};
          let prompt: ReturnType<typeof renderParts> | string = msg.text;
          if (resume === undefined) {
            const where = await placeOf(ctx, o);
            place = where.spec;
            const space = ctx.space.name === null ? "" : ` (this chat is in space \`${ctx.space.name}\`; pass \`--space ${ctx.space.name}\` to \`run\` and \`emit\` unless the person names another)`;
            prompt = renderParts("chat", FIRST, {
              place: where.text,
              cli: ctx.cliCommand(),
              space,
              context: { value: contextText(ctx.input.context).replaceAll("{{cli}}", ctx.cliCommand()), source: "the page they started from" },
              message: { value: msg.text, source: "the person's message" },
            });
          }
          // Registered before the agent starts: a stop sent during the turn ends it.
          const stop = ctx.wait.signal(stopSignal);
          stop.catch(() => undefined);
          const session = await ctx.agent.start({
            profile,
            mode: "batch",
            description,
            prompt,
            ...place,
            ...(resume === undefined ? {} : { resume }),
            ...(msg.model === null || msg.model === "default" ? {} : { model: msg.model }),
            ...(runner === undefined || resume !== undefined ? {} : { runner }),
            ...(pools.length ? { uses: pools } : {}),
            tags: { role: "chat" },
          });
          const ended = ctx.wait.session(session, { timeout: o.timeout ?? "2h" });
          ended.catch(() => undefined);
          // Which came first is journaled, so a replay takes the same branch even when both have happened since.
          const first = await ctx.step(`turn race:${session}`, () => Promise.race([ended.then(() => "ended" as const), stop.then(() => "stop" as const)]));
          let status: ChatMessage["status"] = "replied";
          let note: string | null = null;
          if (first === "stop") {
            await ctx.agent.stop(session);
            await ctx.wait.session(session, { timeout: "30s" });
            status = "stopped";
          } else {
            const end = await ended;
            if (end.timedOut) {
              await ctx.agent.stop(session);
              await ctx.wait.session(session, { timeout: "30s" });
              status = "failed";
              note = `it ran longer than ${String(o.timeout ?? "2h")} and was stopped`;
            } else if (end.value.exitCode !== 0 && end.value.exitCode !== null) {
              status = "failed";
              note = `its session ended with exit code ${String(end.value.exitCode)}`;
            }
          }
          const m: ChatMessage = { text: msg.text, at: msg.at, model: msg.model, session, status, note, endedAt: await ctx.now() };
          // A conversation exists once a turn ran (even one that was stopped); a crashed first turn starts afresh next time.
          const next = status === "failed" && resume === undefined ? null : session;
          const exit = status === "replied" ? "replied" : status === "stopped" ? "stopped" : "failed";
          await ctx.patch({ messages: [...ctx.data.messages, m], pending: null, session: next });
          return ctx.exit(exit);
        },
      }),
      idle: b.state({
        title: "Your turn",
        description: "Waits for the person's next message; closes when they close it or after a quiet while",
        contract: {
          writes: ["pending"],
          exits: {
            message: { to: "turn", label: "the person sent a message", ensures: z.object({ pending: Pending }) },
            closed: { to: "done", label: "closed, or no message for a while" },
          },
        },
        async run(ctx) {
          const sent = ctx.wait.signal(messageSignal, { timeout: o.idle ?? "30d" });
          const close = ctx.wait.signal(closeSignal);
          sent.catch(() => undefined);
          close.catch(() => undefined);
          const first = await ctx.step("idle race", () => Promise.race([sent.then(() => "message" as const), close.then(() => "close" as const)]));
          if (first === "close") return ctx.exit("closed");
          const r = await sent;
          if (r.timedOut) return ctx.exit("closed");
          await ctx.patch({ pending: { text: r.value.text, at: await ctx.now(), model: r.value.model ?? null } });
          return ctx.exit("message");
        },
      }),
      done: { terminal: true, title: "Closed" },
    },
  });
}

/** The first line of a message, at most `n` characters. */
function firstLine(text: string, n: number): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
}

/** Where the conversation runs: the picked repos (in worktrees, or in place), or a scratch directory. */
async function placeOf(
  ctx: { input: { repos: string[]; worktree: boolean }; space: { name: string | null }; workDir: string; step(name: string, fn: () => Promise<null>): Promise<null>; writeFile(path: string, text: string): Promise<void> },
  o: ChatOptions,
): Promise<{ spec: { cwd?: string; worktree?: boolean; repos?: string[]; read?: string[] }; text: string }> {
  const known = ctx.space.name === null ? {} : (o.repos?.[ctx.space.name] ?? {});
  const unknown = ctx.input.repos.filter((r) => !(r in known));
  if (unknown.length) {
    const names = Object.keys(known);
    throw new Error(`unknown repo ${unknown.join(", ")}${ctx.space.name === null ? " (this chat is in no space)" : ` in space ${ctx.space.name}`}${names.length ? `; it has ${names.join(", ")}` : ""}`);
  }
  const paths = ctx.input.repos.map((r) => known[r] ?? r);
  const list = ctx.input.repos.map((r) => `\`${r}\` (${known[r] ?? r})`).join(", ");
  if (paths.length === 0) {
    const cwd = `${ctx.workDir}/chat`;
    await ctx.step("workdir", async () => {
      await ctx.writeFile(`${cwd}/README.md`, "The chat agent's scratch directory.\n");
      return null;
    });
    return { spec: { cwd, worktree: false }, text: "A scratch directory of this chat's own; no repository was picked. Write files here if you need any." };
  }
  if (!ctx.input.worktree) {
    const [cwd] = paths;
    const others = paths.slice(1);
    return {
      spec: { cwd: cwd ?? "", worktree: false, ...(others.length ? { read: others } : {}) },
      text: `In the person's own checkout of ${list}, not a worktree: they may have work in progress there. Do not commit, switch branches or discard changes unless they ask.${others.length ? ` The other repos are at ${others.join(", ")}.` : ""}`,
    };
  }
  if (paths.length === 1) return { spec: { cwd: paths[0] ?? "", worktree: true }, text: `A git worktree of ${list}, on a branch of its own. Commit there when the work is worth keeping; push or open a PR only when the person asks.` };
  return { spec: { repos: paths, worktree: true }, text: `Git worktrees of ${list}, side by side, each on a branch of its own. Commit when the work is worth keeping; push or open PRs only when the person asks.` };
}

/** The module: the `chat` workflow, with its harnesses, models, repos and pools. */
export function chat(o: ChatOptions = {}) {
  return defineModule({ name: "chat", workflows: [chatWorkflow(o)] });
}

export default chat();

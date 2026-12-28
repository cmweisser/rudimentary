// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { parseConversation } from "../../core/conversation.ts";
import type { Conversation, SessionUsage } from "../../ports/runner.ts";

export type HarnessName = "claude" | "pi";

/** How a turn continues the conversation: a new one, the same one, or a branch of another. */
export type Continuation = { kind: "new"; id: string } | { kind: "resume"; id: string } | { kind: "fork"; from: string; id: string };

/**
 * The harness's arguments for one headless turn. The prompt comes on stdin;
 * the output is the harness's event stream (JSON lines) on stdout. We choose
 * the conversation's id, so nothing has to be read back to know it.
 */
export function harnessArgs(harness: HarnessName, c: Continuation, model: string | undefined, extra: string[]): string[] {
  const m = model && model !== "default" ? ["--model", model] : [];
  if (harness === "claude") {
    const conv =
      c.kind === "new" ? ["--session-id", c.id] : c.kind === "resume" ? ["--resume", c.id] : ["--resume", c.from, "--fork-session", "--session-id", c.id];
    // Permissions: the sandbox (or the host profile's choice to run without one) is the boundary, not prompts nobody answers.
    return ["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", ...conv, ...m, ...extra];
  }
  const conv = c.kind === "fork" ? ["--fork", c.from, "--session-id", c.id] : ["--session-id", c.id];
  return ["-p", "--mode", "json", ...conv, ...m, ...extra];
}

/** What one turn's event stream says: the conversation, the model, the usage, and how it ended. */
export interface TurnEvents {
  conversation: Conversation;
  model: string | null;
  usage: SessionUsage | null;
  /** The harness's own verdict, where it gives one (claude's `result`): an error even with exit 0. */
  error: string | null;
}

/**
 * Read a turn's event stream. `prompt` is what the turn was sent: claude's
 * stream does not repeat it, pi's does (and then it is not added twice).
 */
export function readEvents(harness: HarnessName, jsonl: string, prompt: string | null, at: string | null): TurnEvents {
  const lines = jsonl
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        const v: unknown = JSON.parse(l);
        return isObj(v) ? [v] : [];
      } catch {
        return [];
      }
    });
  return harness === "claude" ? readClaude(lines, prompt, at) : readPi(lines, prompt, at);
}

function readClaude(lines: Obj[], prompt: string | null, at: string | null): TurnEvents {
  let model: string | null = null;
  let usage: SessionUsage | null = null;
  let error: string | null = null;
  let context = 0;
  let messages = 0;
  const convo: string[] = [];
  if (prompt !== null) convo.push(JSON.stringify({ type: "user", timestamp: at, message: { role: "user", content: prompt } }));
  for (const e of lines) {
    if (e["type"] === "system" && e["subtype"] === "init" && typeof e["model"] === "string") model = e["model"];
    if (e["type"] === "assistant" || e["type"] === "user") {
      convo.push(JSON.stringify(e));
      if (e["type"] === "assistant") {
        messages++;
        const u = isObj(e["message"]) && isObj(e["message"]["usage"]) ? e["message"]["usage"] : null;
        if (u) context = num(u["input_tokens"]) + num(u["cache_read_input_tokens"]) + num(u["cache_creation_input_tokens"]);
      }
    }
    if (e["type"] === "result") {
      const u = isObj(e["usage"]) ? e["usage"] : {};
      usage = {
        input: num(u["input_tokens"]),
        output: num(u["output_tokens"]),
        cacheRead: num(u["cache_read_input_tokens"]),
        cacheWrite: num(u["cache_creation_input_tokens"]),
        context,
        messages,
        costUsd: typeof e["total_cost_usd"] === "number" ? e["total_cost_usd"] : null,
      };
      if (e["is_error"] === true) error = typeof e["result"] === "string" && e["result"] ? e["result"] : typeof e["subtype"] === "string" ? e["subtype"] : "error";
    }
  }
  return { conversation: parseConversation(convo.join("\n")), model, usage, error };
}

function readPi(lines: Obj[], prompt: string | null, at: string | null): TurnEvents {
  let model: string | null = null;
  let total: SessionUsage | null = null;
  const convo: string[] = [];
  let sawUser = false;
  for (const e of lines) {
    if (e["type"] !== "message_end" || !isObj(e["message"])) continue;
    const msg = e["message"];
    const ts = typeof msg["timestamp"] === "number" ? new Date(msg["timestamp"]).toISOString() : at;
    if (msg["role"] === "user") sawUser = true;
    convo.push(JSON.stringify({ type: "message", timestamp: ts, message: msg }));
    if (msg["role"] === "assistant") {
      if (typeof msg["model"] === "string") model = typeof msg["provider"] === "string" ? `${msg["provider"]}/${msg["model"]}` : msg["model"];
      const u = isObj(msg["usage"]) ? msg["usage"] : {};
      const cost = isObj(u["cost"]) && typeof u["cost"]["total"] === "number" ? u["cost"]["total"] : null;
      const t: SessionUsage = total ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, context: 0, messages: 0, costUsd: null };
      total = {
        input: t.input + num(u["input"]),
        output: t.output + num(u["output"]),
        cacheRead: t.cacheRead + num(u["cacheRead"]),
        cacheWrite: t.cacheWrite + num(u["cacheWrite"]),
        context: num(u["input"]) + num(u["cacheRead"]) + num(u["cacheWrite"]),
        messages: t.messages + 1,
        costUsd: cost === null ? t.costUsd : (t.costUsd ?? 0) + cost,
      };
    }
  }
  if (!sawUser && prompt !== null) convo.unshift(JSON.stringify({ type: "message", timestamp: at, message: { role: "user", content: prompt } }));
  // pi's stream has no verdict of its own; its exit code says it.
  return { conversation: parseConversation(convo.join("\n")), model, usage: total, error: null };
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" ? v : 0);

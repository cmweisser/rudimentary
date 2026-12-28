// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { Json } from "./json.ts";
import type { Conversation, ConversationItem } from "../ports/runner.ts";

/**
 * A claude or pi conversation file (JSONL), read into turns: what was asked,
 * what was said, which tools ran with what, and what they returned, all of
 * it. `ais log --full` prints the same conversation but cuts every tool call
 * and result to one line of 160 characters; the dashboard wants the rest.
 * Lines it does not know (metadata, thinking, attachments) are skipped.
 */
export function parseConversation(jsonl: string): Conversation {
  const turns: Conversation = [];
  const turn = (who: "you" | "agent", at: string | null) => {
    const last = turns.at(-1);
    if (last?.who === who) return last;
    const t = { who, at, items: [] as ConversationItem[] };
    turns.push(t);
    return t;
  };
  /** A tool's result belongs with the agent's turn that called it. */
  const resultTurn = (at: string | null) => turns.at(-1) ?? turn("agent", at);
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(e)) continue;
    const at = typeof e["timestamp"] === "string" ? e["timestamp"] : null;
    const msg = isObj(e["message"]) ? e["message"] : null;
    if (!msg) continue;
    if (e["type"] === "message") {
      // pi
      const role = msg["role"];
      const blocks = contentBlocks(msg["content"]);
      if (role === "toolResult") {
        const text = blocks.filter((b) => b["type"] === "text").map((b) => str(b["text"])).join("\n");
        resultTurn(at).items.push({ kind: "result", text, error: msg["isError"] === true });
        continue;
      }
      if (role !== "user" && role !== "assistant") continue;
      for (const b of blocks) {
        if (b["type"] === "text" && str(b["text"]).trim()) turn(role === "user" ? "you" : "agent", at).items.push({ kind: "text", text: str(b["text"]).trim() });
        if (b["type"] === "toolCall") turn("agent", at).items.push({ kind: "call", name: str(b["name"]), input: toJson(b["arguments"]) });
      }
      continue;
    }
    // claude
    const type = e["type"];
    if (e["isMeta"] === true || (type !== "user" && type !== "assistant")) continue;
    const who = type === "user" ? "you" : "agent";
    for (const b of contentBlocks(msg["content"])) {
      if (b["type"] === "text" && str(b["text"]).trim()) turn(who, at).items.push({ kind: "text", text: str(b["text"]).trim() });
      else if (b["type"] === "tool_use") turn("agent", at).items.push({ kind: "call", name: str(b["name"]), input: toJson(b["input"]) });
      else if (b["type"] === "tool_result") resultTurn(at).items.push({ kind: "result", text: resultText(b["content"]), error: b["is_error"] === true });
    }
  }
  return turns.filter((t) => t.items.length > 0);
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

function contentBlocks(c: unknown): Obj[] {
  if (typeof c === "string") return [{ type: "text", text: c }];
  return Array.isArray(c) ? c.filter(isObj) : [];
}

function resultText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c))
    return c
      .filter(isObj)
      .map((p) => (p["type"] === "text" ? str(p["text"]) : p["type"] === "image" ? "[image]" : ""))
      .filter(Boolean)
      .join("\n");
  return c === undefined || c === null ? "" : JSON.stringify(c);
}

function toJson(v: unknown): Json {
  return v === undefined ? null : (JSON.parse(JSON.stringify(v)) as Json);
}

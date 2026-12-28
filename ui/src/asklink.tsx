// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { Workflow } from "./api.ts";
import { to } from "./route.ts";
import { useLive } from "./ui.tsx";

/**
 * Links into Ask from other pages: "ask why", "ask about this state". Where
 * the chat workflow is loaded they start a chat (chat.tsx), which supersedes
 * the read-only ask (ask.tsx); otherwise an ask.
 */

export const ASK = "ask";
export const CHAT = "chat";

/** What the person was looking at; mirrors the module's `AskContext`. */
export interface AskContext {
  routineId?: string;
  visit?: number;
  workflow?: string;
  state?: string;
  field?: string;
  space?: string;
}

/** Where asking goes: a chat where the chat workflow is loaded, else an ask; null where neither is. */
export function useAskTarget(): typeof CHAT | typeof ASK | null {
  const wfs = useLive<Workflow[]>("/api/workflows").data ?? [];
  return wfs.some((w) => w.name === CHAT) ? CHAT : wfs.some((w) => w.name === ASK) ? ASK : null;
}

export function useAskEnabled(): boolean {
  return useAskTarget() !== null;
}

/** `#/chat?…` (or `#/ask?…`) with the context in the URL. */
export function askHref(c: AskContext, target: typeof CHAT | typeof ASK = CHAT): string {
  const q = new URLSearchParams();
  if (c.routineId) q.set("routine", c.routineId);
  if (c.visit !== undefined) q.set("visit", String(c.visit));
  if (c.workflow) q.set("workflow", c.workflow);
  if (c.state) q.set("state", c.state);
  if (c.field) q.set("field", c.field);
  return to(`/${target}${q.size ? `?${q.toString()}` : ""}`);
}

/** "Ask about this": shown where the ask workflow is enabled. */
export function AskLink({ context, label = "ask about this", className = "button" }: { context: AskContext; label?: string; className?: string }) {
  const target = useAskTarget();
  if (target === null) return null;
  return (
    <a className={className} href={askHref(context, target)} title={target === CHAT ? "Chat with an agent about this; it reads the real data and acts when you ask" : "Ask an agent about this, from the real data (read-only); it answers with links to its sources"}>
      {label}
    </a>
  );
}

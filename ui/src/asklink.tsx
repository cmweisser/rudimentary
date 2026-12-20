import type { Workflow } from "./api.ts";
import { to } from "./route.ts";
import { useLive } from "./ui.tsx";

/**
 * Links into Ask from other pages, apart from the Ask pages themselves
 * (ask.tsx), which reach the change workflow and through it the contract
 * views that link back here.
 */

export const ASK = "ask";

/** What the person was looking at; mirrors the module's `AskContext`. */
export interface AskContext {
  routineId?: string;
  visit?: number;
  workflow?: string;
  state?: string;
  field?: string;
  space?: string;
}

export function useAskEnabled(): boolean {
  return useLive<Workflow[]>("/api/workflows").data?.some((w) => w.name === ASK) ?? false;
}

/** `#/ask?…` with the context in the URL. */
export function askHref(c: AskContext): string {
  const q = new URLSearchParams();
  if (c.routineId) q.set("routine", c.routineId);
  if (c.visit !== undefined) q.set("visit", String(c.visit));
  if (c.workflow) q.set("workflow", c.workflow);
  if (c.state) q.set("state", c.state);
  if (c.field) q.set("field", c.field);
  return to(`/ask${q.size ? `?${q.toString()}` : ""}`);
}

/** "Ask about this": shown where the ask workflow is enabled. */
export function AskLink({ context, label = "ask about this", className = "button" }: { context: AskContext; label?: string; className?: string }) {
  if (!useAskEnabled()) return null;
  return (
    <a className={className} href={askHref(context)} title="Ask an agent about this, from the real data (read-only); it answers with links to its sources">
      {label}
    </a>
  );
}

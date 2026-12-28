// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { Json, Routine } from "./api.ts";
import { ago } from "./ui.tsx";

export function field(v: Json | undefined, key: string): string {
  const x = v && typeof v === "object" && !Array.isArray(v) ? v[key] : undefined;
  return typeof x === "string" ? x : "";
}

/** What a routine waits on, in a few words. */
export function waitLabel(w: Routine["waiting"][number]): string {
  const spec = (w.spec ?? {}) as Record<string, Json>;
  switch (w.kind) {
    case "approval":
      return "your decision";
    case "input":
      return "your answers";
    case "review":
      return "your review";
    case "routine":
      return `routine ${field(spec, "routineId")}`;
    case "slot": {
      const reason = field(w.progress ?? undefined, "reason");
      const pos = w.progress && typeof w.progress === "object" && !Array.isArray(w.progress) ? w.progress["position"] : undefined;
      return `a slot${typeof pos === "number" ? ` (#${String(pos)} in line)` : ""}${reason ? `: ${reason}` : ""}`;
    }
    case "manual":
      return "a manual move";
    case "timer":
      return `timer, ${ago(w.dueAt)}`;
    case "event": {
      return spec["topic"] === "routine.signal" ? `signal “${field(spec["where"], "name")}”` : `event ${field(spec, "topic")}`;
    }
    case "session":
      return "agent session to end";
    case "file":
      return `file ${field(spec, "path")}`;
    default:
      return w.kind;
  }
}

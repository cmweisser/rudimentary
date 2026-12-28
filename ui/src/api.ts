// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
/** Talking to the server: requests, the change stream, and the shapes it answers with (from `shapes.ts`). */

import type { Json } from "./shapes.ts";

export type * from "./shapes.ts";

/** `ctx.progress` as one line: "label · round 2/3 · phase" for that shape, JSON otherwise; null for nothing. */
export function progressText(p: Json): string | null {
  if (p === null) return null;
  if (typeof p !== "object" || Array.isArray(p)) return JSON.stringify(p);
  const { label, round, of, phase, ...rest } = p;
  const parts: string[] = [];
  if (typeof label === "string") parts.push(label);
  if (typeof round === "number") parts.push(typeof of === "number" ? `round ${String(round)}/${String(of)}` : `round ${String(round)}`);
  if (typeof phase === "string") parts.push(phase);
  for (const [k, v] of Object.entries(rest)) parts.push(`${k} ${typeof v === "string" ? v : JSON.stringify(v)}`);
  return parts.length ? parts.join(" · ") : null;
}

function token(): string | null {
  const fromHash = new URLSearchParams(location.hash.split("?")[1] ?? "").get("token");
  try {
    if (fromHash) sessionStorage.setItem("rudimentary-token", fromHash);
    return fromHash ?? sessionStorage.getItem("rudimentary-token");
  } catch {
    return fromHash;
  }
}

export async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = {};
  const t = token();
  if (t) headers["authorization"] = `Bearer ${t}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method: body === undefined ? "GET" : "POST", headers, signal: signal ?? null, ...(body === undefined ? { cache: "no-store" } : { body: JSON.stringify(body) }) });
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? res.statusText);
  return json;
}

const listeners = new Set<() => void>();
let stream: EventSource | null = null;
const refresh = () => {
  for (const listener of [...listeners]) listener();
};
const onVisible = () => {
  if (!document.hidden) refresh();
};

/** Re-run `fn` whenever the server says something changed. */
export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  if (!stream) {
    const t = token();
    stream = new EventSource(`/api/stream${t ? `?token=${encodeURIComponent(t)}` : ""}`);
    stream.addEventListener("change", refresh);
    // Change events are not replayed after a disconnect.
    stream.addEventListener("open", refresh);
    document.addEventListener("visibilitychange", onVisible);
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && stream) {
      stream.close();
      stream = null;
      document.removeEventListener("visibilitychange", onVisible);
    }
  };
}


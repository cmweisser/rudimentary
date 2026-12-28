// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { Store } from "../../ports/store.ts";
import type { SessionRecord } from "../model.ts";
import { FINISHED } from "./kit.ts";

export function writersStopped(store: Store, id: string): boolean {
  if (store.leases.held({ routineId: id }).some((l) => l.scope === "session" && l.sessionId && !store.sessions.get(l.sessionId))) return false;
  if (store.sessions.list({ routineId: id, open: true }).length > 0) return false;
  return store.routines.list({ parentId: id }).filter((r) => store.kv.get(`owned:${r.id}`) === true)
    .every((r) => FINISHED.has(r.status) && writersStopped(store, r.id));
}

/**
 * The sessions still running in `sessionId`'s conversation: those leading
 * back to the same first session, including unknown status: losing contact
 * with a writer is not evidence that it stopped.
 */
export function runningInConversation(store: Store, sessionId: string): SessionRecord[] {
  const s = store.sessions.get(sessionId);
  if (!s) return [];
  const root = conversationRoot(store, s);
  return store.sessions
    .list({ routineId: s.routineId, open: true })
    .filter((o) => conversationRoot(store, o) === root);
}

function conversationRoot(store: Store, s: SessionRecord): string {
  let cur = s;
  const seen = new Set<string>();
  while (cur.resumes && !seen.has(cur.id)) {
    seen.add(cur.id);
    const prev = store.sessions.get(cur.resumes);
    if (!prev) return cur.resumes;
    cur = prev;
  }
  return cur.id;
}

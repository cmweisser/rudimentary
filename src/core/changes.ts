// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
export interface Change {
  kind: "routine" | "attention" | "event" | "job" | "session" | "pool";
  id: string;
}

/** In-process change feed; the HTTP adapter turns it into server-sent events. */
export class Changes {
  private readonly listeners = new Set<(c: Change) => void>();

  subscribe(fn: (c: Change) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(change: Change): void {
    for (const fn of this.listeners) {
      try {
        fn(change);
      } catch {
        // A broken listener must not break the engine.
      }
    }
  }
}

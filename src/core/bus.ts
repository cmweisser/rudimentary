// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { z } from "zod";
import type { Changes } from "./changes.ts";
import { toJson } from "./json.ts";
import type { EventRecord } from "./model.ts";
import { Invalid, type Registry } from "./registry.ts";
import type { Clock } from "../ports/system.ts";
import type { Store } from "../ports/store.ts";

/**
 * Durable publish/subscribe. Every event is appended to the store first, so
 * subscribers that keep a cursor (triggers) catch up after a restart, and
 * waits registered later can still see events published after them.
 */
export class Bus {
  private readonly subscribers = new Set<(e: EventRecord) => void>();

  private readonly store: Store;
  private readonly registry: Registry;
  private readonly clock: Clock;
  private readonly changes: Changes;

  constructor(store: Store, registry: Registry, clock: Clock, changes: Changes) {
    this.store = store;
    this.registry = registry;
    this.clock = clock;
    this.changes = changes;
  }

  /**
   * Publish in `options.space` (default: global). Subscribers decide what they
   * see by the event's space (see `visibleIn`); the bus itself delivers all.
   */
  publish(topic: string, payload: unknown, source: string, options: { external?: boolean; space?: string | null } = {}): EventRecord {
    const space = this.registry.space(options.space)?.name ?? null;
    const def = this.registry.topics.get(topic);
    if (!def) throw new Invalid(`unknown topic: ${topic}`);
    if (options.external && !def.external) throw new Invalid(`topic ${topic} cannot be published from outside`);
    const parsed = def.schema.safeParse(payload);
    if (!parsed.success) throw new Invalid(`invalid payload for ${topic}: ${z.prettifyError(parsed.error)}`);
    const event = this.store.events.append({ topic, payload: toJson(parsed.data), source, space, at: this.clock.now() });
    this.changes.emit({ kind: "event", id: String(event.seq) });
    for (const fn of this.subscribers) queueMicrotask(() => fn(event));
    return event;
  }

  subscribe(fn: (e: EventRecord) => void): () => void {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  lastSeq(): number {
    return this.store.events.lastSeq();
  }
}

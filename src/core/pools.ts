// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { z } from "zod";
import type { PoolDef } from "./define.ts";
import { isRecord, toJson, type Json } from "./json.ts";
import type { LeaseRecord, RoutineRecord, WaitRecord } from "./model.ts";
import { Invalid, type RegisteredPool, type Registry } from "./registry.ts";
import type { Store } from "../ports/store.ts";
import type { Clock } from "../ports/system.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface Limits {
  limit: number | null;
  perHour: number | null;
  perDay: number | null;
}

/** A temporary change to a pool's limits, e.g. "only 2 agents until tonight". */
export const overrideSchema = z.object({
  limit: z.number().int().min(0).nullable().optional(),
  perHour: z.number().int().min(0).nullable().optional(),
  perDay: z.number().int().min(0).nullable().optional(),
  until: z.number(),
  by: z.string().default(""),
});
export type Override = z.infer<typeof overrideSchema>;

/** One pool slot a waiting routine asks for. */
export interface SlotRequest {
  pool: string;
  scope: LeaseRecord["scope"];
  sessionId?: string;
}

export interface PoolUsage {
  name: string;
  /** The space that declared it; null: global. */
  space: string | null;
  /** The name within its space, as the config and workflows write it. */
  local: string;
  family: string;
  description: string;
  configured: Limits;
  effective: Limits;
  override: Override | null;
  held: { routineId: string; since: number }[];
  lastHour: number;
  lastDay: number;
  queued: string[];
}

export function slotRequests(spec: Json): SlotRequest[] {
  const pools = isRecord(spec) ? spec["pools"] : undefined;
  if (!Array.isArray(pools)) return [];
  return pools.flatMap((p) =>
    isRecord(p) && typeof p["pool"] === "string" ? [{ pool: p["pool"], scope: p["scope"] === "session" ? "session" : p["scope"] === "routine" ? "routine" : "visit", ...(typeof p["sessionId"] === "string" ? { sessionId: p["sessionId"] } : {}) } as const] : [],
  );
}

/**
 * Admission control. Routines that need slots park on a `slot` wait; `admit`
 * hands out slots in order of routine priority, then age. A routine that
 * cannot get every slot it needs gets none (so two routines never hold half
 * of each other's), and routines behind it that need an exhausted pool wait
 * their turn; ones that only need other pools may go ahead.
 */
export class Pools {
  private readonly store: Store;
  private readonly registry: Registry;
  private readonly clock: Clock;
  private lastPrune = 0;

  constructor(store: Store, registry: Registry, clock: Clock) {
    this.store = store;
    this.registry = registry;
    this.clock = clock;
  }

  /**
   * One pass over the queue. `grant` is called for each wait that got its
   * slots, after the leases are written; `report` with why the others wait.
   */
  admit(grant: (w: WaitRecord) => void, report: (w: WaitRecord, progress: Json) => void): void {
    const now = this.clock.now();
    if (now - this.lastPrune > HOUR) {
      this.lastPrune = now;
      this.store.leases.prune(now - 2 * DAY);
    }
    const waiting = this.queue();
    const exhausted = new Map<string, string>();
    waiting.forEach(({ wait, routine }, index) => {
      const wanted = slotRequests(wait.spec);
      const reasons: string[] = [];
      for (const { pool } of wanted) {
        const why = exhausted.get(pool) ?? this.full(pool, now);
        if (why) {
          reasons.push(why);
          exhausted.set(pool, exhausted.get(pool) ?? why);
        }
      }
      if (reasons.length > 0) {
        report(wait, toJson({ reason: reasons.join("; "), position: index + 1, queued: waiting.length }));
        return;
      }
      this.store.tx(() => {
        for (const { pool, scope, sessionId } of wanted) {
          this.store.leases.insert({
            id: globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12),
            pool,
            routineId: routine.id,
            visit: routine.visit,
            scope,
            ...(sessionId === undefined ? {} : { sessionId }),
            acquiredAt: now,
            releasedAt: null,
          });
        }
        grant(wait);
      });
    });
  }

  /** Human-started sessions cannot park a workflow coroutine: reserve now or refuse, without jumping the queue. */
  reserve(routineId: string, visit: number, wanted: SlotRequest[]): string | null {
    const now = this.clock.now();
    return this.store.tx(() => {
      const queued = this.queue().flatMap(({ wait }) => slotRequests(wait.spec).map((r) => r.pool));
      for (const { pool } of wanted) {
        const reason = this.full(pool, now);
        if (reason) return reason;
        if (queued.includes(pool)) return `${pool}: other sessions are queued`;
      }
      for (const { pool, scope, sessionId } of wanted) this.store.leases.insert({
        id: globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12), pool, routineId, visit, scope,
        ...(sessionId === undefined ? {} : { sessionId }), acquiredAt: now, releasedAt: null,
      });
      return null;
    });
  }

  /** Pending slot waits, best first. */
  queue(): { wait: WaitRecord; routine: RoutineRecord }[] {
    return this.store.waits
      .pending({ kind: "slot" })
      .flatMap((wait) => {
        const routine = this.store.routines.get(wait.routineId);
        return routine ? [{ wait, routine }] : [];
      })
      .sort((a, b) => b.routine.priority - a.routine.priority || a.wait.createdAt - b.wait.createdAt);
  }

  /** Why `pool` has no slot to give right now, or undefined if it has one. */
  private full(pool: string, now: number): string | undefined {
    const l = this.limits(pool, now);
    const held = this.store.leases.held({ pool }).length;
    if (l.limit !== null && held >= l.limit) return `${pool}: ${held} of ${l.limit} in use`;
    if (l.perHour !== null) {
      const n = this.store.leases.acquiredSince(pool, now - HOUR);
      if (n >= l.perHour) return `${pool}: ${n} of ${l.perHour} starts in the last hour`;
    }
    if (l.perDay !== null) {
      const n = this.store.leases.acquiredSince(pool, now - DAY);
      if (n >= l.perDay) return `${pool}: ${n} of ${l.perDay} starts in the last 24h`;
    }
    return undefined;
  }

  configured(pool: string): Limits {
    const def: PoolDef = this.def(pool);
    return { limit: def.limit ?? null, perHour: def.perHour ?? null, perDay: def.perDay ?? null };
  }

  /**
   * A pool's definition. Leases can outlive their pool's declaration (the
   * config changed while a routine held a slot); such a pool is shown, without
   * limits, until its last lease is released, instead of breaking the listing.
   */
  private def(pool: string): RegisteredPool {
    try {
      return this.registry.pool(pool);
    } catch {
      return { name: pool, local: pool, space: null, description: "no longer declared; held from before the config changed" };
    }
  }

  /** Limits as configured, with an unexpired override (for this pool, or else its family) on top. */
  limits(pool: string, now = this.clock.now()): Limits {
    const base = this.configured(pool);
    const o = this.override(pool, now) ?? this.override(this.def(pool).name, now);
    if (!o) return base;
    return {
      limit: o.limit === undefined ? base.limit : o.limit,
      perHour: o.perHour === undefined ? base.perHour : o.perHour,
      perDay: o.perDay === undefined ? base.perDay : o.perDay,
    };
  }

  override(pool: string, now = this.clock.now()): Override | null {
    const raw = this.store.kv.get(`pool-override:${pool}`);
    if (raw === undefined || raw === null) return null;
    const o = overrideSchema.safeParse(raw);
    if (!o.success || o.data.until <= now) return null;
    return o.data;
  }

  setOverride(pool: string, o: Override | null): void {
    if (!this.registry.pools.has(pool)) {
      try {
        this.registry.pool(pool);
      } catch (e) {
        throw new Invalid(e instanceof Error ? e.message : String(e));
      }
    }
    this.store.kv.set(`pool-override:${pool}`, o === null ? null : toJson(o));
  }

  /** Every declared pool and every concrete one in use or queued for. */
  usage(): PoolUsage[] {
    const now = this.clock.now();
    const names = new Set<string>([...this.registry.pools.keys()].filter((n) => !n.endsWith("/*")));
    for (const l of this.store.leases.held()) names.add(l.pool);
    const queue = this.queue();
    for (const { wait } of queue) for (const r of slotRequests(wait.spec)) names.add(r.pool);
    for (const n of this.registry.pools.keys()) if (n.endsWith("/*")) names.add(n);
    return [...names].sort().map((name) => {
      const family = this.def(name);
      const concrete = !name.endsWith("/*");
      return {
        name,
        space: family.space,
        local: family.space === null ? name : name.slice(family.space.length + 1),
        family: family.name,
        description: family.description ?? "",
        configured: this.configured(name),
        effective: this.limits(name, now),
        override: this.override(name, now),
        held: concrete ? this.store.leases.held({ pool: name }).map((l) => ({ routineId: l.routineId, since: l.acquiredAt })) : [],
        lastHour: concrete ? this.store.leases.acquiredSince(name, now - HOUR) : 0,
        lastDay: concrete ? this.store.leases.acquiredSince(name, now - DAY) : 0,
        queued: queue.filter(({ wait }) => slotRequests(wait.spec).some((r) => r.pool === name)).map(({ routine }) => routine.id),
      };
    });
  }
}

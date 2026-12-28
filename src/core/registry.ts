// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { z } from "zod";
import { emitNames, refName, type AnyWorkflow, type Config, type EventTrigger, type JobInstance, type ModuleDef, type PoolDef, type ScheduleTrigger, type SpaceDef, type TopicDef, type TriggerDef, type WaitProvider } from "./define.ts";
import { builtinTopics } from "./topics.ts";
import type { AgentRunner } from "../ports/runner.ts";

/** Where a job, trigger or pool was declared. `name` is the full name, `local` the one in the config. */
interface Placed {
  name: string;
  local: string;
  /** null: global. */
  space: string | null;
}

export type RegisteredJob = JobInstance & Placed;
export type RegisteredEventTrigger = Omit<EventTrigger, "on"> & { on: Omit<EventTrigger["on"], "event"> & { event: string } } & Placed;
export type RegisteredTrigger = RegisteredEventTrigger | (ScheduleTrigger & Placed);
export type RegisteredPool = PoolDef & Placed;

const SPACE_NAME = /^[a-z][a-z0-9-]*$/;

/** The full name of something declared in a space: `storefront:board`. Global names stay as they are. */
export function qualify(space: string | null, name: string): string {
  return space === null ? name : `${space}:${name}`;
}

/** Spaces see their own events and global ones; global subscribers see global events only. */
export function visibleIn(eventSpace: string | null, viewer: string | null): boolean {
  return eventSpace === null || eventSpace === viewer;
}

/**
 * Everything loaded from modules and config, validated once at startup.
 * Nothing here can be changed through the API: code arrives only from disk.
 */
export class Registry {
  readonly topics = new Map<string, TopicDef>();
  readonly workflows = new Map<string, AnyWorkflow>();
  readonly providers = new Map<string, WaitProvider>();
  readonly runners = new Map<string, AgentRunner>();
  readonly jobs = new Map<string, RegisteredJob>();
  readonly triggers = new Map<string, RegisteredTrigger>();
  readonly pools = new Map<string, RegisteredPool>();
  readonly spaces = new Map<string, SpaceDef>();
  readonly modules: string[] = [];
  readonly legacySpace: string | null;
  defaultRunner = "local";

  constructor(config: Config, builtins: { runners?: AgentRunner[]; providers?: WaitProvider[] } = {}) {
    for (const t of builtinTopics) this.add(this.topics, t.name, t, "topic");
    for (const r of builtins.runners ?? []) this.add(this.runners, r.name, r, "runner");
    for (const p of builtins.providers ?? []) this.add(this.providers, p.kind, p, "wait provider");
    for (const sp of config.spaces ?? []) {
      if (!SPACE_NAME.test(sp.name) || sp.name === "global") throw new Error(`space ${sp.name}: use lowercase letters, digits and dashes; "global" is reserved`);
      this.add(this.spaces, sp.name, sp, "space");
    }
    for (const p of config.pools ?? []) this.addPool(null, p);
    for (const sp of config.spaces ?? []) for (const p of sp.pools ?? []) this.addPool(sp.name, p);
    for (const m of config.modules) this.load(m);
    for (const w of this.workflows.values()) this.checkEmits(`workflow ${w.name}`, emitNames(w));
    if (config.defaultRunner) this.defaultRunner = config.defaultRunner;
    if (config.legacySpace !== undefined && !this.spaces.has(config.legacySpace)) throw new Error(`legacySpace: unknown space ${config.legacySpace}`);
    this.legacySpace = config.legacySpace ?? null;

    const placed: [string | null, JobInstance[], TriggerDef[]][] = [
      [null, config.jobs ?? [], config.triggers ?? []],
      ...(config.spaces ?? []).map((sp): [string, JobInstance[], TriggerDef[]] => [sp.name, sp.jobs ?? [], sp.triggers ?? []]),
    ];
    for (const [space, jobs] of placed) {
      for (const j of jobs) {
        const name = qualify(space, j.name);
        const parsed = j.job.config.safeParse(j.config);
        if (!parsed.success) throw new Error(`job ${name}: invalid config: ${z.prettifyError(parsed.error)}`);
        this.checkEmits(`job ${name} (${j.job.name})`, emitNames(j.job));
        this.add(this.jobs, name, { ...j, config: parsed.data, name, local: j.name, space }, "job");
      }
    }
    for (const [space, , triggers] of placed) {
      for (const t of triggers) {
        const name = qualify(space, t.name);
        if (!this.workflows.has(t.workflow)) throw new Error(`trigger ${name}: unknown workflow ${t.workflow}`);
        const placed = { ...t, name, local: t.name, space };
        if ("event" in t.on) {
          const event = refName(t.on.event);
          if (!this.topics.has(event)) throw new Error(`trigger ${name}: unknown topic ${event}`);
          this.add(this.triggers, name, { ...placed, on: { ...t.on, event } } as RegisteredEventTrigger, "trigger");
        } else {
          this.add(this.triggers, name, placed as ScheduleTrigger & Placed, "trigger");
        }
      }
    }
  }

  private addPool(space: string | null, p: PoolDef): void {
    const name = qualify(space, p.name);
    if (p.name.includes(":")) throw new Error(`pool ${name}: ":" is reserved for spaces`);
    if (p.name.includes("*") && !/^[^*]+\/\*$/.test(p.name)) throw new Error(`pool ${name}: only a trailing /* is allowed`);
    for (const k of ["limit", "perHour", "perDay"] as const) {
      const v = p[k];
      if (v !== undefined && (!Number.isInteger(v) || v < 0)) throw new Error(`pool ${name}: ${k} must be a whole number ≥ 0`);
    }
    this.add(this.pools, name, { ...p, name, local: p.name, space }, "pool");
  }

  /** A space by name, checked; null stays null (global). */
  space(name: string | null | undefined): SpaceDef | null {
    if (name === null || name === undefined) return null;
    const sp = this.spaces.get(name);
    if (!sp) throw new Invalid(`unknown space: ${name}`);
    return sp;
  }

  private load(m: ModuleDef): void {
    this.modules.push(m.name);
    for (const t of m.topics ?? []) this.add(this.topics, t.name, t, `topic (module ${m.name})`);
    for (const w of m.workflows ?? []) {
      const wf = w as unknown as AnyWorkflow;
      for (const uses of [wf.uses, ...Object.values(wf.states).flatMap((st) => [st.uses, st.sessionUses])]) {
        if (!Array.isArray(uses)) continue;
        for (const name of uses as string[]) {
          const anywhere = [null, ...this.spaces.keys()].some((sp) => this.findPool(qualify(sp, name)));
          if (!anywhere) throw new Error(`workflow ${w.name}: unknown pool: ${name} (declare it in the config's pools, or a space's)`);
        }
      }
      for (const sp of wf.spaces ?? []) {
        if (sp !== null && !this.spaces.has(sp)) throw new Error(`workflow ${w.name}: unknown space ${sp} in spaces (declare it in the config's spaces)`);
      }
      if (wf.spaces?.length === 0) throw new Error(`workflow ${w.name}: spaces is empty, so it could run nowhere (leave it out to allow every space)`);
      this.add(this.workflows, w.name, wf, `workflow (module ${m.name})`);
    }
    for (const p of m.waitProviders ?? []) this.add(this.providers, p.kind, p, `wait provider (module ${m.name})`);
    for (const r of m.runners ?? []) this.add(this.runners, r.name, r, `runner (module ${m.name})`);
  }

  private checkEmits(what: string, emits: readonly string[]): void {
    for (const t of emits) if (!this.topics.has(t)) throw new Error(`${what}: emits unknown topic ${t}`);
  }

  private add<T>(map: Map<string, T>, name: string, value: T, what: string): void {
    if (map.has(name)) throw new Error(`duplicate ${what}: ${name}`);
    map.set(name, value);
  }

  workflow(name: string): AnyWorkflow {
    const w = this.workflows.get(name);
    if (!w) throw new NotFound(`unknown workflow: ${name}`);
    return w;
  }

  /** The pool a concrete name belongs to: declared as is, or through a `prefix/*` family. */
  pool(name: string): RegisteredPool {
    const p = this.findPool(name);
    if (!p) throw new Error(`unknown pool: ${name} (declare it in the config's pools)`);
    return p;
  }

  private findPool(name: string): RegisteredPool | undefined {
    const exact = this.pools.get(name);
    if (exact) return exact;
    const slash = name.lastIndexOf("/");
    return slash > 0 ? this.pools.get(`${name.slice(0, slash)}/*`) : undefined;
  }

  /**
   * The concrete pools a routine in `space` takes a slot in when it uses
   * `name`: the global pool of that name and the space's, whichever exist.
   */
  slots(space: string | null, name: string): string[] {
    const out = [name, ...(space === null ? [] : [qualify(space, name)])].filter((n) => this.findPool(n));
    if (out.length === 0) throw new Error(`unknown pool: ${name} (declare it in the config's pools${space === null ? "" : ` or in space ${space}`})`);
    return out;
  }

  runner(name: string | undefined): AgentRunner {
    const n = name ?? this.defaultRunner;
    const r = this.runners.get(n);
    if (!r) throw new Error(`unknown runner: ${n}`);
    return r;
  }
}

export class NotFound extends Error {}
export class Invalid extends Error {}

import { z } from "zod";
import type { AnyWorkflow, Config, JobInstance, ModuleDef, PoolDef, TopicDef, TriggerDef, WaitProvider } from "./define.ts";
import { builtinTopics } from "./topics.ts";
import type { AgentRunner } from "../ports/runner.ts";

/**
 * Everything loaded from modules and config, validated once at startup.
 * Nothing here can be changed through the API: code arrives only from disk.
 */
export class Registry {
  readonly topics = new Map<string, TopicDef>();
  readonly workflows = new Map<string, AnyWorkflow>();
  readonly providers = new Map<string, WaitProvider>();
  readonly runners = new Map<string, AgentRunner>();
  readonly jobs = new Map<string, JobInstance>();
  readonly triggers = new Map<string, TriggerDef>();
  readonly pools = new Map<string, PoolDef>();
  readonly modules: string[] = [];
  defaultRunner = "ais";

  constructor(config: Config, builtins: { runners?: AgentRunner[]; providers?: WaitProvider[] } = {}) {
    for (const t of builtinTopics) this.add(this.topics, t.name, t, "topic");
    for (const r of builtins.runners ?? []) this.add(this.runners, r.name, r, "runner");
    for (const p of builtins.providers ?? []) this.add(this.providers, p.kind, p, "wait provider");
    for (const p of config.pools ?? []) {
      if (p.name.includes("*") && !/^[^*]+\/\*$/.test(p.name)) throw new Error(`pool ${p.name}: only a trailing /* is allowed`);
      for (const k of ["limit", "perHour", "perDay"] as const) {
        const v = p[k];
        if (v !== undefined && (!Number.isInteger(v) || v < 0)) throw new Error(`pool ${p.name}: ${k} must be a whole number ≥ 0`);
      }
      this.add(this.pools, p.name, p, "pool");
    }
    for (const m of config.modules) this.load(m);
    for (const w of this.workflows.values()) this.checkEmits(`workflow ${w.name}`, w.emits);
    if (config.defaultRunner) this.defaultRunner = config.defaultRunner;

    for (const j of config.jobs ?? []) {
      const parsed = j.job.config.safeParse(j.config);
      if (!parsed.success) throw new Error(`job ${j.name}: invalid config: ${z.prettifyError(parsed.error)}`);
      this.checkEmits(`job ${j.name} (${j.job.name})`, j.job.emits);
      this.add(this.jobs, j.name, { ...j, config: parsed.data }, "job");
    }
    for (const t of config.triggers ?? []) {
      if (!this.workflows.has(t.workflow)) throw new Error(`trigger ${t.name}: unknown workflow ${t.workflow}`);
      if ("event" in t.on && !this.topics.has(t.on.event)) throw new Error(`trigger ${t.name}: unknown topic ${t.on.event}`);
      this.add(this.triggers, t.name, t, "trigger");
    }
  }

  private load(m: ModuleDef): void {
    this.modules.push(m.name);
    for (const t of m.topics ?? []) this.add(this.topics, t.name, t, `topic (module ${m.name})`);
    for (const w of m.workflows ?? []) {
      const wf = w as unknown as AnyWorkflow;
      for (const uses of [wf.uses, ...Object.values(wf.states).map((st) => st.uses)]) {
        if (Array.isArray(uses)) for (const name of uses as string[]) this.pool(name);
      }
      this.add(this.workflows, w.name, wf, `workflow (module ${m.name})`);
    }
    for (const p of m.waitProviders ?? []) this.add(this.providers, p.kind, p, `wait provider (module ${m.name})`);
    for (const r of m.runners ?? []) this.add(this.runners, r.name, r, `runner (module ${m.name})`);
  }

  private checkEmits(what: string, emits: readonly string[] | undefined): void {
    for (const t of emits ?? []) if (!this.topics.has(t)) throw new Error(`${what}: emits unknown topic ${t}`);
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
  pool(name: string): PoolDef {
    const exact = this.pools.get(name);
    if (exact) return exact;
    const slash = name.lastIndexOf("/");
    const family = slash > 0 ? this.pools.get(`${name.slice(0, slash)}/*`) : undefined;
    if (family) return family;
    throw new Error(`unknown pool: ${name} (declare it in the config's pools)`);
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

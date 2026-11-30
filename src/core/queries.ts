import { z } from "zod";
import type { AnyWorkflow } from "./define.ts";
import type { RoutineRecord } from "./model.ts";
import type { Registry } from "./registry.ts";
import type { Store } from "../ports/store.ts";

/** Read models for the API and dashboard. Nothing here changes state. */
export class Queries {
  private readonly store: Store;
  private readonly registry: Registry;

  constructor(store: Store, registry: Registry) {
    this.store = store;
    this.registry = registry;
  }

  workflows() {
    return [...this.registry.workflows.values()].map((w) => ({
      ...describeWorkflow(w),
      startedBy: [...this.registry.triggers.values()].filter((t) => t.workflow === w.name).map((t) => t.name),
    }));
  }

  routineSummary(r: RoutineRecord) {
    const waits = this.store.waits.pending({ routineId: r.id }).filter((w) => w.visit === r.visit);
    const sessions = this.store.sessions.list({ routineId: r.id });
    const def = this.registry.workflows.get(r.workflow);
    return {
      ...r,
      stateTitle: def?.states[r.state]?.title ?? r.state,
      waiting: waits.map((w) => ({ id: w.id, kind: w.kind, spec: w.spec, dueAt: w.dueAt, progress: w.progress, since: w.createdAt })),
      sessions: sessions.filter((s) => s.status !== "ended"),
    };
  }

  routines(filter: { status?: RoutineRecord["status"][]; limit?: number } = {}) {
    return this.store.routines.list(filter).map((r) => this.routineSummary(r));
  }

  routine(id: string) {
    const r = this.store.routines.get(id);
    if (!r) return undefined;
    const def = this.registry.workflows.get(r.workflow);
    return {
      routine: this.routineSummary(r),
      workflow: def ? describeWorkflow(def) : null,
      history: this.store.history.list(id),
      sessions: this.store.sessions.list({ routineId: id }),
      attention: this.store.attention.list({ routineId: id }),
      journal: this.store.journal.list(id, r.visit).filter((j) => !j.key.startsWith("__")),
      documents: this.store.documents.list(id),
      leases: this.store.leases.held({ routineId: id }),
      parent: r.parentId ? (this.store.routines.get(r.parentId) ?? null) : null,
      children: this.store.routines.list({ parentId: id }).map((c) => this.routineSummary(c)),
    };
  }

  document(routineId: string, name: string, version?: number) {
    return this.store.documents.get(routineId, name, version);
  }

  /** Everything that needs the human: open approvals and failures, and agent sessions asking for input. */
  attention() {
    const items = this.store.attention.list({ status: "open" }).map((a) => ({
      ...a,
      routine: a.routineId ? (this.store.routines.get(a.routineId) ?? null) : null,
    }));
    const sessions = this.store.sessions
      .list({ open: true })
      .filter((s) => s.attention !== null)
      .map((s) => ({ ...s, routine: this.store.routines.get(s.routineId) ?? null }));
    return { items, sessions };
  }

  jobs() {
    const schedules = new Map(this.store.schedules.list().map((s) => [s.name, s]));
    const jobs = [...this.registry.jobs.values()].map((j) => ({
      name: j.name,
      job: j.job.name,
      description: j.job.description ?? "",
      schedule: j.schedule,
      config: j.config,
      configSchema: jsonSchema(j.job.config),
      /** Topics it declares; null when the job does not say. `job.failed` comes on top, from the scheduler. */
      emits: j.job.emits ? [...j.job.emits] : null,
      ...pick(schedules.get(`job:${j.name}`)),
    }));
    const triggers = [...this.registry.triggers.values()].map((t) => ({
      name: t.name,
      workflow: t.workflow,
      description: t.description ?? "",
      kind: "event" in t.on ? ("event" as const) : ("schedule" as const),
      on: "event" in t.on ? { event: t.on.event, where: typeof t.on.where === "function" ? "(code)" : (t.on.where ?? null) } : t.on,
      ...pick(schedules.get(`trigger:${t.name}`)),
    }));
    return { jobs, triggers };
  }

  /** Every topic with its schema, and who publishes and consumes it according to the loaded code. */
  topics() {
    const emitters = new Map<string, Party[]>();
    const consumers = new Map<string, Party[]>();
    const add = (m: Map<string, Party[]>, topic: string, p: Party) => {
      const list = m.get(topic) ?? [];
      if (!list.some((x) => x.kind === p.kind && x.name === p.name)) list.push(p);
      m.set(topic, list);
    };
    for (const t of ["routine.started", "routine.transition", "routine.finished"]) add(emitters, t, { kind: "engine", name: "engine" });
    add(emitters, "routine.signal", { kind: "engine", name: "agents, CLI and dashboard" });
    for (const j of this.registry.jobs.values()) {
      for (const t of j.job.emits ?? []) add(emitters, t, { kind: "job", name: j.name });
      add(emitters, "job.failed", { kind: "job", name: j.name });
    }
    for (const w of this.registry.workflows.values()) {
      for (const t of w.emits ?? []) add(emitters, t, { kind: "workflow", name: w.name });
      for (const h of w.on ?? []) add(consumers, h.event, { kind: "workflow", name: w.name });
    }
    for (const t of this.registry.triggers.values()) {
      if ("event" in t.on) add(consumers, t.on.event, { kind: "trigger", name: t.name });
      add(emitters, "trigger.failed", { kind: "trigger", name: t.name });
    }
    return [...this.registry.topics.values()].map((t) => ({
      name: t.name,
      description: t.description ?? "",
      external: t.external ?? false,
      schema: jsonSchema(t.schema),
      emittedBy: emitters.get(t.name) ?? [],
      consumedBy: consumers.get(t.name) ?? [],
    }));
  }

  events(filter: { topic?: string; limit?: number }) {
    return this.store.events.recent(filter);
  }

  overview() {
    const active = this.routines({ status: ["active", "failed"] });
    const recent = this.store.routines.list({ status: ["done", "cancelled"], limit: 20 }).map((r) => this.routineSummary(r));
    return { active, recent, attention: this.attention(), modules: this.registry.modules };
  }
}

interface Party {
  kind: "engine" | "job" | "workflow" | "trigger";
  name: string;
}

function pick(s: { nextAt: number | null; lastAt: number | null; lastError: string | null; runs: number } | undefined) {
  return { nextAt: s?.nextAt ?? null, lastAt: s?.lastAt ?? null, lastError: s?.lastError ?? null, runs: s?.runs ?? 0 };
}

export function describeWorkflow(w: AnyWorkflow) {
  return {
    name: w.name,
    title: w.title ?? w.name,
    description: w.description ?? "",
    initial: w.initial,
    input: jsonSchema(w.input),
    data: w.data ? jsonSchema(w.data) : null,
    emits: w.emits ? [...w.emits] : null,
    handlers: (w.on ?? []).map((h) => ({
      event: h.event,
      where: typeof h.where === "function" ? "(code)" : (h.where ?? null),
      in: h.in ? [...h.in] : null,
      goto: h.goto ?? null,
      cancel: h.cancel ?? false,
      reason: h.reason ?? "",
    })),
    states: Object.entries(w.states).map(([name, s]) => ({
      name,
      title: s.title ?? name,
      description: s.description ?? "",
      next: s.next ?? [],
      terminal: s.terminal ?? false,
      manual: !s.run && !s.terminal,
      hooks: { enter: Boolean(s.onEnter), run: Boolean(s.run), exit: Boolean(s.onExit), guard: Boolean(s.guard) },
    })),
  };
}

function jsonSchema(schema: z.ZodType): unknown {
  try {
    return z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
  } catch {
    return {};
  }
}

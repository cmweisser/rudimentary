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
    return [...this.registry.workflows.values()].map(describeWorkflow);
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
      ...pick(schedules.get(`job:${j.name}`)),
    }));
    const triggers = [...this.registry.triggers.values()].map((t) => ({
      name: t.name,
      workflow: t.workflow,
      description: t.description ?? "",
      on: "event" in t.on ? { event: t.on.event, where: typeof t.on.where === "function" ? "(code)" : (t.on.where ?? null) } : t.on,
      ...pick(schedules.get(`trigger:${t.name}`)),
    }));
    return { jobs, triggers };
  }

  topics() {
    return [...this.registry.topics.values()].map((t) => ({
      name: t.name,
      description: t.description ?? "",
      external: t.external ?? false,
      schema: jsonSchema(t.schema),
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

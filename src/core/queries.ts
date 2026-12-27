import { z } from "zod";
import { agentManifest, emitNames, type AnyWorkflow } from "./define.ts";
import { isRecord } from "./json.ts";
import type { HistoryEntry, RoutineRecord } from "./model.ts";
import { isTurnDecision, TURN_RESULT_PREFIX } from "./turn-result.ts";
import type { RecordedVisit } from "./contractdiff.ts";
import { agentsSeen, type AgentsSeen } from "./agentsseen.ts";
import type { Registry } from "./registry.ts";
import type { Store } from "../ports/store.ts";

/**
 * Which space a read is about: a space's name, `null` for global only, or
 * `undefined` for everything.
 */
export type SpaceFilter = string | null | undefined;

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

  routines(filter: { status?: RoutineRecord["status"][]; workflow?: string; space?: SpaceFilter; limit?: number } = {}) {
    const { space, ...rest } = filter;
    return this.store.routines.list({ ...rest, ...(space === undefined ? {} : { space }) }).map((r) => this.routineSummary(r));
  }

  /**
   * Every space with what is going on in it, for the space switcher and the
   * overview of all spaces; `global` counts routines that belong to none.
   */
  spaces() {
    const open = this.store.routines.list({ status: ["active", "failed"], limit: 5000 });
    const attention = this.attention();
    const queued = new Set(this.store.waits.pending({ kind: "slot" }).map((w) => w.routineId));
    const schedules = new Map(this.store.schedules.list().map((s) => [s.name, s]));
    const held = this.store.leases.held();
    const counts = (space: string | null) => {
      const mine = open.filter((r) => r.space === space);
      const ids = new Set(mine.map((r) => r.id));
      return {
        active: mine.filter((r) => r.status === "active").length,
        failed: mine.filter((r) => r.status === "failed").length,
        queued: mine.filter((r) => queued.has(r.id)).length,
        attention:
          attention.items.filter((a) => (a.routine?.space ?? null) === space).length +
          attention.sessions.filter((x) => (x.routine?.space ?? null) === space).length,
        sessions: this.store.sessions.list({ open: true }).filter((x) => ids.has(x.routineId)).length,
        slots: held.filter((l) => ids.has(l.routineId)).length,
        failingJobs: [...this.registry.jobs.values()].filter((j) => j.space === space && schedules.get(`job:${j.name}`)?.lastError).length,
      };
    };
    return {
      spaces: [...this.registry.spaces.values()].map((sp) => ({
        name: sp.name,
        title: sp.title ?? sp.name,
        description: sp.description ?? "",
        color: sp.color ?? null,
        ...counts(sp.name),
      })),
      global: counts(null),
    };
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

  /**
   * Each visit of the routine to a state (all states, or `state`'s), oldest
   * first, with what happened inside it: the moves in and out, the history
   * between them (logs, errors, retries), the journal, waits, agent sessions,
   * artifacts and attention items of that visit. Visit n is the routine's
   * n-th entry into a state: the start, then one per transition.
   */
  visits(id: string, state?: string) {
    const r = this.store.routines.get(id);
    if (!r) return undefined;
    const history = this.store.history.list(id, 1_000_000).reverse();
    const entries = history.filter((h) => h.kind === "start" || h.kind === "transition");
    const allJournal = this.store.journal.all(id);
    const journal = allJournal.filter((j) => !j.key.startsWith("__"));
    const waits = this.store.waits.ofRoutine(id);
    const signalIds = new Map(waits.filter((w) => w.topic === "routine.signal").map((w) => [`${String(w.visit)}:${w.key}`, w.id]));
    const agentResults = new Map<number, { session: string; waitId: string; received: boolean }[]>();
    for (const j of allJournal) {
      if (!j.key.startsWith(TURN_RESULT_PREFIX) || !isRecord(j.result)) continue;
      const { session, waitKey, decision } = j.result;
      if (typeof session !== "string" || typeof waitKey !== "string" || !isTurnDecision(decision) || decision === "retrying") continue;
      const waitId = signalIds.get(`${String(j.visit)}:${waitKey}`);
      if (!waitId) continue;
      const results = agentResults.get(j.visit) ?? [];
      results.push({ session, waitId, received: decision !== "ended" });
      agentResults.set(j.visit, results);
    }
    const sessions = this.store.sessions.list({ routineId: id });
    const documents = this.store.documents.list(id);
    const attention = this.store.attention.list({ routineId: id });
    const waitVisit = new Map(waits.map((w) => [w.id, w.visit]));
    const kept = this.store.history.data(id);
    const def = this.registry.workflows.get(r.workflow);
    const out = entries.map((e, i) => {
      const visit = i + 1;
      const leave = entries[i + 1];
      const end = leave?.at ?? (r.visit === visit && (r.status === "done" || r.status === "cancelled") ? r.updatedAt : null);
      const between = history.filter((h) => h.id > e.id && (leave === undefined || h.id < leave.id) && h.kind !== "start" && h.kind !== "transition");
      return {
        visit,
        state: e.to ?? "",
        current: visit === r.visit,
        enteredAt: e.at,
        enteredFrom: e.from,
        enteredBecause: e.message,
        enteredBy: e.by,
        /** The exit of the previous state that led here, if it left through a declared one. */
        enteredExit: e.kind === "transition" ? exitTaken(e, def) : null,
        leftAt: leave?.at ?? null,
        leftTo: leave?.to ?? null,
        leftBecause: leave?.message ?? null,
        leftBy: leave?.by ?? null,
        /** The contract exit it left through; null when it has not left, or left another way (by hand, an event, `ctx.go`). */
        leftExit: leave ? exitTaken(leave, def) : null,
        /** The data as the visit got it, and as it left it (null: from before data was kept). */
        enteredData: kept.get(e.id) ?? null,
        leftData: leave ? (kept.get(leave.id) ?? null) : null,
        endedAt: end,
        history: between,
        journal: journal.filter((j) => j.visit === visit),
        waits: waits.filter((w) => w.visit === visit),
        sessions: sessions.filter((x) => x.visit === visit),
        /** Explicit turn decisions. Resolve waitId against waits for the accepted payload. No entry means unknown. */
        agentResults: agentResults.get(visit) ?? [],
        documents: documents.filter((d) => d.visit === visit).map(({ body: _body, ...meta }) => meta),
        attention: attention.filter((a) => a.waitId !== null && waitVisit.get(a.waitId) === visit),
      };
    });
    return state === undefined ? out : out.filter((v) => v.state === state);
  }

  /**
   * The agents each state of a workflow started in its latest routines
   * (`limit`, newest first): roles, profiles, models and prompt templates.
   * Undefined for an unknown workflow.
   */
  agentsSeen(workflow: string, limit = 30): AgentsSeen | undefined {
    if (!this.registry.workflows.has(workflow)) return undefined;
    const routines = this.store.routines.list({ workflow, limit }).map((r) => ({
      id: r.id,
      title: r.title,
      visitStates: this.store.history
        .list(r.id, 1_000_000)
        .reverse()
        .filter((h) => h.kind === "start" || h.kind === "transition")
        .map((h) => h.to ?? ""),
      sessions: this.store.sessions.list({ routineId: r.id }),
    }));
    return agentsSeen(routines, (id) => this.store.sessions.prompt(id));
  }

  /**
   * The visits of a workflow's latest routines (newest first), with only what
   * the routing preview replays: how each visit came and left, and the data
   * it came in with.
   */
  recordedVisits(workflow: string, limit = 30): { routine: { id: string; title: string; status: RoutineRecord["status"]; state: string }; visits: RecordedVisit[] }[] {
    const def = this.registry.workflows.get(workflow);
    return this.store.routines.list({ workflow, limit }).map((r) => {
      const entries = this.store.history
        .list(r.id, 1_000_000)
        .reverse()
        .filter((h) => h.kind === "start" || h.kind === "transition");
      const kept = this.store.history.data(r.id);
      const visits = entries.map((e, i): RecordedVisit => {
        const leave = entries[i + 1];
        return {
          routineId: r.id,
          visit: i + 1,
          state: e.to ?? "",
          current: i + 1 === r.visit && (r.status === "active" || r.status === "failed"),
          enteredFrom: e.from,
          enteredExit: exitTaken(e, def),
          enteredData: kept.get(e.id) ?? null,
          leftTo: leave?.to ?? null,
          leftExit: leave ? exitTaken(leave, def) : null,
          leftBy: leave?.by ?? null,
        };
      });
      return { routine: { id: r.id, title: r.title, status: r.status, state: r.state }, visits };
    });
  }

  /**
   * Every move along an edge (`from` → `to`; either left out: all), oldest
   * first: who made it and why, the data the state it left had received, and
   * the data it handed on. Data is null for moves from before it was kept.
   */
  moves(id: string, from?: string, to?: string) {
    if (!this.store.routines.get(id)) return undefined;
    const history = this.store.history.list(id, 1_000_000).reverse();
    const entries = history.filter((h) => h.kind === "start" || h.kind === "transition");
    const kept = this.store.history.data(id);
    const def = this.registry.workflows.get(this.store.routines.get(id)?.workflow ?? "");
    return entries.flatMap((e, i) => {
      if (e.kind !== "transition") return [];
      if ((from !== undefined && e.from !== from) || (to !== undefined && e.to !== to)) return [];
      const before = entries[i - 1];
      return [
        {
          id: e.id,
          at: e.at,
          from: e.from,
          to: e.to,
          reason: e.message,
          by: e.by,
          /** The contract exit it went through, if any. */
          exit: exitTaken(e, def),
          /** The visit that left: visit n is the n-th entry. */
          visit: i,
          received: before ? (kept.get(before.id) ?? null) : null,
          sent: kept.get(e.id) ?? null,
        },
      ];
    });
  }

  /** The prompt a session started with, in parts, and which conversation it continues. */
  sessionPrompt(sessionId: string) {
    const s = this.store.sessions.get(sessionId);
    if (!s) return undefined;
    return { parts: this.store.sessions.prompt(sessionId), resumes: s.resumes, forkOf: s.forkOf, takeover: s.takeover };
  }

  document(routineId: string, name: string, version?: number) {
    return this.store.documents.get(routineId, name, version);
  }

  /** Everything that needs the human: open approvals and failures, and agent sessions asking for input. */
  attention(space?: SpaceFilter) {
    const inSpace = (r: RoutineRecord | null) => space === undefined || (r?.space ?? null) === space;
    const items = this.store.attention
      .list({ status: "open" })
      .map((a) => ({ ...a, routine: a.routineId ? (this.store.routines.get(a.routineId) ?? null) : null }))
      .filter((a) => inSpace(a.routine));
    const sessions = this.store.sessions
      .list({ open: true })
      .filter((s) => s.attention !== null)
      .map((s) => ({ ...s, routine: this.store.routines.get(s.routineId) ?? null }))
      .filter((s) => inSpace(s.routine));
    return { items, sessions };
  }

  jobs() {
    const schedules = new Map(this.store.schedules.list().map((s) => [s.name, s]));
    const jobs = [...this.registry.jobs.values()].map((j) => ({
      name: j.name,
      local: j.local,
      space: j.space,
      job: j.job.name,
      description: j.job.description ?? "",
      schedule: j.schedule,
      config: j.config,
      configSchema: jsonSchema(j.job.config),
      /** Topics it declares; null when the job does not say. `job.failed` comes on top, from the scheduler. */
      emits: j.job.emits ? emitNames(j.job) : null,
      ...pick(schedules.get(`job:${j.name}`)),
    }));
    const triggers = [...this.registry.triggers.values()].map((t) => ({
      name: t.name,
      local: t.local,
      space: t.space,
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
    for (const t of ["routine.started", "routine.transition", "routine.finished", "session.ended"]) add(emitters, t, { kind: "engine", name: "engine" });
    add(emitters, "routine.signal", { kind: "engine", name: "agents, CLI and dashboard" });
    for (const j of this.registry.jobs.values()) {
      for (const t of emitNames(j.job)) add(emitters, t, { kind: "job", name: j.name });
      add(emitters, "job.failed", { kind: "job", name: j.name });
    }
    for (const w of this.registry.workflows.values()) {
      for (const t of emitNames(w)) add(emitters, t, { kind: "workflow", name: w.name });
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

  /** With a space: its events and global ones. */
  events(filter: { topic?: string; space?: SpaceFilter; limit?: number }) {
    const { space, ...rest } = filter;
    return this.store.events.recent({ ...rest, ...(space === undefined ? {} : { space }) });
  }

  /**
   * What runs, what finished lately, and what needs you. `finished`: every
   * routine that ended in the day before `now`, as its end time and status
   * only (enough to count and chart them without loading each one).
   */
  overview(space?: SpaceFilter, now = Date.now()) {
    const where = space === undefined ? {} : { space };
    const active = this.routines({ status: ["active", "failed"], ...where });
    const recent = this.store.routines.list({ status: ["done", "cancelled"], limit: 20, ...where }).map((r) => this.routineSummary(r));
    const dayAgo = now - 86_400_000;
    const finished = this.store.routines
      .list({ status: ["done", "cancelled"], limit: 2000, ...where })
      .filter((r) => r.updatedAt >= dayAgo)
      .map((r) => ({ at: r.updatedAt, status: r.status }));
    return { active, recent, finished, attention: this.attention(space), modules: this.registry.modules };
  }
}

interface Party {
  kind: "engine" | "job" | "workflow" | "trigger";
  name: string;
}

function pick(s: { nextAt: number | null; lastAt: number | null; lastError: string | null; runs: number } | undefined) {
  return { nextAt: s?.nextAt ?? null, lastAt: s?.lastAt ?? null, lastError: s?.lastError ?? null, runs: s?.runs ?? 0 };
}

/**
 * The contract exit a transition went through. Recorded since exits were kept;
 * for older rows it is read back from the reason (`"<exit>: <why>"`, written by
 * `ctx.exit`) when the state it left declares that exit, leading to that state.
 */
export function exitTaken(e: Pick<HistoryEntry, "kind" | "from" | "to" | "message" | "by" | "exit">, def: AnyWorkflow | undefined): string | null {
  if (e.kind !== "transition") return null;
  if (e.exit) return e.exit;
  if (e.by !== "workflow" || e.from === null) return null;
  const contract = def?.states[e.from]?.contract;
  if (!contract) return null;
  const words = e.message.split(": ");
  // A loop left with "<loop>: <outcome>" before its outcomes went through ctx.exit.
  const name = contract.loop && words[0] === contract.loop.name ? words[1] : words[0];
  return contract.exits.find((x) => x.name === name && x.to === e.to)?.name ?? null;
}

export function describeWorkflow(w: AnyWorkflow) {
  return {
    name: w.name,
    title: w.title ?? w.name,
    description: w.description ?? "",
    initial: w.initial,
    /** Where it may run (null in the list: global); null: anywhere. */
    spaces: w.spaces ? [...w.spaces] : null,
    input: jsonSchema(w.input),
    data: w.data ? jsonSchema(w.data) : null,
    result: w.result ? jsonSchema(w.result) : null,
    emits: w.emits ? emitNames(w) : null,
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
      /** The declared contract (building blocks), or null for a state without one. */
      contract: s.contract ?? null,
      /** Journaled operations its code no longer makes (`StateDef.retired`). */
      retired: s.retired ? [...s.retired] : [],
      /** The agents it declares it runs (`StateDef.agents`). */
      agents: (s.agents ?? []).map(agentManifest),
      /** The workflows it starts routines of (`StateDef.children`). */
      children: [...(s.children ?? [])],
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

// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { AgentRunner, AgentSpec, ModelChoice } from "../../../ports/runner.ts";
import type { AgentOverrides } from "../../model.ts";
import { applyOverride, overrideFor, overrideText } from "../../overrides.ts";
import type { AgentStart, StateContext, Waits } from "../../define.ts";
import { parseDuration } from "../../duration.ts";
import { toJson } from "../../json.ts";
import type { SessionRecord } from "../../model.ts";
import { promptParts, promptText } from "../../prompt.ts";
import { changed, newId, poolNames } from "../kit.ts";
import type { SessionManager } from "../sessions.ts";
import type { WaitRegistry } from "../waits.ts";
import type { VisitEnv } from "./env.ts";

/**
 * What an agent start runs on under the routine's overrides: its profile and
 * model, the override applied ("pi/gpt-6.2-sol"), and a note for the
 * routine's history when one applied or could not.
 */
function chooseAgent(
  overrides: AgentOverrides,
  workflow: string,
  state: string,
  slot: string | undefined,
  runner: AgentRunner,
  start: { profile: string; model?: ModelChoice },
  continuing: string | null,
): { profile: string; model: ModelChoice | undefined; applied: string | null; note: string | null } {
  const asIs = { profile: start.profile, model: start.model, applied: null, note: null };
  const found = overrideFor(overrides, workflow, state, slot);
  if (!found) return asIs;
  const what = `${overrideText(found.override)} (${found.key === "*" ? "every agent" : found.key})`;
  if (!runner.choices) return { ...asIs, note: `override ${what} not applied: runner ${runner.name} takes none` };
  const r = applyOverride(found.override, { profile: start.profile, model: start.model }, runner.choices(), continuing);
  if ("skipped" in r) return { ...asIs, note: `override ${what} not applied: ${r.skipped}` };
  const was = `${continuing ?? start.profile}${start.model === undefined ? "" : ` · ${typeof start.model === "string" ? start.model : start.model.id}`}`;
  return { profile: r.profile, model: r.model, applied: overrideText(found.override), note: `runs ${r.profile} · ${r.model === undefined ? "default model" : typeof r.model === "string" ? r.model : r.model.id}: override ${what}, instead of ${was}` };
}

export function makeAgent(env: VisitEnv, waits: WaitRegistry, sessions: SessionManager, admission: { admit(): void }, wait: Waits): StateContext<string, unknown, unknown>["agent"] {
  const { d, def, record, signal, input, journal } = env;

  async function startAgent(spec: AgentStart): Promise<string> {
    if (spec.resume !== undefined && spec.fork !== undefined) throw new Error(`${spec.description}: resume or fork, not both`);
    const source = spec.resume ?? spec.fork;
    // A fork reads the conversation, so it waits for its writers too; forks themselves are not writers of it.
    if (source !== undefined) await conversationFree(source, spec.description);
    // A fixed key (not nested counter-based steps) keeps replay stable when admission parks.
    const { key, recorded } = journal.nextOp("step", `agent:${spec.description}`);
    const done = d.store.journal.get(record.id, record.visit, key);
    if (done) return done.result as string;
    if (recorded) journal.unbindTail();
    const idKey = `${key}/id`;
    const reservation = d.store.journal.get(record.id, record.visit, idKey);
    const id = typeof reservation?.result === "string" ? reservation.result : newId();
    if (!reservation) d.store.journal.put({ routineId: record.id, visit: record.visit, key: idKey, result: id, at: d.clock.now() });
    const state = def.states[record.state];
    const view = { input: input, data: env.data };
    const sessionNames = poolNames(state?.sessionUses, view);
    const wanted = [...new Set([...spec.uses ?? [], ...sessionNames].flatMap((n) => d.registry.slots(record.space, n)))];
    // Upgrade old loop-wide agent leases between turns, never under a live writer.
    if (d.store.sessions.list({ routineId: record.id, open: true }).length === 0) {
      for (const name of sessionNames) for (const pool of d.registry.slots(record.space, name)) {
        d.store.leases.release(record.id, d.clock.now(), { scope: "visit", pool });
      }
    }
    const held = d.store.leases.held({ routineId: record.id });
    if (wanted.some((pool) => held.some((l) => l.pool === pool && l.scope !== "session"))) throw new Error("session pools must not also be held by the state or routine");
    try {
      // A replayed grant is only good while its leases are: a reservation
      // released in the meantime (an unknown start outcome, say) queues again.
      for (let n = 0; ; n++) {
        const have = d.store.leases.held({ routineId: record.id }).filter((l) => l.sessionId === id).map((l) => l.pool);
        const missing = wanted.filter((pool) => !have.includes(pool));
        if (missing.length === 0) break;
        const slotKey = n === 0 ? `${key}/slot` : `${key}/slot/${String(n)}`;
        const existing = d.store.waits.byKey(record.id, record.visit, slotKey);
        if (existing && existing.status !== "pending") continue;
        await waits.park(env, slotKey, "slot", toJson({
          pools: missing.map((pool) => ({ pool, scope: "session", sessionId: id })),
          ...(spec.queueWarningAfter === undefined ? {} : { warningAfterMs: parseDuration(spec.queueWarningAfter) }),
        }), {});
        journal.throwIfReplayDiverged();
      }
      journal.throwIfAborted();
    } catch (e) {
      // Admission was abandoned before the runner was invoked.
      d.store.leases.release(record.id, d.clock.now(), { sessionId: id });
      throw e;
    }
    return sessions.launch({
      sessionId: id,
      routineId: record.id,
      reserved: wanted.length > 0,
      signal: signal,
      onFailed: () => { admission.admit(); },
      prepare: () => {
        // Admission metadata is engine-only, never sent to a runner.
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { runner: runnerName, resume, fork, tags, slot: givenSlot, uses: _uses, queueWarningAfter: _warning, ...rest } = spec;
        // A state that declares one agent: every session it starts is that one.
        const declared = state?.agents ?? [];
        const slot = givenSlot ?? (declared.length === 1 ? declared[0]?.role : undefined);
        let runner = d.registry.runner(runnerName);
        let prev: SessionRecord | undefined;
        if (source !== undefined) {
          prev = d.store.sessions.get(source);
          if (!prev) throw new Error(`cannot ${resume === undefined ? "fork" : "resume"} unknown session ${source}`);
          if (runnerName !== undefined && runnerName !== prev.runner) throw new Error(`session ${source} ran on ${prev.runner}, not ${runnerName}`);
          runner = d.registry.runner(prev.runner);
        }
        const { prompt: given, ...asGiven } = rest;
        // The routine's agent overrides, as they are now: a change since the visit began applies to this start.
        const chosen = chooseAgent(d.store.routines.get(record.id)?.agentOverrides ?? {}, record.workflow, record.state, slot, runner, asGiven, prev?.profile ?? null);
        if (chosen.note) {
          d.store.history.append({ routineId: record.id, at: d.clock.now(), kind: "log", from: null, to: null, message: `${spec.description}: ${chosen.note}`, by: record.state });
          changed(d, record.id);
        }
        const place = { ...asGiven, profile: chosen.profile };
        delete place.model;
        if (chosen.model !== undefined) place.model = chosen.model;
        const text = given === undefined ? undefined : promptText(given);
        const base: AgentSpec = { ...place, workDir: d.workDir(record.id), ...(text === undefined ? {} : { prompt: text }) };
        return {
          runner,
          spec: prev === undefined ? base : resume !== undefined ? { ...base, resume: prev.ref } : { ...base, fork: prev.ref },
          build: (ref, now) => {
            const asked = chosen.model === undefined ? null : typeof chosen.model === "string" ? chosen.model : chosen.model.id;
            return {
              id,
              routineId: record.id,
              visit: record.visit,
              runner: runner.name,
              ref,
              description: spec.description,
              mode: spec.mode,
              status: "starting",
              exitCode: null,
              attention: null,
              attentionAt: null,
              attachHint: null,
              startedAt: now,
              updatedAt: now,
              resumes: resume ?? null,
              takeover: false,
              forkOf: fork ?? null,
              profile: prev?.profile || chosen.profile,
              model: asked === null ? (prev?.model ?? null) : null,
              modelRequested: asked ?? prev?.modelRequested ?? null,
              cwd: prev?.cwd ?? null,
              tags: { ...(tags ?? {}), ...(slot === undefined ? {} : { slot }), ...(chosen.applied === null ? {} : { override: chosen.applied }) },
              usage: null,
            };
          },
          persist: (s) => {
            d.store.sessions.insert(s);
            if (given !== undefined) d.store.sessions.setPrompt(s.id, promptParts(given));
          },
        };
      },
      recorded: (s, now) => {
        journal.throwIfReplayDiverged();
        d.store.journal.put({ routineId: record.id, visit: record.visit, key, result: s.id, at: now });
        return s.id;
      },
    });
  }

  /**
   * One writer per conversation: before resuming `sessionId`, wait for every
   * session still running in its conversation to end (a take-over you still
   * have open, say). What is running is journaled, so a replay waits on the
   * same sessions.
   */
  async function conversationFree(sessionId: string, description: string): Promise<void> {
    for (;;) {
      const busy = await journal.step(`conversation free: ${description}`, () => {
        const running = sessions.runningInConversation(sessionId);
        if (running.length > 0) {
          d.store.history.append({
            routineId: record.id,
            at: d.clock.now(),
            kind: "log",
            from: null,
            to: null,
            message: `${description} waits for ${running.map((s) => s.description).join(", ")} to end: one writer per conversation`,
            by: record.state,
          });
          changed(d, record.id);
        }
        return running.map((s) => s.id);
      });
      if (busy.length === 0) return;
      for (const id of busy) await wait.session(id);
    }
  }

  return {
    start: (spec) => startAgent(spec),
    run: async (spec) => {
      const id = await startAgent(spec);
      const res = await wait.session(id);
      if (res.timedOut) throw new Error("unreachable: session wait without timeout timed out");
      return res.value;
    },
    elapsed: (sessionId) => journal.step(`elapsed:${sessionId}`, () => {
      const s = d.store.sessions.get(sessionId);
      if (!s || s.routineId !== record.id || s.status !== "ended") throw new Error(`session ${sessionId} has not confirmed exit`);
      return Math.max(0, s.updatedAt - s.startedAt);
    }),
    countOpen: (filter) => d.store.sessions.list({ open: true }).filter((s) =>
      (filter?.runner === undefined || s.runner === filter.runner) && (filter?.mode === undefined || s.mode === filter.mode)).length,
    stop: async (sessionId) => {
      await journal.step(`stop:${sessionId}`, async () => {
        const s = d.store.sessions.get(sessionId);
        if (!s || s.routineId !== record.id) throw new Error(`unknown session: ${sessionId}`);
        if (s.status === "ended") return null;
        const runner = d.registry.runners.get(s.runner);
        if (!runner?.stop) throw new Error(`runner ${s.runner} cannot stop sessions`);
        await runner.stop(s.ref);
        return null;
      });
    },
  };
}

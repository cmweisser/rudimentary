import { expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/engine/sessions.ts";
import { Pools } from "../src/core/pools.ts";
import type { SessionRecord } from "../src/core/model.ts";
import { ModelUnavailableError } from "../src/ports/runner.ts";
import { pool } from "../src/sdk/index.ts";
import { engineFixture, routineRecord } from "./engine-fixture.ts";
import { FakeRunner } from "./helpers.ts";

const failures = ["resolution error", "not invoked", "model unavailable", "unknown outcome", "aborted after insert"] as const;

it.each(["take-over", "agent"].flatMap((caller) => failures.map((failure) => ({ caller, failure }))))("settles $caller launch: $failure", async ({ caller, failure }) => {
  const runner = new FakeRunner();
  const d = engineFixture({ modules: [], pools: [pool("agents", { limit: 1 })] }, [runner]);
  try {
    const pools = new Pools(d.store, d.registry, d.clock);
    const manager = new SessionManager(d, pools);
    const routine = routineRecord();
    const id = "session";
    const key = `start-invoked:${id}`;
    d.store.routines.insert(routine);
    expect(pools.reserve(routine.id, routine.visit, [{ pool: "agents", scope: "session", sessionId: id }])).toBeNull();
    const error = failure === "model unavailable" ? new ModelUnavailableError(failure) : new Error(failure);
    const start = vi.spyOn(runner, "start");
    const stop = vi.spyOn(runner, "stop");
    const set = vi.spyOn(d.store.kv, "set");
    const emit = vi.spyOn(d.changes, "emit");
    if (failure === "not invoked") set.mockImplementationOnce(() => { throw error; });
    if (failure === "model unavailable" || failure === "unknown outcome") start.mockRejectedValueOnce(error);
    const takeOver = caller === "take-over";
    const controller = new AbortController();
    const onFailed = vi.fn(() => d.store.leases.held({ routineId: routine.id }).length);
    const onUnknownOutcome = vi.fn();
    const recorded = vi.fn((s: SessionRecord) => s.id);
    const prepare = vi.fn(() => {
      if (failure === "resolution error") throw error;
      return {
        runner,
        spec: takeOver ? { profile: "", mode: "interactive" as const, description: "take over: inspect", resume: { id: "prev" } }
          : { profile: "test", mode: "batch" as const, description: "inspect" },
        build: (ref: SessionRecord["ref"], now: number): SessionRecord => ({ id, routineId: routine.id, visit: routine.visit,
          ref, runner: runner.name, description: "inspect", mode: takeOver ? "interactive" : "batch", status: "starting",
          exitCode: null, attention: null, attentionAt: null, attachHint: null, startedAt: now, updatedAt: now,
          resumes: takeOver ? "previous" : null, takeover: takeOver, forkOf: null, profile: "test", model: null,
          modelRequested: null, cwd: null, tags: {}, usage: null }),
        persist: (s: SessionRecord) => {
          d.store.sessions.insert(s);
          controller.abort();
        },
      };
    });
    const outcome = manager.launch({ sessionId: id, routineId: routine.id, reserved: true, signal: controller.signal, prepare, recorded,
      ...(takeOver ? { onUnknownOutcome } : { onFailed }) });
    const aborted = failure === "aborted after insert";
    if (aborted) await expect(outcome).rejects.toThrow("visit cancelled");
    else await expect(outcome).rejects.toBe(error);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(failure === "not invoked" || failure === "resolution error" ? 0 : 1);
    const held = aborted || failure === "unknown outcome";
    expect(d.store.leases.held()).toHaveLength(held ? 1 : 0);
    expect(d.store.kv.get(key)).toBe(held ? d.clock.now() : null);
    expect(onFailed).toHaveBeenCalledTimes(takeOver ? 0 : 1);
    if (!takeOver) expect(onFailed).toHaveReturnedWith(held ? 1 : 0);
    expect(onUnknownOutcome).toHaveBeenCalledTimes(takeOver && failure !== "model unavailable" ? 1 : 0);
    expect(recorded).not.toHaveBeenCalled();
    expect(stop.mock.calls).toEqual(aborted ? [[{ id: "s1" }]] : []);
    expect(emit.mock.calls).toEqual(aborted ? [[{ kind: "session", id }]] : []);
    expect(d.store.sessions.list()).toHaveLength(aborted ? 1 : 0);
  } finally {
    d.store.close();
  }
});

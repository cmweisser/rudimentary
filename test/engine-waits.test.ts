import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WaitRegistry } from "../src/core/engine/waits.ts";
import { defineModule, defineTopic, z } from "../src/sdk/index.ts";
import { engineFixture, routineRecord } from "./engine-fixture.ts";

let d: ReturnType<typeof engineFixture>;
const record = routineRecord({ space: "local" });
const target = { record, signal: new AbortController().signal };
let waits: WaitRegistry;
const onSlotParked = vi.fn();

beforeEach(() => {
  d = engineFixture({ modules: [defineModule({ name: "t", topics: [defineTopic({ name: "event", schema: z.unknown() })] })] });
  d.store.routines.insert(record);
  onSlotParked.mockClear();
  waits = new WaitRegistry(d, onSlotParked);
});
afterEach(() => { d.store.close(); });

it("parks a slot wait, nudges admission and journals the first resolution", async () => {
  const result = waits.park(target, "slot-key", "slot", {}, {});
  const w = d.store.waits.byKey(record.id, 1, "slot-key")!;
  expect(w.status).toBe("pending");
  expect(waits.isParked(record.id)).toBe(true);
  expect(onSlotParked).toHaveBeenCalledTimes(1);
  expect(waits.resolveWait(w.id, { granted: true })).toBe(true);
  expect(waits.resolveWait(w.id, null)).toBe(false);
  expect(waits.isParked(record.id)).toBe(false);
  await expect(result).resolves.toEqual({ granted: true });
  expect(d.store.journal.get(record.id, 1, "slot-key")?.result).toEqual({ granted: true });
});

it("catches up from the sequence, matching only visible events with valid data", async () => {
  const spec = { where: { routineId: record.id }, validated: true };
  const wrongData = d.bus.publish("event", { routineId: record.id, data: "bad" }, "test");
  const wrongTarget = d.bus.publish("event", { routineId: "another", data: 42 }, "test");
  const hit = d.bus.publish("event", { routineId: record.id, data: 42 }, "test");
  const result = waits.park(target, "event-key", "event", spec, { sinceSeq: 0, topic: "event", validator: z.number() });
  await expect(result).resolves.toEqual({ timedOut: false, value: hit });
  const pending = waits.park(target, "accepts", "event", spec, { topic: "event", validator: z.number() });
  const w = d.store.waits.byKey(record.id, 1, "accepts")!;
  expect(waits.accepts(w, hit)).toBe(true);
  expect(waits.accepts(w, { ...hit, space: "elsewhere" })).toBe(false);
  expect(waits.accepts(w, wrongData)).toBe(false);
  expect(waits.accepts(w, wrongTarget)).toBe(false);
  waits.resolveWait(w.id, null);
  await pending;
});

it("drops a cancelled wait's validator and dismisses its attention item", () => {
  const validator = z.number();
  void waits.park(target, "input-key", "input", {}, { validator, attention: { kind: "input", title: "Number", body: "", options: [], spec: null } });
  const w = d.store.waits.byKey(record.id, 1, "input-key")!;
  expect(waits.validatorFor(w.id)).toBe(validator);
  waits.cancelWaits(record.id, 1);
  expect(d.store.waits.get(w.id)?.status).toBe("cancelled");
  expect(d.store.attention.byWait(w.id)?.status).toBe("dismissed");
  expect(waits.validatorFor(w.id)).toBeUndefined();
});

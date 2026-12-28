// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { z } from "zod";
import { refName, type ApprovalResponse, type ReviewResponse, type RoutineResult, type SessionResult, type SignalDef, type TopicDef, type WaitResult, type Waits } from "../../define.ts";
import { decisionMarkdown, decisionProblem, decisionSpec, type DecisionResponse } from "../../decision.ts";
import { parseDuration, type Duration } from "../../duration.ts";
import { field, isRecord, toJson, type Json } from "../../json.ts";
import type { EventRecord, RoutineRecord } from "../../model.ts";
import { jsonSchemaOf, specWhere, type EngineDeps } from "../kit.ts";
import type { ParkOptions, WaitRegistry } from "../waits.ts";
import type { VisitEnv } from "./env.ts";

/**
 * Where a new wait for signal `name` starts counting: from when the routine
 * entered this state, so a signal sent once the state shows (a follow-up to
 * an idle conversation) is not lost before the state's code registers its
 * wait; but after the signal an earlier wait for `name` in this visit took,
 * so a second wait does not fire on the first one's signal.
 */
function signalSince(d: EngineDeps, record: RoutineRecord, name: string): { sinceSeq?: number } {
  const start = d.store.journal.get(record.id, record.visit, "__seq")?.result;
  if (typeof start !== "number") return {};
  let since = start;
  for (const w of d.store.waits.ofRoutine(record.id)) {
    if (w.visit !== record.visit || w.status !== "resolved" || w.topic !== "routine.signal" || field(specWhere(w.spec), "name") !== name) continue;
    const seq = isRecord(w.result) && isRecord(w.result["value"]) ? w.result["value"]["seq"] : undefined;
    if (typeof seq === "number" && seq > since) since = seq;
  }
  return { sinceSeq: since };
}

export function makeWaits(env: VisitEnv, waits: WaitRegistry): Waits {
  const { d, record, journal } = env;
  const timeoutAt = (t: Duration | undefined) => (t === undefined ? null : d.clock.now() + parseDuration(t));
  const timed = <T>(raw: Json) => raw as unknown as WaitResult<T>;
  const park = (kind: string, name: string, spec: Json, opts: ParkOptions) => {
    journal.throwIfAborted();
    return waits.park(env, journal.nextKey("wait", name), kind, spec, opts);
  };
  return {
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- implements both overloads, calls neither
    event: async <P>(ref: string | TopicDef<P, unknown>, options: { where?: unknown; timeout?: Duration; after?: number } = {}) => {
      const topic = refName(ref);
      if (!d.registry.topics.has(topic)) throw new Error(`unknown topic: ${topic}`);
      // Erase the handle's filter type at the stored wait boundary, just like its topic.
      const spec = { topic, where: (options.where ?? null) as Json };
      const since = options.after === undefined ? {} : { sinceSeq: options.after };
      return timed<EventRecord & { payload: P }>(await park("event", topic, spec, { topic, dueAt: timeoutAt(options.timeout), ...since }));
    },
    signal: async <T>(ref: string | SignalDef<T>, options: { timeout?: Duration; schema?: z.ZodType<T> } = {}): Promise<WaitResult<T>> => {
      const name = refName(ref);
      const schema = typeof ref === "string" ? options.schema : ref.schema;
      const spec = toJson({
        topic: "routine.signal",
        where: { routineId: record.id, name },
        ...(schema ? { validated: true, schema: jsonSchemaOf(schema) } : {}),
      });
      const raw = timed<EventRecord>(
        await park("event", `signal:${name}`, spec, {
          topic: "routine.signal",
          dueAt: timeoutAt(options.timeout),
          ...signalSince(d, record, name),
          ...(schema ? { validator: schema } : {}),
        }),
      );
      if (raw.timedOut) return raw;
      const payload = raw.value.payload;
      const data = isRecord(payload) ? (payload["data"] ?? null) : null;
      return { timedOut: false, value: schema ? schema.parse(data) : (data as T) };
    },
    sleep: async (duration) => {
      await park("timer", "sleep", null, { dueAt: d.clock.now() + parseDuration(duration) });
    },
    until: async (at) => {
      await park("timer", "until", null, { dueAt: typeof at === "number" ? at : at.getTime() });
    },
    file: async (path, options = {}) => timed<string>(await park("file", path, { path }, { dueAt: timeoutAt(options.timeout) })),
    process: async (pid, options = {}) => timed<null>(await park("process", String(pid), { pid }, { dueAt: timeoutAt(options.timeout) })),
    session: async (sessionId, options = {}) =>
      timed<SessionResult>(await park("session", sessionId, { sessionId }, { dueAt: timeoutAt(options.timeout) })),
    approval: async (req) => {
      const options = req.options ?? ["approve", "rework"];
      const attention = { title: req.title, body: req.body ?? "", options };
      return (await park("approval", req.title, toJson(attention), {
        attention: { kind: "approval", ...attention, spec: null },
      })) as unknown as ApprovalResponse;
    },
    // An approval with a structured spec: same kind and key, so journals written by either replay onto the other.
    decision: async <O extends string>(req: Parameters<Waits["decision"]>[0]) => {
      const problem = decisionProblem(req);
      if (problem) throw new Error(problem);
      const card = decisionSpec(req);
      const spec = toJson(card);
      const attention = { title: req.title, body: decisionMarkdown(card), options: card.options.map((o) => o.name) };
      const raw = (await park("approval", req.title, toJson({ ...attention, decision: spec }), {
        attention: { kind: "approval", ...attention, spec },
      })) as unknown as ApprovalResponse;
      return { option: raw.decision as O, decision: raw.decision as O, comment: raw.comment, by: raw.by ?? "" } satisfies DecisionResponse<O>;
    },
    input: async <T>(req: { title: string; body?: string; schema: z.ZodType<T>; initial?: Json }): Promise<T> => {
      const spec = toJson({ schema: jsonSchemaOf(req.schema), initial: req.initial ?? null });
      const raw = await park("input", req.title, spec, {
        attention: { kind: "input", title: req.title, body: req.body ?? "", options: [], spec },
        validator: req.schema,
      });
      return req.schema.parse(raw);
    },
    review: async (req) => {
      const options = req.options ?? ["approve", "rework"];
      const { version } = await journal.step(`document:${req.document}`, () => {
        const doc = d.store.documents.put(record.id, req.document, req.body, d.clock.now(), { state: record.state, visit: record.visit, meta: { ...req.meta, review: true } });
        return { version: doc.version };
      });
      const previous = d.store.attention
        .list({ routineId: record.id })
        .find((a) => a.kind === "review" && a.status === "resolved" && field(a.spec, "document") === req.document);
      const spec = toJson({
        document: req.document,
        version,
        format: req.format ?? "markdown",
        description: req.description ?? "",
        previous: previous ? { version: isRecord(previous.spec) ? previous.spec["version"] : null, review: previous.response, replies: req.replies ?? [] } : null,
      });
      const raw = await park("review", req.document, spec, {
        attention: { kind: "review", title: req.title, body: req.body, options, spec },
      });
      return raw as unknown as ReviewResponse;
    },
    routine: (async (routineId: string, options?: { timeout?: Duration; failures?: boolean }) => {
      const res = timed<RoutineResult>(await park("routine", routineId, { routineId, failures: options?.failures ?? false }, { dueAt: timeoutAt(options?.timeout) }));
      if (options?.timeout !== undefined) return res;
      if (res.timedOut) throw new Error("unreachable: routine wait without timeout timed out");
      return res.value;
    }) as Waits["routine"],
    custom: async (kind, spec, options = {}) => {
      if (!d.registry.providers.has(kind)) throw new Error(`no wait provider for kind ${kind}`);
      return timed<Json>(await park(kind, kind, spec, { dueAt: timeoutAt(options.timeout) }));
    },
  };
}

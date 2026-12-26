import type { z } from "zod";
import { refName, type ApprovalResponse, type ReviewResponse, type RoutineResult, type SessionResult, type SignalDef, type TopicDef, type WaitResult, type Waits } from "../../define.ts";
import { decisionMarkdown, decisionProblem, decisionSpec, type DecisionResponse } from "../../decision.ts";
import { parseDuration, type Duration } from "../../duration.ts";
import { field, isRecord, toJson, type Json } from "../../json.ts";
import type { EventRecord } from "../../model.ts";
import { jsonSchemaOf } from "../../schema.ts";
import { isTurnDecision, TURN_RESULT_PREFIX, TURN_SIGNAL, type TurnWaits } from "../../turn-result.ts";
import { changed } from "../kit.ts";
import type { ParkOptions, WaitRegistry } from "../waits.ts";
import type { VisitEnv } from "./env.ts";

export function makeWaits(env: VisitEnv, waits: WaitRegistry): TurnWaits {
  const { d, record, journal } = env;
  const timeoutAt = (t: Duration | undefined) => (t === undefined ? null : d.clock.now() + parseDuration(t));
  const timed = <T>(raw: Json) => raw as unknown as WaitResult<T>;
  const park = (kind: string, name: string, spec: Json, opts: ParkOptions) => {
    journal.throwIfAborted();
    return waits.park(env, journal.nextKey("wait", name), kind, spec, opts);
  };
  const signalKey = (name: string) => {
    journal.throwIfAborted();
    return journal.nextKey("wait", `signal:${name}`);
  };
  const receiveSignal = async <T>(key: string, name: string, schema?: z.ZodType<T>, timeout?: Duration): Promise<WaitResult<T>> => {
    const spec = toJson({
      topic: "routine.signal",
      where: { routineId: record.id, name },
      ...(schema ? { validated: true, schema: jsonSchemaOf(schema) } : {}),
    });
    const raw = timed<EventRecord>(await waits.park(env, key, "event", spec, {
      topic: "routine.signal",
      dueAt: timeoutAt(timeout),
      ...(schema ? { validator: schema } : {}),
    }));
    if (raw.timedOut) return raw;
    const payload = raw.value.payload;
    const data = isRecord(payload) ? (payload["data"] ?? null) : null;
    return { timedOut: false, value: schema ? schema.parse(data) : (data as T) };
  };
  return {
    [TURN_SIGNAL]: <T>(signal: SignalDef<T>) => {
      const waitKey = signalKey(signal.name);
      // Metadata, not a workflow operation: keep the existing replay sequence intact.
      const key = (session: string) => `${TURN_RESULT_PREFIX}${waitKey}/${session}`;
      const recorded = (session: string) => {
        const result = d.store.journal.get(record.id, record.visit, key(session))?.result;
        return isRecord(result) && isTurnDecision(result["decision"]) ? result["decision"] : undefined;
      };
      return {
        result: receiveSignal(waitKey, signal.name, signal.schema),
        recorded,
        record: (session, decision) => {
          journal.throwIfAborted();
          if (recorded(session) === decision) return;
          d.store.journal.put({ routineId: record.id, visit: record.visit, key: key(session), result: { session, waitKey, decision }, at: d.clock.now() });
          changed(d, record.id);
        },
      };
    },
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
      return receiveSignal(signalKey(name), name, schema, options.timeout);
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

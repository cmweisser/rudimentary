import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import type { Bus } from "../../core/bus.ts";
import type { Changes } from "../../core/changes.ts";
import type { Engine } from "../../core/engine.ts";
import type { Queries } from "../../core/queries.ts";
import { Invalid, NotFound } from "../../core/registry.ts";
import type { Scheduler } from "../../core/scheduler.ts";

export interface HttpDeps {
  engine: Engine;
  scheduler: Scheduler;
  queries: Queries;
  bus: Bus;
  changes: Changes;
  /** Built dashboard to serve at /. */
  uiDir?: string;
  /** When set, every /api request needs `Authorization: Bearer <token>` (or ?token= for the event stream). */
  token?: string;
}

const startBody = z.object({ workflow: z.string(), input: z.unknown(), key: z.string().optional(), title: z.string().optional() });
const transitionBody = z.object({ to: z.string(), force: z.boolean().optional(), reason: z.string().optional() });
const resolveBody = z.object({ decision: z.string(), comment: z.string().default("") });
const eventBody = z.object({ topic: z.string(), payload: z.unknown() });
const signalBody = z.object({ name: z.string(), data: z.json().optional() });
const routineQuery = z.object({ status: z.string().optional(), limit: z.coerce.number().int().positive().max(1000).optional() });
const eventQuery = z.object({ topic: z.string().optional(), limit: z.coerce.number().int().positive().max(1000).optional() });

const STATUSES = ["active", "failed", "done", "cancelled"] as const;

/**
 * Driving adapter: the HTTP API and the dashboard. It accepts data only —
 * workflow inputs, decisions, events on external topics — never code.
 */
export function createHttpServer(d: HttpDeps): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  const by = (req: FastifyRequest) => `api:${req.ip}`;

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof NotFound) return reply.code(404).send({ error: err.message });
    if (err instanceof Invalid || err instanceof z.ZodError) {
      return reply.code(400).send({ error: err instanceof z.ZodError ? z.prettifyError(err) : err.message });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: (err as Error).message });
    return reply.code(500).send({ error: (err as Error).message });
  });

  if (d.token) {
    const token = d.token;
    app.addHook("onRequest", async (req, reply) => {
      if (!req.url.startsWith("/api/")) return;
      const header = req.headers.authorization;
      const query = new URL(req.url, "http://x").searchParams.get("token");
      if (header !== `Bearer ${token}` && query !== token) await reply.code(401).send({ error: "unauthorized" });
    });
  }

  app.get("/api/overview", () => d.queries.overview());
  app.get("/api/workflows", () => d.queries.workflows());
  app.get("/api/topics", () => d.queries.topics());
  app.get("/api/jobs", () => d.queries.jobs());
  app.get("/api/attention", () => d.queries.attention());

  app.get("/api/routines", (req) => {
    const q = routineQuery.parse(req.query);
    const status = q.status?.split(",").filter((s): s is (typeof STATUSES)[number] => (STATUSES as readonly string[]).includes(s));
    return d.queries.routines({ ...(status ? { status } : {}), ...(q.limit ? { limit: q.limit } : {}) });
  });

  app.get<{ Params: { id: string } }>("/api/routines/:id", (req) => {
    const r = d.queries.routine(req.params.id);
    if (!r) throw new NotFound(`unknown routine: ${req.params.id}`);
    return r;
  });

  app.post("/api/routines", async (req, reply) => {
    const b = startBody.parse(req.body);
    const res = d.engine.start(b.workflow, { input: b.input, ...(b.key ? { key: b.key } : {}), ...(b.title ? { title: b.title } : {}) }, by(req));
    return reply.code(res.created ? 201 : 200).send(res);
  });

  app.post<{ Params: { id: string } }>("/api/routines/:id/transition", async (req) => {
    const b = transitionBody.parse(req.body);
    await d.engine.transition(req.params.id, b.to, {
      by: by(req),
      ...(b.force === undefined ? {} : { force: b.force }),
      ...(b.reason === undefined ? {} : { reason: b.reason }),
    });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/routines/:id/retry", async (req) => {
    await d.engine.retry(req.params.id, by(req));
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/routines/:id/cancel", async (req) => {
    await d.engine.cancel(req.params.id, by(req));
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/routines/:id/signal", (req) => {
    const b = signalBody.parse(req.body);
    const e = d.bus.publish("routine.signal", { routineId: req.params.id, name: b.name, ...(b.data === undefined ? {} : { data: b.data }) }, by(req), {
      external: true,
    });
    return { seq: e.seq };
  });

  app.post<{ Params: { id: string } }>("/api/attention/:id/resolve", (req) => {
    const b = resolveBody.parse(req.body);
    d.engine.resolveAttention(req.params.id, b.decision, b.comment, by(req));
    return { ok: true };
  });

  app.get("/api/events", (req) => d.queries.events(stripUndefined(eventQuery.parse(req.query))));

  app.post("/api/events", (req) => {
    const b = eventBody.parse(req.body);
    const e = d.bus.publish(b.topic, b.payload, by(req), { external: true });
    return { seq: e.seq };
  });

  app.post<{ Params: { name: string } }>("/api/jobs/:name/run", async (req) => {
    await d.scheduler.runJob(req.params.name);
    return { ok: true };
  });

  /** Server-sent events: a coalesced "something changed" ping; the UI refetches what it shows. */
  app.get("/api/stream", (req, reply: FastifyReply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write("retry: 2000\n\n");
    let pending = new Set<string>();
    let timer: NodeJS.Timeout | undefined;
    const flush = () => {
      timer = undefined;
      res.write(`event: change\ndata: ${JSON.stringify([...pending])}\n\n`);
      pending = new Set();
    };
    const off = d.changes.subscribe((c) => {
      pending.add(`${c.kind}:${c.id}`);
      timer ??= setTimeout(flush, 150);
    });
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    req.raw.on("close", () => {
      off();
      clearInterval(ping);
      if (timer) clearTimeout(timer);
    });
  });

  if (d.uiDir && existsSync(d.uiDir)) {
    void app.register(fastifyStatic, { root: d.uiDir, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.code(404).send({ error: "not found" });
      return reply.sendFile("index.html");
    });
  } else {
    app.get("/", () => ({ error: "dashboard not built; run `npm run build`" }));
  }

  return app;
}

function stripUndefined<T extends object>(o: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as never;
}

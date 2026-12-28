// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import type { Bus } from "../../core/bus.ts";
import type { Changes } from "../../core/changes.ts";
import { changedStates, diffWorkflows, previewRouting, type ContractDiff, type RoutingItem, type WorkflowDescription } from "../../core/contractdiff.ts";
import { parseDuration } from "../../core/duration.ts";
import type { Engine } from "../../core/engine.ts";
import type { Queries, SpaceFilter } from "../../core/queries.ts";
import { Invalid, NotFound } from "../../core/registry.ts";
import type { Scheduler } from "../../core/scheduler.ts";

/** A piece of what the server runs: its name, package version and git commit, each null when unknown. */
export interface Build {
  name: string;
  version: string | null;
  sha: string | null;
  /** The commit's date, ISO 8601. */
  date: string | null;
  /** Tracked files changed since that commit. */
  dirty: boolean;
  /** The checkout's directory, where it is one (absent in older reports). */
  root?: string | null;
}

/** What /api/about reports: rudimentary, the config (null when it lives in rudimentary's checkout), and since when. */
export interface About {
  rudimentary: Build;
  config: Build | null;
  startedAt: string;
}

/** One start of the server, remembered across restarts: when, and the commit of each build it ran. */
export interface BuildRun {
  startedAt: string;
  /** Commit by build name ("rudimentary", "flows"); null where it was not in git. */
  shas: Record<string, string | null>;
  /** Builds that had uncommitted changes. */
  dirty: string[];
}

/** Read-only access to the builds' checkouts at any commit, by build name. Throws on a refused request. */
export interface SourceReader {
  repos(): { name: string; root: string }[];
  /** A file at a commit. */
  file(repo: string, sha: string, path: string): string;
  /** Lines containing `text` (fixed string) at a commit, at most `limit` (default 100). */
  grep(repo: string, sha: string, text: string, limit?: number): { path: string; line: number; text: string }[];
  /** The last commit on the checkout's branch before `at` (ISO): what probably ran then, where no start was remembered. */
  before(repo: string, at: string): { sha: string; date: string } | null;
  /** What changed from one commit to another: the files with their line counts, and the patch (clipped). */
  diff(repo: string, from: string, to: string): SourceDiff;
}

export interface SourceDiff {
  repo: string;
  from: string;
  to: string;
  files: { path: string; additions: number; deletions: number }[];
  patch: string;
  /** The patch was longer than the reader returns. */
  clipped: boolean;
}

/**
 * The installation's workflows at other commits, for the contract diff
 * (`GET /api/contracts/diff`). Throws an error named `SourceError` on a
 * refused request: another repo, a commit it does not have, a config that
 * does not load.
 */
export interface WorkflowVersions {
  /** The repo workflows are loaded from: the config's checkout ("flows"). */
  repo(): string;
  /** A commit, branch or tag of `repo`, as a full sha. */
  resolve(repo: string, rev: string): string;
  /** The workflows the config at `rev` describes; kept by commit. */
  load(repo: string, rev: string): Promise<{ sha: string; workflows: WorkflowDescription[] }>;
}

export interface HttpDeps {
  engine: Engine;
  scheduler: Scheduler;
  queries: Queries;
  bus: Bus;
  changes: Changes;
  /** Built dashboard to serve at /. */
  uiDir?: string;
  /** What is running, for /api/about. */
  about?: About;
  /** When set, every /api request needs `Authorization: Bearer <token>` (or ?token= for the event stream). */
  token?: string;
  /**
   * A token that may only read: a request carrying it gets GET (and HEAD)
   * and a 403 for anything else, whether or not `token` is set. Agents that
   * inspect the instance get this one.
   */
  readToken?: string;
  /** The server's starts, remembered across restarts, oldest first: for `GET /api/builds`. */
  runs?: BuildRun[];
  /** The builds' source at any commit: for `/api/source/*`. */
  source?: SourceReader;
  /** The config's workflows at other commits: for `/api/contracts/diff`. */
  versions?: WorkflowVersions;
}

/** A routine's agent overrides: by agent key ("*", "<state>.<role>", "<workflow>/<state>.<role>"), a harness and a model. */
const agentsBody = z.record(z.string(), z.object({ harness: z.string().min(1), model: z.string().min(1) }));
const startBody = z.object({
  workflow: z.string(),
  agents: agentsBody.optional(),
  input: z.unknown(),
  key: z.string().optional(),
  title: z.string().optional(),
  priority: z.number().int().optional(),
  space: z.string().optional(),
});
const transitionBody = z.object({ to: z.string(), force: z.boolean().optional(), reason: z.string().optional() });
const priorityBody = z.object({ priority: z.number().int() });
const controlBody = z.object({ step: z.boolean().optional(), breakpoints: z.array(z.string()).optional() });
const overrideBody = z.object({
  pool: z.string(),
  limit: z.number().int().min(0).nullable().optional(),
  perHour: z.number().int().min(0).nullable().optional(),
  perDay: z.number().int().min(0).nullable().optional(),
  /** How long the override holds, e.g. "3h"; or `until` (epoch ms). `clear: true` removes it. */
  for: z.string().optional(),
  until: z.number().optional(),
  clear: z.boolean().optional(),
});
const eventBody = z.object({ topic: z.string(), payload: z.unknown(), space: z.string().optional() });
const signalBody = z.object({ name: z.string(), data: z.json().optional() });
/** `?space=<name>`, or `?space=global` for what belongs to no space; left out: every space. */
const spaceQuery = z.object({ space: z.string().optional() });
const routineQuery = spaceQuery.extend({ status: z.string().optional(), workflow: z.string().optional(), limit: z.coerce.number().int().positive().max(1000).optional() });
const sourceQuery = z.object({ repo: z.string(), sha: z.string() });
const diffQuery = z.object({
  repo: z.string().optional(),
  from: z.string().min(1),
  to: z.string().min(1),
  workflow: z.string().optional(),
  /** Recent routines per workflow the preview replays. */
  limit: z.coerce.number().int().positive().max(500).optional(),
});
const eventQuery = spaceQuery.extend({ topic: z.string().optional(), limit: z.coerce.number().int().positive().max(1000).optional() });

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

  if (d.token || d.readToken) {
    const { token, readToken } = d;
    app.addHook("onRequest", async (req, reply) => {
      if (!req.url.startsWith("/api/")) return;
      const header = req.headers.authorization;
      const query = new URL(req.url, "http://x").searchParams.get("token");
      const given = header?.startsWith("Bearer ") ? header.slice(7) : query;
      // The read-only token reads, and only reads: checked before the full token, so it never falls through to "no token needed".
      if (readToken && given === readToken) {
        if (req.method !== "GET" && req.method !== "HEAD") await reply.code(403).send({ error: "this token may only read" });
        return;
      }
      if (token && given !== token) await reply.code(401).send({ error: "unauthorized" });
    });
  }

  /** The space a query names: undefined (all), null (`global`), or a known space. */
  const spaceOf = (req: FastifyRequest): SpaceFilter => {
    const { space } = spaceQuery.parse(req.query);
    if (space === undefined || space === "") return undefined;
    if (space === "global") return null;
    return d.engine.space(space);
  };

  app.get("/api/about", () => d.about ?? null);
  app.get("/api/builds", () => d.runs ?? []);
  const source = () => {
    if (!d.source) throw new NotFound("this server reads no source");
    return d.source;
  };
  const refused = (e: unknown) => (e instanceof Error && e.name === "SourceError" ? new Invalid(e.message) : e);
  app.get("/api/source/repos", () => source().repos());
  app.get("/api/source/file", (req) => {
    const q = sourceQuery.extend({ path: z.string() }).parse(req.query);
    try {
      return { repo: q.repo, sha: q.sha, path: q.path, text: source().file(q.repo, q.sha, q.path) };
    } catch (e) {
      throw refused(e);
    }
  });
  app.get("/api/source/grep", (req) => {
    const q = sourceQuery.extend({ text: z.string().min(1), limit: z.coerce.number().int().positive().max(500).optional() }).parse(req.query);
    try {
      return source().grep(q.repo, q.sha, q.text, q.limit);
    } catch (e) {
      throw refused(e);
    }
  });
  app.get("/api/source/before", (req) => {
    const q = z.object({ repo: z.string(), at: z.string() }).parse(req.query);
    try {
      return source().before(q.repo, q.at);
    } catch (e) {
      throw refused(e);
    }
  });
  app.get("/api/source/diff", (req) => {
    const q = z.object({ repo: z.string(), from: z.string(), to: z.string() }).parse(req.query);
    try {
      return source().diff(q.repo, q.from, q.to);
    } catch (e) {
      throw refused(e);
    }
  });
  app.get("/api/contracts/diff", async (req) => {
    const q = diffQuery.parse(req.query);
    try {
      return await contractDiff(d, q);
    } catch (e) {
      throw refused(e);
    }
  });
  app.get("/api/spaces", () => d.queries.spaces());
  app.get("/api/overview", (req) => d.queries.overview(spaceOf(req)));
  app.get("/api/workflows", () => d.queries.workflows());
  app.get<{ Params: { name: string }; Querystring: { limit?: string } }>("/api/workflows/:name/agents", (req) => {
    const limit = z.coerce.number().int().positive().max(200).optional().parse(req.query.limit);
    const seen = d.queries.agentsSeen(req.params.name, limit);
    if (!seen) throw new NotFound(`unknown workflow: ${req.params.name}`);
    return seen;
  });
  /** What a routine's agents may be switched to, and (with `workflow`) which agents a routine of it has. */
  app.get<{ Querystring: { workflow?: string } }>("/api/agent-choices", (req) => d.engine.agentChoices(req.query.workflow));
  app.get("/api/topics", () => d.queries.topics());
  app.get("/api/jobs", () => d.queries.jobs());
  app.get("/api/attention", (req) => d.queries.attention(spaceOf(req)));

  app.get("/api/routines", (req) => {
    const q = routineQuery.parse(req.query);
    const status = q.status?.split(",").filter((s): s is (typeof STATUSES)[number] => (STATUSES as readonly string[]).includes(s));
    const space = spaceOf(req);
    return d.queries.routines({
      ...(status ? { status } : {}),
      ...(q.workflow ? { workflow: q.workflow } : {}),
      ...(q.limit ? { limit: q.limit } : {}),
      ...(space === undefined ? {} : { space }),
    });
  });

  app.get<{ Params: { id: string } }>("/api/routines/:id", (req) => {
    const r = d.queries.routine(req.params.id);
    if (!r) throw new NotFound(`unknown routine: ${req.params.id}`);
    return r;
  });

  app.get<{ Params: { id: string }; Querystring: { state?: string } }>("/api/routines/:id/visits", (req) => {
    const v = d.queries.visits(req.params.id, req.query.state || undefined);
    if (!v) throw new NotFound(`unknown routine: ${req.params.id}`);
    return v;
  });

  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>("/api/routines/:id/moves", (req) => {
    const m = d.queries.moves(req.params.id, req.query.from || undefined, req.query.to || undefined);
    if (!m) throw new NotFound(`unknown routine: ${req.params.id}`);
    return m;
  });

  app.post("/api/routines", async (req, reply) => {
    const b = startBody.parse(req.body);
    const res = d.engine.start(
      b.workflow,
      {
        input: b.input,
        ...(b.key ? { key: b.key } : {}),
        ...(b.title ? { title: b.title } : {}),
        ...(b.priority === undefined ? {} : { priority: b.priority }),
        ...(b.space ? { space: b.space } : {}),
      },
      by(req),
      b.agents ? { agents: b.agents } : {},
    );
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

  app.post<{ Params: { id: string } }>("/api/routines/:id/rerun", async (req) => {
    await d.engine.rerun(req.params.id, by(req));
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
    d.engine.signal(req.params.id, b.name, b.data, by(req));
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/routines/:id/control", (req) => {
    const b = controlBody.parse(req.body);
    return d.engine.setControl(req.params.id, { ...(b.step === undefined ? {} : { step: b.step }), ...(b.breakpoints === undefined ? {} : { breakpoints: b.breakpoints }) }, by(req));
  });

  /** Replace the routine's agent overrides; agents started from now on take them. */
  app.post<{ Params: { id: string } }>("/api/routines/:id/agents", (req) => {
    const b = z.object({ agents: agentsBody }).parse(req.body);
    return { agents: d.engine.setAgentOverrides(req.params.id, b.agents, by(req)) };
  });

  app.post<{ Params: { id: string } }>("/api/routines/:id/continue", (req) => {
    d.engine.continue(req.params.id, by(req));
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/routines/:id/priority", (req) => {
    d.engine.setPriority(req.params.id, priorityBody.parse(req.body).priority, by(req));
    return { ok: true };
  });

  app.get<{ Params: { id: string; name: string }; Querystring: { version?: string } }>("/api/routines/:id/documents/:name", (req) => {
    const v = req.query.version === undefined ? undefined : Number(req.query.version);
    const doc = d.queries.document(req.params.id, req.params.name, v);
    if (!doc) throw new NotFound(`no document ${req.params.name}${v === undefined ? "" : ` v${String(v)}`} on routine ${req.params.id}`);
    return doc;
  });

  /** Body by kind: approval { decision, comment }, input { values }, review { decision, comment, threads }. */
  app.get<{ Params: { id: string } }>("/api/sessions/:id/transcript", async (req) => {
    const t = await d.engine.transcript(req.params.id);
    // The turns are a richer view of the same conversation; failing to read them leaves the text.
    const turns = await d.engine.conversation(req.params.id).catch(() => null);
    return { ...t, turns };
  });
  app.get<{ Params: { id: string } }>("/api/sessions/:id/prompt", (req) => {
    const p = d.queries.sessionPrompt(req.params.id);
    if (!p) throw new NotFound(`unknown session: ${req.params.id}`);
    return p;
  });
  /** Continue an ended session's conversation interactively (in tmux, for the ais runner); returns the new session. */
  app.post<{ Params: { id: string } }>("/api/sessions/:id/takeover", async (req) => ({ session: await d.engine.takeOver(req.params.id, by(req)) }));

  app.post<{ Params: { id: string } }>("/api/attention/:id/resolve", (req) => {
    d.engine.answer(req.params.id, req.body, by(req));
    return { ok: true };
  });

  app.get("/api/pools", () => d.engine.pools.usage());

  app.post("/api/pools/override", (req) => {
    const b = overrideBody.parse(req.body);
    if (b.clear) {
      d.engine.pools.setOverride(b.pool, null);
    } else {
      const until = b.until ?? (b.for ? Date.now() + parseDuration(b.for) : undefined);
      if (until === undefined) throw new Invalid("give `for` (e.g. \"3h\") or `until`");
      d.engine.pools.setOverride(b.pool, {
        until,
        by: by(req),
        ...(b.limit === undefined ? {} : { limit: b.limit }),
        ...(b.perHour === undefined ? {} : { perHour: b.perHour }),
        ...(b.perDay === undefined ? {} : { perDay: b.perDay }),
      });
    }
    d.engine.admit();
    d.changes.emit({ kind: "pool", id: b.pool });
    return d.engine.pools.usage().find((p) => p.name === b.pool) ?? null;
  });

  app.get("/api/events", (req) => {
    const q = eventQuery.parse(req.query);
    const space = spaceOf(req);
    return d.queries.events({ ...stripUndefined({ topic: q.topic, limit: q.limit }), ...(space === undefined ? {} : { space }) });
  });

  app.post("/api/events", (req) => {
    const b = eventBody.parse(req.body);
    const e = d.bus.publish(b.topic, b.payload, by(req), { external: true, space: b.space ?? null });
    return { seq: e.seq };
  });

  app.post<{ Params: { name: string } }>("/api/jobs/:name/run", async (req) => {
    await d.scheduler.runJob(req.params.name);
    return { ok: true };
  });

  /**
   * Open event streams. They are hijacked, so Fastify does not track them, and
   * `close()` would wait on every open dashboard tab; end them first.
   */
  const streams = new Set<FastifyReply["raw"]>();
  app.addHook("preClose", (done) => {
    for (const res of streams) res.end();
    done();
  });

  /** Server-sent events: a coalesced "something changed" ping; the UI refetches what it shows. */
  app.get("/api/stream", (req, reply: FastifyReply) => {
    reply.hijack();
    const res = reply.raw;
    streams.add(res);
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
      streams.delete(res);
      off();
      clearInterval(ping);
      if (timer) clearTimeout(timer);
    });
  });

  if (d.uiDir && existsSync(d.uiDir)) {
    // wildcard: files are looked up per request, so a rebuilt dashboard is served without a restart.
    void app.register(fastifyStatic, { root: d.uiDir, wildcard: true });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.code(404).send({ error: "not found" });
      return reply.sendFile("index.html");
    });
  } else {
    app.get("/", () => ({ error: "dashboard not built; run `npm run build`" }));
  }

  return app;
}

/** One side of a contract diff: what was asked for, the commit it is, and whether it is what the server runs. */
export interface DiffSide {
  rev: string;
  repo: string;
  /** The full sha; for `running`, the commit the server started from (null outside git). */
  sha: string | null;
  running: boolean;
  /** For `running`: the checkout had uncommitted changes when the server started. */
  dirty: boolean;
}

/** A visit the new version would route differently, with its routine. */
export type PreviewItem = RoutingItem & { title: string; status: string };

export interface DiffResponse {
  from: DiffSide;
  to: DiffSide;
  diff: ContractDiff;
  /** The descriptions of the workflows that are not the same, on each side, to draw their states. */
  before: WorkflowDescription[];
  after: WorkflowDescription[];
  /** Per changed or removed workflow: recent routines replayed against the `to` version. */
  preview: { workflow: string; routines: number; items: PreviewItem[] }[];
}

async function contractDiff(d: HttpDeps, q: z.infer<typeof diffQuery>): Promise<DiffResponse> {
  const config = d.about?.config ?? d.about?.rudimentary ?? null;
  const repo = q.repo ?? d.versions?.repo() ?? config?.name ?? "";
  const side = async (rev: string): Promise<DiffSide & { workflows: WorkflowDescription[] }> => {
    if (rev === "running") {
      return { rev, repo, sha: config?.sha ?? null, running: true, dirty: config?.dirty ?? false, workflows: d.queries.workflows() };
    }
    if (!d.versions) throw new NotFound("this server loads no other versions of its workflows");
    const v = await d.versions.load(repo, rev);
    return { rev, repo, sha: v.sha, running: false, dirty: false, workflows: v.workflows };
  };
  const [from, to] = await Promise.all([side(q.from), side(q.to)]);
  const only = (ws: WorkflowDescription[]) => (q.workflow ? ws.filter((w) => w.name === q.workflow) : ws);
  const before = only(from.workflows);
  const after = only(to.workflows);
  if (q.workflow && !before.length && !after.length) throw new NotFound(`no workflow ${q.workflow} in either version`);
  const diff = diffWorkflows(before, after);
  const preview = diff.workflows.flatMap((w) => {
    const states = changedStates(w);
    if (!states.length) return [];
    const recorded = d.queries.recordedVisits(w.name, q.limit ?? 30);
    const routines = new Map(recorded.map((r) => [r.routine.id, r.routine]));
    const items = previewRouting(
      w.name,
      after.find((x) => x.name === w.name) ?? null,
      recorded.flatMap((r) => r.visits),
      { states, before: before.find((x) => x.name === w.name) ?? null },
    ).map((i) => ({ ...i, title: routines.get(i.routineId)?.title ?? "", status: routines.get(i.routineId)?.status ?? "" }));
    return [{ workflow: w.name, routines: recorded.length, items }];
  });
  const strip = ({ workflows: _w, ...s }: DiffSide & { workflows: unknown }): DiffSide => s;
  const differs = new Set(diff.workflows.filter((w) => w.status !== "same").map((w) => w.name));
  return { from: strip(from), to: strip(to), diff, before: before.filter((w) => differs.has(w.name)), after: after.filter((w) => differs.has(w.name)), preview };
}

function stripUndefined<T extends object>(o: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as never;
}

import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createHttpServer } from "../adapters/http/server.ts";
import { defaultDataDir, findConfig, loadConfig } from "./config.ts";
import { createRuntime } from "./runtime.ts";

const HELP = `rudimentary — durable workflow state machines for agent routines

usage:
  rudimentary start [--config FILE] [--data DIR] [--host H] [--port N]
      run the engine, scheduler, API and dashboard in one process
  rudimentary status
      routines that are active or failed, and what needs you
  rudimentary run WORKFLOW [--input JSON] [--key KEY]
      start a routine
  rudimentary signal ROUTINE NAME [--data JSON]
      send a signal to a waiting routine (agents use this)
  rudimentary emit TOPIC JSON
      publish an event on an external topic

Client commands talk to $RUDIMENTARY_URL (default http://127.0.0.1:7317)
and send $RUDIMENTARY_TOKEN when set.`;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "start":
      return start(rest);
    case "status":
      return status();
    case "run":
      return run(rest);
    case "signal":
      return signal(rest);
    case "emit":
      return emit(rest);
    case undefined:
    case "help":
    case "-h":
    case "--help":
      console.log(HELP);
      return 0;
    default:
      console.error(`unknown command: ${cmd}\n\n${HELP}`);
      return 2;
  }
}

async function start(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { config: { type: "string" }, data: { type: "string" }, host: { type: "string" }, port: { type: "string" } },
  });
  const dataDir = values.data ?? defaultDataDir();
  const configPath = findConfig(values.config, dataDir);
  const config = await loadConfig(configPath);
  const rt = createRuntime({ config, dataDir });
  const token = process.env["RUDIMENTARY_TOKEN"];
  const host = values.host ?? config.server?.host ?? "127.0.0.1";
  const port = Number(values.port ?? config.server?.port ?? 7317);
  const http = createHttpServer({
    engine: rt.engine,
    scheduler: rt.scheduler,
    queries: rt.queries,
    bus: rt.bus,
    changes: rt.changes,
    uiDir: fileURLToPath(new URL("../../dist/ui", import.meta.url)),
    ...(token ? { token } : {}),
  });
  const { recovered } = rt.start();
  await http.listen({ host, port });
  rt.logger.info("rudimentary started", {
    config: configPath,
    data: dataDir,
    url: `http://${host}:${port}`,
    modules: rt.registry.modules,
    workflows: [...rt.registry.workflows.keys()],
    recovered,
  });
  if (!token && host !== "127.0.0.1" && host !== "localhost") rt.logger.warn("listening beyond localhost without RUDIMENTARY_TOKEN");

  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  rt.logger.info("stopping");
  await http.close();
  await rt.stop();
  return 0;
}

/* ------------------------------------------------------------ client side */

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const base = process.env["RUDIMENTARY_URL"] ?? "http://127.0.0.1:7317";
  const token = process.env["RUDIMENTARY_TOKEN"];
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers["authorization"] = `Bearer ${token}`;
  const res = await fetch(base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `${res.status} ${res.statusText}`);
  return json;
}

function json(text: string | undefined, what: string): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} is not valid JSON: ${text}`);
  }
}

interface Overview {
  active: { id: string; title: string; workflow: string; status: string; state: string; error: string | null }[];
  attention: { items: { id: string; kind: string; title: string }[]; sessions: { attention: string; attachHint: string | null }[] };
}

async function status(): Promise<number> {
  const o = await api<Overview>("GET", "/api/overview");
  console.log("needs you:");
  if (o.attention.items.length + o.attention.sessions.length === 0) console.log("  nothing");
  for (const a of o.attention.items) console.log(`  [${a.kind}] ${a.title}  (${a.id})`);
  for (const s of o.attention.sessions) console.log(`  [session] ${s.attention}  ${s.attachHint ?? ""}`);
  console.log("routines:");
  if (o.active.length === 0) console.log("  none active");
  for (const r of o.active) console.log(`  ${r.id}  ${r.status.padEnd(7)} ${r.workflow}/${r.state}  ${r.title}${r.error ? `  — ${r.error}` : ""}`);
  return 0;
}

async function run(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { input: { type: "string" }, key: { type: "string" } } });
  const [workflow] = positionals;
  if (!workflow) throw new Error("usage: rudimentary run WORKFLOW [--input JSON] [--key KEY]");
  const res = await api<{ routine: { id: string }; created: boolean }>("POST", "/api/routines", {
    workflow,
    input: json(values.input, "--input") ?? {},
    ...(values.key ? { key: values.key } : {}),
  });
  console.log(res.created ? res.routine.id : `${res.routine.id} (already running with that key)`);
  return 0;
}

async function signal(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { data: { type: "string" } } });
  const [routine, name] = positionals;
  if (!routine || !name) throw new Error("usage: rudimentary signal ROUTINE NAME [--data JSON]");
  const data = json(values.data, "--data");
  await api("POST", `/api/routines/${encodeURIComponent(routine)}/signal`, { name, ...(data === undefined ? {} : { data }) });
  return 0;
}

async function emit(args: string[]): Promise<number> {
  const [topic, payload] = args;
  if (!topic) throw new Error("usage: rudimentary emit TOPIC JSON");
  const res = await api<{ seq: number }>("POST", "/api/events", { topic, payload: json(payload, "payload") ?? {} });
  console.log(res.seq);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(`rudimentary: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);

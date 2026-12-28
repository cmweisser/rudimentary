// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createHttpServer } from "../adapters/http/server.ts";
import { api } from "./client.ts";
import { defaultDataDir, findConfig, loadConfig } from "./config.ts";
import { exploreInstallation, inScratch, installationClean, renderReport, scaffold, writeScaffold } from "./cli-test.ts";
import { inspect, INSPECT_HELP } from "./inspect.ts";
import { expandFiles, generate, mutantLine, renderMutation, runMutants, spread } from "./mutate.ts";
import { copyDatabase, replayCheck, replayText } from "./replaycheck.ts";
import { createRuntime } from "./runtime.ts";
import { describeRunning, rememberRun, sourceReader } from "./version.ts";
import { workflowVersions } from "./contracts.ts";
import { describeWorkflow } from "../core/queries.ts";
import type { AnyWorkflow } from "../core/define.ts";

const HELP = `rudimentary — durable workflow state machines for agent routines

usage:
  rudimentary start [--config FILE] [--data DIR] [--host H] [--port N] [--contracts warn|enforce]
      run the engine, scheduler, API and dashboard in one process
  rudimentary status [--space S]
      routines that are active or failed, and what needs you, by space
  rudimentary run WORKFLOW [--input JSON | --input-file FILE|-] [--key KEY] [--title T] [--space S] [--agent KEY=HARNESS/MODEL]…
      start a routine (in a space; default global); --agent runs an agent on
      another harness and model: KEY is * (every agent) or STATE.ROLE
  rudimentary agents ROUTINE [--set KEY=HARNESS/MODEL]… [--clear KEY]… [--clear-all]
      show a routine's agent overrides, or change them: agents started from
      then on take them (agents WORKFLOW --list: the agents and the choices)
  rudimentary show ROUTINE [--json]
      a routine's state, what it waits for (with the data a signal must carry),
      its documents and its sessions
  rudimentary signal ROUTINE NAME [--data JSON | --data-file FILE|-]
      send a signal to a waiting routine (agents use this); fails if the data
      does not match what the routine expects
  rudimentary doc ROUTINE NAME [--version N]
      print a document stored on a routine, e.g. the plan under review
  rudimentary limit [POOL [limit=N] [perHour=N] [perDay=N] (--for 3h | --until EPOCH_MS) | POOL --clear]
      show pools, or override a pool's limits for a while
  rudimentary priority ROUTINE N
      change a routine's place in pool queues (higher goes first)
  rudimentary emit TOPIC JSON [--space S]
      publish an event on an external topic (in a space; default global)
  rudimentary replay-check [--config FILE] [--data DIR] [--json]
      would the parked routines survive this config? Replays them on a
      read-only copy of the database with fake agents and commands, and
      lists any that would fail, move or wait on something else (exit 1)
  rudimentary describe [--config FILE] [--out FILE]
      print the workflows a config defines, as GET /api/workflows describes
      them (JSON), without starting anything
  rudimentary test [--config FILE] [--workflow NAME]… [--entries predecessors] [--scaffold DIR]
      explore every installed workflow's states with no fixtures, in a scratch
      directory (commands answer success with no output), and report per state
      the paths, the exits taken and never taken, and the failures (exit 1
      unless every state is clean); --entries predecessors enters each state
      with what its incoming exits guarantee; --scaffold writes
      DIR/<workflow>.suite.ts, a suite skeleton with every gap as a TODO
      (existing files are kept)
  rudimentary mutate --files PATH|GLOB… [--jobs N] [--max N] [--timeout 10m] [--list] [--json]
                     [--fail-on-survivors] [--all-tests] [--work DIR] -- TEST COMMAND…
      plant one-line bugs in the files (comparisons, && and ||, negations,
      early returns, exit names) and run the test command on a copy of the
      project per mutant; survivors are lines no test pins down. A mutant
      runs only the workflowSuite tests that ran its line unmutated, up to
      the first that fails (--all-tests: every test); --jobs defaults to
      half the cores, at most 6. --list only prints the mutants. Exit 0
      unless the unmutated run fails (or --fail-on-survivors and one survived)
  rudimentary inspect WHAT …
      read-only views for agents: routines, visits, transcripts, workflows,
      attention, source; see rudimentary inspect --help

Client commands talk to $RUDIMENTARY_URL (default http://127.0.0.1:7317)
and send $RUDIMENTARY_TOKEN when set (or the contents of $RUDIMENTARY_TOKEN_FILE;
the read-only token in $RUDIMENTARY_READ_TOKEN_FILE comes first).
--space defaults to $RUDIMENTARY_SPACE; "global" means no space.`;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "start":
      return start(rest);
    case "status":
      return status(rest);
    case "run":
      return run(rest);
    case "signal":
      return signal(rest);
    case "show":
      return show(rest);
    case "doc":
      return doc(rest);
    case "limit":
      return limit(rest);
    case "agents":
      return agents(rest);
    case "priority":
      return priority(rest);
    case "emit":
      return emit(rest);
    case "replay-check":
      return replay(rest);
    case "describe":
      return describe(rest);
    case "test":
      return test(rest);
    case "mutate":
      return mutate(rest);
    case "inspect":
      if (rest.length === 0 || rest[0] === "help" || rest[0] === "--help" || rest[0] === "-h") {
        console.log(INSPECT_HELP);
        return 0;
      }
      return inspect(rest);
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
    options: { config: { type: "string" }, data: { type: "string" }, host: { type: "string" }, port: { type: "string" }, contracts: { type: "string" } },
  });
  const contracts = values.contracts ?? "warn";
  if (contracts !== "warn" && contracts !== "enforce") {
    console.error(`--contracts must be warn or enforce, not ${contracts}`);
    return 2;
  }
  const dataDir = values.data ?? defaultDataDir();
  const configPath = findConfig(values.config, dataDir);
  const config = await loadConfig(configPath);
  const token = process.env["RUDIMENTARY_TOKEN"];
  const host = values.host ?? config.server?.host ?? "127.0.0.1";
  const port = Number(values.port ?? config.server?.port ?? 7317);
  // Agents' sessions do not inherit this process's environment, so their signal
  // command reads the token from a file only this user can read.
  const tokenFile = token ? join(dataDir, "token") : undefined;
  mkdirSync(dataDir, { recursive: true });
  if (tokenFile) writeFileSync(tokenFile, token ?? "", { mode: 0o600 });
  // A token that may only read, new on every start, for agents that inspect (`ctx.inspectCommand()`):
  // what they send with it the server refuses unless it is a read, with or without RUDIMENTARY_TOKEN.
  const readToken = randomBytes(24).toString("hex");
  const readTokenFile = join(dataDir, "read-token");
  writeFileSync(readTokenFile, readToken, { mode: 0o600 });
  const rt = createRuntime({
    config,
    dataDir,
    contracts,
    signalCommand: agentCommand(host, port, tokenFile),
    inspectCommand: inspectCommand(host, port, readTokenFile),
    cliCommand: cliCommand(host, port, tokenFile),
    // Sandboxed agents run the CLI (to signal, inspect, act): its checkout and the token files, read-only.
    // Do not mount ROOT as one read-only tree: that would hide the writable
    // git directory when an agent works on rudimentary itself.
    agentReads: [...["src", "node_modules", "package.json", "docs"].map((p) => join(ROOT, p)), readTokenFile, ...(tokenFile ? [tokenFile] : [])],
  });
  const about = describeRunning(configPath);
  const http = createHttpServer({
    engine: rt.engine,
    scheduler: rt.scheduler,
    queries: rt.queries,
    bus: rt.bus,
    changes: rt.changes,
    uiDir: fileURLToPath(new URL("../../dist/ui", import.meta.url)),
    about,
    runs: rememberRun(rt.store.kv, about),
    source: sourceReader(about),
    versions: workflowVersions({ about, configPath, cacheDir: join(dataDir, "contracts") }),
    readToken,
    ...(token ? { token } : {}),
  });
  const { recovered } = rt.start();
  await http.listen({ host, port });
  rt.logger.info("rudimentary started", {
    config: configPath,
    data: dataDir,
    version: [about.rudimentary, ...(about.config ? [about.config] : [])].map((b) => `${b.name} ${b.sha?.slice(0, 7) ?? b.version ?? "?"}${b.dirty ? "+dirty" : ""}`).join(", "),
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

/**
 * The workflows a config defines, described as `GET /api/workflows` does:
 * how the contract diff loads another commit's config (in a child process,
 * so its code never runs in the server). Nothing is started.
 */
async function describe(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { config: { type: "string" }, out: { type: "string" } } });
  const config = await loadConfig(findConfig(values.config, defaultDataDir()));
  const workflows = config.modules.flatMap((m) => m.workflows ?? []).map((w) => describeWorkflow(w as unknown as AnyWorkflow));
  const text = JSON.stringify(workflows);
  if (values.out) writeFileSync(values.out, text);
  else console.log(text);
  return 0;
}

/**
 * Explores every installed workflow without fixtures. The config is imported inside a scratch directory with
 * RUDIMENTARY_HOME pointing at another one: states may write relative paths with node:fs, configs may read the home.
 */
async function test(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { config: { type: "string" }, workflow: { type: "string", multiple: true }, scaffold: { type: "string" }, entries: { type: "string" } } });
  const entries = values.entries;
  if (entries !== undefined && entries !== "predecessors" && entries !== "requires") {
    console.error(`--entries must be predecessors (or requires, the default), not ${entries}`);
    return 2;
  }
  // Resolved before the scratch directory becomes the cwd.
  const configPath = findConfig(values.config, defaultDataDir());
  const scaffoldDir = values.scaffold === undefined ? undefined : resolve(values.scaffold);
  const results = await inScratch(async () => {
    const config = await loadConfig(configPath);
    let current = "";
    return exploreInstallation(config, {
      ...(values.workflow ? { workflows: values.workflow } : {}),
      ...(entries ? { entriesFrom: entries } : {}),
      onState: (w) => {
        if (w !== current) process.stderr.write(`exploring ${(current = w)}…\n`);
      },
    });
  });
  console.log(renderReport(results));
  if (scaffoldDir !== undefined) {
    const { written, skipped } = writeScaffold(scaffoldDir, scaffold(results));
    for (const f of written) console.log(`wrote ${f}`);
    for (const f of skipped) console.log(`kept ${f}: it exists (delete it to write a new skeleton)`);
  }
  return installationClean(results) ? 0 : 1;
}

/** `10m`, `90s`, `1h` or bare seconds, in ms. */
function duration(text: string): number {
  const m = /^(\d+)(s|m|h)?$/.exec(text);
  if (!m?.[1]) throw new Error(`expected a duration like 90s, 10m or 1h, got ${text}`);
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] === "m" || m[2] === "h" ? m[2] : "s"];
}

/** Mutation testing in the current directory's project: a report, not a gate, unless --fail-on-survivors. */
async function mutate(args: string[]): Promise<number> {
  const dash = args.indexOf("--");
  const own = dash < 0 ? args : args.slice(0, dash);
  const command = dash < 0 ? [] : args.slice(dash + 1);
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      files: { type: "string", multiple: true },
      jobs: { type: "string" },
      max: { type: "string" },
      timeout: { type: "string" },
      list: { type: "boolean" },
      json: { type: "boolean" },
      "fail-on-survivors": { type: "boolean" },
      "all-tests": { type: "boolean" },
      work: { type: "string" },
    },
  });
  const usage = "usage: rudimentary mutate --files PATH|GLOB… [--jobs N] [--max N] [--timeout 10m] [--list] [--json] [--fail-on-survivors] [--all-tests] [--work DIR] -- TEST COMMAND…";
  // A shell-expanded glob arrives as one --files and then positionals: they are files too.
  const patterns = [...(values.files ?? []), ...positionals];
  if (!patterns.length) throw new Error(usage);
  const count = (v: string | undefined, what: string) => {
    if (v === undefined) return undefined;
    if (!/^[1-9]\d*$/.test(v)) throw new Error(`--${what} must be a positive whole number, not ${v}`);
    return Number(v);
  };
  const root = process.cwd();
  const all = await generate(await expandFiles(patterns, root), root);
  const mutants = spread(all, count(values.max, "max"));
  if (values.list) {
    if (values.json) console.log(JSON.stringify(mutants, null, 2));
    else {
      for (const m of mutants) console.log(mutantLine(m));
      console.log(`${String(mutants.length)} mutants${mutants.length < all.length ? ` (of ${String(all.length)})` : ""}`);
    }
    return 0;
  }
  if (!command.length) throw new Error(`give the test command after --\n${usage}`);
  const report = await runMutants({
    root,
    mutants,
    command,
    generated: all.length,
    ...(values.jobs ? { jobs: count(values.jobs, "jobs") ?? 2 } : {}),
    ...(values["all-tests"] ? { select: false } : {}),
    ...(values.timeout ? { timeoutMs: duration(values.timeout) } : {}),
    ...(values.work ? { workDir: resolve(values.work) } : {}),
    onResult: (r, done, total) => {
      if (!values.json) process.stderr.write(`[${String(done)}/${String(total)}] ${r.status.padEnd(8)} ${r.file}:${String(r.line)} ${r.change}\n`);
    },
  });
  console.log(values.json ? JSON.stringify(report, null, 2) : renderMutation(report));
  return values["fail-on-survivors"] && report.counts.survived > 0 ? 1 : 0;
}

/**
 * The command agents run to signal a routine. It names node and this CLI by
 * absolute path, so it works without `rudimentary` on the agent's PATH, and
 * carries the server's URL when it is not the default.
 */
function agentCommand(host: string, port: number, tokenFile?: string): (routineId: string, name: string) => string {
  const env = clientEnv(host, port) + (tokenFile ? `RUDIMENTARY_TOKEN_FILE=${shq(tokenFile)} ` : "");
  return (id, name) => `${env}${shq(process.execPath)} ${shq(CLI)} signal ${shq(id)} ${shq(name)}`;
}

/** The command agents run, followed by a subcommand, to read this instance with the read-only token. */
function inspectCommand(host: string, port: number, readTokenFile: string): string {
  return `${clientEnv(host, port)}RUDIMENTARY_READ_TOKEN_FILE=${shq(readTokenFile)} ${shq(process.execPath)} ${shq(CLI)} inspect`;
}

/**
 * The CLI with full rights, for agents that act for the person (the chat):
 * the full token's file when the server has one, and never the read-only
 * token, even if the agent's environment names one.
 */
function cliCommand(host: string, port: number, tokenFile?: string): string {
  const env = `${clientEnv(host, port)}RUDIMENTARY_READ_TOKEN_FILE= ${tokenFile ? `RUDIMENTARY_TOKEN_FILE=${shq(tokenFile)} ` : ""}`;
  return `${env}${shq(process.execPath)} ${shq(CLI)}`;
}

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
/** This checkout (src, node_modules): what running the CLI takes. */
const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const shq = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

/** `RUDIMENTARY_URL=… ` when the server is not at the default address. */
function clientEnv(host: string, port: number): string {
  const url = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${String(port)}`;
  return url === "http://127.0.0.1:7317" ? "" : `RUDIMENTARY_URL=${url} `;
}

/* ------------------------------------------------------------ client side */

function json(text: string | undefined, what: string): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} is not valid JSON: ${text}`);
  }
}

interface Overview {
  active: { id: string; title: string; workflow: string; status: string; state: string; error: string | null; space: string | null }[];
  attention: {
    items: { id: string; kind: string; title: string; routine: { space: string | null } | null }[];
    sessions: { attention: string; attachHint: string | null; routine: { space: string | null } | null }[];
  };
}

/** --space, else $RUDIMENTARY_SPACE; undefined when neither is set. */
function spaceArg(value: string | undefined): string | undefined {
  const s = value ?? process.env["RUDIMENTARY_SPACE"];
  return s === "" ? undefined : s;
}

const spaceOption = { space: { type: "string" } } as const;

async function status(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: spaceOption });
  const space = spaceArg(values.space);
  const o = await api<Overview>("GET", `/api/overview${space === undefined ? "" : `?space=${encodeURIComponent(space)}`}`);
  // Without a space, name each item's space so projects can be told apart.
  const tag = (sp: string | null | undefined) => (space === undefined ? `${sp ?? "global"}  ` : "");
  console.log(space === undefined ? "needs you:" : `needs you in ${space}:`);
  if (o.attention.items.length + o.attention.sessions.length === 0) console.log("  nothing");
  for (const a of o.attention.items) console.log(`  ${tag(a.routine?.space)}[${a.kind}] ${a.title}  (${a.id})`);
  for (const s of o.attention.sessions) console.log(`  ${tag(s.routine?.space)}[session] ${s.attention}  ${s.attachHint ?? ""}`);
  console.log("routines:");
  if (o.active.length === 0) console.log("  none active");
  const groups = Map.groupBy(o.active, (r) => r.space ?? "global");
  for (const [sp, rs] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    if (space === undefined) console.log(`  ${sp}`);
    const indent = space === undefined ? "    " : "  ";
    for (const r of rs) console.log(`${indent}${r.id}  ${r.status.padEnd(7)} ${r.workflow}/${r.state}  ${r.title}${r.error ? `  — ${r.error}` : ""}`);
  }
  return 0;
}

async function run(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { input: { type: "string" }, "input-file": { type: "string" }, key: { type: "string" }, title: { type: "string" }, agent: { type: "string", multiple: true }, ...spaceOption },
  });
  const agentChoices = overridesArg(values.agent ?? []);
  const [workflow] = positionals;
  if (!workflow) throw new Error("usage: rudimentary run WORKFLOW [--input JSON | --input-file FILE|-] [--key KEY] [--title T] [--space S]");
  const space = spaceArg(values.space);
  const file = values["input-file"];
  const text = file === undefined ? values.input : file === "-" ? readFileSync(0, "utf8") : readFileSync(file, "utf8");
  const res = await api<{ routine: { id: string }; created: boolean }>("POST", "/api/routines", {
    workflow,
    input: json(text, file === undefined ? "--input" : `--input-file ${file}`) ?? {},
    ...(values.key ? { key: values.key } : {}),
    ...(values.title ? { title: values.title } : {}),
    ...(space === undefined || space === "global" ? {} : { space }),
    ...(Object.keys(agentChoices).length ? { agents: agentChoices } : {}),
  });
  console.log(res.created ? res.routine.id : `${res.routine.id} (already running with that key)`);
  return 0;
}

async function signal(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { data: { type: "string" }, "data-file": { type: "string" } },
  });
  const [routine, name] = positionals;
  if (!routine || !name) throw new Error("usage: rudimentary signal ROUTINE NAME [--data JSON | --data-file FILE|-]");
  const file = values["data-file"];
  const text = file === undefined ? values.data : file === "-" ? readFileSync(0, "utf8") : readFileSync(file, "utf8");
  const data = json(text, file === undefined ? "--data" : `--data-file ${file}`);
  await api("POST", `/api/routines/${encodeURIComponent(routine)}/signal`, { name, ...(data === undefined ? {} : { data }) });
  return 0;
}

interface Detail {
  routine: {
    id: string;
    title: string;
    workflow: string;
    state: string;
    status: string;
    priority: number;
    error: string | null;
    space: string | null;
    waiting: { kind: string; spec: Record<string, unknown> | null; progress: unknown; dueAt: number | null }[];
  };
  documents: { name: string; version: number }[];
  sessions: { description: string; status: string; attachHint: string | null }[];
  leases: { pool: string }[];
}

async function show(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { json: { type: "boolean" } } });
  const [id] = positionals;
  if (!id) throw new Error("usage: rudimentary show ROUTINE [--json]");
  const d = await api<Detail>("GET", `/api/routines/${encodeURIComponent(id)}`);
  if (values.json) {
    console.log(JSON.stringify(d, null, 2));
    return 0;
  }
  const r = d.routine;
  console.log(`${r.id}  ${r.title}`);
  console.log(`  ${r.space ?? "global"} · ${r.workflow} / ${r.state}  (${r.status}, priority ${String(r.priority)})${r.error ? `\n  error: ${r.error}` : ""}`);
  if (d.leases.length) console.log(`  holds: ${d.leases.map((l) => l.pool).join(", ")}`);
  for (const w of r.waiting) {
    const rawWhere = w.spec?.["where"];
    const where = typeof rawWhere === "object" && rawWhere !== null ? (rawWhere as { name?: string }) : null;
    if (w.kind === "event" && w.spec?.["topic"] === "routine.signal" && where?.name) {
      console.log(`  waits for signal "${where.name}":  rudimentary signal ${r.id} ${where.name}${w.spec["schema"] ? " --data-file FILE" : ""}`);
      if (w.spec["schema"]) console.log(`    data must match: ${JSON.stringify(w.spec["schema"])}`);
    } else {
      const extra = w.progress ? `  ${JSON.stringify(w.progress)}` : "";
      console.log(`  waits for ${w.kind}${extra}`);
    }
  }
  for (const doc of latestVersions(d.documents)) console.log(`  document ${doc.name} v${String(doc.version)}:  rudimentary doc ${r.id} ${doc.name}`);
  for (const s of d.sessions) console.log(`  session ${s.description}: ${s.status}${s.attachHint ? `  (${s.attachHint})` : ""}`);
  return 0;
}

function latestVersions(docs: { name: string; version: number }[]): { name: string; version: number }[] {
  const latest = new Map<string, number>();
  for (const d of docs) latest.set(d.name, Math.max(latest.get(d.name) ?? 0, d.version));
  return [...latest].map(([name, version]) => ({ name, version }));
}

async function doc(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { version: { type: "string" } } });
  const [id, name] = positionals;
  if (!id || !name) throw new Error("usage: rudimentary doc ROUTINE NAME [--version N]");
  const q = values.version ? `?version=${encodeURIComponent(values.version)}` : "";
  const d = await api<{ body: string }>("GET", `/api/routines/${encodeURIComponent(id)}/documents/${encodeURIComponent(name)}${q}`);
  process.stdout.write(d.body.endsWith("\n") ? d.body : `${d.body}\n`);
  return 0;
}

interface PoolRow {
  name: string;
  effective: { limit: number | null; perHour: number | null; perDay: number | null };
  override: { until: number } | null;
  held: unknown[];
  lastHour: number;
  lastDay: number;
  queued: string[];
}

async function limit(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { for: { type: "string" }, until: { type: "string" }, clear: { type: "boolean" } },
  });
  const [poolName, ...settings] = positionals;
  if (poolName) {
    const body: Record<string, unknown> = { pool: poolName };
    for (const s of settings) {
      const m = /^(limit|perHour|perDay)=(none|\d+)$/.exec(s);
      if (!m?.[1] || !m[2]) throw new Error(`expected limit=N, perHour=N or perDay=N (N or none), got ${s}`);
      body[m[1]] = m[2] === "none" ? null : Number(m[2]);
    }
    if (values.clear) body["clear"] = true;
    else if (values.for) body["for"] = values.for;
    else if (values.until) body["until"] = Number(values.until);
    else throw new Error("give --for 3h, --until EPOCH_MS or --clear");
    await api("POST", "/api/pools/override", body);
  }
  const pools = await api<PoolRow[]>("GET", "/api/pools");
  const lim = (n: number | null) => (n === null ? "-" : String(n));
  console.log("POOL".padEnd(24) + "IN USE   LAST HOUR  LAST DAY   QUEUED  OVERRIDE");
  for (const p of pools) {
    const e = p.effective;
    console.log(
      p.name.padEnd(24) +
        `${String(p.held.length)}/${lim(e.limit)}`.padEnd(9) +
        `${String(p.lastHour)}/${lim(e.perHour)}`.padEnd(11) +
        `${String(p.lastDay)}/${lim(e.perDay)}`.padEnd(11) +
        String(p.queued.length).padEnd(8) +
        (p.override ? `until ${new Date(p.override.until).toLocaleString()}` : ""),
    );
  }
  return 0;
}

type Overrides = Record<string, { harness: string; model: string }>;

/** `KEY=HARNESS/MODEL` arguments as overrides. */
function overridesArg(list: string[]): Overrides {
  const out: Overrides = {};
  for (const a of list) {
    const m = /^([^=]+)=([^/]+)\/(.+)$/.exec(a);
    if (!m?.[1] || !m[2] || !m[3]) throw new Error(`--agent/--set ${a}: expected KEY=HARNESS/MODEL, e.g. plan.maker=pi/gpt-6.2-sol or *=claude/opus`);
    out[m[1]] = { harness: m[2], model: m[3] };
  }
  return out;
}

const overridesLines = (o: Overrides): string[] => Object.entries(o).map(([k, v]) => `${k}  ${v.harness}/${v.model}`);

async function agents(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { set: { type: "string", multiple: true }, clear: { type: "string", multiple: true }, "clear-all": { type: "boolean" }, list: { type: "boolean" } },
  });
  const [id] = positionals;
  if (!id) throw new Error("usage: rudimentary agents ROUTINE [--set KEY=HARNESS/MODEL]… [--clear KEY]… [--clear-all] | agents WORKFLOW --list");
  if (values.list) {
    type Choices = { harnesses: { name: string; models: string[] }[]; slots: { key: string; label: string | null; role: string; profile: string; model: string | null; continues: string | null }[] };
    const c = await api<Choices>("GET", `/api/agent-choices?workflow=${encodeURIComponent(id)}`);
    for (const s of c.slots) console.log(`${s.key}  ${s.label ?? s.role}: ${s.profile} · ${s.model ?? "default"}${s.continues ? `  (continues ${s.continues})` : ""}`);
    for (const h of c.harnesses) console.log(`harness ${h.name}: ${h.models.join(", ")}`);
    return 0;
  }
  const { routine: r } = await api<{ routine: { agentOverrides: Overrides } }>("GET", `/api/routines/${encodeURIComponent(id)}`);
  const changing = values.set?.length || values.clear?.length || values["clear-all"];
  if (!changing) {
    const lines = overridesLines(r.agentOverrides);
    console.log(lines.length ? lines.join("\n") : "none: every agent runs as the workflow declares");
    return 0;
  }
  const cleared = new Set(values.clear ?? []);
  const kept: Overrides = values["clear-all"] ? {} : Object.fromEntries(Object.entries(r.agentOverrides).filter(([k]) => !cleared.has(k)));
  const next: Overrides = { ...kept, ...overridesArg(values.set ?? []) };
  const res = await api<{ agents: Overrides }>("POST", `/api/routines/${encodeURIComponent(id)}/agents`, { agents: next });
  const lines = overridesLines(res.agents);
  console.log(lines.length ? lines.join("\n") : "none: every agent runs as the workflow declares");
  return 0;
}

async function priority(args: string[]): Promise<number> {
  const [id, n] = args;
  if (!id || n === undefined || !/^-?\d+$/.test(n)) throw new Error("usage: rudimentary priority ROUTINE N");
  await api("POST", `/api/routines/${encodeURIComponent(id)}/priority`, { priority: Number(n) });
  return 0;
}

async function emit(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: spaceOption });
  const [topic, payload] = positionals;
  if (!topic) throw new Error("usage: rudimentary emit TOPIC JSON [--space S]");
  const space = spaceArg(values.space);
  const res = await api<{ seq: number }>("POST", "/api/events", {
    topic,
    payload: json(payload, "payload") ?? {},
    ...(space === undefined || space === "global" ? {} : { space }),
  });
  console.log(res.seq);
  return 0;
}

/** Exit once stdout is drained: piped output past the pipe's buffer (a big `show --json`) is cut short otherwise. */
async function replay(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { config: { type: "string" }, data: { type: "string" }, json: { type: "boolean" } } });
  const dataDir = values.data ?? defaultDataDir();
  const config = await loadConfig(findConfig(values.config, dataDir));
  const copy = copyDatabase(join(dataDir, "rudimentary.db"));
  try {
    const report = await replayCheck(config, copy);
    console.log(values.json ? JSON.stringify(report, null, 2) : replayText(report));
    return report.same === report.routines.length ? 0 : 1;
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

function exit(code: number): void {
  process.stdout.write("", () => process.exit(code));
}

main(process.argv.slice(2)).then(
  (code) => {
    exit(code);
  },
  (e: unknown) => {
    console.error(`rudimentary: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);

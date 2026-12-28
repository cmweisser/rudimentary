// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { parseArgs } from "node:util";
import { api } from "./client.ts";

/**
 * `rudimentary inspect …`: read-only views of a running instance, for agents
 * that answer questions about it (the `ask` workflow) and for you. Every
 * subcommand is a GET; with the read-only token (`ctx.inspectCommand()`)
 * the server refuses anything else. Output is compact Markdown, summaries
 * first, with the next command to run for details; `--json` gives the API's
 * JSON instead.
 */

export const INSPECT_HELP = `rudimentary inspect — read-only views of the running instance (summaries first)

  about                       what runs: builds, commits, checkouts, and how to read the code
  builds                      the server's starts, with the commits each ran
  routines [--workflow W] [--status active,failed,done,cancelled] [--space S]
           [--since 7d] [--text T] [--limit N]
                              routines, newest first, one line each
  routine ID                  where it is and why, what it waits on, what needs you,
                              its visits one line each, sessions, documents, children
  visits ID [--state S]       its visits, one line each
  visit ID N                  one visit in full: how it came and left, data changed,
                              history, waits, sessions, documents, decisions, journal,
                              and the commits it ran
  transcript SESSION [--tail N | --full]
                              what an agent session said (the last 10 turns by default)
  prompt SESSION [--full]     the prompt a session started with
  doc ROUTINE NAME [--version N]
                              a document stored on a routine
  workflows                   every workflow, one line each
  workflow NAME [--state S | --field F]
                              its states and contracts; one state in full; or which
                              states write and read a data field
  diff --from REV --to REV [--workflow W] [--repo R] [--limit N]
                              what changed in the contracts between two commits of
                              the installation (REV: a sha, or "running"), state by
                              state, and which recent visits would route differently
  attention [--space S]       what needs the human now
  events [--topic T] [--limit N]
                              recent events
  source [PATH] [--repo R] [--at SHA] [--lines A-B] [--grep TEXT] [--before ISO]
                              the code: a file at a commit (default: the running one),
                              lines matching TEXT, or the last commit before a time

  --json                      the API's JSON instead of the summary (routine, visits,
                              visit, transcript, workflow, attention, about, builds, diff)`;

/* ----------------------------------------------------------------- shapes */

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

interface Routine {
  id: string;
  title: string;
  workflow: string;
  key: string | null;
  state: string;
  stateTitle?: string;
  status: string;
  visit: number;
  error: string | null;
  space: string | null;
  progress: Json;
  data: Json;
  input: Json;
  parentId: string | null;
  createdAt: number;
  updatedAt: number;
  waiting?: { id: string; kind: string; spec: Json; since: number; dueAt: number | null }[];
}
interface History {
  at: number;
  kind: string;
  from: string | null;
  to: string | null;
  message: string;
  by: string;
  exit?: string | null;
}
interface Session {
  id: string;
  description: string;
  status: string;
  exitCode: number | null;
  visit: number;
  profile: string;
  model: string | null;
  startedAt: number;
  updatedAt: number;
  resumes: string | null;
  forkOf: string | null;
  tags: Record<string, string>;
  routineId: string;
}
interface Attention {
  id: string;
  kind: string;
  title: string;
  body: string;
  status: string;
  options: string[];
  spec: Json;
  response: Json;
  routineId: string | null;
  waitId: string | null;
  createdAt: number;
  routine?: Routine | null;
}
interface Doc {
  name: string;
  version: number;
  visit?: number;
}
interface Wait {
  id: string;
  kind: string;
  key: string;
  status: string;
  spec: Json;
  result: Json;
  createdAt: number;
  resolvedAt: number | null;
}
interface Visit {
  visit: number;
  state: string;
  current: boolean;
  enteredAt: number;
  enteredFrom: string | null;
  enteredBecause: string;
  enteredBy: string;
  enteredExit: string | null;
  leftAt: number | null;
  leftTo: string | null;
  leftBecause: string | null;
  leftExit: string | null;
  enteredData: Json;
  leftData: Json;
  history: History[];
  journal: { key: string; result: Json }[];
  waits: Wait[];
  sessions: Session[];
  documents: Doc[];
  attention: Attention[];
}
interface Manifest {
  kind: string;
  reads: string[];
  writes: string[];
  requires: Json;
  exits: { name: string; to: string; label: string; ensures: Json }[];
  agent?: { role: string; output: Json };
  decision?: { title: string; options: { name: string; to: string; consequence: string }[] };
  fanOut?: { workflow: string };
  loop?: { name: string; maxRounds: number };
  decides?: { title: string; options: { name: string; consequence: string }[] }[];
}
interface Workflow {
  name: string;
  title: string;
  description: string;
  initial: string;
  input: Json;
  data: Json;
  startedBy?: string[];
  states: { name: string; title: string; description: string; next: string[]; terminal: boolean; manual: boolean; hooks: Record<string, boolean>; contract: Manifest | null }[];
}
interface Detail {
  routine: Routine;
  workflow: Workflow | null;
  history: History[];
  sessions: Session[];
  attention: Attention[];
  documents: Doc[];
  parent: Routine | null;
  children: Routine[];
}
interface Build {
  name: string;
  version: string | null;
  sha: string | null;
  date: string | null;
  dirty: boolean;
  root?: string | null;
}
interface About {
  rudimentary: Build;
  config: Build | null;
  startedAt: string;
}
interface Run {
  startedAt: string;
  shas: Record<string, string | null>;
  dirty: string[];
}
type Turn = { who: string; at: string | null; items: ({ kind: "text"; text: string } | { kind: "call"; name: string; input: Json } | { kind: "result"; text: string; error: boolean })[] };

/* ---------------------------------------------------------------- helpers */

const out: string[] = [];
const say = (...lines: string[]) => out.push(...lines);
const enc = encodeURIComponent;

/** "2026-12-19 14:03Z" */
export function when(ms: number | null): string {
  return ms === null ? "—" : `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}Z`;
}

export function dur(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${String(s)}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${String(m)}m`;
  const h = Math.round(m / 6) / 10;
  return h < 48 ? `${String(h)}h` : `${String(Math.round(h / 2.4) / 10)}d`;
}

/** One line, at most `n` characters. */
export function clip(v: unknown, n = 160): string {
  const s = (typeof v === "string" ? v : ((JSON.stringify(v) as string | undefined) ?? "")).replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function sinceMs(text: string): number {
  const m = /^(\d+)([mhd])$/.exec(text);
  if (!m?.[1] || !m[2]) throw new Error(`--since takes 30m, 12h or 7d, not ${text}`);
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
}

const obj = (v: Json | undefined): Record<string, Json> => (v !== null && typeof v === "object" && !Array.isArray(v) ? v : {});
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 10) : "?");
/** A value as text: strings as they are, anything else as JSON. */
const text = (v: Json | undefined): string => (typeof v === "string" ? v : JSON.stringify(v ?? null));

function routineLine(r: Routine): string {
  return `${r.id}  ${r.status.padEnd(9)} ${r.workflow}/${r.state}  ${when(r.updatedAt)}  ${clip(r.title, 80)}${r.space ? `  [${r.space}]` : ""}${r.error ? `  — ${clip(r.error, 100)}` : ""}`;
}

function waitText(w: { kind: string; spec: Json }): string {
  const s = obj(w.spec);
  const where = obj(s["where"]);
  if (w.kind === "event" && s["topic"] === "routine.signal" && typeof where["name"] === "string") return `signal "${where["name"]}"`;
  if (w.kind === "event") return `event ${text(s["topic"])}${Object.keys(where).length ? ` where ${clip(where, 80)}` : ""}`;
  if (w.kind === "session") return `agent session ${text(s["sessionId"])} to end`;
  if (w.kind === "routine") return `routine ${text(s["routineId"])} to finish`;
  if (w.kind === "approval" || w.kind === "input" || w.kind === "review") return `a person (${w.kind}: ${clip(s["title"] ?? "", 80)})`;
  if (w.kind === "timer" || w.kind === "sleep") return `a timer`;
  return `${w.kind} ${clip(w.spec, 100)}`;
}

/** An attention item in two lines: what is asked, and its reason or body. */
function attentionLines(a: Attention, indent = ""): string[] {
  const spec = obj(a.spec);
  const reason = typeof spec["reason"] === "string" ? spec["reason"] : a.body;
  const opts = Array.isArray(spec["options"]) ? spec["options"].map((o) => `${text(obj(o)["name"])} (${clip(obj(o)["consequence"], 60)})`) : a.options;
  return [
    `${indent}[${a.kind}${a.status === "open" ? "" : `, ${a.status}`}] ${a.title}  (item ${a.id}, ${when(a.createdAt)})`,
    ...(reason ? [`${indent}  ${clip(reason, 300)}`] : []),
    ...(opts.length ? [`${indent}  options: ${opts.join("; ")}`] : []),
    ...(a.status !== "open" && a.response !== null ? [`${indent}  answered: ${clip(a.response, 200)}`] : []),
  ];
}

function visitLine(v: Visit): string {
  const came = v.enteredFrom === null ? "start" : `from ${v.enteredFrom}${v.enteredExit ? ` via ${v.enteredExit}` : ""}`;
  const left = v.leftTo === null ? (v.current ? "here now" : "ended here") : `→ ${v.leftTo}${v.leftExit ? ` via ${v.leftExit}` : ` (${clip(v.leftBecause ?? "", 50)})`}`;
  const took = dur((v.leftAt ?? Date.now()) - v.enteredAt);
  const errors = v.history.filter((h) => h.kind === "error").length;
  const asked = v.attention.length;
  const extra = [v.sessions.length && `${String(v.sessions.length)} session(s)`, errors && `${String(errors)} error(s)`, asked && `${String(asked)} question(s) to a person`].filter(Boolean).join(", ");
  return `#${String(v.visit)} ${v.state}  ${when(v.enteredAt)} ${came}; ${left} after ${took}${extra ? `; ${extra}` : ""}`;
}

/** Which data fields a visit changed, before → after. */
function changed(before: Json, after: Json): string[] {
  const b = obj(before);
  const a = obj(after);
  return [...new Set([...Object.keys(b), ...Object.keys(a)])]
    .filter((k) => JSON.stringify(b[k]) !== JSON.stringify(a[k]))
    .map((k) => `${k}: ${k in b ? clip(b[k], 120) : "(unset)"} → ${k in a ? clip(a[k], 200) : "(unset)"}`);
}

/** The starts of the server that ran a visit: the last before it began, and any while it ran. */
async function codeOf(v: Visit): Promise<string[]> {
  const runs = await api<Run[]>("GET", "/api/builds").catch(() => [] as Run[]);
  const end = v.leftAt ?? Date.now();
  const at = (r: Run) => Date.parse(r.startedAt);
  const first = runs.filter((r) => at(r) <= v.enteredAt).at(-1);
  const during = runs.filter((r) => at(r) > v.enteredAt && at(r) < end);
  const fmt = (r: Run) => Object.entries(r.shas).map(([n, s]) => `${n} ${short(s)}${r.dirty.includes(n) ? "+dirty" : ""}`).join(", ");
  if (first) {
    return [
      `code: ${fmt(first)} (server started ${when(at(first))})`,
      ...during.map((x) => `  the server restarted during this visit, ${when(at(x))}: then ${fmt(x)} (the state's code ran again from its journal)`),
    ];
  }
  // Before starts were remembered: the last commit before the visit, per checkout.
  const repos = await api<{ name: string }[]>("GET", "/api/source/repos").catch(() => []);
  const guesses = await Promise.all(
    repos.map(async ({ name }) => {
      const c = await api<{ sha: string } | null>("GET", `/api/source/before?repo=${enc(name)}&at=${enc(new Date(v.enteredAt).toISOString())}`).catch(() => null);
      return `${name} ${short(c?.sha)}`;
    }),
  );
  return [`code: not recorded (the visit is older than the remembered starts); probably ${guesses.join(", ") || "unknown"}, the last commits before it began`];
}

/* --------------------------------------------------------------- commands */

type Values = { [k: string]: string | boolean | undefined };

const str = (v: string | boolean | undefined): string | undefined => (typeof v === "string" ? v : undefined);

async function about(v: Values): Promise<void> {
  const a = await api<About | null>("GET", "/api/about");
  const runs = await api<Run[]>("GET", "/api/builds").catch(() => [] as Run[]);
  const repos = await api<{ name: string; root: string }[]>("GET", "/api/source/repos").catch(() => []);
  if (v["json"]) return void say(JSON.stringify({ about: a, runs: runs.slice(-20), repos }, null, 2));
  if (!a) return void say("The server does not say what it runs.");
  say("# What runs");
  for (const b of [a.rudimentary, ...(a.config ? [a.config] : [])]) {
    say(`- ${b.name} ${b.sha ? short(b.sha) : `v${b.version ?? "?"}`}${b.dirty ? " (with uncommitted changes)" : ""}${b.date ? `, committed ${b.date.slice(0, 10)}` : ""}${b.root ? `, checkout ${b.root}` : ""}`);
  }
  say(`- server started ${when(Date.parse(a.startedAt))}; ${String(runs.length)} start(s) remembered (inspect builds)`, "");
  const repo = a.config?.root ? a.config : a.rudimentary;
  say(
    "# Reading the code",
    "`inspect visit ROUTINE N` names the commits a visit ran. Then read a file at that commit:",
    `  inspect source PATH --repo ${repo.name} --at SHA [--lines 40-90]`,
    `  inspect source --grep 'TEXT' --repo ${repo.name} --at SHA`,
    ...(repo.root ? [`  git -C ${repo.root} show SHA:PATH      (the same, directly; read-only git commands only)`] : []),
    "A workflow's code: grep for its name (`name: \"<workflow>\"`) or a state's name at the commit.",
  );
}

async function builds(v: Values): Promise<void> {
  const runs = await api<Run[]>("GET", "/api/builds");
  if (v["json"]) return void say(JSON.stringify(runs, null, 2));
  if (!runs.length) return void say("No starts remembered.");
  for (const r of runs.slice(-Number(str(v["limit"]) ?? 30))) {
    say(`${when(Date.parse(r.startedAt))}  ${Object.entries(r.shas).map(([n, s]) => `${n} ${short(s)}${r.dirty.includes(n) ? "+dirty" : ""}`).join(", ")}`);
  }
}

async function routines(v: Values): Promise<void> {
  const q = new URLSearchParams();
  const status = str(v["status"]);
  const workflow = str(v["workflow"]);
  const space = str(v["space"]);
  if (status) q.set("status", status);
  if (workflow) q.set("workflow", workflow);
  if (space) q.set("space", space);
  q.set("limit", "1000");
  let list = await api<Routine[]>("GET", `/api/routines?${q.toString()}`);
  const since = str(v["since"]);
  if (since) {
    const from = Date.now() - sinceMs(since);
    list = list.filter((r) => r.updatedAt >= from || r.createdAt >= from);
  }
  const text = str(v["text"])?.toLowerCase();
  if (text) list = list.filter((r) => [r.id, r.title, r.key ?? "", r.error ?? "", r.workflow, r.state].some((s) => s.toLowerCase().includes(text)));
  const limit = Number(str(v["limit"]) ?? 40);
  if (v["json"]) return void say(JSON.stringify(list.slice(0, limit), null, 2));
  say(`${String(list.length)} routine(s)${list.length > limit ? `, the ${String(limit)} most recent shown (--limit)` : ""}:`);
  for (const r of list.slice(0, limit)) say(routineLine(r));
}

async function routine(id: string, v: Values): Promise<void> {
  const d = await api<Detail>("GET", `/api/routines/${enc(id)}`);
  const visits = await api<Visit[]>("GET", `/api/routines/${enc(id)}/visits`);
  if (v["json"]) return void say(JSON.stringify({ ...d, visits: visits.map((x) => visitLine(x)) }, null, 2));
  const r = d.routine;
  say(
    `# ${r.title}`,
    `${r.id} · workflow ${r.workflow} · ${r.space ?? "global"} · ${r.status} · in ${r.state}${r.stateTitle && r.stateTitle !== r.state ? ` ("${r.stateTitle}")` : ""} (visit ${String(r.visit)}) · started ${when(r.createdAt)}, updated ${when(r.updatedAt)}`,
  );
  if (r.key) say(`key: ${r.key}`);
  if (r.error) say(`error: ${clip(r.error, 600)}`);
  if (r.progress !== null) say(`progress: ${clip(r.progress, 200)}`);
  if (d.parent) say(`started by: ${d.parent.id} (${d.parent.workflow}) ${clip(d.parent.title, 80)}`);
  say("", "## Now");
  const cur = visits.find((x) => x.current);
  if (cur) say(`came: ${cur.enteredFrom === null ? "at the start" : `from ${cur.enteredFrom}${cur.enteredExit ? ` via exit ${cur.enteredExit}` : ""}`}, because "${clip(cur.enteredBecause, 200)}" (by ${cur.enteredBy})`);
  for (const w of r.waiting ?? []) say(`waits for ${waitText(w)} since ${when(w.since)}${w.dueAt ? `, until ${when(w.dueAt)}` : ""}`);
  if (!r.waiting?.length && r.status === "active") say("waits for nothing: the state's code is running (or retrying)");
  for (const a of d.attention.filter((x) => x.status === "open")) say(...attentionLines(a));
  say("", `## Visits (${String(visits.length)})`);
  const shown = visits.length > 30 ? [...visits.slice(0, 5), null, ...visits.slice(-24)] : visits;
  for (const x of shown) say(x ? visitLine(x) : `… ${String(visits.length - 29)} more (inspect visits ${r.id})`);
  if (d.sessions.length) {
    say("", "## Agent sessions");
    for (const s of d.sessions) say(sessionLine(s));
  }
  if (d.documents.length) {
    const latest = new Map<string, number>();
    for (const doc of d.documents) latest.set(doc.name, Math.max(latest.get(doc.name) ?? 0, doc.version));
    say("", "## Documents", ...[...latest].map(([n, ver]) => `${n} v${String(ver)}  (inspect doc ${r.id} ${n})`));
  }
  if (d.children.length) say("", "## Started by this routine", ...d.children.map(routineLine));
  const data = obj(r.data);
  if (Object.keys(data).length) say("", "## Data now", ...Object.entries(data).map(([k, x]) => `${k}: ${clip(x, 140)}`));
  say("", `Next: inspect visit ${r.id} N · inspect transcript SESSION · inspect workflow ${r.workflow} --state ${r.state}`);
}

function sessionLine(s: Session): string {
  const role = s.tags["role"] ? ` (${s.tags["role"]})` : "";
  return `${s.id}  ${s.description}${role}  ${s.status}${s.exitCode === null ? "" : ` exit ${String(s.exitCode)}`}  ${s.profile}${s.model ? `/${s.model}` : ""}  visit ${String(s.visit)}  ${when(s.startedAt)}${s.resumes ? `  resumes ${s.resumes}` : ""}${s.forkOf ? `  fork of ${s.forkOf}` : ""}`;
}

async function visitsCmd(id: string, v: Values): Promise<void> {
  const state = str(v["state"]);
  const list = await api<Visit[]>("GET", `/api/routines/${enc(id)}/visits${state ? `?state=${enc(state)}` : ""}`);
  if (v["json"]) return void say(JSON.stringify(list, null, 2));
  for (const x of list) say(visitLine(x));
  say("", `Next: inspect visit ${id} N`);
}

async function visit(id: string, n: number, v: Values): Promise<void> {
  const list = await api<Visit[]>("GET", `/api/routines/${enc(id)}/visits`);
  const x = list.find((y) => y.visit === n);
  if (!x) throw new Error(`routine ${id} has no visit ${String(n)} (it has ${String(list.length)})`);
  if (v["json"]) return void say(JSON.stringify(x, null, 2));
  say(`# Visit #${String(n)} of ${id}: state ${x.state}`);
  say(`entered ${when(x.enteredAt)} ${x.enteredFrom === null ? "at the start" : `from ${x.enteredFrom}${x.enteredExit ? ` via exit ${x.enteredExit}` : ""}`} by ${x.enteredBy}: "${clip(x.enteredBecause, 300)}"`);
  say(x.leftTo === null ? (x.current ? "still here" : "the routine ended here") : `left ${when(x.leftAt)} to ${x.leftTo}${x.leftExit ? ` via exit ${x.leftExit}` : " (not through a declared exit)"}: "${clip(x.leftBecause ?? "", 300)}"`);
  say(...(await codeOf(x)));
  if (x.enteredData !== null && (x.leftData !== null || !x.current)) {
    const c = changed(x.enteredData, x.leftData);
    say("", "## Data changed in this visit", ...(c.length ? c : ["nothing"]));
  } else if (x.enteredData !== null) {
    say("", "## Data it got", ...Object.entries(obj(x.enteredData)).map(([k, d]) => `${k}: ${clip(d, 140)}`));
  }
  if (x.history.length) say("", "## History", ...x.history.map((h) => `${when(h.at)} ${h.kind}: ${clip(h.message, 400)}${h.by === "workflow" ? "" : ` (by ${h.by})`}`));
  if (x.waits.length) {
    say("", "## Waits");
    for (const w of x.waits) say(`${w.kind} ${w.status}: ${waitText(w)} (${when(w.createdAt)}${w.resolvedAt ? ` → ${when(w.resolvedAt)}` : ""})${w.result !== null && w.status === "resolved" ? `  result: ${clip(w.result, 200)}` : ""}`);
  }
  if (x.sessions.length) say("", "## Agent sessions", ...x.sessions.map(sessionLine));
  if (x.documents.length) say("", "## Documents written", ...x.documents.map((d) => `${d.name} v${String(d.version)}  (inspect doc ${id} ${d.name} --version ${String(d.version)})`));
  if (x.attention.length) {
    say("", "## Asked a person");
    for (const a of x.attention) say(...attentionLines(a));
  }
  if (x.journal.length) say("", "## Journal (what the code did, in order)", ...x.journal.map((j) => `${j.key}: ${clip(j.result, 160)}`));
}

async function transcript(id: string, v: Values): Promise<void> {
  const t = await api<{ session: Session; text: string | null; turns: Turn[] | null }>("GET", `/api/sessions/${enc(id)}/transcript`);
  if (v["json"]) return void say(JSON.stringify(t, null, 2));
  const s = t.session;
  say(`# Session ${s.id}: ${s.description}`, `${s.status}${s.exitCode === null ? "" : `, exit ${String(s.exitCode)}`} · routine ${s.routineId} visit ${String(s.visit)} · ${s.profile}${s.model ? `/${s.model}` : ""} · started ${when(s.startedAt)}`);
  const full = Boolean(v["full"]);
  const tail = Number(str(v["tail"]) ?? 10);
  if (t.turns) {
    const turns = full ? t.turns : t.turns.slice(-tail);
    if (turns.length < t.turns.length) say(`(the last ${String(turns.length)} of ${String(t.turns.length)} turns; --tail N or --full for more)`);
    for (const turn of turns) {
      say("", `## ${turn.who === "you" ? "prompt / tool results" : "agent"}${turn.at ? ` (${turn.at.slice(0, 16)})` : ""}`);
      for (const it of turn.items) {
        if (it.kind === "text") say(full ? it.text : clip(it.text, 1500));
        else if (it.kind === "call") say(`→ ${it.name} ${clip(it.input, full ? 4000 : 240)}`);
        else say(`← ${it.error ? "error: " : ""}${clip(it.text, full ? 4000 : 300)}`);
      }
    }
    return;
  }
  const lines = (t.text ?? "(no transcript)").split("\n");
  const n = full ? lines.length : tail * 8;
  if (lines.length > n) say(`(the last ${String(n)} of ${String(lines.length)} lines)`);
  say(...lines.slice(-n));
}

async function prompt(id: string, v: Values): Promise<void> {
  const p = await api<{ parts: { text: string; template?: string; var?: string; source?: string }[]; resumes: string | null }>("GET", `/api/sessions/${enc(id)}/prompt`);
  if (v["json"]) return void say(JSON.stringify(p, null, 2));
  if (p.resumes) say(`(continues the conversation of session ${p.resumes})`);
  const text = p.parts.map((x) => x.text).join("");
  say(v["full"] || text.length <= 6000 ? text : `${text.slice(0, 6000)}\n… (${String(text.length)} characters; --full for all)`);
}

async function doc(routineId: string, name: string, v: Values): Promise<void> {
  const ver = str(v["version"]);
  const d = await api<{ body: string; version: number }>("GET", `/api/routines/${enc(routineId)}/documents/${enc(name)}${ver ? `?version=${enc(ver)}` : ""}`);
  say(`# ${name} v${String(d.version)} (routine ${routineId})`, d.body);
}

function kindOf(s: Workflow["states"][number]): string {
  return s.terminal ? "end" : s.contract ? s.contract.kind : s.manual ? "manual" : "code";
}

async function workflows(v: Values): Promise<void> {
  const list = await api<Workflow[]>("GET", "/api/workflows");
  if (v["json"]) return void say(JSON.stringify(list.map((w) => ({ name: w.name, title: w.title, description: w.description, states: w.states.map((s) => s.name) })), null, 2));
  for (const w of list) {
    const contracted = w.states.filter((s) => s.contract).length;
    say(`${w.name}  ${clip(w.title, 60)}  ${String(w.states.length)} states (${String(contracted)} contracted)${w.startedBy?.length ? `  triggers: ${w.startedBy.join(", ")}` : ""}${w.description ? `  — ${clip(w.description, 100)}` : ""}`);
  }
}

const props = (schema: Json) => Object.keys(obj(obj(schema)["properties"]));

async function workflow(name: string, v: Values): Promise<void> {
  const w = (await api<Workflow[]>("GET", "/api/workflows")).find((x) => x.name === name);
  if (!w) throw new Error(`no workflow ${name} (inspect workflows lists them)`);
  const state = str(v["state"]);
  const field = str(v["field"]);
  if (v["json"]) return void say(JSON.stringify(state ? w.states.find((s) => s.name === state) : w, null, 2));
  if (field) {
    const writes = w.states.filter((s) => s.contract?.writes.includes(field)).map((s) => s.name);
    const reads = w.states.filter((s) => s.contract?.reads.includes(`data.${field}`) || s.contract?.reads.includes(`input.${field}`)).map((s) => s.name);
    const uncontracted = w.states.filter((s) => !s.contract && !s.terminal).map((s) => s.name);
    say(
      `# ${w.name}: field ${field}`,
      `in the data schema: ${props(w.data).includes(field) ? "yes" : "no"}; in the input: ${props(w.input).includes(field) ? "yes" : "no"}`,
      `written by: ${writes.join(", ") || "no contracted state"}`,
      `read by: ${reads.join(", ") || "no contracted state"}`,
      ...(uncontracted.length ? [`states without a contract (may touch it, undeclared): ${uncontracted.join(", ")}`] : []),
    );
    return;
  }
  if (state) {
    const s = w.states.find((x) => x.name === state);
    if (!s) throw new Error(`workflow ${name} has no state ${state}; it has ${w.states.map((x) => x.name).join(", ")}`);
    say(`# ${w.name} / ${s.name}${s.title !== s.name ? ` ("${s.title}")` : ""} [${kindOf(s)}]`);
    if (s.description) say(s.description);
    const c = s.contract;
    if (!c) {
      say(`no contract: plain code${Object.entries(s.hooks).filter(([, on]) => on).map(([h]) => ` ${h}`).join(",")}; may move to ${s.next.join(", ") || "anywhere"}`);
      return;
    }
    say(`reads: ${c.reads.join(", ") || "—"}`, `writes: ${c.writes.join(", ") || "—"}`);
    if (c.requires !== null) say(`requires (to enter): ${clip(c.requires, 600)}`);
    say("exits:");
    for (const x of c.exits) say(`  ${x.name} → ${x.to}: ${x.label}${x.ensures !== null ? `  ensures ${clip(x.ensures, 300)}` : ""}`);
    if (c.agent) say(`agent: role ${c.agent.role}; its result: ${clip(c.agent.output, 600)}`);
    if (c.decision) say(`decision "${c.decision.title}": ${c.decision.options.map((o) => `${o.name} → ${o.to} (${clip(o.consequence, 80)})`).join("; ")}`);
    for (const dd of c.decides ?? []) say(`may ask "${dd.title}": ${dd.options.map((o) => `${o.name} (${clip(o.consequence, 80)})`).join("; ")}`);
    if (c.fanOut) say(`starts child routines of workflow ${c.fanOut.workflow}`);
    if (c.loop) say(`critique loop ${c.loop.name}, at most ${String(c.loop.maxRounds)} rounds`);
    say("", `Its code: inspect source --grep '${s.name}' (in the workflow's file)`);
    return;
  }
  say(`# ${w.name}: ${w.title}`);
  if (w.description) say(w.description);
  say(`input: ${props(w.input).join(", ") || "—"}`, `data: ${props(w.data).join(", ") || "—"}`, `starts in ${w.initial}${w.startedBy?.length ? `; triggers: ${w.startedBy.join(", ")}` : ""}`, "", "## States");
  for (const s of w.states) {
    const c = s.contract;
    const exits = c ? c.exits.map((x) => `${x.name}→${x.to}`).join(", ") : s.next.join(", ");
    say(`${s.name} [${kindOf(s)}]${s.title !== s.name ? ` "${s.title}"` : ""}${exits ? `  exits: ${exits}` : ""}${c?.writes.length ? `  writes: ${c.writes.join(", ")}` : ""}`);
  }
  // What a routine of it is started with (`rudimentary run NAME --input …`), whole: types, defaults, descriptions, examples.
  say("", "## Input (JSON Schema)", JSON.stringify(inputSchema(w.input)));
  say("", `Next: inspect workflow ${w.name} --state S · --field F`);
}

/** A workflow's input schema without what only a validator needs. */
function inputSchema(schema: Json): Json {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return schema;
  return Object.fromEntries(Object.entries(schema).filter(([k]) => k !== "$schema"));
}

interface DiffSide {
  rev: string;
  repo: string;
  sha: string | null;
  running: boolean;
  dirty: boolean;
}
interface ContractDiffResponse {
  from: DiffSide;
  to: DiffSide;
  diff: {
    workflows: { name: string; status: string; changes: { path: string; before: Json; after: Json }[]; states: { state: string; status: string; changes: { path: string; before: Json; after: Json }[] }[] }[];
  };
  before: Workflow[];
  after: Workflow[];
  preview: { workflow: string; routines: number; items: { routineId: string; visit: number; state: string; current: boolean; kind: string; reason: string; exit: string | null; title: string; status: string }[] }[];
}

const sideText = (s: DiffSide) => (s.running ? `running (${short(s.sha)}${s.dirty ? "+dirty" : ""})` : short(s.sha));

/** A changed value, short: an exit as its target and label, a decision as its title and options, anything else as clipped JSON. */
function valueText(v: Json, n = 160): string {
  const o = obj(v);
  if (typeof o["to"] === "string" && typeof o["label"] === "string") return `→ ${o["to"]} "${clip(o["label"], 80)}"${o["ensures"] ? " (with ensures)" : ""}`;
  if (typeof o["title"] === "string" && Array.isArray(o["options"])) return `"${clip(o["title"], 80)}" (${o["options"].map((x) => text(obj(x)["name"])).join(", ")})`;
  if (typeof o["consequence"] === "string") return `"${clip(o["consequence"], 100)}"`;
  return clip(v, n);
}

/** One change as text: a list as what came and went, a schema as the fields that came, went or changed, a value as before → after. */
export function changeText(c: { path: string; before: Json; after: Json }): string {
  const bp = obj(obj(c.before)["properties"]);
  const ap = obj(obj(c.after)["properties"]);
  if (Object.keys(bp).length && Object.keys(ap).length) {
    const fields = [
      ...Object.keys(ap).filter((k) => !(k in bp)).map((k) => `+${k}`),
      ...Object.keys(bp).filter((k) => !(k in ap)).map((k) => `-${k}`),
      ...Object.keys(ap).filter((k) => k in bp && JSON.stringify(ap[k]) !== JSON.stringify(bp[k])).map((k) => `~${k}`),
    ];
    const req = (s: Json) => (Array.isArray(obj(s)["required"]) ? (obj(s)["required"] as Json[]).map((x) => text(x)) : []);
    const rb = req(c.before);
    const ra = req(c.after);
    const required = [...ra.filter((k) => !rb.includes(k)).map((k) => `+${k}`), ...rb.filter((k) => !ra.includes(k)).map((k) => `-${k}`)];
    return `${c.path}: fields ${fields.join(" ") || "the same"}${required.length ? `; required ${required.join(" ")}` : ""}`;
  }
  if (Array.isArray(c.before) && Array.isArray(c.after)) {
    const b = c.before.map((x) => clip(text(x), 100));
    const a = c.after.map((x) => clip(text(x), 100));
    const added = a.filter((x) => !b.includes(x)).map((x) => `+${x}`);
    const removed = b.filter((x) => !a.includes(x)).map((x) => `-${x}`);
    return `${c.path}: ${[...added, ...removed].join(" ") || `${clip(b.join(", "), 80)} → ${clip(a.join(", "), 80)}`}`;
  }
  if (c.before === null) return `${c.path}: added ${valueText(c.after, 200)}`;
  if (c.after === null) return `${c.path}: removed (was ${valueText(c.before, 200)})`;
  return `${c.path}: ${valueText(c.before, 120)} → ${valueText(c.after, 120)}`;
}

async function diff(v: Values): Promise<void> {
  const from = str(v["from"]);
  const to = str(v["to"]);
  if (!from || !to) throw new Error("usage: rudimentary inspect diff --from REV --to REV [--workflow W] [--repo R] (REV: a commit sha, or running)");
  const q = new URLSearchParams({ from, to });
  for (const k of ["workflow", "repo", "limit"]) {
    const x = str(v[k]);
    if (x) q.set(k, x);
  }
  const d = await api<ContractDiffResponse>("GET", `/api/contracts/diff?${q.toString()}`);
  if (v["json"]) return void say(JSON.stringify(d, null, 2));
  const ws = d.diff.workflows;
  const count = (s: string) => ws.filter((w) => w.status === s).length;
  say(
    `# Contract diff: ${d.from.repo} ${sideText(d.from)} → ${sideText(d.to)}`,
    `${String(count("changed"))} workflow(s) changed, ${String(count("added"))} added, ${String(count("removed"))} removed, ${String(count("same"))} the same`,
  );
  const kind = (side: Workflow[], wf: string, state: string) => {
    const s = side.find((w) => w.name === wf)?.states.find((x) => x.name === state);
    return s ? kindOf(s) : "?";
  };
  for (const w of ws.filter((x) => x.status !== "same")) {
    say("", `## ${w.name} (${w.status})`);
    for (const c of w.changes) say(`- ${changeText(c)}`);
    if (w.status !== "changed") {
      const side = w.status === "added" ? d.after : d.before;
      say(`states: ${w.states.map((s) => `${s.state} [${kind(side, w.name, s.state)}]`).join(", ")}`);
      continue;
    }
    const same = w.states.filter((s) => s.status === "same").map((s) => s.state);
    for (const s of w.states.filter((x) => x.status !== "same")) {
      if (s.status === "added") {
        const st = d.after.find((x) => x.name === w.name)?.states.find((x) => x.name === s.state);
        const exits = st?.contract ? st.contract.exits.map((x) => `${x.name}→${x.to}`).join(", ") : (st?.next.join(", ") ?? "");
        say(`### ${s.state} (added) [${kind(d.after, w.name, s.state)}]${exits ? `  exits: ${exits}` : ""}`);
      } else if (s.status === "removed") say(`### ${s.state} (removed) [${kind(d.before, w.name, s.state)}]`);
      else {
        say(`### ${s.state} (changed)`);
        for (const c of s.changes) say(`- ${changeText(c)}`);
      }
    }
    if (same.length) say(`unchanged: ${same.join(", ")}`);
  }
  if (!ws.some((w) => w.status !== "same")) say("", "No contract changed.");
  for (const p of d.preview) {
    say("", `## Routing preview: ${p.workflow} (${String(p.routines)} recent routines, changed states only)`);
    if (!p.items.length) say("No recorded visit would be routed differently.");
    for (const i of p.items) {
      say(`- ${i.routineId} visit ${String(i.visit)} ${i.state}${i.exit ? ` (exit ${i.exit})` : ""}: ${i.reason}${i.current ? "  [in progress]" : ""}  — ${clip(i.title, 60)} [${i.status}]`);
    }
  }
  say("", `Next: inspect workflow W --state S (the running version) · inspect visit ID N · --json for the full diff`);
}

async function attention(v: Values): Promise<void> {
  const space = str(v["space"]);
  const a = await api<{ items: Attention[]; sessions: (Session & { attention: string; routine: Routine | null })[] }>("GET", `/api/attention${space ? `?space=${enc(space)}` : ""}`);
  if (v["json"]) return void say(JSON.stringify(a, null, 2));
  if (!a.items.length && !a.sessions.length) return void say("Nothing needs the human.");
  for (const i of a.items) {
    say(...attentionLines(i));
    if (i.routine) say(`  routine ${i.routine.id} (${i.routine.workflow}/${i.routine.state}) ${clip(i.routine.title, 80)}`);
  }
  for (const s of a.sessions) say(`[agent asks] ${clip(s.attention, 200)}  session ${s.id}${s.routine ? `, routine ${s.routine.id}` : ""}`);
}

async function events(v: Values): Promise<void> {
  const topic = str(v["topic"]);
  const list = await api<{ seq: number; topic: string; source: string; at: number; payload: Json; space: string | null }[]>(
    "GET",
    `/api/events?limit=${enc(str(v["limit"]) ?? "30")}${topic ? `&topic=${enc(topic)}` : ""}`,
  );
  if (v["json"]) return void say(JSON.stringify(list, null, 2));
  for (const e of list) say(`${String(e.seq)} ${when(e.at)} ${e.topic} (${e.source}${e.space ? `, ${e.space}` : ""}) ${clip(e.payload, 200)}`);
}

async function source(path: string | undefined, v: Values): Promise<void> {
  const a = await api<About | null>("GET", "/api/about");
  const builds = a ? [a.rudimentary, ...(a.config ? [a.config] : [])] : [];
  const repo = str(v["repo"]) ?? (a?.config?.root ? a.config.name : "rudimentary");
  const sha = str(v["at"]) ?? builds.find((b) => b.name === repo)?.sha ?? "HEAD";
  const before = str(v["before"]);
  if (before) {
    const c = await api<{ sha: string; date: string } | null>("GET", `/api/source/before?repo=${enc(repo)}&at=${enc(before)}`);
    return void say(c ? `${repo} ${c.sha} (${c.date})` : `no commit in ${repo} before ${before}`);
  }
  const grep = str(v["grep"]);
  if (grep) {
    const hits = await api<{ path: string; line: number; text: string }[]>("GET", `/api/source/grep?repo=${enc(repo)}&sha=${enc(sha)}&text=${enc(grep)}&limit=${enc(str(v["limit"]) ?? "60")}`);
    say(`${String(hits.length)} line(s) with "${grep}" in ${repo}@${short(sha)}:`);
    for (const h of hits) say(`${h.path}:${String(h.line)}: ${h.text.trim()}`);
    return;
  }
  if (!path) return about(v);
  const f = await api<{ text: string }>("GET", `/api/source/file?repo=${enc(repo)}&sha=${enc(sha)}&path=${enc(path)}`);
  const lines = f.text.split("\n");
  const range = str(v["lines"]);
  const m = range ? /^(\d+)-(\d+)$/.exec(range) : null;
  if (range && !m) throw new Error(`--lines takes A-B, not ${range}`);
  const from = m ? Number(m[1]) : 1;
  const to = m ? Number(m[2]) : Math.min(lines.length, 400);
  say(`# ${repo}@${short(sha)}:${path} (lines ${String(from)}-${String(to)} of ${String(lines.length)})`);
  for (let i = from; i <= to && i <= lines.length; i++) say(`${String(i).padStart(4)}  ${lines[i - 1] ?? ""}`);
  if (!m && lines.length > to) say(`… --lines ${String(to + 1)}-${String(lines.length)} for the rest`);
}

/** Run one `inspect` subcommand; prints its output. */
export async function inspect(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      full: { type: "boolean" },
      tail: { type: "string" },
      state: { type: "string" },
      field: { type: "string" },
      workflow: { type: "string" },
      status: { type: "string" },
      space: { type: "string" },
      since: { type: "string" },
      text: { type: "string" },
      limit: { type: "string" },
      topic: { type: "string" },
      version: { type: "string" },
      repo: { type: "string" },
      at: { type: "string" },
      lines: { type: "string" },
      grep: { type: "string" },
      before: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
    },
  });
  const [what, a, b] = positionals;
  const need = (x: string | undefined, usage: string): string => {
    if (!x) throw new Error(`usage: rudimentary inspect ${usage}`);
    return x;
  };
  out.length = 0;
  switch (what) {
    case "about":
      await about(values);
      break;
    case "builds":
      await builds(values);
      break;
    case "routines":
      await routines(values);
      break;
    case "routine":
      await routine(need(a, "routine ID"), values);
      break;
    case "visits":
      await visitsCmd(need(a, "visits ID [--state S]"), values);
      break;
    case "visit": {
      const n = Number(need(b, "visit ID N"));
      if (!Number.isInteger(n) || n < 1) throw new Error("usage: rudimentary inspect visit ID N (N: 1, 2, …)");
      await visit(need(a, "visit ID N"), n, values);
      break;
    }
    case "transcript":
      await transcript(need(a, "transcript SESSION"), values);
      break;
    case "prompt":
      await prompt(need(a, "prompt SESSION"), values);
      break;
    case "doc":
      await doc(need(a, "doc ROUTINE NAME"), need(b, "doc ROUTINE NAME"), values);
      break;
    case "workflows":
      await workflows(values);
      break;
    case "workflow":
      await workflow(need(a, "workflow NAME"), values);
      break;
    case "diff":
      await diff(values);
      break;
    case "attention":
      await attention(values);
      break;
    case "events":
      await events(values);
      break;
    case "source":
      await source(a, values);
      break;
    default:
      throw new Error(`unknown inspect command: ${what ?? ""}\n\n${INSPECT_HELP}`);
  }
  console.log(out.join("\n"));
  return 0;
}

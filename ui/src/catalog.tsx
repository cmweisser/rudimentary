// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useState, type ReactNode } from "react";
import { api, type About, type AgentOverrides, type EventRow, type Handler, type JobInfo, type JobsView, type Json, type JsonSchema, type Routine, type Topic, type TriggerInfo, type Workflow } from "./api.ts";
import { Icon } from "./glyph.tsx";
import { groupJobs } from "./sysdata.ts";
import { TopicFlow } from "./system.tsx";
import { routineTone } from "./vocab.ts";
import { RecentEvents } from "./events.tsx";
import { CONTROL, JsonForm } from "./forms.tsx";
import { SchemaView } from "./schema.tsx";
import { WorkflowMap } from "./workflowmap.tsx";
import { CompareVersions } from "./contractdiff.tsx";
import { AskLink } from "./asklink.tsx";
import { ago, Card, Disclosure, PartyLink, scheduleLabel, TopicLink, useAction, useLive } from "./ui.tsx";
import { StartAgents } from "./agentpick.tsx";
import { currentSpace, spaceParam, to, toSpace } from "./route.ts";
import { SpaceTag, useSpaces } from "./space.tsx";
import { JsonCode } from "./rich.tsx";

/* --------------------------------------------------------------- shared */

function fieldCount(s: JsonSchema | null): number {
  return Object.keys(s?.properties ?? {}).length;
}

function whereLabel(where: Json): string {
  if (where === null) return "";
  return typeof where === "string" ? where : JSON.stringify(where);
}

/** Topic names, each opening to its schema. */
function TopicSchemas({ names, topics, none }: { names: string[]; topics: Topic[] | undefined; none: ReactNode }) {
  if (names.length === 0) return <p className="muted small">{none}</p>;
  return (
    <div className="stack">
      {names.map((n) => {
        const t = topics?.find((x) => x.name === n);
        return (
          <Disclosure
            key={n}
            summary={
              <>
                <TopicLink name={n} /> {t?.description && <span className="muted small">{t.description}</span>}
              </>
            }
          >
            {t ? <SchemaView schema={t.schema} /> : <p className="muted small">Unknown topic.</p>}
          </Disclosure>
        );
      })}
    </div>
  );
}

function Chips({ names, none = "—" }: { names: string[]; none?: string }) {
  if (names.length === 0) return <span className="muted small">{none}</span>;
  return (
    <span className="chips">
      {names.map((n) => (
        <TopicLink key={n} name={n} />
      ))}
    </span>
  );
}

const unique = (xs: string[]) => [...new Set(xs)];

/* ------------------------------------------------------------ workflows */

/** What a state does, for its segment on a workflow card: asks you, runs an agent, fans out, or neither. */
function stateRole(st: Workflow["states"][number]): "you" | "agent" | "fan" | "code" | "end" {
  const c = st.contract;
  if (st.terminal) return "end";
  if (st.manual || c?.kind === "decision" || (c?.decides?.length ?? 0) > 0) return "you";
  if (c?.kind === "agent" || c?.kind === "loop") return "agent";
  if (c?.kind === "fanOut") return "fan";
  return "code";
}
const ROLE_WORD = { you: "asks you", agent: "an agent works", fan: "fans out to lanes", code: "code or waiting", end: "final" } as const;

/**
 * Which workflows are lanes of another (lane → parent): declared by a state's
 * fan-out, or seen in the routines, where every run of the lane has a parent
 * and the parents run one workflow.
 */
function lanesFrom(workflows: Workflow[], routines: Routine[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const w of workflows) for (const st of w.states) if (st.contract?.fanOut) out.set(st.contract.fanOut.workflow, w.name);
  const byId = new Map(routines.map((r) => [r.id, r]));
  for (const w of workflows) {
    if (out.has(w.name)) continue;
    const runs = routines.filter((r) => r.workflow === w.name);
    if (runs.length === 0 || runs.some((r) => r.parentId === null)) continue;
    const parents = unique(runs.flatMap((r) => byId.get(r.parentId ?? "")?.workflow ?? []));
    if (parents.length === 1 && parents[0] && parents[0] !== w.name) out.set(w.name, parents[0]);
  }
  return out;
}

/**
 * Workflows as cards: what each does in two lines, one segment per state
 * (amber where it asks you, blue where an agent works), how it starts, what
 * it listens to, and how many run and wait on you now. A lane workflow (one
 * a state fans out to) shows under the workflow that uses it.
 */
export function WorkflowsPage() {
  const { data, error } = useLive<Workflow[]>("/api/workflows");
  const jobs = useLive<JobsView>("/api/jobs");
  const active = useLive<Routine[]>(`/api/routines?status=active,failed${spaceParam("&")}`);
  const recent = useLive<Routine[]>(`/api/routines?status=done,cancelled&limit=100${spaceParam("&")}`);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  const parentOf = lanesFrom(data, [...(active.data ?? []), ...(recent.data ?? [])]);
  const lanesOf = (name: string) => [...parentOf].filter(([, p]) => p === name).map(([l]) => l);
  // Each lane right after the workflow that runs it.
  const ordered = data.filter((w) => !parentOf.has(w.name)).flatMap((w) => [w, ...data.filter((l) => parentOf.get(l.name) === w.name)]);
  const running = (name: string) => active.data?.filter((r) => r.workflow === name) ?? [];
  return (
    <div className="wf-grid">
      {ordered.map((w) => {
          const triggers = jobs.data?.triggers.filter((t) => t.workflow === w.name) ?? [];
          const runs = running(w.name);
          const yours = runs.filter((r) => routineTone(r) === "you").length;
          const failed = runs.filter((r) => r.status === "failed").length;
          const listens = unique(w.handlers.map((h) => h.event));
          const lanes = lanesOf(w.name);
          const laneOf = parentOf.get(w.name);
          return (
            <a key={w.name} className={`wf-card ${laneOf ? "wf-lane" : ""}`} href={to(`/workflows/${encodeURIComponent(w.name)}`)}>
              {laneOf && (
                <span className="wf-lane-of">
                  <Icon name="branch" size={12} /> lane of {data.find((x) => x.name === laneOf)?.title ?? laneOf}
                </span>
              )}
              <span className="wf-head">
                <span className="wf-icon">
                  <Icon name="layers" size={16} />
                </span>
                <span className="min-w-0">
                  <strong>{w.title}</strong>
                  <span className="mono muted small wf-name">{w.name}</span>
                </span>
              </span>
              {w.description && (
                <span className="wf-desc" title={w.description}>
                  {w.description}
                </span>
              )}
              <span className="wf-states" aria-label={`${String(w.states.length)} states`}>
                {w.states
                  .filter((st) => !st.terminal)
                  .map((st) => (
                    <i key={st.name} className={`wf-state wf-${stateRole(st)}`} title={`${st.title}: ${ROLE_WORD[stateRole(st)]}`} />
                  ))}
              </span>
              <span className="wf-foot">
                {triggers.length === 0 ? (
                  <span>
                    <Icon name="hand" size={12} /> by hand
                  </span>
                ) : (
                  triggers.map((t) => (
                    <span key={t.name} title={t.description || t.name}>
                      <Icon name={t.kind === "schedule" ? "calendar" : "zap"} size={12} /> {t.name}
                    </span>
                  ))
                )}
                {listens.length > 0 && (
                  <span title={`listens to ${listens.join(", ")}`}>
                    <Icon name="activity" size={12} /> {listens.join(", ")}
                  </span>
                )}
                <span>{fieldCount(w.input)} input{fieldCount(w.input) === 1 ? "" : "s"}</span>
                <span>{w.states.length} states</span>
              </span>
              {(runs.length > 0 || lanes.length > 0) && (
                <span className="wf-foot wf-live">
                  {runs.length > 0 && (
                    <span>
                      <Icon name="play" size={12} /> <strong>{runs.length}</strong> active
                    </span>
                  )}
                  {yours > 0 && (
                    <span className="text-warn">
                      <Icon name="user" size={12} /> {yours} on you
                    </span>
                  )}
                  {failed > 0 && <span className="error">{failed} failed</span>}
                  {lanes.map((l) => (
                    <span key={l} title={`each lane runs the ${l} workflow`}>
                      <Icon name="branch" size={12} /> lanes: {l}
                    </span>
                  ))}
                </span>
              )}
            </a>
          );
        })}
    </div>
  );
}

function handlerAction(h: Handler): string {
  return h.cancel ? "cancel the routine" : `move to ${h.goto ?? "?"}`;
}

export function WorkflowPage({ name }: { name: string }) {
  const { data, error } = useLive<Workflow[]>("/api/workflows");
  const topics = useLive<Topic[]>("/api/topics");
  const jobs = useLive<JobsView>("/api/jobs");
  const about = useLive<About | null>("/api/about");
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  const w = data.find((x) => x.name === name);
  if (!w) return <p className="pad">Unknown workflow {name}. <a href={to("/workflows")}>All workflows</a></p>;
  const triggers = jobs.data?.triggers.filter((t) => t.workflow === w.name) ?? [];
  return (
    <>
      <div className="page-head">
        <a href={to("/workflows")} className="muted">
          ← workflows
        </a>
        <h1>{w.title}</h1>
        <div className="row">
          <span className="muted mono small">{w.name}</span>
          <span className="small">starts in <strong>{w.initial}</strong></span>
          {w.spaces && <span className="small">runs only in <strong>{w.spaces.map((sp) => sp ?? "global").join(", ")}</strong></span>}
          <AskLink context={{ workflow: w.name }} className="small" label="ask about this workflow" />
        </div>
        {w.description && <p>{w.description}</p>}
      </div>

      <Card title="State machine">
        <WorkflowMap key={w.name} wf={w} />
      </Card>

      <Card title="Compare with another version">
        <CompareVersions key={w.name} workflow={w.name} repo={about.data?.config?.name ?? about.data?.rudimentary.name ?? "rudimentary"} />
      </Card>

      <div className="grid2">
        <Card title="Input schema">
          <div className="pad-y">
            <SchemaView schema={w.input} empty="Takes no input." />
          </div>
        </Card>
        <Card title="Data schema">
          <div className="pad-y">{w.data ? <SchemaView schema={w.data} /> : <p className="muted small">No data schema.</p>}</div>
        </Card>
      </div>

      <Card title="Events">
        <div className="pad-y stack">
          <h3>Started by</h3>
          {triggers.length === 0 ? (
            <p className="muted small">No trigger starts it; start it by hand below, from the CLI or the API.</p>
          ) : (
            <ul className="plain">
              {triggers.map((t) => (
                <li key={t.name}>
                  <strong>{t.name}</strong> <span className="muted small">{t.kind === "event" ? "on" : ""}</span> <TriggerOn t={t} /> {t.description && <span className="muted small">— {t.description}</span>}
                </li>
              ))}
            </ul>
          )}
          <h3>Reacts to</h3>
          {w.handlers.length === 0 ? (
            <p className="muted small">No event handlers.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Topic</th>
                  <th>Where</th>
                  <th>In states</th>
                  <th>Then</th>
                </tr>
              </thead>
              <tbody>
                {w.handlers.map((h, i) => (
                  <tr key={i}>
                    <td>
                      <TopicLink name={h.event} />
                    </td>
                    <td className="mono small">{whereLabel(h.where) || <span className="muted">any</span>}</td>
                    <td className="small">{h.in?.join(", ") ?? <span className="muted">all but terminal</span>}</td>
                    <td className="small">
                      {handlerAction(h)}
                      {h.reason && <span className="muted"> ({h.reason})</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h3>Emits</h3>
          <p className="muted small">
            Every routine publishes <TopicLink name="routine.started" />, <TopicLink name="routine.transition" /> and <TopicLink name="routine.finished" />.
          </p>
          {w.emits === null ? (
            <p className="muted small">The workflow does not declare what else it publishes (no <span className="mono">emits</span>).</p>
          ) : (
            <TopicSchemas names={w.emits} topics={topics.data} none="Nothing else." />
          )}
        </div>
      </Card>

      <StartCard w={w} />
    </>
  );
}

/** The spaces a workflow may start in, "global" for none; every space and global when it does not say. */
function startable(w: Workflow, spaces: string[]): string[] {
  return (w.spaces ?? [...spaces, null]).map((sp) => sp ?? "global");
}

/**
 * Inside a space (or global), a routine starts there. Across all spaces you
 * pick where it runs: its pools and settings come from that space.
 */
function StartCard({ w }: { w: Workflow }) {
  const [run, actionError, busy] = useAction();
  const [key, setKey] = useState("");
  const [agents, setAgents] = useState<AgentOverrides>({});
  const spaces = useSpaces();
  const allowed = startable(w, spaces.map((s) => s.name));
  const current = currentSpace();
  const only = allowed.length === 1 ? (allowed[0] ?? "") : "";
  const [picked, setPicked] = useState("");
  const title = (name: string) => (name === "global" ? "Global (no space)" : (spaces.find((s) => s.name === name)?.title ?? name));

  if (current !== undefined && !allowed.includes(current)) {
    return (
      <Card title="Start a routine">
        <p className="pad small">
          {w.title} does not run in {title(current)}. Start it from{" "}
          {allowed.map((sp, i) => (
            <span key={sp}>
              {i > 0 && ", "}
              <a href={toSpace(sp, `/workflows/${encodeURIComponent(w.name)}`)}>{title(sp)}</a>
            </span>
          ))}
          .
        </p>
      </Card>
    );
  }
  // Without any spaces configured there is nothing to pick: global.
  const ask = current === undefined && (spaces.length > 0 || w.spaces !== null);
  const target = current ?? (ask ? picked || only : "global");
  return (
    <Card title="Start a routine">
      <JsonForm
        schema={w.input}
        submit="start routine"
        busy={busy}
        onSubmit={(input) =>
          run(async () => {
            if (!target) throw new Error("Pick where it runs.");
            const res = await api<{ routine: { id: string } }>("/api/routines", {
              workflow: w.name,
              input,
              ...(key ? { key } : {}),
              ...(target !== "global" ? { space: target } : {}),
              ...(Object.keys(agents).length ? { agents } : {}),
            });
            location.hash = toSpace(current, `/routines/${res.routine.id}`);
          })
        }
        extra={
          <>
            {ask && (
              <label className="flex flex-col gap-2">
                <span className="text-[15px] leading-snug">
                  run in
                  <span className="block text-xs text-muted">the space whose pools and settings it uses</span>
                </span>
                <select className={`${CONTROL} max-w-sm`} value={target} onChange={(e) => setPicked(e.target.value)}>
                  {!only && (
                    <option value="" disabled>
                      choose a space…
                    </option>
                  )}
                  {allowed.map((sp) => (
                    <option key={sp} value={sp}>
                      {title(sp)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="flex flex-col gap-2">
              <span className="text-[15px] leading-snug">
                key <span className="ml-1 rounded bg-chip px-1.5 py-px align-middle text-[11px] text-muted">optional</span>
                <span className="block text-xs text-muted">one open routine per key</span>
              </span>
              <input className={CONTROL} value={key} onChange={(e) => setKey(e.target.value)} />
            </label>
            <StartAgents workflow={w.name} value={agents} onChange={setAgents} />
          </>
        }
      />
      {actionError && <p className="error pad">{actionError}</p>}
    </Card>
  );
}

/* ----------------------------------------------------- jobs & triggers */

function TriggerOn({ t }: { t: TriggerInfo }) {
  const on = (t.on ?? {}) as Record<string, Json>;
  if (t.kind === "event") {
    const where = whereLabel(on["where"] ?? null);
    return (
      <>
        <TopicLink name={typeof on["event"] === "string" ? on["event"] : "?"} />
        {where && <span className="mono small muted"> where {where}</span>}
      </>
    );
  }
  return <span className="small">{scheduleLabel(t.on)}</span>;
}

function JobRow({ j, topics }: { j: JobInfo; topics: Topic[] | undefined }) {
  const [run, error, busy] = useAction();
  return (
    <div className="item">
      <div className="item-head">
        <span className={`health ${j.lastError ? "health-bad" : ""}`} title={j.lastError ?? "last run went fine"} />
        <SpaceTag space={j.space} always />
        <strong>{j.local}</strong>
        <span className="muted small mono">{j.job}</span>
        <span className="badge">{scheduleLabel(j.schedule)}</span>
        <span className="spacer" />
        <span className="small muted">
          last {ago(j.lastAt)} · next {ago(j.nextAt)} · {j.runs} runs
        </span>
        <button disabled={busy} onClick={() => run(() => api(`/api/jobs/${encodeURIComponent(j.name)}/run`, {}))}>
          run now
        </button>
      </div>
      {j.description && <div className="small">{j.description}</div>}
      {j.lastError && <div className="error small">{j.lastError}</div>}
      {error && <div className="error small">{error}</div>}
      <div className="row small">
        <span className="muted">emits</span>
        {j.emits === null ? <span className="muted">not declared</span> : <Chips names={j.emits} none="nothing" />}
        <span className="muted">· on failure</span>
        <TopicLink name="job.failed" />
      </div>
      {j.emits && j.emits.length > 0 && <TopicSchemas names={j.emits} topics={topics} none="" />}
      <Disclosure summary={<span className="small">config</span>}>
        <JsonCode value={j.config} />
        <h3>Config schema</h3>
        <SchemaView schema={j.configSchema} />
      </Disclosure>
    </div>
  );
}

/** The same job on several targets (ten repos polled alike): one row with their health and next run, the jobs inside. */
function JobGroup({ jobs, topics }: { jobs: JobInfo[]; topics: Topic[] | undefined }) {
  const first = jobs[0];
  if (!first) return null;
  const failing = jobs.filter((j) => j.lastError);
  const next = jobs.map((j) => j.nextAt).filter((n): n is number => n !== null).sort((a, b) => a - b)[0] ?? null;
  return (
    <div className="item">
      <div className="item-head">
        <span className={`health ${failing.length ? "health-bad" : ""}`} title={failing.length ? `${String(failing.length)} failing` : "all fine"} />
        <SpaceTag space={first.space} always />
        <strong>{first.job}</strong>
        <span className="muted">× {jobs.length}</span>
        <span className="badge">{scheduleLabel(first.schedule)}</span>
        <span className="spacer" />
        <span className="small muted">
          {failing.length ? <span className="error">{failing.length} failing · </span> : null}
          next {ago(next)} · {jobs.reduce((n, j) => n + j.runs, 0).toLocaleString()} runs
        </span>
      </div>
      {first.description && <div className="small">{first.description}</div>}
      <Disclosure summary={<span className="small">the {jobs.length} jobs: {jobs.map((j) => j.local).join(", ")}</span>}>
        {jobs.map((j) => (
          <JobRow key={j.name} j={j} topics={topics} />
        ))}
      </Disclosure>
    </div>
  );
}

function TriggerRow({ t, topics, workflows }: { t: TriggerInfo; topics: Topic[] | undefined; workflows: Workflow[] | undefined }) {
  const on = (t.on ?? {}) as Record<string, Json>;
  const topic = t.kind === "event" ? topics?.find((x) => x.name === on["event"]) : undefined;
  const wf = workflows?.find((w) => w.name === t.workflow);
  return (
    <div className="item">
      <div className="item-head">
        <SpaceTag space={t.space} always />
        <strong>{t.local}</strong>
        <span className="small">
          {t.kind === "event" ? "on" : ""} <TriggerOn t={t} />
        </span>
        <span className="small">
          → starts <a href={to(`/workflows/${encodeURIComponent(t.workflow)}`)}>{wf?.title ?? t.workflow}</a>
        </span>
        <span className="spacer" />
        <span className="small muted">
          {t.kind === "schedule" && <>next {ago(t.nextAt)} · </>}
          {t.lastAt ? `last fired ${ago(t.lastAt)}` : "never fired"}
          {t.runs ? ` · ${String(t.runs)} runs` : ""}
        </span>
      </div>
      {t.description && <div className="small">{t.description}</div>}
      {t.lastError && <div className="error small">{t.lastError}</div>}
      <div className="row small">
        <span className="muted">emits</span>
        <TopicLink name="routine.started" />
        <span className="muted">for each routine it starts, then whatever the workflow emits</span>
        {wf?.emits && <Chips names={wf.emits} none="" />}
        <span className="muted">· on failure</span>
        <TopicLink name="trigger.failed" />
      </div>
      {topic && (
        <Disclosure summary={<span className="small">event it consumes: {topic.name}</span>}>
          <SchemaView schema={topic.schema} />
        </Disclosure>
      )}
      {wf && (
        <Disclosure summary={<span className="small">input it starts {wf.name} with</span>}>
          <SchemaView schema={wf.input} empty="No input." />
        </Disclosure>
      )}
    </div>
  );
}

export function JobsPage() {
  const { data, error } = useLive<JobsView>("/api/jobs");
  const topics = useLive<Topic[]>("/api/topics");
  const workflows = useLive<Workflow[]>("/api/workflows");
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  // In a space: its own first, then the global ones it shares with every space.
  const s = currentSpace();
  const mine = (x: { space: string | null }) => s === undefined || x.space === (s === "global" ? null : s) || x.space === null;
  const order = (a: { space: string | null; name: string }, b: { space: string | null; name: string }) =>
    Number(a.space === null) - Number(b.space === null) || (a.space ?? "").localeCompare(b.space ?? "") || a.name.localeCompare(b.name);
  const jobs = data.jobs.filter(mine).sort(order);
  const triggers = data.triggers.filter(mine).sort(order);
  return (
    <>
      <Card title="Jobs">
        {jobs.length === 0 && <p className="muted pad">No jobs configured.</p>}
        {groupJobs(jobs).map((g) =>
          g.length === 1 && g[0] ? <JobRow key={g[0].name} j={g[0]} topics={topics.data} /> : <JobGroup key={g[0]?.name} jobs={g} topics={topics.data} />,
        )}
      </Card>
      <Card title="Triggers">
        {triggers.length === 0 && <p className="muted pad">No triggers configured.</p>}
        {triggers.map((t) => (
          <TriggerRow key={t.name} t={t} topics={topics.data} workflows={workflows.data} />
        ))}
      </Card>
    </>
  );
}

/* --------------------------------------------------------------- topics */

export function TopicsPage() {
  const { data, error } = useLive<Topic[]>("/api/topics");
  const jobs = useLive<JobsView>("/api/jobs");
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  return (
    <>
    <Card title="Who publishes, who listens">
      <div className="sys-pad">{jobs.data && <TopicFlow topics={data} jobs={jobs.data.jobs} />}</div>
    </Card>
    <Card title="Topics">
      <table>
        <thead>
          <tr>
            <th>Topic</th>
            <th>Published by</th>
            <th>Consumed by</th>
          </tr>
        </thead>
        <tbody>
          {data.map((t) => (
            <tr key={t.name} className="clickable" onClick={() => (location.hash = to(`/topics/${encodeURIComponent(t.name)}`))}>
              <td>
                <div className="mono">{t.name}</div>
                {t.description && <div className="small muted">{t.description}</div>}
                {t.external && <span className="badge">external</span>}
              </td>
              <td className="small">{t.emittedBy.map((p) => `${p.kind} ${p.name}`).join(", ") || <span className="muted">—</span>}</td>
              <td className="small">{t.consumedBy.map((p) => `${p.kind} ${p.name}`).join(", ") || <span className="muted">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
    </>
  );
}

export function TopicPage({ name }: { name: string }) {
  const { data, error } = useLive<Topic[]>("/api/topics");
  const events = useLive<EventRow[]>(`/api/events?limit=50&topic=${encodeURIComponent(name)}${spaceParam("&")}`);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  const t = data.find((x) => x.name === name);
  if (!t) return <p className="pad">Unknown topic {name}. <a href={to("/topics")}>All topics</a></p>;
  return (
    <>
      <div className="page-head">
        <a href={to("/topics")} className="muted">
          ← topics
        </a>
        <h1 className="mono">{t.name}</h1>
        {t.description && <p>{t.description}</p>}
        <div className="row small">
          {t.external ? <span className="badge">external</span> : <span className="muted">internal: only code loaded from disk can publish it</span>}
        </div>
      </div>
      <div className="grid2">
        <Card title="Published by">
          <div className="pad-y chips">{t.emittedBy.length ? t.emittedBy.map((p) => <PartyLink key={`${p.kind}:${p.name}`} p={p} />) : <span className="muted small">Nothing declares it.</span>}</div>
        </Card>
        <Card title="Consumed by">
          <div className="pad-y chips">{t.consumedBy.length ? t.consumedBy.map((p) => <PartyLink key={`${p.kind}:${p.name}`} p={p} />) : <span className="muted small">No trigger or handler listens to it (waits may).</span>}</div>
        </Card>
      </div>
      <Card title="Payload schema">
        <div className="pad-y">
          <SchemaView schema={t.schema} />
        </div>
      </Card>
      <Card title="Recent events">{events.data ? <RecentEvents events={events.data} /> : <p className="muted pad">Loading…</p>}</Card>
    </>
  );
}

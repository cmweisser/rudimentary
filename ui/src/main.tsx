// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { JsonCode, Md } from "./rich.tsx";
import {
  api,
  type About,
  type Build,
  type Json,
  type Pool,
  type RoutineDetail,
  type Session,
  type SpacesView,
} from "./api.ts";
import { AskPage, AskPalette, AskThread } from "./ask.tsx";
import { useAskTarget } from "./asklink.tsx";
import { ChatPage, ChatPalette, ChatThread } from "./chat.tsx";
import { AnswerRoute, AttentionRow, InputForm, ReviewRoute } from "./attention.tsx";
import { Icon, type IconName } from "./glyph.tsx";
import { inView, NowPage } from "./now.tsx";
import { RoutinesPage } from "./routines.tsx";
import { SystemOverview } from "./system.tsx";
import { ChangePanel } from "./change.tsx";
import { JobsPage, TopicPage, TopicsPage, WorkflowPage, WorkflowsPage } from "./catalog.tsx";
import { EventsPage } from "./events.tsx";
import { InspectProvider, JsonValue, TranscriptView, useInspect } from "./inspect.tsx";
import { Journey } from "./journey.tsx";
import { Overview as RoutineOverview } from "./overview.tsx";
import { AgentsTab } from "./agentpick.tsx";
import { sameModel } from "./agents.ts";
import { Origins, Story, useStory } from "./storyview.tsx";
import { RunHeader, Stats, StatusBlock, TimeSpent, Track } from "./runhead.tsx";
import { routineTone } from "./vocab.ts";
import { PoolsTable } from "./pools.tsx";
import { SchemaView } from "./schema.tsx";
import { ago, Badge, Card, copyText, Disclosure, FoldCard, Menu, useAction, useLive } from "./ui.tsx";
import "@fontsource-variable/inter";
import "./style.css";
import { currentSpace, routeParts, to } from "./route.ts";
import { SpaceHead, SpaceSwitcher, SpacesContext, spaceColor, spaceStyle } from "./space.tsx";

/* ------------------------------------------------------------ plumbing */

function useRoute(): string[] {
  const [route, setRoute] = useState(() => [currentSpace() ?? "", ...routeParts()]);
  useEffect(() => {
    // The space is part of the hash too: a switch re-renders everything below App.
    const on = () => setRoute([currentSpace() ?? "", ...routeParts()]);
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return route;
}

/* --------------------------------------------------------------- pages */

function CapacityPage() {
  const pools = useLive<Pool[]>("/api/pools");
  return (
    <Card title="Pools">
      {pools.error && <p className="error">{pools.error}</p>}
      {pools.data ? (
        pools.data.filter(inView).length ? (
          <PoolsTable pools={pools.data.filter(inView)} reload={pools.reload} />
        ) : (
          <p className="muted pad">No pools configured.</p>
        )
      ) : (
        <p className="muted pad">Loading…</p>
      )}
    </Card>
  );
}

/** A routine's agent sessions; each row's actions in one menu, the transcript opened below the table. */
function SessionsCard({ sessions }: { sessions: Session[] }) {
  const inspect = useInspect();
  const [takeOver, takeError, takeBusy] = useAction();
  const [transcriptOf, setTranscriptOf] = useState<string | null>(null);
  return (
    <Card title="Agent sessions">
      <table>
        <tbody>
          {sessions.map((s) => (
            <tr key={s.id} className={transcriptOf === s.id ? "selected" : ""}>
              <td>
                {s.description}
                {s.forkOf && <span className="muted small"> · fork</span>}
              </td>
              <td className="small">
                <ModelLabel s={s} />
              </td>
              <td className="small">
                <UsageLabel s={s} />
              </td>
              <td>
                <Badge status={s.status} /> {s.exitCode !== null && <span className="muted">exit {s.exitCode}</span>}
              </td>
              <td>{s.attention ?? <span className="muted">{s.mode}</span>}</td>
              <td className="muted small whitespace-nowrap">{ago(s.startedAt)}</td>
              <td className="text-right">
                <Menu
                  items={[
                    inspect && { label: "prompt", onSelect: () => inspect.open({ kind: "session", id: s.id, tab: "prompt" }) },
                    { label: transcriptOf === s.id ? "hide transcript" : "transcript", onSelect: () => setTranscriptOf(transcriptOf === s.id ? null : s.id) },
                    s.status === "ended" && s.runner !== "local" && {
                      label: "take over",
                      disabled: takeBusy || sessions.some((x) => x.status !== "ended"),
                      title: "continue this conversation in an interactive session (a tmux window), then send the turn signal to hand back",
                      onSelect: () => takeOver(() => api(`/api/sessions/${s.id}/takeover`, {})),
                    },
                    s.attachHint !== null && {
                      label: s.status === "ended" ? "copy resume command" : "copy attach command",
                      title: s.attachHint,
                      onSelect: () => void copyText(s.attachHint ?? ""),
                    },
                  ]}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {takeError && <p className="error">{takeError}</p>}
      {transcriptOf && <TranscriptView sessionId={transcriptOf} live={sessions.find((s) => s.id === transcriptOf)?.status !== "ended"} />}
    </Card>
  );
}

type View = "overview" | "timeline" | "map" | "agents" | "data";
const VIEWS: [View, string, IconName, string][] = [
  ["overview", "Overview", "inbox", "what needs you, and every time it asked you something"],
  ["timeline", "Timeline", "clock", "where the time went, and each visit: what its agents did, which exit it took and why, what it changed"],
  ["map", "Map", "activity", "the state machine with the path it took, and every move"],
  ["agents", "Agents", "bot", "each agent, what it runs on and ran on; another harness or model for the agents still to start"],
  ["data", "Data", "file", "agent sessions, input, data and where each field came from, the journal"],
];
/** The tab in the page's URL (`?view=timeline`), so a link opens the same tab; the old names still work. */
function viewInUrl(): View {
  const q = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const v = q.get("view");
  if (v === "story" || v === "timeline") return "timeline";
  if (v === "details" || v === "map") return "map";
  if (v === "data") return "data";
  if (v === "agents") return "agents";
  // A link to one visit opens the timeline there.
  return q.get("visit") ? "timeline" : "overview";
}
function keepView(v: View) {
  const [base = "", rest = ""] = location.hash.split("?");
  const q = new URLSearchParams(rest);
  if (v === "overview") q.delete("view");
  else q.set("view", v);
  const next = q.size ? `${base}?${q.toString()}` : base;
  if (next !== location.hash) history.replaceState(null, "", next || "#");
}

function RoutinePage({ id }: { id: string }) {
  const { data, error } = useLive<RoutineDetail>(`/api/routines/${id}`);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  return <RoutineView d={data} />;
}

/** A routine's page: what it is, where it is and how it went (on every tab), then the tab. */
function RoutineView({ d: data }: { d: RoutineDetail }) {
  const [view, setView] = useState<View>(viewInUrl);
  const [goto, setGoto] = useState<number | null>(null);
  const show = (v: View) => {
    setView(v);
    keepView(v);
  };
  const jump = (visit: number) => {
    show("timeline");
    setGoto(visit);
  };
  const story = useStory(data, jump);
  const r = data.routine;
  const titles = new Map(data.workflow?.states.map((x) => [x.name, x.title]));
  const stateTitle = (x: string | null) => (x === null ? "—" : (titles.get(x) ?? x));
  const open = data.attention.filter((a) => a.status === "open");
  const toNeedsYou = () => {
    show("overview");
    requestAnimationFrame(() => document.getElementById("needs-you")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };
  const needsYou = open.length > 0 && (
    <section className="card" id="needs-you">
      <header>
        <h2>Needs you</h2>
      </header>
      {open.map((a) =>
        a.kind === "input" ? (
          <div key={a.id} className="needs-input">
            <AttentionRow item={{ ...a, routine: r }} bare />
            {a.body && (
              <details className="text-sm px-3.5">
                <summary className="cursor-pointer text-muted">context</summary>
                <div className="markdown mt-2">
                  <Md>{a.body}</Md>
                </div>
              </details>
            )}
            <InputForm item={{ ...a, routine: r }} />
          </div>
        ) : (
          <AttentionRow key={a.id} item={{ ...a, routine: r }} open={a.kind !== "review"} />
        ),
      )}
    </section>
  );
  return (
    <InspectProvider routineId={r.id} sessions={data.sessions} stateTitle={stateTitle}>
      <RunHeader d={data} />
      {story.error && <p className="error">{story.error}</p>}
      {story.loaded && (
        <>
          <StatusBlock d={data} v={story.current} c={story.c} show={toNeedsYou} />
          <Stats d={data} list={story.list} />
          <Track stops={story.stops} title={stateTitle} jump={jump} tone={routineTone(r)} />
        </>
      )}
      <div className="run-tabs" role="tablist" aria-label="view">
        {VIEWS.map(([v, label, icon, hint]) => (
          <button key={v} role="tab" type="button" aria-selected={view === v} className={view === v ? "on" : ""} onClick={() => show(v)} title={hint}>
            <Icon name={icon} size={14} />
            {label}
          </button>
        ))}
      </div>

      {!story.loaded ? (
        <p className="muted">Loading…</p>
      ) : view === "overview" ? (
        <RoutineOverview
          d={data}
          story={story}
          needsYou={
            r.workflow === "change" ? (
              <>
                {needsYou}
                <ChangePanel d={data} />
              </>
            ) : (
              needsYou
            )
          }
        />
      ) : view === "timeline" ? (
        <>
          <TimeSpent d={data} list={story.list} />
          <Story story={story} needsYou={null} goto={goto} />
        </>
      ) : view === "map" ? (
        <Journey wf={data.workflow} routine={r} history={data.history} />
      ) : view === "agents" ? (
        <AgentsTab d={data} />
      ) : (
        <>
          {data.sessions.length > 0 && <SessionsCard sessions={data.sessions} />}

          <div className="grid2">
            <Card title="Input">
              <JsonCode value={r.input} />
              {data.workflow && (
                <div className="pad-y">
                  <Disclosure summary={<span className="small">input schema</span>}>
                    <SchemaView schema={data.workflow.input} />
                  </Disclosure>
                </div>
              )}
            </Card>
            <FoldCard title="Data" summary={dataSummary(r.data)}>
              <JsonCode value={r.data} elide={200} />
              {data.workflow?.data && (
                <div className="pad-y">
                  <Disclosure summary={<span className="small">data schema</span>}>
                    <SchemaView schema={data.workflow.data} />
                  </Disclosure>
                </div>
              )}
            </FoldCard>
          </div>

          <Origins data={r.data} history={story.c.history} c={story.c} />

          {data.journal.length > 0 && (
            <Card title={`Journal (visit ${r.visit})`}>
              <table>
                <tbody>
                  {data.journal.map((j) => (
                    <tr key={j.key}>
                      <td className="mono small">{j.key}</td>
                      <td className="min-w-0">
                        <JsonValue v={j.result} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
        </>
      )}
    </InspectProvider>
  );
}

/** What a closed Data card holds: its fields and size. */
function dataSummary(data: Json): string {
  const size = JSON.stringify(data).length;
  const kb = size < 1024 ? `${String(size)} B` : `${(size / 1024).toFixed(size < 10240 ? 1 : 0)} KB`;
  const fields = data !== null && typeof data === "object" && !Array.isArray(data) ? `${String(Object.keys(data).length)} fields · ` : "";
  return fields + kb;
}

/** The commits the server runs, short, so you can tell whether an update is live; the details on hover. */
function Running() {
  const about = useLive<About | null>("/api/about").data;
  if (!about) return null;
  const builds = [about.rudimentary, ...(about.config ? [about.config] : [])];
  const short = (b: Build) => `${b.sha ? b.sha.slice(0, 7) : `v${b.version ?? "?"}`}${b.dirty ? "+" : ""}`;
  const shown = builds.filter((b) => b.sha || b.version);
  if (shown.length === 0) return null;
  const detail = (b: Build) =>
    [b.name, b.version && `v${b.version}`, b.sha && `@ ${b.sha}`, b.date && `(${new Date(b.date).toLocaleString()})`, b.dirty && "with uncommitted changes", !b.sha && !b.version && "not in git"]
      .filter(Boolean)
      .join(" ");
  return (
    <div className="running mono" title={[...builds.map(detail), `running since ${new Date(about.startedAt).toLocaleString()}`].join("\n")}>
      {shown.map((b) => (
        <span key={b.name}>
          {b.name} {short(b)}
        </span>
      ))}
    </div>
  );
}

/** The pages under System: the machinery you look at when something seems wrong. */
const SYSTEM: [string, string][] = [
  ["system", "Overview"],
  ["jobs", "Jobs & triggers"],
  ["capacity", "Capacity"],
  ["topics", "Topics"],
  ["events", "Events"],
];
const SYSTEM_PAGES = new Set(SYSTEM.map(([p]) => p));

/** What needs you where you are: in a space its own count, across spaces all of them. */
function needsCount(spaces: SpacesView | undefined): number {
  if (!spaces) return 0;
  const current = currentSpace();
  if (current === "global") return spaces.global.attention;
  if (current !== undefined) return spaces.spaces.find((x) => x.name === current)?.attention ?? 0;
  return spaces.spaces.reduce((n, x) => n + x.attention, spaces.global.attention);
}

/** The tabs under System, and (on a phone, where the top bar has no room) the commits the server runs. */
function SystemTabs({ page }: { page: string }) {
  const on = page;
  return (
    <div className="subtabs">
      <div className="subtabs-list" role="tablist" aria-label="system">
        {SYSTEM.map(([p, label]) => (
          <a key={p} role="tab" aria-selected={on === p} href={to(`/${p}`)} className={on === p ? "on" : ""}>
            {label}
          </a>
        ))}
      </div>
      <span className="subtabs-running">
        <Running />
      </span>
    </div>
  );
}

function App() {
  const route = useRoute();
  const [, page = "", arg] = route;
  const spaces = useLive<SpacesView>("/api/spaces").data;
  const current = currentSpace();
  const configured = spaces?.spaces.find((x) => x.name === current);
  const tint = current === undefined ? undefined : spaceColor(current, configured?.color);
  const askTarget = useAskTarget();
  const askEnabled = askTarget !== null;
  const chatEnabled = askTarget === "chat";
  const chatThread = page === "chat" && !!arg;
  const askLabel = chatEnabled ? "New chat" : "Ask";
  const asked = page === "ask" || page === "chat";
  const [asking, setAsking] = useState(false);
  const needs = needsCount(spaces);
  useEffect(() => {
    if (!askEnabled) return;
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setAsking((a) => !a);
      }
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [askEnabled]);
  // Mobile Safari resizes the visual viewport, not the layout viewport, for the keyboard.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!chatThread || !viewport) return;
    const style = document.documentElement.style;
    const size = () => {
      if (viewport.scale === 1) style.setProperty("--chat-height", `${String(viewport.height)}px`);
    };
    size();
    viewport.addEventListener("resize", size);
    return () => {
      viewport.removeEventListener("resize", size);
      style.removeProperty("--chat-height");
    };
  }, [chatThread]);
  const section = chatEnabled && page === "ask" ? "chat" : SYSTEM_PAGES.has(page) ? "system" : page === "review" || page === "answer" ? "" : page;
  const nav: [string, string, IconName][] = [
    ["", "Now", "inbox"],
    ["routines", "Routines", "play"],
    ["workflows", "Workflows", "layers"],
    ["system", "System", "gauge"],
  ];
  if (chatEnabled) nav.push(["chat", "Chats", "msg"]);
  const tab = (p: string, label: string, icon: IconName, cls: string) => (
    <a key={p} href={to(`/${p}`)} className={`${cls}${p === "chat" ? " chat-tab" : ""}${section === p ? " active" : ""}`} aria-current={section === p ? "page" : undefined}>
      <Icon name={icon} size={cls === "tabbar-item" ? 20 : 15} />
      <span>{label}</span>
      {p === "" && needs > 0 && <span className="count">{needs}</span>}
    </a>
  );
  const name = arg ? decodeURIComponent(arg) : undefined;
  return (
    <SpacesContext.Provider value={spaces}>
      <nav className={`topbar ${tint ? "in-space" : ""}`} style={tint ? spaceStyle(tint) : undefined}>
        <span className="brand">rudimentary</span>
        {spaces && spaces.spaces.length > 0 && <SpaceSwitcher view={spaces} />}
        <span className="topbar-tabs">{nav.map(([p, label, icon]) => tab(p, label, icon, "topbar-tab"))}</span>
        {askEnabled && (
          <button type="button" className={`ask-button ${asked ? "on" : ""}`} onClick={() => setAsking(true)} aria-label={askLabel} title={`${askTarget === "chat" ? "Chat with" : "Ask"} an agent about what you are looking at (⌘K / Ctrl+K)`}>
            <Icon name="sparkle" size={15} />
            <span className="ask-label">{askLabel}</span>
            <kbd>⌘K</kbd>
          </button>
        )}
        <span className="topbar-running">
          <Running />
        </span>
      </nav>
      <main className={chatThread ? "chat-main" : undefined}>
        {!chatThread && <SpaceHead />}
        {SYSTEM_PAGES.has(page) && !(page === "topics" && name) && <SystemTabs page={page} />}
        {page === "routines" && name ? (
          <RoutinePage key={name} id={name} />
        ) : page === "routines" ? (
          <RoutinesPage />
        ) : page === "review" && name ? (
          <ReviewRoute key={name} id={name} />
        ) : page === "answer" && name ? (
          <AnswerRoute id={name} />
        ) : page === "workflows" && name ? (
          <WorkflowPage name={name} />
        ) : page === "workflows" ? (
          <WorkflowsPage />
        ) : page === "topics" && name ? (
          <TopicPage name={name} />
        ) : page === "topics" ? (
          <TopicsPage />
        ) : page === "events" ? (
          <EventsPage />
        ) : page === "system" ? (
          <SystemOverview />
        ) : page === "jobs" ? (
          <JobsPage />
        ) : page === "capacity" ? (
          <CapacityPage />
        ) : page === "ask" && name ? (
          <AskThread key={name} id={name} />
        ) : page === "ask" ? (
          askTarget === "chat" ? <ChatPage /> : <AskPage />
        ) : page === "chat" && name ? (
          <ChatThread key={name} id={name} />
        ) : page === "chat" ? (
          <ChatPage />
        ) : (
          <NowPage spaces={spaces} />
        )}
      </main>
      <nav className="tabbar" aria-label="sections">
        {nav.map(([p, label, icon]) => tab(p, label, icon, "tabbar-item"))}
        {askEnabled && !chatEnabled && (
          <button type="button" className={`tabbar-item ${asked ? "active" : ""}`} onClick={() => setAsking(true)}>
            <Icon name="sparkle" size={20} />
            <span>{askLabel}</span>
          </button>
        )}
      </nav>
      {asking && (askTarget === "chat" ? <ChatPalette onClose={() => setAsking(false)} /> : <AskPalette onClose={() => setAsking(false)} />)}
    </SpacesContext.Provider>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

/** The harness and model a session runs, with the one asked for when a fallback was used. */
function ModelLabel({ s }: { s: Session }) {
  const fellBack = s.modelRequested !== null && s.model !== null && !sameModel(s.modelRequested, s.model);
  return (
    <span title={fellBack ? `asked for ${s.modelRequested ?? ""}, which was not available` : undefined}>
      {s.profile || <span className="muted">?</span>}
      {s.model !== null && <span className="muted"> · {s.model}</span>}
      {fellBack && <span className="warn"> (not {s.modelRequested})</span>}
    </span>
  );
}

/** 133437 → "133k". */
function tokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${String(Math.round(n / 1000))}k` : String(n);
}

/** What a session used: its last context, what it wrote, and a cost where the harness records one. */
function UsageLabel({ s }: { s: Session }) {
  const u = s.usage;
  if (!u) return null;
  const detail = [
    `${String(u.messages)} messages`,
    `context at the end: ${u.context.toLocaleString()} tokens`,
    `input ${u.input.toLocaleString()}, cache read ${u.cacheRead.toLocaleString()}, cache write ${u.cacheWrite.toLocaleString()}`,
    `output ${u.output.toLocaleString()}`,
    u.costUsd === null ? "no cost recorded by this harness" : `cost $${u.costUsd.toFixed(4)}`,
  ].join("\n");
  return (
    <span className="muted" title={detail}>
      ctx {tokens(u.context)} · out {tokens(u.output)}
      {u.costUsd !== null && <> · ${u.costUsd < 0.01 ? u.costUsd.toFixed(3) : u.costUsd.toFixed(2)}</>}
    </span>
  );
}

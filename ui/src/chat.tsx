// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useStickToBottom } from "use-stick-to-bottom";
import { api, type Json, type Routine, type RoutineDetail, type Session, type Workflow } from "./api.ts";
import { ASK, CHAT, type AskContext } from "./asklink.tsx";
import { ProposeChange, useChangeEnabled } from "./change.tsx";
import { Icon } from "./glyph.tsx";
import { Modal, TranscriptContent } from "./inspect.tsx";
import { duration } from "./names.ts";
import { Md } from "./rich.tsx";
import { currentSpace, routeParts, spaceParam, to } from "./route.ts";
import { SessionStep, toolStep, type Item, type Transcript, type Turn } from "./session-step.tsx";
import { ago, Badge, Card, useAction, useLive, usePolling } from "./ui.tsx";

/**
 * Chat: a conversation with an agent harness in a space's repos (the `chat`
 * workflow of `rudimentary/modules/chat`). Each message is one headless turn
 * that resumes the conversation; the page shows the conversation as the
 * harness recorded it (replies, and the steps it took folded away), the turn
 * at work, and the box for the next message. It supersedes Ask: ⌘K and the
 * "ask about this" links start a chat with the page as context.
 */

interface Harness {
  profile: string;
  label?: string;
  models: string[];
}
interface Choices {
  harnesses: Harness[];
  repos: Record<string, Record<string, string>>;
}

/** The marker the workflow puts between its instructions and the person's first message. */
const MARKER = "<!-- the person's message -->";

const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** The harnesses, models and repos the installation offers; null: the chat workflow is not loaded; undefined: loading. */
export function useChatChoices(): Choices | null | undefined {
  const wfs = useLive<Workflow[]>("/api/workflows").data;
  if (!wfs) return undefined;
  const w = wfs.find((x) => x.name === CHAT);
  if (!w) return null;
  const c = obj(obj(w.input)["x-chat"]);
  const harnesses = (Array.isArray(c["harnesses"]) ? c["harnesses"] : []).map((h): Harness => {
    const o = obj(h);
    return { profile: str(o["profile"]) ?? "claude", ...(str(o["label"]) ? { label: str(o["label"]) ?? "" } : {}), models: (Array.isArray(o["models"]) ? o["models"] : []).filter((m): m is string => typeof m === "string") };
  });
  const repos: Choices["repos"] = {};
  for (const [space, list] of Object.entries(obj(c["repos"]))) {
    repos[space] = Object.fromEntries(Object.entries(obj(list)).filter((e): e is [string, string] => typeof e[1] === "string"));
  }
  return { harnesses: harnesses.length ? harnesses : [{ profile: "claude", models: ["default"] }], repos };
}

/* ------------------------------------------------------------ the routine's data */

interface Message {
  text: string;
  at: number | null;
  model: string | null;
  session: string | null;
  status: "replied" | "stopped" | "failed";
  note: string | null;
  endedAt: number;
}

function messagesOf(data: Json): Message[] {
  const list = obj(data)["messages"];
  return (Array.isArray(list) ? list : []).map((m) => {
    const o = obj(m);
    const status = o["status"] === "stopped" || o["status"] === "failed" ? o["status"] : "replied";
    return {
      text: str(o["text"]) ?? "",
      at: typeof o["at"] === "number" ? o["at"] : null,
      model: str(o["model"]) ?? null,
      session: str(o["session"]) ?? null,
      status,
      note: str(o["note"]) ?? null,
      endedAt: typeof o["endedAt"] === "number" ? o["endedAt"] : 0,
    };
  });
}

/** The message the agent is working on now, if a turn is running or about to. */
function pendingOf(r: Routine): string | null {
  if (r.state !== "turn" || r.status === "done" || r.status === "cancelled") return null;
  return str(obj(obj(r.data)["pending"])["text"]) ?? str(obj(r.input)["message"]) ?? null;
}

function contextOf(v: unknown): AskContext {
  const o = obj(v);
  const c: AskContext = {};
  for (const k of ["routineId", "workflow", "state", "field", "space"] as const) {
    const s = str(o[k]);
    if (s) c[k] = s;
  }
  if (typeof o["visit"] === "number") c.visit = o["visit"];
  return c;
}

function contextFromUrl(): AskContext {
  const q = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const c: AskContext = {};
  const routine = q.get("routine");
  if (routine) c.routineId = routine;
  const visit = Number(q.get("visit"));
  if (Number.isInteger(visit) && visit > 0) c.visit = visit;
  for (const k of ["workflow", "state", "field"] as const) {
    const v = q.get(k);
    if (v) c[k] = v;
  }
  return c;
}

/** What the page you are on is about: the routine or workflow in the URL. */
function contextFromRoute(): AskContext {
  const [page, arg] = routeParts();
  const c: AskContext = {};
  const name = arg ? decodeURIComponent(arg) : undefined;
  if (page === "routines" && name) c.routineId = name;
  if (page === "workflows" && name) c.workflow = name;
  return c;
}

function chatStatus(r: Routine): string {
  if (r.status === "failed") return "failed";
  if (r.status === "done" || r.status === "cancelled") return "closed";
  return r.state === "turn" ? "working" : "your turn";
}

/* ------------------------------------------------------------ remembered choices */

const KEY = "rudimentary.chat.last";
function remembered(): { profile?: string; model?: string } {
  try {
    const o = obj(JSON.parse(localStorage.getItem(KEY) ?? "{}"));
    const profile = str(o["profile"]);
    const model = str(o["model"]);
    return { ...(profile ? { profile } : {}), ...(model ? { model } : {}) };
  } catch {
    return {};
  }
}
function remember(v: { profile: string; model: string }) {
  try {
    localStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    /* private window: nothing to remember */
  }
}

/* ------------------------------------------------------------ starting a chat */

function ContextChips({ c, onDrop }: { c: AskContext; onDrop?: (k: keyof AskContext) => void }) {
  const parts: [keyof AskContext, string][] = [];
  if (c.routineId) parts.push(["routineId", `routine ${c.routineId}`]);
  if (c.visit !== undefined) parts.push(["visit", `visit #${String(c.visit)}`]);
  if (c.workflow) parts.push(["workflow", `workflow ${c.workflow}`]);
  if (c.state) parts.push(["state", `state ${c.state}`]);
  if (c.field) parts.push(["field", `field ${c.field}`]);
  if (!parts.length) return null;
  return (
    <span className="chips">
      {parts.map(([k, label]) => (
        <span key={k} className="chip mono">
          {label}
          {onDrop && (
            <button type="button" className="linkish ml-1" aria-label={`leave out ${label}`} onClick={() => onDrop(k)}>
              ×
            </button>
          )}
        </span>
      ))}
    </span>
  );
}

function suggestions(c: AskContext): string[] {
  if (c.routineId) return ["Why is this routine where it is, and what is it waiting for?", "What went wrong in this run, and what would fix it?"];
  if (c.field) return [`Where does ${c.field} come from, and which states read it?`];
  if (c.state) return ["What does this state do, and when does it leave each way?"];
  if (c.workflow) return ["How does this workflow work, step by step?"];
  return ["What needs me right now, and what should I do next?", "Let's plan a new feature and break it into tickets"];
}

function ModelSelect({ models, value, onChange }: { models: string[]; value: string; onChange: (m: string) => void }) {
  const list = models.includes(value) ? models : [value, ...models];
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="model">
      {list.map((m) => (
        <option key={m} value={m}>
          {m === "default" ? "default model" : m}
        </option>
      ))}
    </select>
  );
}

/** The box that starts a chat: the message, the harness and model, and where it works. */
function NewChat({ choices, initial, compact = false, onStarted }: { choices: Choices; initial: AskContext; compact?: boolean; onStarted?: () => void }) {
  const here = currentSpace();
  const [context, setContext] = useState<AskContext>(initial);
  const [text, setText] = useState("");
  const last = remembered();
  const [profile, setProfile] = useState(() => choices.harnesses.find((h) => h.profile === last.profile)?.profile ?? choices.harnesses[0]?.profile ?? "claude");
  const harness = choices.harnesses.find((h) => h.profile === profile) ?? choices.harnesses[0];
  const [model, setModel] = useState(() => (last.profile === profile && last.model ? last.model : (harness?.models[0] ?? "default")));
  const spaces = Object.keys(choices.repos);
  const [space, setSpace] = useState<string>(here && here !== "global" ? here : "");
  const repos = Object.keys(choices.repos[space] ?? {});
  const [picked, setPicked] = useState<string[]>([]);
  const [worktree, setWorktree] = useState(true);
  const [run, error, busy] = useAction();
  useEffect(() => setPicked([]), [space]);
  const pickHarness = (p: string) => {
    setProfile(p);
    setModel(choices.harnesses.find((h) => h.profile === p)?.models[0] ?? "default");
  };
  const send = () => {
    const message = text.trim();
    if (!message) return;
    run(async () => {
      remember({ profile, model });
      const input = { message, context, profile, ...(model === "default" ? {} : { model }), repos: picked, worktree };
      const res = await api<{ routine: { id: string } }>("/api/routines", { workflow: CHAT, input, ...(space ? { space } : {}) });
      onStarted?.();
      location.hash = to(`/chat/${res.routine.id}`);
    });
  };
  return (
    <div className="chat-new-form flex flex-col gap-2 px-3.5 py-3">
      <ContextChips c={context} onDrop={(k) => setContext(({ [k]: _gone, ...rest }) => rest)} />
      <textarea
        value={text}
        rows={compact ? 3 : 5}
        autoFocus={compact}
        placeholder={Object.keys(context).length ? "Ask about what you are looking at, or anything else…" : "Plan a feature, break down tickets, ask what to do next, change a workflow…"}
        aria-label="your message"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send();
        }}
      />
      <div className="chat-options">
        {choices.harnesses.length > 1 && (
          <select value={profile} onChange={(e) => pickHarness(e.target.value)} aria-label="harness">
            {choices.harnesses.map((h) => (
              <option key={h.profile} value={h.profile}>
                {h.label ?? h.profile}
              </option>
            ))}
          </select>
        )}
        <ModelSelect models={harness?.models ?? ["default"]} value={model} onChange={setModel} />
        {here === undefined && spaces.length > 0 && (
          <select value={space} onChange={(e) => setSpace(e.target.value)} aria-label="space">
            <option value="">no space</option>
            {spaces.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        )}
        {repos.map((name) => (
          <label key={name} className="chat-repo">
            <input type="checkbox" checked={picked.includes(name)} onChange={(e) => setPicked(e.target.checked ? [...picked, name] : picked.filter((p) => p !== name))} /> {name}
          </label>
        ))}
        {picked.length > 0 && (
          <label className="chat-repo" title="Off: in your own checkout, where you may have work in progress">
            <input type="checkbox" checked={worktree} onChange={(e) => setWorktree(e.target.checked)} /> worktree
          </label>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button className="primary" disabled={busy || !text.trim()} onClick={send}>
          start chat
        </button>
        <span className="text-xs text-muted">
          {picked.length === 0 ? "No repo: it works in a scratch directory." : worktree ? `In a worktree of ${picked.join(", ")}.` : `In your checkout of ${picked.join(", ")}.`} It can read and act on rudimentary when you ask.
        </span>
        {error && <span className="error">{error}</span>}
      </div>
      {!compact && (
        <div className="flex flex-wrap gap-1.5">
          {suggestions(context).map((s) => (
            <button key={s} type="button" className="ghost" onClick={() => setText(s)}>
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const CHAT_TABS = { active: "Active", closed: "Closed" } as const;
type ChatTab = keyof typeof CHAT_TABS;
const ACTIVE_CHAT_LIMIT = 500;

/** The Chat page: a new chat (with the context it was opened with), the chats, and the asks from before chat. */
export function ChatPage() {
  const choices = useChatChoices();
  const newChat = useRef<HTMLDivElement>(null);
  const [creating, setCreating] = useState(false);
  const [tab, setTab] = useState<ChatTab>("active");
  const [filter, setFilter] = useState("");
  const [initial, setInitial] = useState<AskContext>(contextFromUrl);
  const scope = spaceParam("&");
  // Filter on the server before applying a limit, so closed chats never crowd out active ones.
  const active = useLive<Routine[]>(`/api/routines?workflow=${CHAT}&status=active,failed&limit=${String(ACTIVE_CHAT_LIMIT)}${scope}`);
  const closed = useLive<Routine[]>(`/api/routines?workflow=${CHAT}&status=done,cancelled&limit=50${scope}`);
  const asks = useLive<Routine[]>(`/api/routines?workflow=${ASK}&limit=50${scope}`);
  const list = tab === "active" ? active : closed;
  const activeCount = active.data?.length;
  useEffect(() => {
    const follow = () => setInitial(contextFromUrl());
    addEventListener("hashchange", follow);
    return () => removeEventListener("hashchange", follow);
  }, []);
  const query = filter.trim().toLowerCase();
  const recent = [...(list.data ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);
  const shown = recent.filter((r) => `${r.title} ${r.space ?? ""}`.toLowerCase().includes(query));
  const contextual = Object.keys(initial).length > 0;
  const form = choices && contextual && (
    <div ref={newChat}>
      <Card title="New chat">
        <NewChat key={JSON.stringify(initial)} choices={choices} initial={initial} />
      </Card>
    </div>
  );
  return (
    <>
      <div className="page-head">
        <div className="row justify-between">
          <h1>Chats</h1>
          {choices && <button className="primary" onClick={() => contextual ? newChat.current?.querySelector("textarea")?.focus() : setCreating(true)}>New chat</button>}
        </div>
        <p className="m-0 text-sm text-muted">Pick up a conversation or start a new one with an agent.</p>
      </div>
      {choices === null && (
        <Card title="Not enabled">
          <p className="pad text-sm">
            This installation does not load the chat workflow. Add <span className="mono">chat()</span> from <span className="mono">rudimentary/modules/chat</span> to the config&apos;s modules.
          </p>
        </Card>
      )}
      {form}
      <section className="card" aria-label="Chat list">
        <header>
          <div className="seg" role="tablist" aria-label="Chat status" onKeyDown={(e) => {
            const next = e.key === "Home" ? "active" : e.key === "End" ? "closed"
              : e.key === "ArrowLeft" || e.key === "ArrowRight" ? (tab === "active" ? "closed" : "active") : null;
            if (!next) return;
            e.preventDefault();
            setTab(next);
            e.currentTarget.querySelector<HTMLButtonElement>(`#chat-tab-${next}`)?.focus();
          }}>
            {(["active", "closed"] as const).map((id) => (
              <button key={id} id={`chat-tab-${id}`} type="button" role="tab" aria-selected={tab === id}
                aria-controls="chat-list-panel" tabIndex={tab === id ? 0 : -1} className={tab === id ? "on" : ""} onClick={() => setTab(id)}>
                {CHAT_TABS[id]} {id === "active" && activeCount !== undefined && (
                  <span className="seg-n">{activeCount >= ACTIVE_CHAT_LIMIT ? `${String(activeCount)}+` : activeCount}</span>
                )}
              </button>
            ))}
          </div>
          <input className="chat-filter" type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter by title or space" aria-label="Filter chats" />
        </header>
        <div id="chat-list-panel" role="tabpanel" aria-labelledby={`chat-tab-${tab}`} tabIndex={0}>
          {list.error && <p className="error pad">{list.error}</p>}
          {!list.data && !list.error && <p className="muted pad">Loading chats…</p>}
          {list.data && shown.length === 0 && <p className="muted pad">No {tab} chats{recent.length ? " match your filter" : ""}.</p>}
          <ul className="plain">
            {shown.map((r) => {
              const n = messagesOf(r.data).length;
              return (
                <li key={r.id}>
                  <a href={to(`/chat/${r.id}`)} className="chat-list-row">
                    <Icon name="msg" />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium [overflow-wrap:anywhere]">{r.title}</span>
                      <span className="block text-xs text-muted">{r.space ? `${r.space} · ` : ""}{n > 1 ? `${String(n)} messages · ` : ""}{ago(r.updatedAt)}</span>
                    </span>
                    {tab === "active" && <Badge status={chatStatus(r)} />}
                  </a>
                </li>
              );
            })}
          </ul>
        </div>
      </section>
      {creating && choices && (
        <Modal title="New chat" wide={false} onClose={() => setCreating(false)}>
          <NewChat choices={choices} initial={initial} compact onStarted={() => setCreating(false)} />
        </Modal>
      )}
      {asks.data && asks.data.length > 0 && (
        <Card title="Asks, from before chat">
          <ul className="plain py-1">
            {asks.data.map((r) => (
              <li key={r.id} className="flex flex-wrap items-baseline gap-x-3 px-3.5 py-1.5">
                <a href={to(`/ask/${r.id}`)} className="min-w-0 flex-1 basis-64 [overflow-wrap:anywhere]">
                  {r.title}
                </a>
                <span className="text-xs text-muted">{ago(r.updatedAt)}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}

/** ⌘K: start a chat about the page you are on, without leaving it. */
export function ChatPalette({ onClose }: { onClose: () => void }) {
  const choices = useChatChoices();
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    addEventListener("keydown", esc);
    return () => removeEventListener("keydown", esc);
  }, [onClose]);
  return (
    <div className="palette-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette card" role="dialog" aria-modal="true" aria-label="Chat">
        <header>
          <h2>Chat</h2>
          <a href={to("/chat")} className="small" onClick={onClose}>
            all chats
          </a>
        </header>
        {choices ? <NewChat choices={choices} initial={contextFromRoute()} compact onStarted={onClose} /> : <p className="muted pad">Loading…</p>}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ the conversation */

/** The newest session with a conversation; a just-started session may not have one yet. */
function useConversation(chatId: string, sessions: Session[], live: boolean) {
  const ids = sessions.map((s) => s.id).reverse().join(",");
  const read = useCallback(async (signal: AbortSignal) => {
    for (const id of ids.split(",").filter(Boolean)) {
      const transcript = await api<Transcript>(`/api/sessions/${id}/transcript`, undefined, signal);
      if (transcript.turns?.length || transcript.text) return transcript;
    }
    return null;
  }, [ids]);
  return usePolling(chatId, read, live, 3000);
}

/** What the person wrote: the first message without the instructions in front of it. */
function yourText(t: Turn): string {
  const text = t.items
    .filter((i): i is Extract<Item, { kind: "text" }> => i.kind === "text")
    .map((i) => i.text)
    .join("\n\n");
  const at = text.indexOf(MARKER);
  return at >= 0 ? text.slice(at + MARKER.length).trim() : text;
}

/** An agent's tool calls and their results, folded to one line each. */
function Steps({ items }: { items: Item[] }) {
  const calls = items.filter((i) => i.kind === "call");
  const failed = items.some((i) => i.kind === "result" && i.error);
  const last = calls.at(-1);
  return (
    <details className="chat-steps">
      <summary>
        {calls.length} {calls.length === 1 ? "step" : "steps"}
        {failed && <span className="text-bad"> · error</span>}
        {last && <span className="mono"> · {toolStep(last).head}</span>}
      </summary>
      <div className="flex min-w-0 flex-col gap-1 pt-1">
        {items.map((it, i) => it.kind === "text" ? null : <SessionStep key={i} step={toolStep(it)} />)}
      </div>
    </details>
  );
}

/**
 * One agent turn: its text as Markdown, the steps between folded away.
 * Each poll brings a fresh transcript, so it is memoized on what the turn holds,
 * not on the object: only the turn at work renders again.
 */
const AgentTurn = memo(function AgentTurn({ t }: { t: Turn }) {
  const groups: ({ kind: "text"; text: string } | { kind: "steps"; items: Item[] })[] = [];
  for (const it of t.items) {
    const last = groups.at(-1);
    if (it.kind === "text") groups.push({ kind: "text", text: it.text });
    else if (last?.kind === "steps") last.items.push(it);
    else groups.push({ kind: "steps", items: [it] });
  }
  return (
    <div className="chat-agent">
      {groups.map((g, i) =>
        g.kind === "text" ? (
          <div key={i} className="ask-answer markdown">
            <Md>{g.text}</Md>
          </div>
        ) : (
          <Steps key={i} items={g.items} />
        ),
      )}
    </div>
  );
}, (a, b) => a.t === b.t || JSON.stringify(a.t.items) === JSON.stringify(b.t.items));

/**
 * The box for the next message. It keeps the draft to itself, so a keystroke
 * renders the box and not the conversation above it.
 */
function Composer({ open, busy, models, model, onModel, onSend, children }: {
  open: boolean;
  busy: boolean;
  models: string[];
  model: string;
  onModel: (m: string) => void;
  /** Send the text; `sent` runs once it is accepted. */
  onSend: (text: string, sent: () => void) => void;
  children?: ReactNode;
}) {
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || CSS.supports("field-sizing", "content")) return;
    el.style.height = "auto";
    el.style.height = `${String(el.scrollHeight + 2)}px`;
  }, [text, open]);
  const send = () => {
    const t = text.trim();
    if (!t || !open || busy) return;
    onSend(t, () => setText((draft) => draft === text ? "" : draft));
  };
  return (
    <div className="flex flex-col gap-2 px-3.5 py-2">
      <textarea
        ref={box}
        value={text}
        rows={1}
        placeholder={open ? "Reply… (⌘Enter to send)" : "The agent is working; you can write your next message meanwhile"}
        aria-label="your message"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing && open) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="chat-options">
        <ModelSelect models={models} value={model} onChange={onModel} />
        <button className="primary" disabled={busy || !open || !text.trim()} onClick={send}>
          send
        </button>
        {children}
      </div>
    </div>
  );
}

function useElapsed(from: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (from === null) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [from]);
  return from === null ? 0 : now - from;
}

/** One chat: the conversation, the turn at work, and the box for the next message. */
export function ChatThread({ id }: { id: string }) {
  const { data, error, reload } = useLive<RoutineDetail>(`/api/routines/${id}`);
  const choices = useChatChoices();
  const changeEnabled = useChangeEnabled();
  const [proposing, setProposing] = useState(false);
  const [run, sendError, busy] = useAction();
  const [model, setModel] = useState<string | null>(null);
  const { scrollRef, contentRef, isAtBottom, scrollToBottom, state: scrollState } = useStickToBottom({ initial: "instant", resize: "instant" });
  const ready = data?.routine.workflow === CHAT;
  useEffect(() => {
    const pane = scrollRef.current;
    if (!ready || !pane) return;
    // The hook observes the content. The composer and keyboard resize the viewport instead.
    const observer = new ResizeObserver(() => {
      if (scrollState.isAtBottom) void scrollToBottom({ animation: "instant", preserveScrollPosition: true });
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, [ready, scrollRef, scrollState, scrollToBottom]);
  const r = data?.routine;
  const sessions = [...(data?.sessions ?? [])].sort((a, b) => a.startedAt - b.startedAt);
  const working = sessions.filter((s) => s.status !== "ended").at(-1);
  const pending = r ? pendingOf(r) : null;
  const running = pending !== null && r?.status === "active";
  const { data: convo, error: convoError } = useConversation(id, sessions, running);
  const elapsed = useElapsed(running ? (working?.startedAt ?? r.updatedAt) : null);
  if (!data || !r) return error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>;
  if (r.workflow !== CHAT) return <p className="pad">This is not a chat. <a href={to(`/routines/${id}`)}>Open the routine</a></p>;
  const messages = messagesOf(r.data);
  const input = obj(r.input);
  const profile = str(input["profile"]) ?? sessions[0]?.profile ?? choices?.harnesses[0]?.profile ?? "claude";
  const models = choices?.harnesses.find((h) => h.profile === profile)?.models ?? ["default"];
  const latest = sessions.at(-1);
  // What the conversation runs on now: a resume keeps its model unless a message asks for another.
  const current = model ?? messages.at(-1)?.model ?? (latest?.model && models.includes(latest.model) ? latest.model : null) ?? str(input["model"]) ?? "default";
  const turns = convo?.turns ?? [];
  const shownYou = turns.filter((t) => t.who === "you").map(yourText);
  const pendingShown = pending !== null && shownYou.at(-1) !== pending.trim();
  const last = messages.at(-1);
  const open = r.state === "idle" && r.status === "active";
  const send = (t: string, sent: () => void) => {
    run(async () => {
      await api(`/api/routines/${id}/signal`, { name: "message", data: { text: t, ...(current === "default" ? {} : { model: current }) } });
      sent();
      reload();
      void scrollToBottom("instant");
    });
  };
  const signal = (name: string) => run(async () => {
    await api(`/api/routines/${id}/signal`, { name, data: {} });
    reload();
  });
  return (
    <>
      <div className="page-head">
        <div className="row text-sm">
          <a href={to("/chat")} className="muted">← All chats</a>
          <Badge status={chatStatus(r)} />
          <a className="small" href={to(`/routines/${id}`)}>View run</a>
          {changeEnabled && messages.some((m) => m.status === "replied") && <button className="ghost" onClick={() => setProposing(true)}>Change the flows</button>}
        </div>
        <h1 className="chat-title" title={r.title}>{r.title}</h1>
      </div>
      <section className="card chat-pane" aria-label="Conversation">
        <div ref={scrollRef} className="chat-scroll" role="region" aria-label="Conversation history" tabIndex={0}>
          <div ref={contentRef} className="chat-thread">
            <div className="row text-xs text-muted">
              <span className="chip mono">{profile}{latest?.model ? ` · ${latest.model}` : ""}</span>
              {r.space && <span className="chip mono">space {r.space}</span>}
              <ContextChips c={contextOf(input["context"])} />
              {latest?.cwd && <span className="mono [overflow-wrap:anywhere]" title="where it works">{latest.cwd}</span>}
              <span>started {ago(r.createdAt)}</span>
            </div>
            {!turns.length && convo?.text ? (
              <TranscriptContent transcript={convo} />
            ) : (
              turns.map((t, i) =>
                t.who === "you" ? (
                  <div key={i} className="ask-question">
                    {yourText(t)}
                  </div>
                ) : (
                  <AgentTurn key={i} t={t} />
                ),
              )
            )}
            {convo === undefined && !convoError && <p className="muted">Loading the conversation…</p>}
            {convoError && <p className="error">Couldn’t refresh the conversation: {convoError}</p>}
            {pendingShown && <div className="ask-question">{pending}</div>}
            {running && (
              <div className="ask-working" role="status">
                <span className="ask-dot" aria-hidden />
                <span>
                  {working ? "Working" : r.waiting.some((w) => w.kind === "slot") ? "Waiting for a free agent slot" : "Starting the agent"}
                  {elapsed > 1000 ? ` · ${duration(elapsed)}` : ""}
                </span>
                {working && (
                  <button type="button" className="ghost" disabled={busy} onClick={() => signal("stop")}>
                    stop
                  </button>
                )}
              </div>
            )}
            {!running && last && last.status !== "replied" && (
              <p className={last.status === "failed" ? "error" : "muted"}>
                {last.status === "stopped" ? "You stopped this turn." : `The turn failed: ${last.note ?? "no reason given"}.`} Send a message to carry on.
              </p>
            )}
            {r.status === "failed" && (
              <p className="error">
                {r.error} <a href={to(`/routines/${id}`)}>open the run to retry</a>
              </p>
            )}
          </div>
        </div>
        {!isAtBottom && <button className="chat-latest" onClick={() => void scrollToBottom("instant")}><Icon name="down" /> Jump to latest</button>}
      </section>
      {error && <p className="error m-0">Couldn’t refresh the chat: {error}</p>}
      {r.status === "active" ? (
        <section className="card chat-composer" aria-label="Reply">
          <Composer open={open} busy={busy} models={models} model={current} onModel={setModel} onSend={send}>
          <span className="flex-1" />
          <button type="button" className="ghost" disabled={busy || !open} onClick={() => signal("close")} title="End the conversation; its worktree stays">
            close chat
          </button>
          {sendError && <span className="error">{sendError}</span>}
          </Composer>
        </section>
      ) : r.status === "done" || r.status === "cancelled" ? (
        <p className="pad text-sm text-muted">
          This chat is closed. <a href={to("/chat")}>Start a new one</a>
        </p>
      ) : null}
      {proposing && (
        <Modal title="Propose a change from this chat" wide={false} onClose={() => setProposing(false)}>
          <ProposeChange askId={id} context={{ ...contextOf(input["context"]) }} />
        </Modal>
      )}
    </>
  );
}

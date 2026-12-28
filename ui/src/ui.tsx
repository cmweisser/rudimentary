// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, subscribe, type Json, type Party } from "./api.ts";
import { stateColor } from "./names.ts";
import { refreshLoop } from "./refresh.ts";
import { to } from "./route.ts";

/* ------------------------------------------------------------ plumbing */

type Snapshot<T> = { key: string; data: T | undefined; error: string | null };

function useRefresh<T>(key: string, read: (signal: AbortSignal) => Promise<T>, connect: (reload: () => void) => () => void) {
  const [snapshot, setSnapshot] = useState<Snapshot<T>>();
  const trigger = useRef<() => void>(undefined);
  const reload = useCallback(() => trigger.current?.(), []);
  useEffect(() => {
    const loop = refreshLoop(read, (result) => {
      setSnapshot((prev) => "error" in result ? { key, data: prev?.key === key ? prev.data : undefined, error: result.error } : { key, data: result.data, error: null });
    });
    trigger.current = loop.reload;
    loop.reload();
    const disconnect = connect(loop.reload);
    return () => {
      disconnect();
      loop.stop();
      trigger.current = undefined;
    };
  }, [key, read, connect]);
  return { data: snapshot?.key === key ? snapshot.data : undefined, error: snapshot?.key === key ? snapshot.error : null, reload };
}

/** Fetch `path`, and fetch it again whenever the server reports a change. */
export function useLive<T>(path: string) {
  const read = useCallback((signal: AbortSignal) => api<T>(path, undefined, signal), [path]);
  return useRefresh(path, read, subscribe);
}

/** Poll while live and visible, and take a fresh snapshot on return even if the run has ended. */
export function usePolling<T>(key: string, read: (signal: AbortSignal) => Promise<T>, live: boolean, period: number) {
  const connect = useCallback((reload: () => void) => {
    const onVisible = () => {
      if (!document.hidden) reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    const timer = live ? setInterval(onVisible, period) : undefined;
    return () => {
      if (timer !== undefined) clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [live, period]);
  return useRefresh(key, read, connect);
}

export function useAction(): [(fn: () => Promise<unknown>) => void, string | null, boolean] {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    fn()
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  return [run, error, busy];
}

export function ago(t: number | null): string {
  if (t === null) return "—";
  const s = Math.round((Date.now() - t) / 1000);
  const abs = Math.abs(s);
  const txt = abs < 60 ? `${abs}s` : abs < 3600 ? `${Math.round(abs / 60)}m` : abs < 86400 ? `${Math.round(abs / 3600)}h` : `${Math.round(abs / 86400)}d`;
  return s >= 0 ? `${txt} ago` : `in ${txt}`;
}

/** `{ every: "10m" }` → "every 10m"; `{ cron: "0 7 * * *" }` → "cron 0 7 * * *". */
export function scheduleLabel(s: Json): string {
  if (s && typeof s === "object" && !Array.isArray(s)) {
    if (typeof s["every"] === "string") return `every ${s["every"]}`;
    if (typeof s["cron"] === "string") return `cron ${s["cron"]}`;
    if (s["schedule"] !== undefined) return scheduleLabel(s["schedule"]);
  }
  return JSON.stringify(s);
}

/* ---------------------------------------------------------- components */

export function Badge({ status }: { status: string }) {
  return <span className={`badge badge-${status}`}>{status}</span>;
}

/** A state as a badge in its colour. */
export function StateBadge({ name, title }: { name: string; title?: string }) {
  return (
    <span className="state-badge" style={{ ["--state" as string]: stateColor(name) }} title={name}>
      {title ?? name}
    </span>
  );
}

export function Card({ title, children, right, id }: { title: ReactNode; children: ReactNode; right?: ReactNode; id?: string }) {
  return (
    <section className="card" {...(id ? { id } : {})}>
      <header>
        <h2>{title}</h2>
        {right}
      </header>
      {children}
    </section>
  );
}

/** A card that opens and closes by its header; closed, `summary` says what is inside. */
export function FoldCard({ title, summary, children, open: initially = false }: { title: ReactNode; summary?: ReactNode; children: ReactNode; open?: boolean }) {
  const [open, setOpen] = useState(initially);
  return (
    <section className="card">
      <header className={open ? "" : "folded"}>
        <button type="button" className="fold" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="fold-chev">{open ? "▾" : "▸"}</span>
          <h2>{title}</h2>
          {!open && summary && <span className="muted small">{summary}</span>}
        </button>
      </header>
      {open && children}
    </section>
  );
}

/**
 * Put `text` on the clipboard. `navigator.clipboard` exists only in a secure
 * context (https or localhost), and the dashboard is often opened over plain
 * http on another address (e.g. WireGuard), so fall back to a selected
 * textarea and execCommand there.
 */
export async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && "clipboard" in navigator) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // denied; try the old way
    }
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  try {
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only way to copy outside a secure context
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

export function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="ghost mono"
      title="Copy to clipboard"
      onClick={() => {
        void copyText(text).then((ok) => {
          if (!ok) {
            // Last resort: show it selected, ready for Ctrl+C.
            window.prompt("Copy this command:", text);
            return;
          }
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        });
      }}
    >
      {done ? "copied" : text}
    </button>
  );
}

/** A colour slot (0–7) for a topic's family, the part before the first dot: `github.ticket` → `github`. */
export function hue(topic: string): number {
  const family = topic.split(".")[0] ?? topic;
  let h = 0;
  for (const c of family) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 8;
}

/** A topic name that links to its page (schema, publishers, recent events). */
export function TopicLink({ name }: { name: string }) {
  return (
    <a className={`chip mono hue hue-${String(hue(name))}`} href={to(`/topics/${encodeURIComponent(name)}`)} onClick={(e) => e.stopPropagation()}>
      {name}
    </a>
  );
}

/** Who publishes or consumes a topic, linked where there is a page for it. */
export function PartyLink({ p }: { p: Party }) {
  const href = p.kind === "workflow" ? to(`/workflows/${encodeURIComponent(p.name)}`) : p.kind === "job" || p.kind === "trigger" ? to("/jobs") : null;
  const label = (
    <>
      <span className="muted small">{p.kind}</span> {p.name}
    </>
  );
  return href ? (
    <a className="chip" href={href}>
      {label}
    </a>
  ) : (
    <span className="chip">{label}</span>
  );
}

/** A row that opens to show more below it. */
export function Disclosure({ summary, children, open: initial = false }: { summary: ReactNode; children: ReactNode; open?: boolean }) {
  const [open, setOpen] = useState(initial);
  return (
    <div className={`disclosure ${open ? "open" : ""}`}>
      <button className="disclosure-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="caret">{open ? "▾" : "▸"}</span>
        <span className="disclosure-summary">{summary}</span>
      </button>
      {open && <div className="disclosure-body">{children}</div>}
    </div>
  );
}

export interface MenuItem {
  label: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
}

/** A small "⋯" button that opens a list of actions; a click outside or Escape closes it. */
export function Menu({ items, label = "⋯", title = "actions" }: { items: (MenuItem | null | false)[]; label?: ReactNode; title?: string }) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<{ top: number; right: number }>({ top: 0, right: 0 });
  const shown = items.filter((x): x is MenuItem => Boolean(x));
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      setOpen(false);
    };
    const gone = () => setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", close);
    // Placed against the window (so no scrolling table clips it): a scroll would leave it behind.
    window.addEventListener("scroll", gone, true);
    window.addEventListener("resize", gone);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", close);
      window.removeEventListener("scroll", gone, true);
      window.removeEventListener("resize", gone);
    };
  }, [open]);
  if (shown.length === 0) return null;
  return (
    <span className="menu" onMouseDown={(e) => e.stopPropagation()}>
      <button className={`ghost menu-button ${open ? "on" : ""}`} aria-haspopup="menu" aria-expanded={open} title={title}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setAt({ top: r.bottom + 4, right: window.innerWidth - r.right });
          setOpen(!open);
        }}
      >
        {label}
      </button>
      {open && (
        <span className="menu-list" role="menu" style={at}>
          {shown.map((it, i) => (
            <button
              key={i}
              role="menuitem"
              disabled={it.disabled}
              title={it.title}
              onClick={() => {
                setOpen(false);
                it.onSelect();
              }}
            >
              {it.label}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

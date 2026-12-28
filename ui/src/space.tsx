// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { createContext, useContext, useEffect, useRef, useState, type CSSProperties } from "react";
import type { SpaceCounts, SpacesView, SpaceSummary } from "./api.ts";
import { currentSpace, routeParts, toSpace } from "./route.ts";

/** What /api/spaces said last; undefined while loading. */
export const SpacesContext = createContext<SpacesView | undefined>(undefined);

/** The configured spaces; empty when the config has none (the dashboard then looks as it always did). */
export function useSpaces(): SpaceSummary[] {
  return useContext(SpacesContext)?.spaces ?? [];
}

const PALETTE = new Set([
  "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal", "cyan", "sky",
  "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose", "slate", "gray", "zinc", "stone",
]);
const AUTO = ["sky", "violet", "emerald", "amber", "cyan", "teal", "fuchsia", "orange"];

/** A space's colour: the configured one (a palette name like "teal", or any CSS colour), else one picked from its name. */
export function spaceColor(name: string | null | undefined, color?: string | null): string {
  if (name === null || name === undefined || name === "global") return "var(--muted)";
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const c = color ?? AUTO[h % AUTO.length] ?? "slate";
  return PALETTE.has(c) ? `var(--color-${c}-500)` : c;
}

export function spaceStyle(color: string): CSSProperties {
  return { "--space": color } as CSSProperties;
}

function useSpace(name: string | null | undefined): { title: string; color: string } {
  const s = useSpaces().find((x) => x.name === name);
  return { title: s?.title ?? name ?? "global", color: spaceColor(name, s?.color) };
}

/**
 * A space's name in its colour, linking into it. Shown where items from
 * several spaces meet (the all-spaces view), or always with `always`.
 */
export function SpaceTag({ space, always = false }: { space: string | null | undefined; always?: boolean }) {
  const spaces = useSpaces();
  const { title, color } = useSpace(space);
  if (spaces.length === 0 || (!always && currentSpace() !== undefined)) return null;
  return (
    <a className="space-tag" style={spaceStyle(color)} href={toSpace(space ?? "global")} onClick={(e) => e.stopPropagation()} title={`space ${title}`}>
      {title}
    </a>
  );
}

/** The title of the space the dashboard is in, with its description: the first thing on each page in a space. */
export function SpaceHead() {
  const current = currentSpace();
  const s = useSpaces().find((x) => x.name === current);
  const { title, color } = useSpace(current === "global" ? null : current);
  if (current === undefined) return null;
  return (
    <div className="space-head" style={spaceStyle(color)}>
      <span className="space-dot" />
      <strong>{current === "global" ? "Global" : title}</strong>
      <span className="muted small">{current === "global" ? "routines, jobs and pools that belong to no space" : (s?.description ?? "")}</span>
    </div>
  );
}

/** Pages that exist in every space; switching keeps you on them. Others (a routine, a review) go to the space's start. */
const SPACE_PAGES = new Set(["routines", "workflows", "system", "jobs", "topics", "events", "capacity", "chat"]);

function samePage(): string {
  const [page, arg] = routeParts();
  return page && SPACE_PAGES.has(page) && (arg === undefined || page === "topics" || page === "workflows") ? `/${routeParts().join("/")}` : "/";
}

function needs(c: SpaceCounts): number {
  return c.attention + c.failed;
}

/** The space picker in the nav: all spaces, each space with what needs you there, and global when anything runs there. */
export function SpaceSwitcher({ view }: { view: SpacesView }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const current = currentSpace();
  const s = view.spaces.find((x) => x.name === current);
  const label = current === undefined ? "All spaces" : current === "global" ? "Global" : (s?.title ?? current);
  const color = current === undefined ? "var(--fg-muted, var(--muted))" : spaceColor(current, s?.color);
  const total = view.spaces.reduce((n, x) => n + needs(x), needs(view.global));
  const showGlobal = view.global.active + view.global.failed + view.global.attention > 0 || current === "global";

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !box.current?.contains(e.target as Node)) setOpen(false);
    };
    addEventListener("mousedown", close);
    addEventListener("keydown", close);
    return () => {
      removeEventListener("mousedown", close);
      removeEventListener("keydown", close);
    };
  }, [open]);

  const item = (key: string, href: string, title: string, dot: string, n: number, active: number, on: boolean, sub?: string) => (
    <a key={key} href={href} className={`switch-item ${on ? "on" : ""}`} style={spaceStyle(dot)} onClick={() => setOpen(false)}>
      <span className="space-dot" />
      <span className="switch-title">
        {title}
        {sub && <span className="muted small"> {sub}</span>}
      </span>
      <span className="muted small tabular-nums">{active > 0 ? `${String(active)} running` : ""}</span>
      {n > 0 ? <span className="count">{n}</span> : <span className="count-none" />}
    </a>
  );

  return (
    <div className="switcher" ref={box}>
      <button className="switch-button" style={spaceStyle(color)} onClick={() => setOpen(!open)} aria-expanded={open} aria-haspopup="menu">
        <span className="space-dot" />
        <span>{label}</span>
        {current !== undefined && total - needs(s ?? view.global) > 0 && <span className="count" title="needs you in other spaces">{total - needs(s ?? view.global)}</span>}
        <span className="caret">▾</span>
      </button>
      {open && (
        <div className="switch-menu" role="menu">
          {item("all", toSpace(undefined, samePage()), "All spaces", "var(--muted)", total, view.spaces.reduce((n, x) => n + x.active, view.global.active), current === undefined, "overview")}
          <div className="switch-sep" />
          {view.spaces.map((x) => item(x.name, toSpace(x.name, samePage()), x.title, spaceColor(x.name, x.color), needs(x), x.active, current === x.name))}
          {showGlobal && (
            <>
              <div className="switch-sep" />
              {item("global", toSpace("global", samePage()), "Global", "var(--muted)", needs(view.global), view.global.active, current === "global", "no space")}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** One card per space on the all-spaces overview: what needs you and what runs there, and anything stuck or broken only when there is some. */
export function SpaceCards({ view }: { view: SpacesView }) {
  const rows: (SpaceCounts & { name: string; title: string; description: string; color: string })[] = [
    ...view.spaces.map((x) => ({ ...x, color: spaceColor(x.name, x.color) })),
    ...(view.global.active + view.global.failed + view.global.attention > 0
      ? [{ ...view.global, name: "global", title: "Global", description: "no space", color: "var(--muted)" }]
      : []),
  ];
  return (
    <div className="space-cards">
      {rows.map((r) => {
        const extra: [number, string, string][] = [
          [r.queued, "queued", ""],
          [r.sessions, r.sessions === 1 ? "agent" : "agents", ""],
          [r.failed, "failed", "error"],
          [r.failingJobs, r.failingJobs === 1 ? "failing job" : "failing jobs", "error"],
        ];
        return (
          <a key={r.name} className="space-card" style={spaceStyle(r.color)} href={toSpace(r.name)} title={r.description || undefined}>
            <span className="space-card-name">
              <span className="space-dot" />
              {r.title}
            </span>
            <span className="stackbar" aria-hidden>
              {r.attention + r.active === 0 ? (
                <i style={{ flex: 1, background: "var(--line)" }} />
              ) : (
                <>
                  {r.attention > 0 && <i style={{ flex: r.attention, background: "var(--you)" }} />}
                  {r.active > 0 && <i style={{ flex: r.active, background: "var(--run)", opacity: 0.55 }} />}
                </>
              )}
            </span>
            <span className="space-card-nums">
              <span>
                <strong>{r.attention}</strong> need you
              </span>
              <span>
                <strong>{r.active}</strong> running
              </span>
              {extra
                .filter(([n]) => n > 0)
                .map(([n, label, cls]) => (
                  <span key={label} className={cls}>
                    <strong>{n}</strong> {label}
                  </span>
                ))}
            </span>
          </a>
        );
      })}
    </div>
  );
}

// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ageLevel, groupWaits, shortAge, type AskKind, type Tone } from "./vocab.ts";
import { copyText } from "./ui.tsx";

/**
 * The dashboard's small visual pieces: line icons, a glyph per tone, the age
 * pill, waits grouped with counts, the ⓘ popover for ids, and tiny charts.
 * What each means is decided in vocab.ts; this file only draws.
 */

/* --------------------------------------------------------------- icons */

const PATHS = {
  inbox: "M22 12h-6l-2 3h-4l-2-3H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z",
  play: "M6 4l14 8-14 8z",
  check: "M20 6 9 17l-5-5",
  x: "M18 6 6 18M6 6l12 12",
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2",
  user: "M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 21a8 8 0 0 1 16 0",
  bot: "M7 8h10a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-6a3 3 0 0 1 3-3zM12 8V4M9 13v1M15 13v1",
  zap: "M13 2 4 14h8l-1 8 9-12h-8z",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-3.5-3.5",
  gauge: "m12 14 4-4M3.34 19a10 10 0 1 1 17.32 0",
  layers: "m12 2 10 5-10 5L2 7zM2 17l10 5 10-5M2 12l10 5 10-5",
  file: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h5",
  scale: "M12 3v18M7 21h10M5 7h14M5 7l-3 7h6zM19 7l-3 7h6z",
  sparkle: "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM19 17v4M17 19h4",
  down: "m6 9 6 6 6-6",
  up: "m6 15 6-6 6 6",
  alert: "M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01",
  msg: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2zM9.5 8.5a2.5 2.5 0 0 1 4.8.8c0 1.7-2.3 2-2.3 3.2M12 14.5h.01",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  info: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 16v-4M12 8h.01",
  slash: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM5.6 18.4 18.4 5.6",
  repeat: "m17 2 4 4-4 4M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4M21 13v1a4 4 0 0 1-4 4H3",
  copy: "M10 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2zM16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3",
  link: "M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7",
  terminal: "m4 17 6-6-6-6M12 19h8",
  calendar: "M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM16 3v4M8 3v4M3 11h18",
  activity: "M22 12h-4l-3 9L9 3l-3 9H2",
  hand: "M18 11V6a2 2 0 0 0-4 0M14 10V4a2 2 0 0 0-4 0v2M10 10.5V6a2 2 0 0 0-4 0v8M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-6-2.3l-3.6-3.6a2 2 0 0 1 2.8-2.8L7 15",
  branch: "M6 3v12M18 6a3 3 0 1 0 0 .01M6 18a3 3 0 1 0 0 .01M18 9a9 9 0 0 1-9 9",
} as const;

export type IconName = keyof typeof PATHS;

/** A 24×24 line icon in the current text colour. */
export function Icon({ name, size = 16, className = "", title }: { name: IconName; size?: number; className?: string; title?: string }) {
  return (
    <svg className={`icon ${className}`} width={size} height={size} viewBox="0 0 24 24" aria-hidden={title ? undefined : true} role={title ? "img" : undefined}>
      {title && <title>{title}</title>}
      <path d={PATHS[name]} />
    </svg>
  );
}

/* -------------------------------------------------------------- glyphs */

const TONE_ICON: Record<Tone, IconName> = { you: "user", run: "bot", idle: "zap", ok: "check", bad: "x", off: "slash" };
const TONE_WORD: Record<Tone, string> = {
  you: "waiting on you",
  run: "working",
  idle: "waiting on an event",
  ok: "done",
  bad: "failed",
  off: "cancelled",
};
const ASK_ICON: Record<AskKind, IconName> = { read: "eye", answer: "msg", decide: "scale", failed: "alert" };

/** A round glyph in a tone's colour; `icon` overrides the tone's own (the kind of ask, say). */
export function Glyph({ tone, icon, title, small = false }: { tone: Tone | "ask"; icon?: IconName; title?: string; small?: boolean }) {
  const name = icon ?? (tone === "ask" ? "inbox" : TONE_ICON[tone]);
  const label = title ?? (tone === "ask" ? undefined : TONE_WORD[tone]);
  return (
    <span className={`glyph glyph-${tone} ${small ? "glyph-sm" : ""}`} title={label} role={label ? "img" : undefined} aria-label={label}>
      <Icon name={name} size={small ? 11 : 13} />
    </span>
  );
}

export function askIcon(k: AskKind): IconName {
  return ASK_ICON[k];
}

/* ------------------------------------------------------------- age pill */

/** How long something has waited: quiet under a day, amber to a week, red after; the date on hover. */
export function Age({ at, now = Date.now() }: { at: number; now?: number }) {
  const ms = now - at;
  return (
    <span className={`age age-${ageLevel(ms)}`} title={new Date(at).toLocaleString()}>
      {shortAge(ms)}
    </span>
  );
}

/* ---------------------------------------------------------------- waits */

/** Waits as chips, one per kind with ×N; yours in amber. `only`: show just the yours, if any (narrow rows). */
export function WaitChips({ waits, only = false }: { waits: { kind: string; label: string; since: number }[]; only?: boolean }) {
  const groups = groupWaits(waits);
  const shown = only && groups.some((g) => g.yours) ? groups.filter((g) => g.yours) : groups;
  if (shown.length === 0) return null;
  return (
    <span className="wait-chips">
      {shown.map((g) => (
        <span key={g.label} className={`wait-chip ${g.yours ? "yours" : ""}`} title={`since ${new Date(g.since).toLocaleString()}`}>
          <Icon name={g.yours ? "user" : g.label.startsWith("event") || g.label.startsWith("signal") ? "zap" : "clock"} size={12} />
          {g.label.replace(/^event /, "")}
          {g.count > 1 && <span className="wait-count">×{g.count}</span>}
        </span>
      ))}
    </span>
  );
}

/* ---------------------------------------------------------- id popover */

/** An ⓘ button that opens the identifiers (ids, keys, versions), each with a copy button. */
export function IdInfo({ rows, label = "identifiers" }: { rows: [string, string | null | undefined][]; label?: string }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const box = useRef<HTMLSpanElement>(null);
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
  const shown = rows.filter((r): r is [string, string] => typeof r[1] === "string" && r[1] !== "");
  if (shown.length === 0) return null;
  return (
    <span className="idinfo" ref={box}>
      <button type="button" className="icon-button" aria-label={label} aria-expanded={open} title={label} onClick={() => setOpen(!open)}>
        <Icon name="info" size={15} />
      </button>
      {open && (
        <span className="idinfo-pop" role="dialog" aria-label={label}>
          {shown.map(([k, v]) => (
            <span key={k} className="idinfo-row">
              <span className="muted">{k}</span>
              <span className="mono idinfo-value">{v}</span>
              <button
                type="button"
                className="icon-button"
                aria-label={`copy ${k}`}
                onClick={() => void copyText(v).then((ok) => ok && (setCopied(k), setTimeout(() => setCopied(null), 1200)))}
              >
                <Icon name={copied === k ? "check" : "copy"} size={13} />
              </button>
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

/* ---------------------------------------------------------- tiny charts */

/** A bar split into parts, each a share of the whole; parts with nothing take no room. */
export function StackBar({ parts, title }: { parts: { n: number; color: string; label?: string }[]; title?: string }) {
  const total = parts.reduce((s, p) => s + p.n, 0);
  return (
    <span className="stackbar" title={title} role={title ? "img" : undefined} aria-label={title}>
      {total === 0 ? <i style={{ flex: 1, background: "var(--line)" }} /> : parts.filter((p) => p.n > 0).map((p, i) => <i key={i} style={{ flex: p.n, background: p.color }} title={p.label} />)}
    </span>
  );
}

/** A sparkline of `values` (oldest first) with a soft fill and the last point marked. */
export function Spark({ values, color = "var(--ok)", title }: { values: number[]; color?: string; title?: string }) {
  const w = 120;
  const h = 28;
  const max = Math.max(1, ...values);
  const step = values.length > 1 ? w / (values.length - 1) : w;
  const pts = values.map((v, i) => [i * step, h - 2 - (v / max) * (h - 6)] as const);
  const line = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  const last = pts[pts.length - 1];
  return (
    <svg className="spark" viewBox={`0 0 ${String(w)} ${String(h)}`} preserveAspectRatio="none" role="img" aria-label={title}>
      {title && <title>{title}</title>}
      <path d={`${line} L${String(w)} ${String(h)} L0 ${String(h)}Z`} fill={color} fillOpacity={0.14} />
      <path d={line} fill="none" stroke={color} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      {last && <circle cx={last[0]} cy={last[1]} r={2} fill={color} />}
    </svg>
  );
}

/** A ring filled to `share` (0–1): how far along a countdown is. */
export function Ring({ share, color = "var(--accent)", size = 32 }: { share: number; color?: string; size?: number }) {
  const r = 14;
  const c = 2 * Math.PI * r;
  const s = Math.min(1, Math.max(0, share));
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" aria-hidden className="ring-chart">
      <circle cx="18" cy="18" r={r} fill="none" stroke="var(--line)" strokeWidth="4" />
      <circle cx="18" cy="18" r={r} fill="none" stroke={color} strokeWidth="4" strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - s)} transform="rotate(-90 18 18)" />
    </svg>
  );
}

/** A labelled number tile: the first thing on a page, a glance at one quantity. */
export function Tile({ icon, label, children, href }: { icon: IconName; label: string; children: ReactNode; href?: string }) {
  const body = (
    <>
      <span className="tile-k">
        <Icon name={icon} size={13} />
        {label}
      </span>
      {children}
    </>
  );
  return href ? (
    <a className="tile tile-link" href={href}>
      {body}
    </a>
  ) : (
    <div className="tile">{body}</div>
  );
}

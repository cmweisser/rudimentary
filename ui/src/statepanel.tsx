// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useEffect, useState, type ReactNode } from "react";
import type { Json, Visit, Workflow } from "./api.ts";
import { DataChange, JsonValue, OpenButton, Pager } from "./inspect.tsx";
import { duration, journalKey } from "./names.ts";
import { Badge, useLive } from "./ui.tsx";

const time = (t: number) => new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const clock = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function short(v: Json, max = 140): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

const obj = (v: Json | undefined): Record<string, Json> => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

/** `{ url: "https://…/pull/7", change: "pushed" }` → "change pushed": long values (the routine's own URL or id) left out. */
function whereText(where: Json | undefined): string {
  return Object.entries(obj(where))
    .filter(([, v]) => !(typeof v === "string" && v.length > 32))
    .map(([k, v]) => `${k} ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(", ");
}

function waitWhat(w: Visit["waits"][number]): string {
  const spec = obj(w.spec);
  const where = obj(spec["where"]);
  if (w.key.startsWith("__on/")) return `handler: on ${w.topic ?? "?"}${whereText(where) ? ` (${whereText(where)})` : ""}`;
  if (w.kind === "slot") {
    const pools = Array.isArray(spec["pools"]) ? spec["pools"].map((p) => obj(p)["pool"]).filter((p) => typeof p === "string") : [];
    return `a slot in ${pools.join(", ") || "a pool"}`;
  }
  if (w.kind === "event" && w.topic === "routine.signal") return `signal "${typeof where["name"] === "string" ? where["name"] : "?"}"`;
  if (w.kind === "event") return `event ${w.topic ?? ""}${whereText(where) ? ` (${whereText(where)})` : ""}`;
  if (w.kind === "session") return `session ${typeof spec["sessionId"] === "string" ? spec["sessionId"] : ""} to end`;
  const title = typeof spec["title"] === "string" ? `: ${spec["title"]}` : "";
  return `${w.kind}${title}`;
}

/** One line of the timeline. `quiet`: bookkeeping, hidden unless asked for. */
interface Line {
  at: number;
  order: number;
  kind: string;
  tone?: "bad" | "warn" | "ok" | undefined;
  what: ReactNode;
  action?: ReactNode;
  quiet?: boolean;
}

function Kind({ kind, tone }: { kind: string; tone?: Line["tone"] }) {
  return <span className={`rounded bg-chip px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide ${tone === "bad" ? "text-bad" : tone === "warn" ? "text-warn" : tone === "ok" ? "text-ok" : "text-muted"}`}>{kind}</span>;
}

const asRef = (v: Json): { name: string; version: number } | null => {
  const o = obj(v);
  return typeof o["name"] === "string" && typeof o["version"] === "number" ? { name: o["name"], version: o["version"] } : null;
};

/** Everything that happened inside one visit, oldest first: steps, sessions, waits, artifacts, questions to you, log lines. */
function timeline(v: Visit): Line[] {
  const lines: Line[] = [];
  let order = 0;
  const sessions = new Map(v.sessions.map((s) => [s.id, s]));
  const waitsByKey = new Map(v.waits.map((w) => [w.key, w]));
  for (const j of v.journal) {
    const { op, name } = journalKey(j.key);
    const o = order++;
    if (op === "step" && name.startsWith("agent:") && typeof j.result === "string") {
      const s = sessions.get(j.result);
      lines.push({
        at: j.at,
        order: o,
        kind: "agent",
        what: (
          <>
            {s?.description ?? name.slice(6)}
            {s && (
              <span className="text-muted">
                {" "}
                · {s.profile}
                {s.model ? ` · ${s.model}` : ""}
                {s.resumes ? " · continues a conversation" : s.forkOf ? " · fork" : ""}
              </span>
            )}{" "}
            {s && <Badge status={s.status} />}
          </>
        ),
        action: (
          <>
            <OpenButton what={{ kind: "session", id: j.result, tab: "prompt" }} label="prompt" />
            <OpenButton what={{ kind: "session", id: j.result, tab: "transcript" }} label="transcript" />
          </>
        ),
      });
      continue;
    }
    if (op === "step" && (name.startsWith("artifact:") || name.startsWith("artifact get:"))) {
      const ref = asRef(j.result);
      const read = name.startsWith("artifact get:");
      lines.push({
        at: j.at,
        order: o,
        kind: read ? "read" : "wrote",
        quiet: read,
        what: <span className="font-mono text-xs">{ref ? `${ref.name} v${String(ref.version)}` : name.replace(/^artifact( get)?:/, "")}</span>,
        ...(ref ? { action: <OpenButton what={{ kind: "artifact", ...ref }} label="open" /> } : {}),
      });
      continue;
    }
    if (op === "wait") {
      const w = waitsByKey.get(j.key);
      const isSession = w?.kind === "session";
      lines.push({
        at: w?.createdAt ?? j.at,
        order: o,
        kind: "wait",
        quiet: isSession,
        what: (
          <>
            {w ? waitWhat(w) : name}{" "}
            <span className="text-xs text-muted">{w && w.resolvedAt !== null ? `· ${duration(w.resolvedAt - w.createdAt)}` : ""}</span>
            {w && w.kind !== "event" && w.kind !== "session" && w.result !== null && <JsonValue v={w.result} />}
          </>
        ),
      });
      continue;
    }
    if (op === "step" && (name.startsWith("session:") || name.startsWith("conversation free:"))) {
      lines.push({ at: j.at, order: o, kind: "step", quiet: true, what: name });
      continue;
    }
    if (op === "step" && name === "patch") {
      lines.push({ at: j.at, order: o, kind: "data", what: <JsonValue v={j.result} /> });
      continue;
    }
    lines.push({
      at: j.at,
      order: o,
      kind: op || "step",
      what: (
        <>
          <span className="font-mono text-xs">{name}</span>
          {j.result !== null && <JsonValue v={j.result} />}
        </>
      ),
    });
  }
  // Waits that are not in the journal (slots, handlers) and are still open.
  for (const w of v.waits) {
    if (v.journal.some((j) => j.key === w.key)) continue;
    lines.push({
      at: w.createdAt,
      order: order++,
      kind: "wait",
      quiet: w.kind === "slot" && w.status === "resolved",
      what: (
        <>
          {waitWhat(w)} <Badge status={w.status} />{" "}
          <span className="text-xs text-muted">{w.resolvedAt === null ? `since ${time(w.createdAt)}` : duration(w.resolvedAt - w.createdAt)}</span>
        </>
      ),
    });
  }
  for (const h of v.history) {
    lines.push({ at: h.at, order: order++, kind: h.kind, tone: h.kind === "error" ? "bad" : h.kind === "retry" ? "warn" : undefined, what: <span className={h.kind === "error" ? "text-bad" : ""}>{h.message}</span> });
  }
  for (const a of v.attention) {
    const r = obj(a.response);
    const answer = typeof r["decision"] === "string" ? r["decision"] : r["values"] !== undefined ? short(r["values"] ?? null) : "";
    lines.push({
      at: a.createdAt,
      order: order++,
      kind: "asked you",
      tone: a.status === "open" ? "warn" : undefined,
      what: (
        <>
          {a.title} <Badge status={a.status} />
          {answer && <span className="text-muted"> → {answer}</span>}
        </>
      ),
    });
  }
  return lines.sort((a, b) => a.at - b.at || a.order - b.order);
}

function VisitView({ v, title, state }: { v: Visit; title: (s: string | null) => string; state: string }) {
  const [all, setAll] = useState(false);
  const end = v.leftAt ?? v.endedAt;
  const stayed = (end ?? Date.now()) - v.enteredAt;
  const lines = timeline(v);
  const shown = all ? lines : lines.filter((l) => !l.quiet);
  return (
    <div className={`rounded-md border px-3 py-2 ${v.current ? "border-accent" : "border-line"}`}>
      <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
        <span>{time(v.enteredAt)}</span>
        <span className="text-muted">{end === null ? `→ now, ${duration(stayed)} so far` : `→ ${time(end)} (${duration(stayed)})`}</span>
        {v.current && end === null && <span className="text-xs font-semibold text-accent">current</span>}
      </div>
      <table className="timeline mt-1.5">
        <tbody>
          <tr>
            <td className="t">{clock(v.enteredAt)}</td>
            <td className="k">
              <Kind kind="came" tone="ok" />
            </td>
            <td className="w">
              {v.enteredFrom === null ? "started here" : <>from {title(v.enteredFrom)}</>}
              <span className="text-muted">
                {v.enteredBecause && v.enteredBecause !== "started" ? ` · ${v.enteredBecause}` : ""} · by {v.enteredBy}
              </span>
            </td>
            <td className="a">{v.enteredFrom !== null && <OpenButton what={{ kind: "move", from: v.enteredFrom, to: state, visit: v.visit - 1 }} label="what it got" />}</td>
          </tr>
          {shown.map((l, i) => (
            <tr key={i} className={l.quiet ? "quiet" : ""}>
              <td className="t">{clock(l.at)}</td>
              <td className="k">
                <Kind kind={l.kind} tone={l.tone} />
              </td>
              <td className="w">{l.what}</td>
              <td className="a">{l.action}</td>
            </tr>
          ))}
          {v.leftTo !== null && v.leftAt !== null && (
            <tr>
              <td className="t">{clock(v.leftAt)}</td>
              <td className="k">
                <Kind kind="left" tone="ok" />
              </td>
              <td className="w">
                to <strong>{title(v.leftTo)}</strong>
                <span className="text-muted">
                  {v.leftBecause ? ` · ${v.leftBecause}` : ""} · by {v.leftBy ?? "?"}
                </span>
              </td>
              <td className="a">
                <OpenButton what={{ kind: "move", from: state, to: v.leftTo, visit: v.visit }} label="what it handed on" />
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <div className="mt-1 flex flex-wrap items-baseline gap-3 text-xs">
        {lines.some((l) => l.quiet) && (
          <label className="flex items-center gap-1 text-muted">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> show bookkeeping ({lines.filter((l) => l.quiet).length})
          </label>
        )}
      </div>
      {v.leftData !== null && (
        <details className="mt-1 text-sm">
          <summary className="cursor-pointer text-xs text-muted">data: what changed in this visit</summary>
          <div className="mt-1">
            <DataChange before={v.enteredData} after={v.leftData} />
          </div>
        </details>
      )}
    </div>
  );
}

/** What happened inside one state of a routine: one visit at a time (the latest first), with its moves, steps, waits, sessions and artifacts. */
export function StatePanel({ routineId, state, wf, onClose, actions }: { routineId: string; state: string; wf: Workflow | null; onClose: () => void; actions?: ReactNode }) {
  const { data, error } = useLive<Visit[]>(`/api/routines/${routineId}/visits?state=${encodeURIComponent(state)}`);
  const titles = new Map(wf?.states.map((s) => [s.name, s.title]));
  const title = (s: string | null) => (s === null ? "—" : (titles.get(s) ?? s));
  const def = wf?.states.find((s) => s.name === state);
  // Which visit is shown: null follows the latest, a number stays put.
  const [picked, setPicked] = useState<number | null>(null);
  useEffect(() => setPicked(null), [state]);
  const n = data?.length ?? 0;
  const at = picked === null || picked >= n ? n - 1 : picked;
  const v = data?.[at];
  return (
    <div className="border-t border-line px-4 py-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <strong>{title(state)}</strong>
        <span className="font-mono text-xs text-muted">{state}</span>
        {actions && <span className="state-actions flex flex-wrap items-center gap-1.5">{actions}</span>}
        <span className="flex-1" />
        {data && n > 1 && <Pager at={at} of={n} onChange={(i) => setPicked(i === n - 1 ? null : i)} label={`visit ${String(at + 1)} of ${String(n)}${v ? ` · #${String(v.visit)}` : ""}`} />}
        {data && n === 1 && v && <span className="text-xs text-muted">1 visit · #{v.visit}</span>}
        <button className="ghost" onClick={onClose}>
          close
        </button>
      </div>
      {def?.description && <p className="mb-2 text-sm text-muted">{def.description}</p>}
      {error && <p className="error">{error}</p>}
      {data && n === 0 && <p className="text-sm text-muted">This routine has not been in {title(state)}.</p>}
      {v && <VisitView key={v.visit} v={v} title={title} state={state} />}
    </div>
  );
}

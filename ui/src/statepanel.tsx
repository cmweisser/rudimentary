import type { ReactNode } from "react";
import type { Json, Visit, Workflow } from "./api.ts";
import { duration, journalKey } from "./names.ts";
import { Badge, useLive } from "./ui.tsx";

const time = (t: number) => new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

function short(v: Json, max = 140): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function Value({ v }: { v: Json }) {
  const s = typeof v === "string" ? v : JSON.stringify(v, null, 2);
  if (s.length <= 140 && !s.includes("\n")) return <span className="font-mono text-xs break-all">{s}</span>;
  return (
    <details>
      <summary className="cursor-pointer font-mono text-xs text-muted">{short(v)}</summary>
      <pre className="mt-1 max-h-80 overflow-auto text-xs">{s}</pre>
    </details>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 py-0.5">
      <span className="text-[11px] font-medium uppercase tracking-wide text-muted">{label}</span>
      <div className="flex min-w-0 flex-col gap-0.5 text-sm">{children}</div>
    </div>
  );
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

function VisitView({ v, title }: { v: Visit; title: (s: string | null) => string }) {
  const end = v.leftAt ?? v.endedAt;
  const stayed = (end ?? Date.now()) - v.enteredAt;
  const steps = v.journal.filter((j) => journalKey(j.key).op !== "wait");
  return (
    <li className={`rounded-md border px-3 py-2 ${v.current ? "border-accent" : "border-line"}`}>
      <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
        <span className="font-mono text-xs text-muted">visit {v.visit}</span>
        <span title={time(v.enteredAt)}>{time(v.enteredAt)}</span>
        <span className="text-muted">{end === null ? `→ now, ${duration(stayed)} so far` : `→ ${time(end)} (${duration(stayed)})`}</span>
        {v.current && end === null && <span className="text-xs font-semibold text-accent">current</span>}
      </div>
      <div className="mt-1 flex flex-col">
        <Section label="came">
          <span>
            {v.enteredFrom === null ? "started here" : <>from {title(v.enteredFrom)}</>}
            <span className="text-muted">
              {v.enteredBecause && v.enteredBecause !== "started" ? ` · ${v.enteredBecause}` : ""} · by {v.enteredBy}
            </span>
          </span>
        </Section>
        {v.leftTo !== null && (
          <Section label="left">
            <span>
              to <strong>{title(v.leftTo)}</strong>
              <span className="text-muted">
                {v.leftBecause ? ` · ${v.leftBecause}` : ""} · by {v.leftBy ?? "?"}
              </span>
            </span>
          </Section>
        )}
        {v.history.length > 0 && (
          <Section label="history">
            {v.history.map((h) => (
              <span key={h.id} className={h.kind === "error" ? "text-bad" : h.kind === "retry" ? "text-warn" : ""}>
                <span className="mr-1.5 rounded bg-chip px-1 py-px text-[10px] font-semibold uppercase">{h.kind}</span>
                {h.message}
                <span className="text-xs text-muted"> · {time(h.at)}</span>
              </span>
            ))}
          </Section>
        )}
        {v.sessions.length > 0 && (
          <Section label="sessions">
            {v.sessions.map((s) => (
              <span key={s.id}>
                {s.description}
                <span className="text-muted">
                  {" "}
                  · {s.profile}
                  {s.model ? ` · ${s.model}` : ""}
                </span>{" "}
                <Badge status={s.status} />
                {s.exitCode !== null && <span className="text-xs text-muted"> exit {s.exitCode}</span>}
              </span>
            ))}
          </Section>
        )}
        {v.waits.length > 0 && (
          <Section label="waits">
            {v.waits.map((w) => (
              <span key={w.id} className="flex flex-wrap items-baseline gap-x-2">
                <span className="truncate">{waitWhat(w)}</span>
                <Badge status={w.status} />
                <span className="text-xs text-muted">{w.resolvedAt === null ? `since ${time(w.createdAt)}` : duration(w.resolvedAt - w.createdAt)}</span>
                {w.status === "resolved" && w.result !== null && w.kind !== "event" && <Value v={w.result} />}
              </span>
            ))}
          </Section>
        )}
        {v.attention.length > 0 && (
          <Section label="asked you">
            {v.attention.map((a) => {
              const r = a.response && typeof a.response === "object" && !Array.isArray(a.response) ? (a.response as Record<string, Json>) : {};
              const answer = typeof r["decision"] === "string" ? r["decision"] : r["values"] !== undefined ? short(r["values"] ?? null) : "";
              return (
                <span key={a.id}>
                  {a.title} <Badge status={a.status} />
                  {answer && <span className="text-muted"> → {answer}</span>}
                </span>
              );
            })}
          </Section>
        )}
        {v.documents.length > 0 && (
          <Section label="artifacts">
            <span className="flex flex-wrap gap-x-3">
              {v.documents.map((d) => (
                <span key={`${d.name}@${String(d.version)}`} className="font-mono text-xs">
                  {d.name} v{d.version}
                </span>
              ))}
            </span>
          </Section>
        )}
        {steps.length > 0 && (
          <Section label="journal">
            {steps.map((j) => {
              const { phase, name } = journalKey(j.key);
              return (
                <span key={j.key} className="grid grid-cols-[minmax(0,12rem)_minmax(0,1fr)] gap-x-2" title={j.key}>
                  <span className="truncate font-mono text-xs">
                    {phase !== "run" && <span className="text-muted">{phase} · </span>}
                    {name}
                  </span>
                  <Value v={j.result} />
                </span>
              );
            })}
          </Section>
        )}
      </div>
    </li>
  );
}

/** What happened inside one state of a routine: every visit, with its moves, steps, waits, sessions and artifacts. */
export function StatePanel({ routineId, state, wf, onClose }: { routineId: string; state: string; wf: Workflow | null; onClose: () => void }) {
  const { data, error } = useLive<Visit[]>(`/api/routines/${routineId}/visits?state=${encodeURIComponent(state)}`);
  const titles = new Map(wf?.states.map((s) => [s.name, s.title]));
  const title = (s: string | null) => (s === null ? "—" : (titles.get(s) ?? s));
  const def = wf?.states.find((s) => s.name === state);
  return (
    <div className="border-t border-line px-4 py-3">
      <div className="mb-2 flex items-baseline gap-2">
        <strong>{title(state)}</strong>
        <span className="font-mono text-xs text-muted">{state}</span>
        {data && (
          <span className="text-xs text-muted">
            · {data.length} visit{data.length === 1 ? "" : "s"}
          </span>
        )}
        <span className="flex-1" />
        <button className="ghost" onClick={onClose}>
          close
        </button>
      </div>
      {def?.description && <p className="mb-2 text-sm text-muted">{def.description}</p>}
      {error && <p className="error">{error}</p>}
      {data && data.length === 0 && <p className="text-sm text-muted">This routine has not been in {title(state)}.</p>}
      {data && data.length > 0 && (
        <ol className="m-0 flex list-none flex-col gap-2 p-0">
          {data.map((v) => (
            <VisitView key={v.visit} v={v} title={title} />
          ))}
        </ol>
      )}
    </div>
  );
}

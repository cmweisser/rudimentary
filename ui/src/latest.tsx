import { useEffect, useState } from "react";
import { api, type Routine, type Visit, type Workflow } from "./api.ts";
import { PromptView } from "./inspect.tsx";
import { to } from "./route.ts";
import { ago, Badge, Disclosure } from "./ui.tsx";

/**
 * The agents a state started the last time a routine ran it, each with the
 * prompt it got. A block's prompt is a function of the routine, so the
 * workflow alone cannot show it; a recent run can.
 */

/** How many of the workflow's latest routines to look through for a visit with agents. */
const LOOK_BACK = 12;

type Found = { routine: Routine; visit: Visit } | null;

async function latestWithSessions(workflow: string, state: string): Promise<Found> {
  const routines = (await api<Routine[]>("/api/routines?limit=500"))
    .filter((r) => r.workflow === workflow)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, LOOK_BACK);
  for (const r of routines) {
    const visits = await api<Visit[]>(`/api/routines/${r.id}/visits?state=${encodeURIComponent(state)}`);
    const v = [...visits].reverse().find((x) => x.sessions.length > 0);
    if (v) return { routine: r, visit: v };
  }
  return null;
}

export function LatestSessions({ wf, state }: { wf: Workflow; state: string }) {
  const [found, setFound] = useState<Found | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setFound(undefined);
    latestWithSessions(wf.name, state).then(
      (f) => live && setFound(f),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [wf.name, state]);
  if (error) return <p className="error text-sm">{error}</p>;
  if (found === undefined) return <p className="text-sm text-muted">Looking through the latest routines…</p>;
  if (found === null) return <p className="text-sm text-muted">None of the latest {LOOK_BACK} routines started an agent in this state.</p>;
  const { routine: r, visit: v } = found;
  return (
    <div className="stack">
      <p className="text-xs text-muted">
        <a href={to(`/routines/${r.id}`)}>{r.title}</a>, visit #{v.visit}, {ago(v.enteredAt)}
      </p>
      {v.sessions.map((s) => (
        <Disclosure
          key={s.id}
          summary={
            <span className="text-sm">
              {s.description} <span className="text-muted">· {s.profile}{s.model ? ` · ${s.model}` : ""}</span> <Badge status={s.status} />
            </span>
          }
        >
          <div className="-mx-4 max-h-[28rem] overflow-auto">
            <PromptView sessionId={s.id} />
          </div>
        </Disclosure>
      ))}
    </div>
  );
}

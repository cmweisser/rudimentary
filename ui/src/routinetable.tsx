// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { progressText, type Routine } from "./api.ts";
import { Age, Glyph, WaitChips } from "./glyph.tsx";
import { to } from "./route.ts";
import { SpaceTag } from "./space.tsx";
import { StateBadge } from "./ui.tsx";
import { routineTone, shortLink } from "./vocab.ts";
import { waitLabel } from "./waits.ts";

/** Routines, one row each: a glyph for whose turn it is, the title, workflow and state, what it waits on (grouped), and when it last moved. */
export function RoutineTable({ routines }: { routines: Routine[] }) {
  if (routines.length === 0) return <p className="muted pad">Nothing here.</p>;
  return (
    <table className="stack routines">
      <thead>
        <tr>
          <th aria-label="status" />
          <th>Routine</th>
          <th>Workflow</th>
          <th>State</th>
          <th>Waiting on</th>
          <th className="text-right">Updated</th>
        </tr>
      </thead>
      <tbody>
        {routines.map((r) => {
          const waits = r.waiting.map((w) => ({ kind: w.kind, label: waitLabel(w), since: w.since }));
          const idle = r.status !== "active" ? null : r.error ? `retrying (attempt ${String(r.attempts + 1)})` : waits.length === 0 ? "working" : null;
          return (
            <tr key={r.id} onClick={() => (location.hash = to(`/routines/${r.id}`))} className="clickable">
              <td className="glyph-cell">
                <Glyph tone={routineTone(r)} />
              </td>
              <td>
                <div className="title" title={`${r.id}${r.key ? ` · ${r.key}` : ""}`}>
                  {r.title}
                </div>
                <div className="row-meta">
                  <SpaceTag space={r.space} />
                  {r.key && <span className="mono">{/^https?:/.test(r.key) ? shortLink(r.key) : r.key}</span>}
                  {r.sessions.length > 0 && <span>{r.sessions.length} agent session{r.sessions.length === 1 ? "" : "s"}</span>}
                </div>
              </td>
              <td data-label="workflow" className="whitespace-nowrap">{r.workflow}</td>
              <td>
                <StateBadge name={r.state} title={r.stateTitle} />
                {progressText(r.progress) && (
                  <div>
                    <span className="progress-tag">{progressText(r.progress)}</span>
                  </div>
                )}
                {r.error && <div className="error small">{r.error}</div>}
              </td>
              <td className="small" {...(waits.length > 0 || idle ? { "data-label": "waiting on" } : {})}>
                <WaitChips waits={waits} />
                {idle && <span className="muted">{idle}</span>}
              </td>
              <td className="text-right" data-label="updated">
                <Age at={r.updatedAt} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

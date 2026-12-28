// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useState } from "react";
import { api, type Limits, type Pool } from "./api.ts";
import { to } from "./route.ts";
import { SpaceTag } from "./space.tsx";

const show = (n: number | null) => (n === null ? "∞" : String(n));

function Meter({ used, of }: { used: number; of: number | null }) {
  const pct = of === null || of === 0 ? (used > 0 && of === 0 ? 100 : 0) : Math.min(100, (used / of) * 100);
  return (
    <span className="meter" title={`${String(used)} of ${show(of)}`}>
      <span className={`meter-fill ${of !== null && used >= of ? "full" : ""}`} style={{ width: `${String(pct)}%` }} />
      <span className="meter-text mono small">
        {used}/{show(of)}
      </span>
    </span>
  );
}

function OverrideForm({ pool, onDone }: { pool: Pool; onDone: () => void }) {
  const fmt = (n: number | null | undefined) => (n === null || n === undefined ? "" : String(n));
  const [values, setValues] = useState({ limit: fmt(pool.effective.limit), perHour: fmt(pool.effective.perHour), perDay: fmt(pool.effective.perDay) });
  const [duration, setDuration] = useState("3h");
  const [error, setError] = useState<string | null>(null);
  const parse = (v: string): number | null => (v.trim() === "" ? null : Number(v));
  const send = (body: Record<string, unknown>) =>
    api("/api/pools/override", { pool: pool.name, ...body }).then(onDone, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  return (
    <div className="row override">
      {(["limit", "perHour", "perDay"] as (keyof Limits)[]).map((k) => (
        <label key={k} className="small">
          {k}{" "}
          <input type="number" min={0} placeholder="∞" value={values[k]} onChange={(e) => setValues({ ...values, [k]: e.target.value })} style={{ width: 70 }} />
        </label>
      ))}
      <label className="small">
        for <input value={duration} onChange={(e) => setDuration(e.target.value)} style={{ width: 60 }} />
      </label>
      <button className="primary" onClick={() => void send({ limit: parse(values.limit), perHour: parse(values.perHour), perDay: parse(values.perDay), for: duration })}>
        override
      </button>
      {pool.override && <button onClick={() => void send({ clear: true })}>clear override</button>}
      <button onClick={onDone}>close</button>
      {error && <span className="error">{error}</span>}
    </div>
  );
}

export function PoolsTable({ pools, reload }: { pools: Pool[]; reload: () => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  if (pools.length === 0) return <p className="muted pad">No pools configured.</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>Pool</th>
          <th>In use</th>
          <th>Last hour</th>
          <th>Last 24h</th>
          <th>Queued</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {pools.map((p) => {
          const family = p.name.endsWith("/*");
          return [
            <tr key={p.name}>
              <td>
                <SpaceTag space={p.space} always /> <strong className="mono">{p.local}</strong>
                {p.description && <div className="muted small">{p.description}</div>}
                {p.override && (
                  <div className="small warn">
                    overridden until {new Date(p.override.until).toLocaleString()}
                    {p.override.by ? ` by ${p.override.by}` : ""}
                  </div>
                )}
              </td>
              {family ? (
                <td colSpan={3} className="muted small">
                  each member: limit {show(p.effective.limit)}, {show(p.effective.perHour)}/hour, {show(p.effective.perDay)}/day
                </td>
              ) : (
                <>
                  <td>
                    <Meter used={p.held.length} of={p.effective.limit} />
                  </td>
                  <td>
                    <Meter used={p.lastHour} of={p.effective.perHour} />
                  </td>
                  <td>
                    <Meter used={p.lastDay} of={p.effective.perDay} />
                  </td>
                </>
              )}
              <td className="small">
                {p.queued.map((id) => (
                  <a key={id} className="mono" href={to(`/routines/${id}`)}>
                    {id}{" "}
                  </a>
                ))}
                {p.queued.length === 0 && <span className="muted">—</span>}
              </td>
              <td>
                <button className="ghost" onClick={() => setEditing(editing === p.name ? null : p.name)}>
                  change…
                </button>
              </td>
            </tr>,
            editing === p.name && (
              <tr key={`${p.name}-edit`}>
                <td colSpan={6}>
                  <OverrideForm
                    pool={p}
                    onDone={() => {
                      setEditing(null);
                      reload();
                    }}
                  />
                </td>
              </tr>
            ),
          ];
        })}
      </tbody>
    </table>
  );
}

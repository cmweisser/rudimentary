// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useEffect, useState } from "react";
import { api, type Change, type ContractDiffResponse, type DiffSide, type DiffStatus, type RoutingItem, type Workflow } from "./api.ts";
import { changeText, pathText } from "./changes.ts";
import { NO_FOCUS, StateBody } from "./contract.tsx";
import { kindLabel } from "./flow.ts";
import { to as link } from "./route.ts";

/**
 * The contract diff between two versions of the installation's workflows
 * (`GET /api/contracts/diff`): per changed state, what changed and its card
 * before and after; then the routing preview, the recent visits the new
 * version would refuse or send elsewhere. Embeddable: the flow-change review
 * shows it for a proposal's commit.
 */

export interface ContractDiffViewProps {
  /** The installation's repo, as /api/about names it ("flows"). */
  repo: string;
  /** A commit sha (or branch), or "running" for what the server runs. */
  from: string;
  to: string;
  /** Only this workflow. */
  workflow?: string;
}

const short = (s: DiffSide) => (s.running ? `running (${s.sha?.slice(0, 10) ?? "?"}${s.dirty ? ", with uncommitted changes" : ""})` : (s.sha?.slice(0, 10) ?? s.rev));

const TONE: Record<DiffStatus, string> = { added: "text-ok", removed: "text-bad", changed: "text-warn", same: "text-muted" };

function Status({ status }: { status: DiffStatus }) {
  return <span className={`rounded bg-chip px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide ${TONE[status]}`}>{status}</span>;
}

function Items({ xs, sign, tone }: { xs: string[]; sign: string; tone: string }) {
  return (
    <>
      {xs.map((x) => (
        <span key={sign + x} className={`chip mono !px-2 !py-px ${tone}`}>
          {sign}
          {x}
        </span>
      ))}
    </>
  );
}

/** One change: what it is about, and what came, went or became what. */
export function ChangeLine({ c }: { c: Change }) {
  const t = changeText(c);
  return (
    <li className="flex flex-wrap items-baseline gap-1.5 text-sm">
      <span className="font-mono text-xs font-semibold">{pathText(c.path)}</span>
      {t.kind === "list" && (
        <>
          <Items xs={t.added} sign="+" tone="text-ok" />
          <Items xs={t.removed} sign="−" tone="text-bad" />
          {!t.added.length && !t.removed.length && <span className="text-muted">reordered</span>}
        </>
      )}
      {t.kind === "fields" && (
        <>
          <span className="text-muted">fields</span>
          <Items xs={t.added} sign="+" tone="text-ok" />
          <Items xs={t.removed} sign="−" tone="text-bad" />
          <Items xs={t.changed} sign="~" tone="text-warn" />
          {t.required.length > 0 && <span className="text-muted">now required: {t.required.join(", ")}</span>}
          {t.optional.length > 0 && <span className="text-muted">no longer required: {t.optional.join(", ")}</span>}
        </>
      )}
      {t.kind === "value" &&
        (t.before === null ? (
          <span>
            <span className="text-ok">added</span> {t.after}
          </span>
        ) : t.after === null ? (
          <span>
            <span className="text-bad">removed</span> <span className="text-muted line-through">{t.before}</span>
          </span>
        ) : (
          <span>
            <span className="text-muted line-through">{t.before}</span> → {t.after}
          </span>
        ))}
    </li>
  );
}

function Side({ title, wf, name }: { title: string; wf: Workflow | undefined; name: string }) {
  const s = wf?.states.find((x) => x.name === name);
  return (
    <div className="diff-side">
      <div className="mb-1 flex items-center gap-2 text-xs text-muted">
        <strong className="uppercase tracking-wide">{title}</strong>
        {s && <span className="rounded bg-chip px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide">{kindLabel(s)}</span>}
      </div>
      {wf && s ? <StateBody wf={wf} s={s} focus={NO_FOCUS} /> : <p className="text-sm text-muted">Not in this version.</p>}
    </div>
  );
}

function StateDiffCard({ name, status, changes, before, after }: { name: string; status: DiffStatus; changes: Change[]; before?: Workflow; after?: Workflow }) {
  const title = (after ?? before)?.states.find((s) => s.name === name)?.title ?? name;
  return (
    <section className="diff-state">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <strong>{title}</strong>
        <span className="font-mono text-xs text-muted">{name}</span>
        <Status status={status} />
      </div>
      {changes.length > 0 && (
        <ul className="plain mb-2">
          {changes.map((c) => (
            <ChangeLine key={c.path} c={c} />
          ))}
        </ul>
      )}
      <div className="diff-pair">
        {status !== "added" && <Side title="before" wf={before} name={name} />}
        {status !== "removed" && <Side title="after" wf={after} name={name} />}
      </div>
    </section>
  );
}

function Preview({ p }: { p: ContractDiffResponse["preview"][number] }) {
  return (
    <section className="stack">
      <h3>
        Routing preview: {p.workflow}{" "}
        <span className="text-xs font-normal text-muted">
          its {p.routines} latest routines, replayed against the new version in the changed states
        </span>
      </h3>
      {p.items.length === 0 ? (
        <p className="text-sm text-muted">No recorded visit would be routed differently.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Routine</th>
              <th>Visit</th>
              <th>Would now</th>
            </tr>
          </thead>
          <tbody>
            {p.items.map((i: RoutingItem) => (
              <tr key={`${i.routineId}/${String(i.visit)}/${i.kind}`}>
                <td>
                  <a href={link(`/routines/${i.routineId}`)}>{i.title || i.routineId}</a> <span className="text-xs text-muted">{i.status}</span>
                </td>
                <td className="text-sm">
                  {i.visit}. <span className="font-mono">{i.state}</span>
                  {i.exit && <span className="text-muted"> via {i.exit}</span>}
                  {i.current && <span className="ml-1 text-warn">in progress</span>}
                </td>
                <td className="text-sm">{i.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function ContractDiffView({ repo, from, to, workflow }: ContractDiffViewProps) {
  const [data, setData] = useState<ContractDiffResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setData(null);
    setError(null);
    const q = new URLSearchParams({ repo, from, to });
    if (workflow) q.set("workflow", workflow);
    api<ContractDiffResponse>(`/api/contracts/diff?${q.toString()}`).then(
      (d) => live && setData(d),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [repo, from, to, workflow]);
  if (error) return <p className="error px-4 py-3">{error}</p>;
  if (!data) return <p className="px-4 py-3 text-sm text-muted">Loading both versions… (a commit not seen before is loaded in a child process, a few seconds)</p>;
  const changed = data.diff.workflows.filter((w) => w.status !== "same");
  const wfOf = (side: Workflow[], name: string) => side.find((w) => w.name === name);
  return (
    <div className="stack px-4 py-3">
      <p className="text-sm">
        <span className="font-mono">{data.from.repo}</span> {short(data.from)} → {short(data.to)}:{" "}
        {changed.length === 0 ? "no contract changed." : `${String(changed.length)} workflow${changed.length === 1 ? "" : "s"} changed.`}
      </p>
      {changed.map((w) => {
        const before = wfOf(data.before, w.name);
        const after = wfOf(data.after, w.name);
        const same = w.states.filter((s) => s.status === "same").map((s) => s.state);
        return (
          <section key={w.name} className="stack">
            <h3 className="flex items-center gap-2">
              <a href={link(`/workflows/${encodeURIComponent(w.name)}`)}>{(after ?? before)?.title ?? w.name}</a> <Status status={w.status} />
            </h3>
            {w.changes.length > 0 && (
              <ul className="plain">
                {w.changes.map((c) => (
                  <ChangeLine key={c.path} c={c} />
                ))}
              </ul>
            )}
            {w.states
              .filter((s) => s.status !== "same")
              .map((s) => (
                <StateDiffCard key={s.state} name={s.state} status={s.status} changes={s.changes} {...(before ? { before } : {})} {...(after ? { after } : {})} />
              ))}
            {same.length > 0 && <p className="text-xs text-muted">Unchanged: {same.join(", ")}.</p>}
          </section>
        );
      })}
      {data.preview.map((p) => (
        <Preview key={p.workflow} p={p} />
      ))}
    </div>
  );
}

/** On the workflow page: pick a commit to compare the running version with. */
export function CompareVersions({ workflow, repo }: { workflow: string; repo: string }) {
  const [rev, setRev] = useState("");
  const [from, setFrom] = useState("running");
  const [shown, setShown] = useState<{ from: string; to: string } | null>(null);
  return (
    <div>
      <form
        className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          if (rev.trim()) setShown({ from: from.trim() || "running", to: rev.trim() });
        }}
      >
        <span className="text-muted">compare</span>
        <input className="mono w-40" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="from (a commit, or running)" />
        <span className="text-muted">with</span>
        <input className="mono w-56" placeholder={`a commit of ${repo}`} value={rev} onChange={(e) => setRev(e.target.value)} aria-label="to (a commit)" />
        <button className="primary" type="submit" disabled={!rev.trim()}>
          compare
        </button>
        <span className="text-xs text-muted">a sha (an unpushed one in another worktree works), or running</span>
      </form>
      {shown && <ContractDiffView repo={repo} from={shown.from} to={shown.to} workflow={workflow} />}
    </div>
  );
}

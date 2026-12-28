// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useMemo, useState } from "react";
import { api, type Json, type Routine, type RoutineDetail, type Workflow } from "./api.ts";
import { ContractDiffView } from "./contractdiff.tsx";
import { Md } from "./rich.tsx";
import { DiffSource } from "./review.tsx";
import { to } from "./route.ts";
import { ago, Badge, Card, Disclosure, useAction, useLive } from "./ui.tsx";
import { parseUnifiedDiff } from "./unified-diff.ts";

/**
 * Changing flows from the dashboard (the `change` workflow of
 * `rudimentary/modules/change`): "propose a change" under an Ask
 * conversation starts one, and a change routine's overview shows what the
 * agent changed, the checks, the routines in the changed states, the
 * contracts before and after (with the routing preview) and the code diff,
 * next to the review card that decides it.
 */

export const CHANGE = "change";

const obj = (v: Json | undefined): Record<string, Json> => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const str = (v: Json | undefined): string | null => (typeof v === "string" ? v : null);

export function useChangeEnabled(): boolean {
  return useLive<Workflow[]>("/api/workflows").data?.some((w) => w.name === CHANGE) ?? false;
}

interface Draft {
  summary: string;
  description: string;
  states: { workflow: string; state: string }[];
}
interface Check {
  name: string;
  ok: boolean;
  output: string;
}
interface ChangeData {
  draft: Draft | null;
  worktree: string | null;
  branch: string | null;
  base: string | null;
  head: string | null;
  checks: Check[];
  rounds: number;
  feedback: string;
  pr: string | null;
  source: string | null;
}

function changeData(v: Json): ChangeData {
  const d = obj(v);
  const draft = obj(d["draft"]);
  const arr = (x: Json | undefined) => (Array.isArray(x) ? x : []);
  return {
    draft: str(draft["summary"])
      ? {
          summary: str(draft["summary"]) ?? "",
          description: str(draft["description"]) ?? "",
          states: arr(draft["states"]).map((s) => ({ workflow: str(obj(s)["workflow"]) ?? "", state: str(obj(s)["state"]) ?? "" })),
        }
      : null,
    worktree: str(d["worktree"]),
    branch: str(d["branch"]),
    base: str(d["base"]),
    head: str(d["head"]),
    checks: arr(d["checks"]).map((c) => ({ name: str(obj(c)["name"]) ?? "", ok: obj(c)["ok"] === true, output: str(obj(c)["output"]) ?? "" })),
    rounds: typeof d["rounds"] === "number" ? d["rounds"] : 0,
    feedback: str(d["feedback"]) ?? "",
    pr: str(d["pr"]),
    source: str(d["source"]),
  };
}

/** Under an Ask conversation: start a change from it, and the changes started from it so far. */
export function ProposeChange({ askId, context }: { askId: string; context: Record<string, Json> }) {
  const enabled = useChangeEnabled();
  const list = useLive<Routine[]>(`/api/routines?workflow=${CHANGE}&limit=100`);
  const [request, setRequest] = useState("");
  const [run, error, busy] = useAction();
  if (!enabled) return null;
  const mine = (list.data ?? []).filter((r) => obj(r.input)["ask"] === askId);
  const start = () =>
    run(async () => {
      const res = await api<{ routine: { id: string } }>("/api/routines", { workflow: CHANGE, input: { request: request.trim(), context, ask: askId } });
      location.hash = to(`/routines/${res.routine.id}`);
    });
  return (
    <Card title="Change the flows">
      <div className="pad flex flex-col gap-2">
        <p className="m-0 text-sm text-muted">
          An agent makes the change in its own worktree after reading this conversation; the platform runs the checks and the replay check; you review the contracts and the code; approving opens a PR. Nothing is merged or restarted for you.
        </p>
        <textarea className="w-full" rows={3} value={request} onChange={(e) => setRequest(e.target.value)} placeholder="What should change? e.g. “Allow up to 15 ranked items per lane, and say so in the lane prompt.”" />
        <div className="row">
          <button className="primary" disabled={busy || !request.trim()} onClick={start}>
            propose a change
          </button>
          {error && <span className="error">{error}</span>}
        </div>
        {mine.length > 0 && (
          <ul className="plain text-sm">
            {mine.map((r) => (
              <li key={r.id} className="flex flex-wrap items-baseline gap-x-2">
                <a href={to(`/routines/${r.id}`)}>{r.title}</a>
                <Badge status={r.status === "active" ? r.stateTitle : r.status} />
                <span className="text-xs text-muted">{ago(r.updatedAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

function Checks({ checks }: { checks: Check[] }) {
  if (!checks.length) return <p className="m-0 text-sm text-muted">No checks ran yet.</p>;
  return (
    <ul className="plain change-checks">
      {checks.map((c) => (
        <li key={c.name}>
          <Disclosure
            open={!c.ok}
            summary={
              <span className="text-sm">
                <span className={c.ok ? "text-ok" : "text-bad"}>{c.ok ? "✓" : "✗"}</span> {c.name}
              </span>
            }
          >
            <pre className="change-output">{c.output || "(no output)"}</pre>
          </Disclosure>
        </li>
      ))}
    </ul>
  );
}

/** Active routines sitting in a state the change touches: a restart moves them onto the new code at their next visit. */
function InChangedStates({ states }: { states: Draft["states"] }) {
  const active = useLive<Routine[]>("/api/routines?status=active&limit=500");
  if (!states.length) return null;
  const hit = (active.data ?? []).filter((r) => states.some((s) => s.workflow === r.workflow && s.state === r.state));
  return (
    <div className="text-sm">
      <strong>States it changes:</strong>{" "}
      {states.map((s, i) => (
        <span key={`${s.workflow}/${s.state}`}>
          {i > 0 && ", "}
          <a href={to(`/workflows/${encodeURIComponent(s.workflow)}?state=${encodeURIComponent(s.state)}`)}>
            {s.workflow} › {s.state}
          </a>
        </span>
      ))}
      {active.data && (
        <p className="m-0 mt-1 text-muted">
          {hit.length === 0 ? (
            "No running routine is in one of them now."
          ) : (
            <>
              <span className="text-warn">
                {hit.length} running {hit.length === 1 ? "routine is" : "routines are"} in them now
              </span>{" "}
              ({hit.map((r, i) => (
                <span key={r.id}>
                  {i > 0 && ", "}
                  <a href={to(`/routines/${r.id}`)}>{r.title}</a>
                </span>
              ))}
              ): each finishes its current visit on the code it started with, and the next visit after the restart runs the new code. The replay check says whether a parked one would still wait on the same thing.
            </>
          )}
        </p>
      )}
    </div>
  );
}

/** After the merge: pull and restart, and what a restart would end right now. */
function GoingLive() {
  const active = useLive<Routine[]>("/api/routines?status=active&limit=500");
  const running = (active.data ?? []).flatMap((r) => r.sessions.filter((s) => s.status !== "ended").map((s) => ({ s, r })));
  return (
    <p className="m-0 text-xs text-muted">
      Going live after you merge: pull the service&apos;s checkout and restart it. A restart ends the agent sessions running then;{" "}
      {active.data === undefined ? (
        "checking which run now…"
      ) : running.length === 0 ? (
        "none is running now."
      ) : (
        <span className="text-warn">
          {running.length} {running.length === 1 ? "is" : "are"} running now (
          {running.map(({ s, r }, i) => (
            <span key={s.id}>
              {i > 0 && ", "}
              <a href={to(`/routines/${r.id}`)}>{s.description || r.title}</a>
            </span>
          ))}
          ): wait for {running.length === 1 ? "it" : "them"} before you restart.
        </span>
      )}
    </p>
  );
}

function CodeDiff({ repo, from, to: head }: { repo: string; from: string; to: string }) {
  const d = useLive<{ files: { path: string; additions: number; deletions: number }[]; patch: string; clipped: boolean }>(`/api/source/diff?repo=${encodeURIComponent(repo)}&from=${from}&to=${head}`);
  const lines = useMemo(() => (d.data ? d.data.patch.split("\n") : []), [d.data]);
  const parsed = useMemo(() => parseUnifiedDiff(lines), [lines]);
  if (d.error) return <p className="error pad">{d.error}</p>;
  if (!d.data) return <p className="muted pad">Loading the diff…</p>;
  return (
    <>
      {d.data.clipped && <p className="pad text-sm text-warn">The diff is long and shown only in part.</p>}
      <DiffSource lines={lines} parsed={parsed} selected={() => false} covered={() => false} onLine={() => undefined} after={() => null} />
    </>
  );
}

/** On a change routine's overview: what it changes, the checks, who is affected, the code. */
export function ChangePanel({ d }: { d: RoutineDetail }) {
  const r = d.routine;
  const c = changeData(r.data);
  const request = str(obj(r.input)["request"]) ?? "";
  const ask = str(obj(r.input)["ask"]);
  const short = (s: string | null) => (s ? s.slice(0, 7) : "—");
  return (
    <>
      <Card
        title={c.draft ? `The change: ${c.draft.summary}` : "The change"}
        right={
          c.pr ? (
            <a className="button" href={c.pr} target="_blank" rel="noreferrer">
              the PR
            </a>
          ) : undefined
        }
      >
        <div className="pad flex flex-col gap-3">
          <div className="text-sm">
            <span className="text-muted">Asked for: </span>
            {request}
            {ask && (
              <>
                {" "}
                <a href={to(`/ask/${ask}`)} className="text-xs">
                  the conversation
                </a>
              </>
            )}
          </div>
          {c.draft ? (
            <div className="markdown">
              <Md>{c.draft.description}</Md>
            </div>
          ) : (
            <p className="m-0 text-sm text-muted">{r.state === "draft" ? "The agent is working on it." : "The agent sent no description."}</p>
          )}
          {c.draft && <InChangedStates states={c.draft.states} />}
          <div className="text-xs text-muted mono">
            {c.branch ?? "no branch yet"} · {short(c.base)}..{short(c.head)} · round {c.rounds}
            {c.worktree && ` · ${c.worktree}`}
          </div>
          {c.feedback && (
            <div className="text-sm">
              <span className="text-muted">Your last comment: </span>
              <span className="story-quote">{c.feedback}</span>
            </div>
          )}
          <div>
            <div className="mb-1 text-sm font-semibold">Checks</div>
            <Checks checks={c.checks} />
          </div>
          {(r.state === "review" || r.state === "pr" || r.state === "done") && <GoingLive />}
        </div>
      </Card>
      {c.source && c.base && c.head && c.base !== c.head && (
        <>
          <Card title="Contracts: before and after" right={<span className="text-xs text-muted">and the past runs they would have routed differently</span>}>
            <div className="pad">
              <ContractDiffView repo={c.source} from={c.base} to={c.head} />
            </div>
          </Card>
          <Card title="Code">
            <CodeDiff repo={c.source} from={c.base} to={c.head} />
          </Card>
        </>
      )}
    </>
  );
}

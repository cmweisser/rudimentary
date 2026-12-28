// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useState, type MouseEvent, type ReactNode } from "react";
import type { Json, Routine, StateContract, Visit } from "./api.ts";
import { OpenButton } from "./inspect.tsx";
import { duration } from "./names.ts";
import { to } from "./route.ts";
import { agentRuns, asked, edgeTaken, reasonText, startedBy, startedChildren, visitChanges, type AgentRun, type Asked, type FieldStep } from "./story.ts";
import { Badge, StateBadge } from "./ui.tsx";
import { Fields, Value } from "./value.tsx";

/** One visit of the story: what agents and people did, which exit it took and what it changed. How it came and where it went are the cards around it. */

export interface StoryCtx {
  title: (s: string | null) => string;
  contract: (state: string) => StateContract | null;
  /** Routines this one started, by id. */
  children: Map<string, Routine>;
  history: Map<string, FieldStep[]>;
  jump: (visit: number) => void;
  now: Json;
}

const time = (t: number) => new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="story-section">
      <div className="story-label">{label}</div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** "the checker approved the questions (approve)": an exit's label from the contract, with its name. */
export function ExitName({ exit, contract }: { exit: string; contract: StateContract | null }) {
  const label = contract?.exits.find((x) => x.name === exit)?.label;
  return (
    <span>
      {label ? <strong>{label}</strong> : null} <span className="value-chip font-mono">{exit}</span>
    </span>
  );
}

export function Came({ v, c }: { v: Visit; c: StoryCtx }) {
  if (v.enteredFrom === null) return <span>Started here{v.enteredBy ? <span className="text-muted"> · by {v.enteredBy}</span> : null}</span>;
  const from = c.contract(v.enteredFrom);
  const why = reasonText(v.enteredBecause, v.enteredExit, from);
  return (
    <span>
      From <button className="linkish !text-sm" onClick={() => c.jump(v.visit - 1)}>{c.title(v.enteredFrom)}</button>
      {v.enteredExit ? (
        <>
          {" "}
          through <ExitName exit={v.enteredExit} contract={from} />
        </>
      ) : null}
      {why && <span>: {why}</span>}
      {v.enteredBy !== "workflow" && <span className="text-warn"> · moved by {v.enteredBy}</span>}
    </span>
  );
}

const asRecord = (v: Json | undefined): Record<string, Json> | null => (v && typeof v === "object" && !Array.isArray(v) ? v : null);

/** What a result says of itself, by convention: its `verdict` or `outcome`. */
function verdictOf(v: Json | undefined): string | null {
  const r = asRecord(v);
  const x = r?.["verdict"] ?? r?.["outcome"];
  return typeof x === "string" ? x : null;
}

/** A result's own `summary`, when it has one. */
function summaryOf(v: Json | undefined): string | null {
  const x = asRecord(v)?.["summary"];
  return typeof x === "string" && x ? x : null;
}

function Agent({ a }: { a: AgentRun }) {
  const r = asRecord(a.result ?? undefined);
  const summary = summaryOf(r ?? undefined);
  const rest = r ? Object.fromEntries(Object.entries(r).filter(([k]) => k !== "summary")) : null;
  const verdict = verdictOf(r ?? undefined);
  const s = a.session;
  return (
    <li className="story-agent">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <strong>{a.role}</strong>
        {a.round && <span className="text-xs text-muted">round {a.round}</span>}
        {verdict && <span className="value-chip">{verdict}</span>}
        {s.status !== "ended" && <Badge status={s.status} />}
        {s.status === "ended" && a.result === null && (
          <span className="text-xs text-warn">{s.exitCode !== null && s.exitCode !== 0 ? `exited ${String(s.exitCode)} ` : ""}without a result</span>
        )}
        <span className="flex-1" />
        <OpenButton what={{ kind: "session", id: s.id, tab: "transcript" }} label="transcript" />
        <OpenButton what={{ kind: "session", id: s.id, tab: "prompt" }} label="prompt" />
      </div>
      <div className="truncate text-xs text-muted !max-w-full" title={s.description}>
        {s.description} · {s.profile}
        {s.model ? ` · ${s.model}` : ""}
      </div>
      {summary && (
        <div className="text-sm">
          <Value v={summary} />
        </div>
      )}
      {rest && Object.keys(rest).length > (verdict ? 1 : 0) && (
        <details className="text-sm">
          <summary className="cursor-pointer text-xs text-muted">all it sent back</summary>
          <Fields data={rest} depth={1} />
        </details>
      )}
      {a.documents.length > 0 && (
        <div className="flex flex-wrap gap-1 text-xs">
          {a.documents.map((d) => (
            <OpenButton key={`${d.name}@${String(d.version)}`} what={{ kind: "artifact", name: d.name, version: d.version }} label={`${d.name} v${String(d.version)}`} />
          ))}
        </div>
      )}
    </li>
  );
}

function AskedRow({ a }: { a: Asked }) {
  const open = a.item.status === "open";
  const href = a.item.kind === "input" ? to(`/answer/${a.item.id}`) : a.item.kind === "review" ? to(`/review/${a.item.id}`) : "#needs-you";
  return (
    <li>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="value-chip">{a.item.kind === "input" ? "questions" : a.item.kind}</span>
        <strong>{a.item.title}</strong>
        {open ? (
          <a href={href} className="text-sm text-warn" {...(href === "#needs-you" ? { onClick: jumpToNeedsYou } : {})}>
            waiting for you: {a.item.options.length ? a.item.options.join(" / ") : "answer"}
          </a>
        ) : a.item.status === "dismissed" ? (
          <span className="text-muted">dismissed</span>
        ) : (
          <span>
            → {a.decision ? <strong>{a.decision}</strong> : "answered"}
            {a.by && <span className="text-muted"> by {a.by}</span>}
          </span>
        )}
      </div>
      {a.comment && <div className="story-quote">{a.comment}</div>}
      {open && a.item.body && (
        <details className="text-sm">
          <summary className="cursor-pointer text-xs text-muted">what it says</summary>
          <Value v={a.item.body} />
        </details>
      )}
      {a.values !== null && typeof a.values === "object" && !Array.isArray(a.values) && (
        <details className="text-sm">
          <summary className="cursor-pointer text-xs text-muted">the answers</summary>
          <Fields data={a.values} depth={1} />
        </details>
      )}
    </li>
  );
}

function jumpToNeedsYou(e: MouseEvent) {
  e.preventDefault();
  document.getElementById("needs-you")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

export function Child({ id, c, v }: { id: string; c: StoryCtx; v: Visit }) {
  const r = c.children.get(id);
  const wait = v.waits.find((w) => w.kind === "routine" && w.key.endsWith(`:wait:${id}`));
  const value = wait?.result && typeof wait.result === "object" && !Array.isArray(wait.result) ? wait.result["value"] : undefined;
  const data = value && typeof value === "object" && !Array.isArray(value) ? value["data"] : undefined;
  return (
    <li>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <a href={to(`/routines/${id}`)}>{r?.title ?? id}</a>
        {r && <Badge status={r.status} />}
        {r && <span className="text-xs text-muted">{r.workflow} · in {r.stateTitle}</span>}
        {wait?.status === "pending" && <span className="text-xs text-warn">this visit waits for it</span>}
        {verdictOf(data) && <span className="value-chip">{verdictOf(data)}</span>}
      </div>
      {summaryOf(data) && (
        <div className="text-sm">
          <Value v={summaryOf(data)} />
        </div>
      )}
      {data && typeof data === "object" && !Array.isArray(data) && Object.keys(data).length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-xs text-muted">what it handed back</summary>
          <Fields data={data} depth={1} />
        </details>
      )}
    </li>
  );
}

/** Where a field's value came from: every visit that wrote it. */
function FieldTrail({ steps, c, here }: { steps: FieldStep[]; c: StoryCtx; here: number }) {
  return (
    <ol className="story-trail">
      {steps.map((s, i) => (
        <li key={i}>
          {s.visit === 0 ? (
            <span className="text-muted">at the start</span>
          ) : (
            <button className={`linkish ${s.visit === here ? "font-semibold" : ""}`} onClick={() => c.jump(s.visit)}>
              #{s.visit} {c.title(s.state)}
            </button>
          )}{" "}
          <span className="text-muted">{s.kind === "start" ? "" : s.kind}</span>
        </li>
      ))}
    </ol>
  );
}

function Changed({ v, c }: { v: Visit; c: StoryCtx }) {
  const changes = visitChanges(v, c.now);
  const [trail, setTrail] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  if (changes === null) return <span className="text-muted">The data was not kept for this visit.</span>;
  if (changes.length === 0) return <span className="text-muted">No data changed.</span>;
  // Closed, the fields it wrote as one chip with their names; open, each with its value and history.
  if (!open)
    return (
      <button type="button" className="fields-chip" aria-expanded={false} onClick={() => setOpen(true)} title={changes.map((ch) => `${ch.key} (${ch.kind === "added" ? "set" : ch.kind})`).join("\n")}>
        {changes.length} {changes.length === 1 ? "field" : "fields"} changed
        <span className="muted"> · {changes.slice(0, 4).map((ch) => ch.key).join(", ")}{changes.length > 4 ? ", …" : ""}</span>
      </button>
    );
  return (
    <ul className="story-changes">
      <li>
        <button type="button" className="linkish text-xs" aria-expanded onClick={() => setOpen(false)}>
          hide the {changes.length} {changes.length === 1 ? "field" : "fields"}
        </button>
      </li>
      {changes.map((ch) => (
        <li key={ch.key}>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-mono text-xs font-semibold">{ch.key}</span>
            <span className={`text-[10px] font-semibold uppercase ${ch.kind === "removed" ? "text-bad" : ch.kind === "added" ? "text-ok" : "text-warn"}`}>{ch.kind === "added" ? "set" : ch.kind}</span>
            {(c.history.get(ch.key)?.length ?? 0) > 1 && (
              <button className="linkish" onClick={() => setTrail(trail === ch.key ? null : ch.key)}>
                {trail === ch.key ? "hide history" : `history (${String(c.history.get(ch.key)?.length ?? 0)})`}
              </button>
            )}
          </div>
          {trail === ch.key && <FieldTrail steps={c.history.get(ch.key) ?? []} c={c} here={v.visit} />}
          <div className="story-value">{ch.kind === "removed" ? <span className="text-muted line-through">{short(ch.before)}</span> : <Value v={ch.after} depth={1} />}</div>
          {ch.kind === "changed" && ch.before !== undefined && <div className="text-xs text-muted">was: {short(ch.before)}</div>}
        </li>
      ))}
    </ul>
  );
}

function short(v: Json | undefined): string {
  if (v === undefined) return "(not set)";
  if (v === "" || v === null) return "empty";
  if (Array.isArray(v) && v.length === 0) return "none";
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 120 ? `${s.slice(0, 120)}…` : s;
}

/**
 * The edge the visit left by: its exit and label, and the reason in this
 * visit's own words. Not where it went (the next card) and not how it came
 * (the card above); who moved it, when that was not the workflow, is kept.
 */
function Took({ v, c }: { v: Visit; c: StoryCtx }) {
  const e = edgeTaken(v, c.contract(v.state));
  if (e === null) return null;
  return (
    <Section label="took">
      <span className="story-edge">
        {e.exit !== null ? (
          <>
            <span className="value-chip font-mono">{e.exit}</span>
            {e.label && <span className="text-muted"> {e.label}</span>}
          </>
        ) : (
          <span className={e.by ? "text-warn" : "text-muted"}>{e.by ? `moved by ${e.by}` : "moved on"}</span>
        )}
        {e.why && <span> — {e.why}</span>}
        {e.exit !== null && e.by && <span className="text-warn"> · by {e.by}</span>}
      </span>
    </Section>
  );
}

export function VisitCard({ v, c, nth, flash }: { v: Visit; c: StoryCtx; nth: number; flash: boolean }) {
  const contract = c.contract(v.state);
  const agents = agentRuns(v, contract);
  const questions = asked(v);
  const kids = startedChildren(v);
  const errors = v.history.filter((h) => h.kind === "error" || h.kind === "retry");
  const end = v.leftAt ?? v.endedAt;
  const started = startedBy(v);
  return (
    <article id={`visit-${String(v.visit)}`} className={`story-visit ${v.current && end === null ? "story-current" : ""} ${flash ? "story-flash" : ""}`}>
      <header className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-mono text-xs text-muted">#{v.visit}</span>
        <StateBadge name={v.state} title={c.title(v.state)} />
        {nth > 1 && <span className="text-xs text-warn">↺ {ordinal(nth)} time here</span>}
        {contract && <span className="text-xs text-muted">{contract.kind === "state" ? "" : contract.kind}{contract.agent ? ` · ${contract.agent.role}` : ""}</span>}
        <span className="flex-1" />
        <span className="text-xs text-muted" title={new Date(v.enteredAt).toLocaleString()}>
          {time(v.enteredAt)} · {end === null ? `${duration(Date.now() - v.enteredAt)} so far` : duration(end - v.enteredAt)}
        </span>
      </header>
      {started !== null && (
        <Section label="started">
          <span className="text-muted">{started ? `by ${started}` : "here"}</span>
        </Section>
      )}
      {agents.length > 0 && (
        <Section label="agents">
          <ul className="story-list">
            {agents.map((a) => (
              <Agent key={a.session.id} a={a} />
            ))}
          </ul>
        </Section>
      )}
      {kids.length > 0 && (
        <Section label="started">
          <ul className="story-list">
            {kids.map((id) => (
              <Child key={id} id={id} c={c} v={v} />
            ))}
          </ul>
        </Section>
      )}
      {questions.length > 0 && (
        <Section label="asked">
          <ul className="story-list">
            {questions.map((a) => (
              <AskedRow key={a.item.id} a={a} />
            ))}
          </ul>
        </Section>
      )}
      {errors.length > 0 && (
        <Section label="trouble">
          <ul className="story-list">
            {errors.map((h) => (
              <li key={h.id} className={h.kind === "error" ? "text-bad" : "text-warn"}>
                <span className="value-chip">{h.kind}</span> <Value v={h.message} />
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Took v={v} c={c} />
      <Section label="data">
        <Changed v={v} c={c} />
      </Section>
    </article>
  );
}

function ordinal(n: number): string {
  return n === 2 ? "2nd" : n === 3 ? "3rd" : `${String(n)}th`;
}

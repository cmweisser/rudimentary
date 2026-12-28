// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useEffect, useState, type ReactNode } from "react";
import { api, type Attention, type Json, type JsonSchema, type Overview, type ReviewSpec, type Routine, type Session } from "./api.ts";
import { decisionCard } from "./decisions.ts";
import { DecisionView, OptionCards } from "./decide.tsx";
import { answerKey, clearDraft, pruneAnswerDrafts } from "./drafts.ts";
import { JsonForm } from "./forms.tsx";
import { Age, askIcon, Glyph, Icon } from "./glyph.tsx";
import { Md } from "./rich.tsx";
import { ReviewPage } from "./review.tsx";
import { to } from "./route.ts";
import { SpaceTag } from "./space.tsx";
import { ago, Card, copyText, useAction, useLive } from "./ui.tsx";
import { askKind, decisionIntro, leadOf, optionNotes } from "./vocab.ts";

/**
 * What needs you, one row each: a glyph for what it asks (read, answer,
 * decide, a failure), the title, one meta line, its age and one action.
 * Decisions and failures open in place; reviews and questions have pages.
 */

/* ---------------------------------------------------------------- rows */

function questionCount(item: Attention): number {
  const spec = (item.spec ?? {}) as { schema?: JsonSchema };
  return Object.keys(spec.schema?.properties ?? {}).length;
}

const plural = (n: number, one: string, many = `${one}s`) => `${String(n)} ${n === 1 ? one : many}`;

/** The line under the title: space, workflow, the link the body starts with, and what is asked, in a few words. */
function Meta({ item, children }: { item: Attention; children?: ReactNode }) {
  const lead = item.kind === "review" ? null : leadOf(item.body).link;
  return (
    <div className="row-meta">
      <SpaceTag space={item.routine?.space} />
      {item.routine && (
        <a href={to(`/routines/${item.routine.id}`)} className="row-meta-link">
          {item.routine.workflow}
        </a>
      )}
      {lead && (
        <a href={lead.href} target="_blank" rel="noreferrer" className="row-meta-link" onClick={(e) => e.stopPropagation()}>
          <Icon name="link" size={12} />
          {lead.label}
        </a>
      )}
      {children}
    </div>
  );
}

/** What a review, a question set or a decision says about itself, for the meta line. */
function detail(item: Attention): ReactNode {
  switch (item.kind) {
    case "review": {
      const spec = item.spec as unknown as ReviewSpec;
      const prev = spec.previous;
      return (
        <span>
          <Icon name="file" size={12} /> {spec.document} v{spec.version} · {plural(item.body.split("\n").length, "line")}
          {prev && ` · ${String(prev.replies.length)} of ${String(prev.review?.threads.length ?? 0)} earlier comments answered`}
        </span>
      );
    }
    case "input": {
      const text = leadOf(item.body).text;
      return <span>{plural(questionCount(item), "question")}{text && ` · ${text}`}</span>;
    }
    case "approval": {
      const card = decisionCard(item.spec);
      const text = card ? "" : leadOf(item.body).text;
      return text ? (
        <span className="warn">
          <Icon name="alert" size={12} /> {text}
        </span>
      ) : null;
    }
    case "failure":
      return <span className="error">{item.body.split("\n").find((l) => l.trim())?.replace(/[*_`#]/g, "").slice(0, 160)}</span>;
  }
}

/**
 * One item that needs you. Reviews and questions link to their pages; a
 * decision or a failure opens below the row. `open` starts it open (on the
 * routine's page); `bare` leaves out the action (the form is right below).
 */
export function AttentionRow({ item, open: initially = false, bare = false }: { item: Attention; open?: boolean; bare?: boolean }) {
  const [open, setOpen] = useState(initially);
  const k = askKind(item.kind);
  const title = item.routine ? (
    <a className="row-title" href={to(`/routines/${item.routine.id}`)}>
      {item.title}
    </a>
  ) : (
    <span className="row-title">{item.title}</span>
  );
  const card = item.kind === "approval" ? decisionCard(item.spec) : null;
  const options = card ? card.options.length : item.options.length;
  const action = bare ? null : item.kind === "review" ? (
    <a className="button primary" href={to(`/review/${item.id}`)}>
      Review
    </a>
  ) : item.kind === "input" ? (
    <a className="button" href={to(`/answer/${item.id}`)}>
      Answer {questionCount(item)}
    </a>
  ) : (
    <button type="button" className={open ? "on" : ""} aria-expanded={open} onClick={() => setOpen(!open)}>
      {item.kind === "failure" ? "Fix" : `Decide · ${String(options)}`}
      <Icon name={open ? "up" : "down"} size={13} />
    </button>
  );
  return (
    <article className={`inbox-row ${open ? "open" : ""}`}>
      <Glyph tone={k === "failed" ? "bad" : "ask"} icon={askIcon(k)} title={k === "failed" ? "failed" : k} />
      <div className="row-main">
        {title}
        <Meta item={item}>{detail(item)}</Meta>
      </div>
      <Age at={item.createdAt} />
      {action && <span className="row-action">{action}</span>}
      {open && (
        <div className="row-open">
          {item.kind === "failure" ? <FailureBody item={item} /> : card ? <DecisionView card={card} itemId={item.id} routineId={item.routineId} /> : <PlainDecision item={item} />}
        </div>
      )}
    </article>
  );
}

/** A plain approval (`wait.approval`): the options as cards, each with what the body says it does; the rest of the body above. */
function PlainDecision({ item }: { item: Attention }) {
  const { notes, rest: body } = optionNotes(item.body, item.options);
  const rest = decisionIntro(body);
  return (
    <div className="flex flex-col gap-3">
      {rest && (
        <div className="markdown">
          <Md>{rest}</Md>
        </div>
      )}
      <OptionCards itemId={item.id} options={item.options.map((o) => ({ name: o, label: o, consequence: notes[o] ?? "" }))} primary={(o) => o.startsWith("approve")} />
    </div>
  );
}

function FailureBody({ item }: { item: Attention }) {
  const [run, error, busy] = useAction();
  const id = item.routineId ?? "";
  return (
    <div className="flex flex-col gap-3">
      <div className="markdown">
        <Md>{item.body}</Md>
      </div>
      <div className="row">
        <button disabled={busy} className="primary" onClick={() => run(() => api(`/api/routines/${id}/retry`, {}))}>
          retry
        </button>
        <button
          disabled={busy}
          title="enter the state anew: a new visit, nothing reused, its agents start afresh (retry keeps the visit's steps, so a failed agent session is the same one again)"
          onClick={() => run(() => api(`/api/routines/${id}/rerun`, {}))}
        >
          run again from scratch
        </button>
        <button disabled={busy} onClick={() => run(() => api(`/api/routines/${id}/cancel`, {}))}>
          cancel routine
        </button>
        {error && <span className="error">{error}</span>}
      </div>
    </div>
  );
}

/** An agent session that asked for you: switch to it with the attach command. */
export function SessionRow({ s }: { s: Session & { routine: Routine | null } }) {
  const [copied, setCopied] = useState(false);
  return (
    <article className="inbox-row">
      <Glyph tone="run" title="an agent asks for you" />
      <div className="row-main">
        {s.routine ? (
          <a className="row-title" href={to(`/routines/${s.routine.id}`)}>
            {s.attention ?? s.description}
          </a>
        ) : (
          <span className="row-title">{s.attention ?? s.description}</span>
        )}
        <div className="row-meta">
          <SpaceTag space={s.routine?.space} />
          {s.routine && <span>{s.routine.title}</span>}
          <span>{s.description}</span>
        </div>
      </div>
      {s.attentionAt !== null ? <Age at={s.attentionAt} /> : <span />}
      {s.attachHint && (
        <span className="row-action">
          <button type="button" title={s.attachHint} onClick={() => void copyText(s.attachHint ?? "").then((ok) => ok && (setCopied(true), setTimeout(() => setCopied(false), 1200)))}>
            <Icon name={copied ? "check" : "terminal"} size={13} />
            {copied ? "copied" : "attach"}
          </button>
        </span>
      )}
    </article>
  );
}

/* ------------------------------------------------- questions and reviews */

/** The questions themselves, with the context they came with: on the answer page and the routine's page. */
export function InputForm({ item, onDone, pad = true }: { item: Attention; onDone?: () => void; pad?: boolean }) {
  const [run, error, busy] = useAction();
  const spec = (item.spec ?? {}) as { schema?: JsonSchema; initial?: Json };
  return (
    <>
      <JsonForm
        schema={spec.schema ?? {}}
        numbered
        pad={pad}
        {...(spec.initial === undefined || spec.initial === null ? {} : { initial: spec.initial })}
        submit="send answers"
        busy={busy}
        storageKey={answerKey(item.id)}
        onSubmit={(values) =>
          run(async () => {
            await api(`/api/attention/${item.id}/resolve`, { values });
            // Only once the answers are in: a failed send keeps them for another try.
            clearDraft(answerKey(item.id));
            onDone?.();
          })
        }
      />
      {error && <p className="error">{error}</p>}
    </>
  );
}

/** Where questions are answered: the context beside (or above) the form. */
export function AnswerRoute({ id }: { id: string }) {
  const { data, error } = useLive<Overview["attention"]>("/api/attention");
  const [item, setItem] = useState<Attention | null>(null);
  const [sent, setSent] = useState(false);
  // On a phone the context would push the questions off screen: start it closed there.
  const [contextOpen] = useState(() => typeof matchMedia !== "function" || matchMedia("(min-width: 1024px)").matches);
  const found = data?.items.find((i) => i.id === id);
  // Hold the item while answering, so a refresh does not reset the form.
  useEffect(() => {
    if (found && !item) setItem(found);
  }, [found, item]);
  // Unscoped, this is every open item: saved answers for anything else are stale.
  useEffect(() => {
    if (data) pruneAnswerDrafts(data.items.map((i) => i.id));
  }, [data]);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  if (sent)
    return (
      <p className="pad">
        Answers sent. <a href={to("/")}>Back to the dashboard</a>
      </p>
    );
  if (!item)
    return (
      <p className="pad">
        These questions have been answered or withdrawn. <a href={to("/")}>Back to the dashboard</a>
      </p>
    );
  const n = questionCount(item);
  return (
    <>
      <div className="page-head">
        <a href={to("/")} className="muted">
          ← dashboard
        </a>
        <h1>{item.title}</h1>
        {item.routine && (
          <div className="text-sm text-muted">
            <a href={to(`/routines/${item.routine.id}`)}>{item.routine.title}</a> · {item.routine.workflow} · asked {ago(item.createdAt)}
          </div>
        )}
      </div>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        {item.body && (
          <section className="card lg:sticky lg:top-16">
            <details open={contextOpen} className="group">
              <summary className="flex cursor-pointer list-none items-center justify-between border-b border-line px-3.5 py-2.5 text-sm font-semibold">
                Context
                <span className="text-xs font-normal text-muted group-open:hidden">show</span>
                <span className="hidden text-xs font-normal text-muted group-open:inline">hide</span>
              </summary>
              <div className="markdown m-3 max-h-[70vh] lg:max-h-[calc(100vh-9rem)]">
                <Md>{item.body}</Md>
              </div>
            </details>
          </section>
        )}
        <Card title={plural(n, "question")}>
          <InputForm item={item} onDone={() => setSent(true)} />
        </Card>
      </div>
    </>
  );
}

export function ReviewRoute({ id }: { id: string }) {
  const { data, error } = useLive<Overview["attention"]>("/api/attention");
  const [item, setItem] = useState<Attention | null>(null);
  const found = data?.items.find((i) => i.id === id);
  // Keep the page stable while the reviewer works: take the item once, not on every refresh.
  useEffect(() => {
    if (found && !item) setItem(found);
  }, [found, item]);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  if (!item)
    return (
      <p className="pad">
        This review has been answered or withdrawn. <a href={to("/")}>Back to the dashboard</a>
      </p>
    );
  return <ReviewPage item={item} />;
}

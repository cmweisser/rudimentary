// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { api, type AgentChoices, type AgentOverride, type AgentOverrides, type AgentSlot, type RoutineDetail } from "./api.ts";
import { effective, harnessesFor, overrideValue, parseOverride, ranBySlot, visitStates, withOverride, type Ran } from "./agents.ts";
import { Icon } from "./glyph.tsx";
import { useAction } from "./ui.tsx";

/**
 * Choosing another harness and model for a routine's agents: on the start
 * form, and on a running routine (its Agents tab), where agents started
 * from then on take the choice. Agents are listed by state, each with what
 * it runs on; choices show only while editing.
 */

/** What agents of `workflow` may switch to, fetched once. */
export function useAgentChoices(workflow: string): { choices: AgentChoices | null; error: string | null } {
  const [state, setState] = useState<{ choices: AgentChoices | null; error: string | null }>({ choices: null, error: null });
  useEffect(() => {
    let live = true;
    api<AgentChoices>(`/api/agent-choices?workflow=${encodeURIComponent(workflow)}`).then(
      (choices) => live && setState({ choices, error: null }),
      (e: unknown) => live && setState({ choices: null, error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      live = false;
    };
  }, [workflow]);
  return state;
}

const modelName = (m: string | null) => (m === null || m === "default" ? "default model" : m);

/** What an agent runs on, as a pill: muted as declared, accented when chosen. */
function Setup({ harness, model, chosen, title }: { harness: string; model: string | null; chosen?: boolean; title?: string }) {
  return (
    <span className={`agent-setup ${chosen ? "chosen" : ""}`} title={title}>
      {harness} <span className="sep">·</span> {modelName(model)}
    </span>
  );
}

/** One compact select: unchanged, then each harness's models. */
function Choice({ value, harnesses, choices, none, onChange, label }: { value: string; harnesses: string[] | null; choices: AgentChoices; none: string; onChange: (v: string) => void; label: string }) {
  const offered = choices.harnesses.filter((h) => harnesses === null || harnesses.includes(h.name));
  return (
    <select className={`agent-select ${value ? "set" : ""}`} value={value} aria-label={label} onChange={(e) => onChange(e.target.value)}>
      <option value="">{none}</option>
      {offered.map((h) => (
        <optgroup key={h.name} label={h.name}>
          {h.models.map((m) => (
            <option key={m} value={`${h.name}/${m}`}>
              {h.name} · {modelName(m)}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** A profile's harness, from the runner's profiles (the profile's own name when unknown). */
const harnessOf = (choices: AgentChoices, profile: string) => choices.profiles.find((p) => p.name === profile)?.harness ?? profile;

/** States in order, each with its agents; a child workflow's under its own heading. */
function byState(slots: readonly AgentSlot[]): { heading: string; slots: AgentSlot[] }[] {
  const out: { heading: string; slots: AgentSlot[] }[] = [];
  for (const s of slots) {
    const heading = s.via ? `${s.workflow} › ${s.stateTitle}` : s.stateTitle;
    const last = out.at(-1);
    if (last?.heading === heading) last.slots.push(s);
    else out.push({ heading, slots: [s] });
  }
  return out;
}

function AgentLine({ s, choices, value, editing, ran, onSet }: { s: AgentSlot; choices: AgentChoices; value: AgentOverrides; editing: boolean; ran: Ran[] | undefined; onSet: (o: AgentOverride | null) => void }) {
  const own = harnessesFor(s, choices);
  const e = effective(s, value);
  // A choice that cannot reach this agent: a harness its family lacks.
  const reaches = e.override !== null && own.includes(e.override.harness);
  const declared = <Setup harness={harnessOf(choices, s.profile)} model={s.model} title={`declared: ${s.profile} · ${modelName(s.model)}`} />;
  let now: ReactNode = declared;
  let note: ReactNode = null;
  if (e.override && reaches) {
    now = <Setup harness={e.override.harness} model={e.override.model} chosen title={e.from === "*" ? "chosen for every agent" : "chosen for this agent"} />;
    const same = harnessOf(choices, s.profile) === e.override.harness && modelName(s.model) === modelName(e.override.model);
    const parts = [
      same ? "as declared" : `was ${harnessOf(choices, s.profile)} · ${modelName(s.model)}`,
      e.from === "*" ? "every agent" : null,
      s.continues ? `if ${s.continues} runs on ${e.override.harness}` : null,
    ].filter(Boolean);
    note = <span className="text-muted">{parts.join(" · ")}</span>;
  } else if (e.override) {
    note = <span className="text-muted">no {e.override.harness} profile: stays as declared</span>;
  }
  return (
    <div className="agent-line">
      <div className="agent-who">
        <span className="font-medium">{s.label ?? s.role}</span>
        {s.continues && (
          <span className="agent-tag" title={`It continues ${s.continues}'s conversation, so it stays on that conversation's harness: a choice for another harness does not reach it, a model for the same one does.`}>
            <Icon name="repeat" size={11} /> follows {s.continues}
          </span>
        )}
        {s.does && <span className="agent-does">{s.does}</span>}
      </div>
      <div className="agent-now">
        {now}
        {note && <div className="text-xs">{note}</div>}
        {ran && ran.length > 0 && (
          <div className="text-xs text-muted">
            ran{" "}
            {ran.map((r, i) => (
              <Fragment key={i}>
                {i > 0 && ", "}
                {harnessOf(choices, r.profile)} · {modelName(r.model)} ×{r.count}
              </Fragment>
            ))}
          </div>
        )}
      </div>
      {editing && (
        <div className="agent-pick">
          {own.length === 0 ? (
            <span className="text-xs text-muted" title={`its profile ${s.profile} is not one the runner offers choices for`}>
              fixed
            </span>
          ) : (
            <Choice value={overrideValue(value[s.key])} harnesses={own} choices={choices} none={value["*"] ? "as for every agent" : "as declared"} onChange={(v) => onSet(parseOverride(v))} label={`${s.stateTitle} ${s.label ?? s.role}`} />
          )}
        </div>
      )}
    </div>
  );
}

/** Every agent of the workflow, by state, with what it runs on; with `editing`, a choice each and one for all. */
export function AgentPicker({ choices, value, onChange, editing, ran }: { choices: AgentChoices; value: AgentOverrides; onChange: (v: AgentOverrides) => void; editing: boolean; ran?: Map<string, Ran[]> }) {
  const set = (key: string, o: AgentOverride | null) => onChange(withOverride(value, key, o));
  const all = value["*"];
  return (
    <div className="agent-picker">
      {(editing || all) && (
        <div className="agent-all">
          <span className="font-medium">Every agent</span>
          <span className="text-xs text-muted">a choice below wins over this</span>
          <span className="flex-1" />
          {editing ? (
            <Choice value={overrideValue(all)} harnesses={null} choices={choices} none="as declared" onChange={(v) => set("*", parseOverride(v))} label="every agent" />
          ) : (
            all && <Setup harness={all.harness} model={all.model} chosen />
          )}
        </div>
      )}
      {byState(choices.slots).map((g) => (
        <section key={g.heading} className="agent-group">
          <h4>{g.heading}</h4>
          {g.slots.map((s) => (
            <AgentLine key={s.key} s={s} choices={choices} value={value} editing={editing} ran={ran?.get(s.key)} onSet={(o) => set(s.key, o)} />
          ))}
        </section>
      ))}
    </div>
  );
}

/** For the start form: the agents section, folded until opened. */
export function StartAgents({ workflow, value, onChange }: { workflow: string; value: AgentOverrides; onChange: (v: AgentOverrides) => void }) {
  const { choices, error } = useAgentChoices(workflow);
  const [open, setOpen] = useState(false);
  if (error) return <p className="error text-sm">agents: {error}</p>;
  if (!choices || choices.slots.length === 0 || choices.harnesses.length === 0) return null;
  const n = Object.keys(value).length;
  return (
    <div className="flex flex-col gap-2">
      <button type="button" className="agent-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="bot" size={15} />
        <span className="text-[15px]">Agents and models</span>
        <span className="text-xs text-muted">{n ? `${String(n)} changed` : `as the workflow declares · ${String(choices.slots.length)} agents`}</span>
        <span className="text-muted">{open ? "▾" : "▸"}</span>
      </button>
      {open && <AgentPicker choices={choices} value={value} onChange={onChange} editing />}
    </div>
  );
}

/** A routine's Agents tab: each agent, what it runs on and ran on, changeable while the routine runs. */
export function AgentsTab({ d }: { d: RoutineDetail }) {
  const r = d.routine;
  const { choices, error } = useAgentChoices(r.workflow);
  const [draft, setDraft] = useState<AgentOverrides | null>(null);
  const [run, actionError, busy] = useAction();
  if (error) return <p className="error">{error}</p>;
  if (!choices) return <p className="muted">Loading…</p>;
  const running = r.status === "active" || r.status === "failed";
  const current = r.agentOverrides;
  const n = Object.keys(current).length;
  const editing = draft !== null;
  const ran = ranBySlot(d.sessions, visitStates(d.history, r.visit));
  const save = () =>
    run(async () => {
      await api(`/api/routines/${r.id}/agents`, { agents: draft ?? {} });
      setDraft(null);
    });
  if (choices.slots.length === 0) return <p className="muted pad">The workflow declares no agents.</p>;
  return (
    <section className="card">
      <header className="agents-head">
        <div>
          <h2>Agents and models</h2>
          <p className="text-xs text-muted">
            {n ? `${String(n)} choice${n === 1 ? "" : "s"} apart from what the workflow declares` : "As the workflow declares"}
            {running ? ". A change reaches agents that start after it; running and finished ones keep theirs." : "."}
          </p>
        </div>
        <span className="flex-1" />
        {editing ? (
          <>
            {actionError && <span className="error text-sm">{actionError}</span>}
            <button className="ghost" onClick={() => setDraft(null)}>
              cancel
            </button>
            {Object.keys(draft).length > 0 && (
              <button className="ghost" onClick={() => setDraft({})}>
                reset all
              </button>
            )}
            <button className="primary" disabled={busy} onClick={save}>
              save
            </button>
          </>
        ) : (
          running && (
            <button className="primary" onClick={() => setDraft({ ...current })}>
              change
            </button>
          )
        )}
      </header>
      <AgentPicker choices={choices} value={draft ?? current} onChange={setDraft} editing={editing} ran={ran} />
    </section>
  );
}

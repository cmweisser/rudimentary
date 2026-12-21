import { useEffect, useState } from "react";
import { api, type AgentChoices, type AgentOverrides, type AgentSlot, type RoutineDetail } from "./api.ts";
import { effective, harnessesFor, overrideValue, parseOverride, withOverride } from "./agents.ts";
import { CONTROL } from "./forms.tsx";
import { Card, useAction } from "./ui.tsx";

/**
 * Choosing another harness and model for a routine's agents: on the start
 * form, and on a running routine, where agents started from then on take
 * the choice. Each agent the workflow declares (its lanes' too) can be
 * switched, or every agent at once.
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

/** One select: "as declared" (or "as for every agent"), then each harness's models. */
function Choice({ value, harnesses, choices, none, onChange, disabled }: { value: string; harnesses: string[] | null; choices: AgentChoices; none: string; onChange: (v: string) => void; disabled?: boolean }) {
  const offered = choices.harnesses.filter((h) => harnesses === null || harnesses.includes(h.name));
  return (
    <select className={`${CONTROL} !py-1 text-sm`} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">{none}</option>
      {offered.map((h) => (
        <optgroup key={h.name} label={h.name}>
          {h.models.map((m) => (
            <option key={m} value={`${h.name}/${m}`}>
              {h.name} · {m === "default" ? "its default model" : m}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

const slotName = (s: AgentSlot) => s.label ?? s.role;

/** The table of agents with a choice each, and one for every agent. */
export function AgentPicker({ choices, value, onChange, disabled }: { choices: AgentChoices; value: AgentOverrides; onChange: (v: AgentOverrides) => void; disabled?: boolean }) {
  const set = (key: string, v: string) => onChange(withOverride(value, key, parseOverride(v)));
  const all = value["*"];
  return (
    <table className="agent-picker">
      <tbody>
        <tr>
          <td>
            <strong>Every agent</strong>
            <div className="text-xs text-muted">unless one is set below</div>
          </td>
          <td />
          <td>
            <Choice value={overrideValue(all)} harnesses={null} choices={choices} none="as declared" onChange={(v) => set("*", v)} disabled={disabled ?? false} />
          </td>
        </tr>
        {choices.slots.map((s) => {
          const own = harnessesFor(s, choices);
          const e = effective(s, value);
          const viaAll = e.from === "*" && e.override !== null;
          return (
            <tr key={s.key}>
              <td>
                <span className="text-muted">{s.via ? `${s.workflow} › ` : ""}{s.stateTitle} · </span>
                <strong>{slotName(s)}</strong>
                {s.continues && <div className="text-xs text-muted">continues {s.continues}&apos;s conversation: a harness it did not run on does not apply</div>}
                {own.length === 0 && <div className="text-xs text-muted">its profile {s.profile} offers no choices</div>}
              </td>
              <td className="mono text-xs whitespace-nowrap">
                <span className={e.override && !s.continues ? "line-through text-muted" : ""}>
                  {s.profile} · {s.model ?? "default"}
                </span>
                {e.override && !s.continues && viaAll && <div className="agent-ran-other">{overrideValue(e.override)} (every agent)</div>}
                {e.override && s.continues && (
                  <div className="text-muted">
                    {overrideValue(e.override)}
                    {viaAll ? " (every agent)" : ""}, if its conversation is on {e.override.harness}
                  </div>
                )}
                {viaAll && e.override && !own.includes(e.override.harness) && <div className="text-muted">no {e.override.harness} profile: stays as declared</div>}
              </td>
              <td>
                <Choice value={overrideValue(value[s.key])} harnesses={own} choices={choices} none={all ? "as for every agent" : "as declared"} onChange={(v) => set(s.key, v)} disabled={(disabled ?? false) || own.length === 0} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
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
      <button type="button" className="ghost self-start !px-0 text-[15px]" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "▾" : "▸"} agents and models{" "}
        <span className="text-xs text-muted">{n ? `${String(n)} changed` : `as declared (${String(choices.slots.length)} agents)`}</span>
      </button>
      {open && <AgentPicker choices={choices} value={value} onChange={onChange} />}
    </div>
  );
}

/** On a routine: its agents and what they run on, changeable while it runs. */
export function AgentsPanel({ d }: { d: RoutineDetail }) {
  const r = d.routine;
  const { choices, error } = useAgentChoices(r.workflow);
  const [draft, setDraft] = useState<AgentOverrides | null>(null);
  const [run, actionError, busy] = useAction();
  if (error || !choices || choices.slots.length === 0) return null;
  const running = r.status === "active" || r.status === "failed";
  const current = r.agentOverrides;
  const n = Object.keys(current).length;
  const editing = draft !== null;
  const save = () =>
    run(async () => {
      await api(`/api/routines/${r.id}/agents`, { agents: draft ?? {} });
      setDraft(null);
    });
  return (
    <Card
      title="Agents and models"
      right={
        <span className="text-xs text-muted">
          {n ? `${String(n)} override${n === 1 ? "" : "s"}` : "as the workflow declares"}
          {running && !editing && (
            <button className="ghost ml-2 !px-2 !py-0" onClick={() => setDraft({ ...current })}>
              change
            </button>
          )}
        </span>
      }
    >
      <div className="px-4 py-3">
        {editing && <p className="mb-2 text-sm text-muted">Agents started after you save take the new choice; those running or done keep theirs.</p>}
        <AgentPicker choices={choices} value={draft ?? current} onChange={setDraft} disabled={!editing} />
        {editing && (
          <div className="mt-3 flex gap-2">
            <button className="primary" disabled={busy} onClick={save}>
              save
            </button>
            <button className="ghost" onClick={() => setDraft(null)}>
              cancel
            </button>
            {actionError && <span className="error text-sm">{actionError}</span>}
          </div>
        )}
      </div>
    </Card>
  );
}

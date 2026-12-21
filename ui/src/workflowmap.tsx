import { useEffect, useState } from "react";
import { api, type AgentsSeen, type Workflow } from "./api.ts";
import { agentsLine, type Focus, KindTag, type Seen, StateCard, StateChip } from "./contract.tsx";
import { DataFlow } from "./dataflow.tsx";
import { contractOf, exitNames, fieldFlow, marksFor } from "./flow.ts";
import { type Highlight, StateMap } from "./statemap.tsx";
import { AskLink } from "./asklink.tsx";

/**
 * The workflow page's map, with what it lets you open under it: a state's
 * card (click a state) and the data flow. The state and the field shown are
 * kept in the URL (`?state=…&field=…`), so a link opens the same view.
 */

type Tab = "state" | "flow";

function query(): URLSearchParams {
  return new URLSearchParams(location.hash.split("?")[1] ?? "");
}

function keepInUrl(state: string | null, field: string | null) {
  const q = new URLSearchParams();
  if (state) q.set("state", state);
  if (field) q.set("field", field);
  const base = location.hash.split("?")[0] ?? "";
  const next = q.size ? `${base}?${q.toString()}` : base;
  if (next !== location.hash) history.replaceState(null, "", next || "#");
}

/** Before a state is picked: every state, what it is, the agents it ran and what it does, each opening its card. */
function StateIndex({ wf, focus, seen }: { wf: Workflow; focus: Focus; seen: Seen }) {
  return (
    <div className="px-4 py-3">
      <p className="mb-2 text-sm text-muted">
        Click a state, here or on the map, for its card: what it does, the agents it runs with their models and prompts, each way out, and the data it reads and writes.
      </p>
      <table className="state-index">
        <tbody>
          {wf.states.map((s) => (
            <tr key={s.name}>
              <td>
                <StateChip wf={wf} name={s.name} focus={focus} />
              </td>
              <td>
                <KindTag s={s} />
              </td>
              <td>
                {s.description && <div className="text-sm text-muted">{s.description}</div>}
                <div className="text-xs">{agentsLine(seen.data, s.name)}</div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The agents the workflow's latest routines started, fetched once per workflow (it reads every session's prompt). */
function useAgentsSeen(workflow: string): Seen {
  const [seen, setSeen] = useState<Seen>({ data: null, error: null });
  useEffect(() => {
    let live = true;
    setSeen({ data: null, error: null });
    api<AgentsSeen>(`/api/workflows/${encodeURIComponent(workflow)}/agents`).then(
      (data) => live && setSeen({ data, error: null }),
      (e: unknown) => live && setSeen({ data: null, error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      live = false;
    };
  }, [workflow]);
  return seen;
}

export function WorkflowMap({ wf }: { wf: Workflow }) {
  const [selected, setSelected] = useState<string | null>(() => query().get("state"));
  const [pinned, setPinned] = useState<string | null>(() => query().get("field"));
  const [tab, setTab] = useState<Tab>(() => (query().get("field") && !query().get("state") ? "flow" : "state"));
  const [hoverState, setHoverState] = useState<string | null>(null);
  const [hoverField, setHoverField] = useState<string | null>(null);
  const seen = useAgentsSeen(wf.name);
  useEffect(() => keepInUrl(selected, tab === "flow" ? pinned : null), [selected, pinned, tab]);
  // A link to this page with another state or field (pasted, or the back button) opens that one.
  useEffect(() => {
    const follow = () => {
      const q = query();
      setSelected(q.get("state"));
      setPinned(q.get("field"));
      setTab(q.get("field") && !q.get("state") ? "flow" : "state");
    };
    addEventListener("hashchange", follow);
    return () => removeEventListener("hashchange", follow);
  }, []);

  const select = (name: string | null) => {
    setSelected(name);
    if (name) setTab("state");
  };
  const focus: Focus = {
    selectState: select,
    hoverState: setHoverState,
    hoverField: setHoverField,
    pickField: (key) => {
      setPinned(key);
      setTab("flow");
    },
    field: pinned,
  };
  // What the map shows: a state pointed at, else a field pointed at or kept, else the selected state.
  const field = hoverState ? null : (hoverField ?? (tab === "flow" ? pinned : null));
  const lit = hoverState ?? (field ? null : selected);
  const highlight: Highlight = lit ? { kind: "state", name: lit } : null;
  const marks = field ? marksFor(wf, field) : undefined;
  const contracted = wf.states.filter((s) => contractOf(s)).length;
  const fields = fieldFlow(wf).length;
  const agentCounts = new Map<string, number>();
  for (const a of seen.data?.agents ?? []) agentCounts.set(a.state, (agentCounts.get(a.state) ?? 0) + 1);

  return (
    <>
      <StateMap
        wf={wf}
        current={wf.initial}
        status="initial"
        legend
        highlight={highlight}
        selected={selected}
        onSelectState={select}
        onHoverState={setHoverState}
        exitLabel={(from, to) => exitNames(wf, from, to).join(" · ") || undefined}
        agents={agentCounts}
        {...(marks ? { marks } : {})}
      />
      {/* Always there, so pointing at a field does not push the badges away from the pointer. */}
      <p className="map-legend px-4 pb-2 text-xs text-muted" aria-live="polite">
        {marks ? (
          <>
            <span className="font-mono">{field}</span>: <span className="flow-write font-semibold">written</span> and <span className="flow-read font-semibold">read</span> by the states marked
            {marks.size === 0 ? " (none: no contract names it)" : ""}.
          </>
        ) : (
          "Point at a field to mark the states that write and read it."
        )}
      </p>
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === "state"} className={tab === "state" ? "primary" : "ghost"} onClick={() => setTab("state")}>
          state card
        </button>
        <button role="tab" aria-selected={tab === "flow"} className={tab === "flow" ? "primary" : "ghost"} onClick={() => setTab("flow")}>
          data flow <span className="text-xs opacity-75">({fields} fields)</span>
        </button>
        <span className="ml-auto self-center text-xs text-muted">
          {tab === "flow" && pinned && <AskLink context={{ workflow: wf.name, field: pinned }} className="mr-3" label={`ask about ${pinned}`} />}
          {contracted} of {wf.states.length} states declare a contract
        </span>
      </div>
      {tab === "flow" ? (
        <DataFlow wf={wf} focus={focus} selected={selected} onPin={setPinned} />
      ) : selected ? (
        <StateCard wf={wf} name={selected} focus={focus} onClose={() => setSelected(null)} seen={seen} />
      ) : (
        <StateIndex wf={wf} focus={focus} seen={seen} />
      )}
    </>
  );
}

import type { ReactNode } from "react";
import type { Json, JsonSchema, StateInfo, StateManifest, Workflow } from "./api.ts";
import { contractOf, kindLabel } from "./flow.ts";
import { LatestSessions } from "./latest.tsx";
import { to } from "./route.ts";
import { SchemaView, shortType } from "./schema.tsx";
import { Disclosure } from "./ui.tsx";
import { AskLink } from "./asklink.tsx";

/**
 * A state's card on the workflow page: what it is, what it reads and writes,
 * which agent it runs or what it asks you, and every way out with what holds
 * then. Built from the contract the building blocks declare; a state without
 * one says what is known about it, and why the rest is not.
 */

/** What the workflow page lets a card do: point at states and fields on the map, and open them. */
export interface Focus {
  selectState: (name: string) => void;
  hoverState: (name: string | null) => void;
  hoverField: (key: string | null) => void;
  /** Open the field in the data flow. */
  pickField: (key: string) => void;
  /** The field shown in the data flow, if any. */
  field: string | null;
}

/** A state, by title: pointing at it lights it on the map, clicking opens its card. */
export function StateChip({ wf, name, focus, tone }: { wf: Workflow; name: string; focus: Focus; tone?: "write" | "read" }) {
  const s = wf.states.find((x) => x.name === name);
  return (
    <button
      className={`chip state-chip !px-2 !py-px ${tone ? `flow-${tone}` : ""}`}
      title={`${name}${s ? ` · ${kindLabel(s)}` : ""}`}
      onMouseEnter={() => focus.hoverState(name)}
      onMouseLeave={() => focus.hoverState(null)}
      onFocus={() => focus.hoverState(name)}
      onBlur={() => focus.hoverState(null)}
      onClick={() => focus.selectState(name)}
    >
      {s?.title ?? name}
    </button>
  );
}

/** The schema of `input.x` / `data.y` in the workflow's own schemas. */
export function fieldSchema(wf: Workflow, key: string): JsonSchema | null {
  const [src, ...rest] = key.split(".");
  const root = src === "input" ? wf.input : src === "data" ? wf.data : null;
  return root?.properties?.[rest.join(".")] ?? null;
}

/** A data or input field with its type: pointing at it marks who writes and reads it, clicking opens it in the data flow. */
export function FieldChip({ wf, field, focus, tone }: { wf: Workflow; field: string; focus: Focus; tone: "write" | "read" }) {
  const schema = fieldSchema(wf, field);
  const [src, ...rest] = field.split(".");
  return (
    <button
      className={`chip field-chip mono !px-2 !py-px flow-${tone} ${focus.field === field ? "on" : ""}`}
      title={`${field}${schema?.description ? `: ${schema.description}` : ""}\npoint to see who writes and reads it; click for the data flow`}
      onMouseEnter={() => focus.hoverField(field)}
      onMouseLeave={() => focus.hoverField(null)}
      onFocus={() => focus.hoverField(field)}
      onBlur={() => focus.hoverField(null)}
      onClick={() => focus.pickField(field)}
    >
      {src === "input" && <span className="text-muted">input.</span>}
      {rest.join(".")}
      {schema && <span className="ml-1.5 text-muted">{shortType(schema)}</span>}
    </button>
  );
}

const hasSchema = (s: Json): boolean => s !== null && typeof s === "object" && !Array.isArray(s) && Object.keys(s).some((k) => k !== "$schema");

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="stack">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

/** What the block does, by kind: the agent and its output, the question and its options, the children, the loop. */
function What({ c }: { c: StateManifest }) {
  if (c.agent)
    return (
      <Section title="Agent">
        <p className="text-sm">
          One turn of the <strong>{c.agent.role}</strong> agent, which sends back a typed result; the state maps it to an exit.
        </p>
        <Disclosure summary={<span className="text-sm">the result it must send</span>}>
          <SchemaView schema={c.agent.output} />
        </Disclosure>
      </Section>
    );
  if (c.decision)
    return (
      <Section title="Asks you">
        <p className="text-sm">
          <strong>{c.decision.title}</strong>
          <span className="text-muted"> — a card that says why, with {c.decision.options.length} options. Each is an exit and says what happens when you pick it (below).</span>
        </p>
        {c.decision.commentTo && (
          <p className="text-xs text-muted">
            Your comment is kept in <span className="font-mono">data.{c.decision.commentTo}</span> for the state it leads to.
          </p>
        )}
      </Section>
    );
  if (c.fanOut)
    return (
      <Section title="Child routines">
        <p className="text-sm">
          Starts one <a href={to(`/workflows/${encodeURIComponent(c.fanOut.workflow)}`)}>{c.fanOut.workflow}</a> routine per item, side by side, and waits for all of them (failures
          included).
        </p>
        <Disclosure summary={<span className="text-sm">what each child hands back</span>}>
          <SchemaView schema={c.fanOut.result} />
        </Disclosure>
      </Section>
    );
  if (c.loop)
    return (
      <Section title="Critique loop">
        <p className="text-sm">
          <strong>{c.loop.name}</strong>: a maker writes, a checker critiques, for up to {c.loop.maxRounds} round{c.loop.maxRounds === 1 ? "" : "s"}. It leaves through
          its outcome: approve, reject or stalled.
        </p>
      </Section>
    );
  return (
    <Section title="Code">
      <p className="text-sm text-muted">Its own code (the escape hatch block), held to the contract: it reads and writes only what is declared and leaves only by an exit.</p>
    </Section>
  );
}

function Exits({ wf, c, focus }: { wf: Workflow; c: StateManifest; focus: Focus }) {
  return (
    <Section title={`${c.decision ? "Options" : "Exits"} (${String(c.exits.length)})`}>
      <ul className="plain">
        {c.exits.map((x) => (
          <li key={x.name} className="text-sm">
            <div className="exit-row">
              <span className="font-mono font-semibold">{x.name}</span>
              <span className="text-muted">→</span>
              <StateChip wf={wf} name={x.to} focus={focus} />
              <span>{x.label}</span>
            </div>
            {hasSchema(x.ensures) ? (
              <div className="ml-4">
                <Disclosure summary={<span className="text-xs text-muted">guarantees on the way out</span>}>
                  <SchemaView schema={x.ensures} />
                </Disclosure>
              </div>
            ) : (
              <div className="ml-4 text-xs text-muted">no guarantee declared</div>
            )}
          </li>
        ))}
      </ul>
    </Section>
  );
}

function Fields({ wf, keys, tone, focus, none }: { wf: Workflow; keys: string[]; tone: "write" | "read"; focus: Focus; none: string }) {
  if (!keys.length) return <p className="text-sm text-muted">{none}</p>;
  return (
    <div className="chips">
      {keys.map((k) => (
        <FieldChip key={k} wf={wf} field={k} focus={focus} tone={tone} />
      ))}
    </div>
  );
}

function Contracted({ wf, s, c, focus, sessions }: { wf: Workflow; s: StateInfo; c: StateManifest; focus: Focus; sessions: boolean }) {
  return (
    <div className="contract-grid">
      <div className="stack gap-3!">
        <What c={c} />
        <Exits wf={wf} c={c} focus={focus} />
      </div>
      <div className="stack gap-3!">
        <Section title="Reads">
          <Fields wf={wf} keys={c.reads} tone="read" focus={focus} none="Nothing from the input or data." />
        </Section>
        <Section title="Writes">
          <Fields wf={wf} keys={c.writes.map((w) => `data.${w}`)} tone="write" focus={focus} none="Nothing: it changes no data." />
        </Section>
        <Section title="Requires on entry">
          {hasSchema(c.requires) ? <SchemaView schema={c.requires} /> : <p className="text-sm text-muted">Nothing: it may be entered with any data.</p>}
        </Section>
        {sessions && c.kind !== "decision" && <Sessions wf={wf} s={s} />}
      </div>
    </div>
  );
}

/** The prompts its agents got the last time a routine ran it: the block's own prompt is a function of the routine, so only a run shows it. */
function Sessions({ wf, s }: { wf: Workflow; s: StateInfo }) {
  return (
    <Section title="Prompts">
      <Disclosure summary={<span className="text-sm">from the latest run that started an agent here</span>}>
        <LatestSessions wf={wf} state={s.name} />
      </Disclosure>
    </Section>
  );
}

function Uncontracted({ wf, s, focus, sessions }: { wf: Workflow; s: StateInfo; focus: Focus; sessions: boolean }) {
  const hooks = Object.entries(s.hooks ?? {})
    .filter(([, on]) => on)
    .map(([h]) => h);
  const why = s.terminal
    ? "A final state: the routine ends here, and nothing runs."
    : s.manual
      ? "A manual state: nothing runs here. A person moves the routine on."
      : "It runs code without a declared contract (written before the building blocks, or not moved to them yet). What it reads, writes and why it leaves are not known here.";
  return (
    <div className="stack gap-3!">
      <p className="text-sm">{why}</p>
      {!s.terminal && (
        <Section title="Moves on to">
          {s.next.length ? (
            <div className="chips">
              {s.next.map((n) => (
                <StateChip key={n} wf={wf} name={n} focus={focus} />
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted">Nowhere it declares; only a forced move takes it on.</p>
          )}
        </Section>
      )}
      {hooks.length > 0 && <p className="text-xs text-muted">Its code: {hooks.join(", ")}.</p>}
      {sessions && !s.terminal && !s.manual && <Sessions wf={wf} s={s} />}
    </div>
  );
}

export function StateCard({ wf, name, focus, onClose }: { wf: Workflow; name: string; focus: Focus; onClose: () => void }) {
  const s = wf.states.find((x) => x.name === name);
  if (!s) return <p className="px-4 py-3 text-sm text-muted">No state {name} in this workflow.</p>;
  return (
    <div className="px-4 py-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <strong>{s.title}</strong>
        <span className="font-mono text-xs text-muted">{s.name}</span>
        <span className="rounded bg-chip px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-muted">{kindLabel(s)}</span>
        {wf.initial === s.name && <span className="text-xs text-muted">· where every routine starts</span>}
        <span className="flex-1" />
        <AskLink context={{ workflow: wf.name, state: s.name }} className="text-xs" label="ask about this state" />
        <button className="ghost" onClick={onClose}>
          close
        </button>
      </div>
      {s.description && <p className="mb-2 text-sm text-muted">{s.description}</p>}
      <StateBody wf={wf} s={s} focus={focus} sessions />
    </div>
  );
}

/**
 * A state card's body, without its header: the contract (or what is known
 * without one). `sessions` adds the latest run's prompts, which only make
 * sense for the version that runs; the contract diff leaves them out.
 */
export function StateBody({ wf, s, focus, sessions = false }: { wf: Workflow; s: StateInfo; focus: Focus; sessions?: boolean }) {
  const c = contractOf(s);
  return c ? <Contracted wf={wf} s={s} c={c} focus={focus} sessions={sessions} /> : <Uncontracted wf={wf} s={s} focus={focus} sessions={sessions} />;
}

/** A Focus that does nothing: for a card shown where there is no map to point at (the contract diff). */
export const NO_FOCUS: Focus = { selectState: () => undefined, hoverState: () => undefined, hoverField: () => undefined, pickField: () => undefined, field: null };

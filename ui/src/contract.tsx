import { Fragment, useState, type ReactNode } from "react";
import type { AgentsSeen, Json, JsonSchema, SeenAgent, StateInfo, StateManifest, Workflow } from "./api.ts";
import { contractOf, kindLabel } from "./flow.ts";
import { PromptView } from "./inspect.tsx";
import { to } from "./route.ts";
import { SchemaView, shortType } from "./schema.tsx";
import { ago, Disclosure } from "./ui.tsx";
import { AskLink } from "./asklink.tsx";

/**
 * A state's card on the workflow page, one labelled row per fact: what it
 * does, the agents it runs (with their profile, model and prompt templates,
 * as the latest routines ran them), every way out, what it reads and
 * writes, and what must hold on entry. Built from the contract the building
 * blocks declare; a state without one says what is known about it.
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

/** The agents the workflow's latest routines started (`/api/workflows/:name/agents`), while it loads, or why it did not. */
export interface Seen {
  data: AgentsSeen | null;
  error: string | null;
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
      title={`${field}${schema?.description ? `: ${schema.description}` : ""}${schema ? ` (${shortType(schema)})` : ""}\npoint to see who writes and reads it; click for the data flow`}
      onMouseEnter={() => focus.hoverField(field)}
      onMouseLeave={() => focus.hoverField(null)}
      onFocus={() => focus.hoverField(field)}
      onBlur={() => focus.hoverField(null)}
      onClick={() => focus.pickField(field)}
    >
      <span>
        {src === "input" && <span className="text-muted">input.</span>}
        {rest.join(".")}
      </span>
    </button>
  );
}

const hasSchema = (s: Json): boolean => s !== null && typeof s === "object" && !Array.isArray(s) && Object.keys(s).some((k) => k !== "$schema");

/** One labelled row of the card. */
function Fact({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

/* ------------------------------------------------------------ what it does */

function Does({ c }: { c: StateManifest }) {
  if (c.agent)
    return (
      <>
        <p>
          One turn of the <strong>{c.agent.role}</strong> agent. It sends back a typed result, and the state maps that to an exit.
        </p>
        <Disclosure summary={<span className="text-xs text-muted">the result it must send</span>}>
          <SchemaView schema={c.agent.output} />
        </Disclosure>
      </>
    );
  if (c.loop)
    return (
      <p>
        Critique loop <strong>{c.loop.name}</strong>: a maker writes, a checker critiques, for up to {c.loop.maxRounds} round{c.loop.maxRounds === 1 ? "" : "s"}. It
        leaves through its outcome.
      </p>
    );
  if (c.decision)
    return (
      <p>
        Asks you <strong>{c.decision.title}</strong>, with {c.decision.options.length} options: the exits below.
        {c.decision.commentTo && (
          <span className="text-muted">
            {" "}
            Your comment goes to <span className="mono">data.{c.decision.commentTo}</span>.
          </span>
        )}
      </p>
    );
  if (c.fanOut)
    return (
      <>
        <p>
          Starts one <a href={to(`/workflows/${encodeURIComponent(c.fanOut.workflow)}`)}>{c.fanOut.workflow}</a> routine per item, side by side, and waits for all of them.
        </p>
        <Disclosure summary={<span className="text-xs text-muted">what each child hands back</span>}>
          <SchemaView schema={c.fanOut.result} />
        </Disclosure>
      </>
    );
  return <p>Its own code, held to its contract: it reads and writes only what is declared, and leaves only by an exit.</p>;
}

function Decides({ c }: { c: StateManifest }) {
  if (!c.decides?.length || c.decision) return null;
  return (
    <Fact label="Asks you">
      <ul className="plain">
        {c.decides.map((d) => (
          <li key={d.title}>
            <strong>{d.title}</strong> <span className="text-muted">· {d.options.map((o) => o.label || o.name).join(" · ")}</span>
          </li>
        ))}
      </ul>
    </Fact>
  );
}

/* ------------------------------------------------------------ agents */

const isRudimentary = (t: string) => t.startsWith("rudimentary");

/** "plan: planner" → "planner" for a loop's session: the loop is said once, in the row. */
function roleName(a: SeenAgent): string {
  return a.loop && a.role.startsWith(`${a.loop.name}: `) ? a.role.slice(a.loop.name.length + 2) : a.role;
}

function startsText(s: SeenAgent["starts"]): string {
  const parts = [s.new ? `${String(s.new)} new` : "", s.resume ? `${String(s.resume)} continued` : "", s.fork ? `${String(s.fork)} forked` : ""].filter(Boolean);
  return parts.join(" · ");
}

function AgentRow({ a }: { a: SeenAgent }) {
  const [open, setOpen] = useState(false);
  const own = a.templates.filter((t) => !isRudimentary(t.name));
  const engine = a.templates.filter((t) => isRudimentary(t.name));
  const shown = a.latestNew ?? a.latest;
  return (
    <>
      <tr>
        <td>
          <strong>{roleName(a)}</strong>
          {a.loop && <span className="agent-side">{a.loop.side}</span>}
        </td>
        <td>
          <ul className="plain gap-0!">
            {a.setups.map((s) => (
              <li key={`${s.runner}/${s.profile}/${s.model}`} className="mono text-xs whitespace-nowrap" title={`runner ${s.runner}`}>
                {s.profile.startsWith("(") ? <span className="text-muted">not recorded</span> : <>{s.profile} <span className="text-muted">·</span> <strong>{s.model}</strong></>}
                {a.setups.length > 1 && <span className="text-muted"> ×{s.count}</span>}
              </li>
            ))}
          </ul>
        </td>
        <td>
          {own.length === 0 ? (
            <span className="text-xs text-muted">plain text, no template</span>
          ) : (
            <div className="chips">
              {own.map((t) => (
                <span key={t.name} className="chip mono !px-2 !py-px" title={`in ${String(t.count)} of ${String(a.sessions)} prompts`}>
                  {t.name}
                </span>
              ))}
            </div>
          )}
          {engine.length > 0 && (
            <div className="text-xs text-muted" title="rudimentary's own parts of the prompt (the loop's protocol)">
              + {engine.map((t) => t.name.replace(/^rudimentary:\s*/, "")).join(", ")} <span className="opacity-75">(rudimentary)</span>
            </div>
          )}
        </td>
        <td className="text-xs text-muted">
          <div className="whitespace-nowrap">
            {a.sessions} session{a.sessions === 1 ? "" : "s"} · {a.routines} routine{a.routines === 1 ? "" : "s"}
          </div>
          <div>{startsText(a.starts)}</div>
        </td>
        <td className="text-right">
          <button className="ghost whitespace-nowrap !px-2 !py-0 text-xs" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "▾" : "▸"} prompt
          </button>
        </td>
      </tr>
      {open && (
        <tr className="agent-prompt">
          <td colSpan={5}>
            <p className="text-xs text-muted">
              {a.latestNew ? "The latest that started a conversation" : "The latest (every one continued another)"}:{" "}
              <a href={to(`/routines/${shown.routineId}?visit=${String(shown.visit)}`)}>{shown.routineTitle}</a>, visit #{shown.visit}, {ago(shown.at)}
            </p>
            <div className="max-h-[28rem] overflow-auto">
              <PromptView sessionId={shown.sessionId} />
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

/** Whether a state could start agents at all: not one that only waits on you, fans out, or ends. */
function mayRunAgents(s: StateInfo): boolean {
  const c = contractOf(s);
  return !s.terminal && !s.manual && c?.kind !== "decision" && c?.kind !== "fanOut";
}

function Agents({ s, seen }: { s: StateInfo; seen: Seen }) {
  const mine = seen.data?.agents.filter((a) => a.state === s.name) ?? [];
  const expected = contractOf(s)?.kind === "agent" || contractOf(s)?.kind === "loop";
  if (seen.error) return <Fact label="Agents">{<p className="error text-sm">{seen.error}</p>}</Fact>;
  if (!seen.data) return <Fact label="Agents">{<p className="text-sm text-muted">Looking through the latest routines…</p>}</Fact>;
  if (mine.length === 0 && !expected && !mayRunAgents(s)) return null;
  const n = seen.data.routines;
  return (
    <Fact label="Agents">
      {mine.length === 0 ? (
        <p className="text-sm text-muted">
          {expected ? "None ran yet" : "None"} in the latest {n} routine{n === 1 ? "" : "s"}
          {expected ? "." : ": as far as the runs show, this state runs no agent."}
        </p>
      ) : (
        <>
          <table className="agents">
            <thead>
              <tr>
                <th>Role</th>
                <th>Profile · model</th>
                <th>Prompt templates</th>
                <th>Seen</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {mine.map((a) => (
                <AgentRow key={a.loop ? `${a.loop.name}/${a.loop.side}` : a.role} a={a} />
              ))}
            </tbody>
          </table>
          <p className="mt-1 text-xs text-muted">
            What the latest {n} routine{n === 1 ? "" : "s"} ran, from their sessions; the code chooses again on every run.
          </p>
        </>
      )}
    </Fact>
  );
}

/* ------------------------------------------------------------ exits and data */

function Exits({ wf, c, focus }: { wf: Workflow; c: StateManifest; focus: Focus }) {
  return (
    <table className="exits">
      <tbody>
        {c.exits.map((x) => (
          <tr key={x.name}>
            <td className="mono font-semibold">{x.name}</td>
            <td className="whitespace-nowrap">
              <span className="text-muted">→ </span>
              <StateChip wf={wf} name={x.to} focus={focus} />
            </td>
            <td>
              {x.label}
              {hasSchema(x.ensures) && (
                <Disclosure summary={<span className="text-xs text-muted">what holds on the way out</span>}>
                  <SchemaView schema={x.ensures} />
                </Disclosure>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Fields({ wf, keys, tone, focus, none }: { wf: Workflow; keys: string[]; tone: "write" | "read"; focus: Focus; none: string }) {
  if (!keys.length) return <span className="text-sm text-muted">{none}</span>;
  return (
    <div className="chips">
      {keys.map((k) => (
        <FieldChip key={k} wf={wf} field={k} focus={focus} tone={tone} />
      ))}
    </div>
  );
}

function Contracted({ wf, s, c, focus, seen }: { wf: Workflow; s: StateInfo; c: StateManifest; focus: Focus; seen?: Seen | undefined }) {
  // A field it writes is one it may read: listed once, as a write.
  const written = new Set(c.writes.map((w) => `data.${w}`));
  const inputs = c.reads.filter((k) => k.startsWith("input."));
  const data = c.reads.filter((k) => !k.startsWith("input.") && !written.has(k));
  return (
    <dl className="facts">
      <Fact label="Does">
        <Does c={c} />
      </Fact>
      <Decides c={c} />
      {seen && <Agents s={s} seen={seen} />}
      <Fact label={`${c.decision ? "Options" : "Exits"} (${String(c.exits.length)})`}>
        <Exits wf={wf} c={c} focus={focus} />
      </Fact>
      {inputs.length > 0 && (
        <Fact label="Input">
          <Fields wf={wf} keys={inputs} tone="read" focus={focus} none="" />
        </Fact>
      )}
      <Fact label="Reads">
        <Fields wf={wf} keys={data} tone="read" focus={focus} none={written.size ? "Only what it writes." : "No data."} />
      </Fact>
      <Fact label="Writes">
        <Fields wf={wf} keys={[...written]} tone="write" focus={focus} none="Nothing: it changes no data." />
      </Fact>
      <Fact label="On entry">
        {hasSchema(c.requires) ? (
          <Disclosure summary={<span className="text-sm">the data must hold…</span>}>
            <SchemaView schema={c.requires} />
          </Disclosure>
        ) : (
          <span className="text-sm text-muted">Any data.</span>
        )}
      </Fact>
    </dl>
  );
}

function Uncontracted({ wf, s, focus, seen }: { wf: Workflow; s: StateInfo; focus: Focus; seen?: Seen | undefined }) {
  const hooks = Object.entries(s.hooks ?? {})
    .filter(([, on]) => on)
    .map(([h]) => h);
  const why = s.terminal
    ? "A final state: the routine ends here, and nothing runs."
    : s.manual
      ? "A manual state: nothing runs here. A person moves the routine on."
      : "Runs code without a declared contract, so what it reads, writes and why it leaves are not known here.";
  return (
    <dl className="facts">
      <Fact label="Does">
        <p>
          {why}
          {hooks.length > 0 && <span className="text-muted"> Its code: {hooks.join(", ")}.</span>}
        </p>
      </Fact>
      {seen && <Agents s={s} seen={seen} />}
      {!s.terminal && (
        <Fact label="Moves on to">
          {s.next.length ? (
            <div className="chips">
              {s.next.map((n) => (
                <StateChip key={n} wf={wf} name={n} focus={focus} />
              ))}
            </div>
          ) : (
            <span className="text-sm text-muted">Nowhere it declares; only a forced move takes it on.</span>
          )}
        </Fact>
      )}
    </dl>
  );
}

/** The kind of a state as a small tag. */
export function KindTag({ s }: { s: StateInfo }) {
  return <span className="kind-tag">{kindLabel(s)}</span>;
}

/** A loop with no description of its own gets "critique loop x: at most n rounds", which the card says anyway. */
function isDefaultLoopText(s: StateInfo): boolean {
  const l = contractOf(s)?.loop;
  return l !== undefined && s.description === `critique loop ${l.name}: at most ${String(l.maxRounds)} rounds`;
}

export function StateCard({ wf, name, focus, onClose, seen }: { wf: Workflow; name: string; focus: Focus; onClose: () => void; seen: Seen }) {
  const s = wf.states.find((x) => x.name === name);
  if (!s) return <p className="px-4 py-3 text-sm text-muted">No state {name} in this workflow.</p>;
  return (
    <div className="state-card px-4 py-3">
      <div className="mb-1 flex flex-wrap items-baseline gap-2">
        <strong className="text-base">{s.title}</strong>
        <span className="mono text-xs text-muted">{s.name}</span>
        <KindTag s={s} />
        {wf.initial === s.name && <span className="text-xs text-muted">· where every routine starts</span>}
        <span className="flex-1" />
        <AskLink context={{ workflow: wf.name, state: s.name }} className="text-xs" label="ask about this state" />
        <button className="ghost" onClick={onClose}>
          close
        </button>
      </div>
      {s.description && !isDefaultLoopText(s) && <p className="mb-3 max-w-[70ch] text-sm text-muted">{s.description}</p>}
      <StateBody wf={wf} s={s} focus={focus} seen={seen} />
    </div>
  );
}

/**
 * A state card's body, without its header: the contract (or what is known
 * without one). `seen` adds the agents the latest routines ran, which only
 * make sense for the version that runs; the contract diff leaves them out.
 */
export function StateBody({ wf, s, focus, seen }: { wf: Workflow; s: StateInfo; focus: Focus; seen?: Seen }) {
  const c = contractOf(s);
  return c ? <Contracted wf={wf} s={s} c={c} focus={focus} seen={seen} /> : <Uncontracted wf={wf} s={s} focus={focus} seen={seen} />;
}

/** The agents of one state in a line: "planner sonnet · reviewer opus". */
export function agentsLine(seen: AgentsSeen | null, state: string): ReactNode {
  const mine = seen?.agents.filter((a) => a.state === state && a.setups.some((x) => !x.profile.startsWith("("))) ?? [];
  if (!mine.length) return null;
  return (
    <span className="agents-line">
      <span className="text-muted">agents: </span>
      {mine.map((a, i) => (
        <Fragment key={i}>
          {i > 0 && <span className="text-muted"> · </span>}
          {roleName(a)} <span className="mono">{a.setups[0]?.model ?? ""}</span>
        </Fragment>
      ))}
    </span>
  );
}

/** A Focus that does nothing: for a card shown where there is no map to point at (the contract diff). */
export const NO_FOCUS: Focus = { selectState: () => undefined, hoverState: () => undefined, hoverField: () => undefined, pickField: () => undefined, field: null };

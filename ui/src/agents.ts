import type { AgentManifest, SeenAgent, StateInfo } from "./workflow.ts";

/**
 * A state's agents as its card lists them: each declared agent with what
 * the latest routines ran for it, then what ran that no declaration claims.
 * Pure, for tests.
 */

export interface AgentRowData {
  key: string;
  /** The declared label or role, or what the sessions were called. */
  name: string;
  /** A loop's side: "maker", "checker". */
  side: string | null;
  declared: AgentManifest | null;
  /** What ran for it, all matching groups merged; null when nothing did. */
  seen: SeenAgent | null;
}

/** "plan: planner" → "planner" for a loop's session: the loop is said once, by the state. */
export function seenName(a: SeenAgent): string {
  return a.loop && a.role.startsWith(`${a.loop.name}: `) ? a.role.slice(a.loop.name.length + 2) : a.role;
}

/** Sessions from before profiles were kept: never one of the declared agents. */
export const isEarlier = (a: SeenAgent): boolean => a.setups.every((s) => s.profile.startsWith("("));

/** Several groups of one agent's sessions (with a slot and from before slots were kept) as one. */
export function mergeSeen(list: readonly SeenAgent[]): SeenAgent | null {
  const [first, ...rest] = [...list].sort((a, b) => b.latest.at - a.latest.at);
  if (!first) return null;
  if (!rest.length) return first;
  const setups = new Map<string, SeenAgent["setups"][number]>();
  const templates = new Map<string, number>();
  const out: SeenAgent = { ...first, sessions: 0, routines: 0, setups: [], templates: [], starts: { new: 0, resume: 0, fork: 0 } };
  for (const a of [first, ...rest]) {
    out.sessions += a.sessions;
    // Two groups of one agent can share a routine: an upper bound.
    out.routines = Math.max(out.routines, a.routines);
    out.starts.new += a.starts.new;
    out.starts.resume += a.starts.resume;
    out.starts.fork += a.starts.fork;
    for (const s of a.setups) {
      const k = `${s.runner}/${s.profile}/${s.model}`;
      const had = setups.get(k);
      setups.set(k, { ...s, count: (had?.count ?? 0) + s.count });
    }
    for (const t of a.templates) templates.set(t.name, (templates.get(t.name) ?? 0) + t.count);
    if (a.latestNew && (!out.latestNew || a.latestNew.at > out.latestNew.at)) out.latestNew = a.latestNew;
  }
  out.setups = [...setups.values()].sort((a, b) => b.count - a.count);
  out.templates = [...templates.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  return out;
}

export function agentRows(s: StateInfo, seenAll: readonly SeenAgent[]): AgentRowData[] {
  const declared = s.agents ?? [];
  const seen = seenAll.filter((a) => a.state === s.name);
  const claimed = new Map<SeenAgent, AgentManifest>();
  const claim = (test: (a: SeenAgent, d: AgentManifest) => boolean) => {
    for (const a of seen) {
      if (claimed.has(a) || isEarlier(a)) continue;
      const d = declared.find((x) => test(a, x));
      if (d) claimed.set(a, d);
    }
  };
  // By the slot the session carries, then by name; a state with one agent: whatever ran there is it.
  claim((a, d) => a.slot === d.role);
  claim((a, d) => a.slot === null && (seenName(a) === d.role || seenName(a) === d.label));
  if (declared.length === 1) claim((a) => a.slot === null);
  const rows: AgentRowData[] = declared.map((d) => {
    const mine = seen.filter((a) => claimed.get(a) === d);
    const side = mine.find((a) => a.loop)?.loop?.side ?? (d.role === "maker" || d.role === "checker" ? d.role : null);
    return { key: `d:${d.role}`, name: d.label ?? d.role, side, declared: d, seen: mergeSeen(mine) };
  });
  const rest = seen.filter((a) => !claimed.has(a));
  rest.sort((a, b) => Number(isEarlier(a)) - Number(isEarlier(b)));
  for (const a of rest) rows.push({ key: `s:${a.slot ?? ""}:${a.role}`, name: seenName(a), side: a.loop?.side ?? null, declared: null, seen: a });
  return rows;
}

/** A declared model as one word: its id, or the harness's default. */
export const modelText = (d: AgentManifest): string => d.model ?? "default";

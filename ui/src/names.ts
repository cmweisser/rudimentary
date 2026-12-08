/* Pure helpers for names the dashboard shows; no JSX, so tests can import them. */

const STATE_COLORS = ["sky", "violet", "emerald", "amber", "rose", "cyan", "lime", "fuchsia", "orange", "indigo", "teal", "pink"];

/** A colour for a state name: picked from its hash, so the same name always gets the same one. */
export function stateColor(name: string): string {
  let h = 0x811c9dc5;
  for (const c of name) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
  return `var(--color-${STATE_COLORS[h % STATE_COLORS.length] ?? "slate"}-500)`;
}

/** A journal key is `<phase>/<counter>:<op>:<name>`, e.g. `run/2:step:view`; the name is what the code called it. */
export function journalKey(key: string): { phase: string; op: string; name: string } {
  const m = /^([^/]+)\/\d+:([^:]+):(.*)$/.exec(key);
  return m ? { phase: m[1] ?? "", op: m[2] ?? "", name: m[3] ?? "" } : { phase: "", op: "", name: key };
}

/** 45s, 12m, 3h 5m, 2d 4h. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${String(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${String(m)}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${String(h)}h ${String(m % 60)}m` : `${String(h)}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${String(d)}d ${String(h % 24)}h` : `${String(d)}d`;
}

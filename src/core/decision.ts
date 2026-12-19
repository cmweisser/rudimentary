/**
 * Structured decisions: the card a person decides on. Shared by
 * `ctx.wait.decision` and the `decision` block, so both put up the same card:
 * what went wrong (the reason), the evidence as links, and what each option
 * does. Pure: no engine, no store.
 */

/** Something a piece of evidence points at; the dashboard renders it as a link. */
export type EvidenceRef =
  /** A routine (this one's child, usually): its page. */
  | { routine: string }
  /** A document (artifact) on a routine, the latest version by default. `routine` defaults to the deciding routine. */
  | { document: string; routine?: string; version?: number }
  /** An agent session: its transcript. */
  | { session: string }
  | { url: string };

/** One piece of evidence: free text (Markdown), or a labelled link with an optional note. */
export type Evidence = string | { label: string; ref?: EvidenceRef; note?: string };

export interface DecisionOption {
  /** The button's text; default the option's name. */
  label?: string;
  /** What happens when it is picked, in words. Required: a person must know what a button does. */
  consequence: string;
}

export interface DecisionRequest<O extends string = string> {
  title: string;
  /** What went wrong, or what is to decide, from data. May not be empty: a card with nothing to decide on is a bug. */
  reason: string;
  evidence?: readonly Evidence[];
  /**
   * The options, by name, in the order shown. The name is what the routine
   * gets back. One left out (or `undefined`) is not offered, so a card can
   * offer some only when they apply.
   */
  options: { readonly [K in O]?: DecisionOption | undefined };
}

export interface DecisionResponse<O extends string = string> {
  /** The option picked, by name. */
  option: O;
  /** The same as `option`: what an approval returns, so a routine parked on `wait.approval` replays onto `wait.decision`. */
  decision: O;
  comment: string;
  /** Who answered ("" when the answer is older than this field). */
  by: string;
}

/** The decision as the attention item's `spec`: what the dashboard renders as a card. */
export interface DecisionSpec {
  reason: string;
  evidence: { label: string; ref: EvidenceRef | null; note: string }[];
  options: { name: string; label: string; consequence: string }[];
}

/** A declared decision, for a state's contract: what the manifest (and the state card) shows. */
export interface DecidesDef {
  /** The card's title, or a description of it when it names the run's subject ("Install <issue>?"). */
  title: string;
  options: Readonly<Record<string, DecisionOption>>;
}

/** The options offered, in order: those given a value. */
export function offered(options: Readonly<Record<string, DecisionOption | undefined>>): [string, DecisionOption][] {
  return Object.entries(options).filter((e): e is [string, DecisionOption] => e[1] !== undefined);
}

/** Why a decision request cannot be put up, or null. */
export function decisionProblem(req: { title: string; reason: string; options: Readonly<Record<string, DecisionOption | undefined>> }): string | null {
  if (!req.reason.trim()) return `decision "${req.title}": the reason is empty`;
  const opts = offered(req.options);
  if (!opts.length) return `decision "${req.title}": no options`;
  const bare = opts.filter(([, o]) => !o.consequence.trim()).map(([n]) => n);
  if (bare.length) return `decision "${req.title}": option ${bare.join(", ")} says nothing about what happens (consequence)`;
  return null;
}

export function decisionSpec(req: DecisionRequest): DecisionSpec {
  return {
    reason: req.reason,
    evidence: (req.evidence ?? []).map((e) => (typeof e === "string" ? { label: e, ref: null, note: "" } : { label: e.label, ref: e.ref ?? null, note: e.note ?? "" })),
    options: offered(req.options).map(([name, o]) => ({ name, label: o.label ?? name, consequence: o.consequence })),
  };
}

function refText(r: EvidenceRef): string {
  if ("url" in r) return r.url;
  if ("routine" in r && !("document" in r)) return `routine ${r.routine}`;
  if ("document" in r) return `document ${r.document}${r.version === undefined ? "" : ` v${String(r.version)}`}${r.routine ? ` on routine ${r.routine}` : ""}`;
  return `session ${r.session}`;
}

/** The card as Markdown: the item's body, for anything that does not render the spec (the CLI, older dashboards). */
export function decisionMarkdown(s: DecisionSpec): string {
  const evidence = s.evidence.map((e) => {
    const link = e.ref ? ("url" in e.ref ? `[${e.label}](${e.ref.url})` : `${e.label} (${refText(e.ref)})`) : e.label;
    return `- ${link}${e.note ? `: ${e.note}` : ""}`;
  });
  return [
    s.reason,
    ...(evidence.length ? ["", "**Evidence**", ...evidence] : []),
    "",
    "**Options**",
    ...s.options.map((o) => `- **${o.label}**: ${o.consequence}`),
  ].join("\n");
}

/** A declared decision for the manifest. */
export function decidesManifest(d: DecidesDef): { title: string; options: { name: string; label: string; consequence: string }[] } {
  return { title: d.title, options: Object.entries<DecisionOption>(d.options).map(([name, o]) => ({ name, label: o.label ?? name, consequence: o.consequence })) };
}

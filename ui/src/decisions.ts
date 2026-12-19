// No imports: the tests read this file without the DOM types the rest of the dashboard needs.

/** A link an evidence item points at; mirrors the engine's `EvidenceRef`. */
export type EvidenceRef = { routine: string } | { document: string; routine?: string; version?: number } | { session: string } | { url: string };

/** The decision card an approval carries in its spec (`wait.decision`, the `decision` block); mirrors `DecisionSpec`. */
export interface DecisionCard {
  reason: string;
  evidence: { label: string; ref: EvidenceRef | null; note: string }[];
  options: { name: string; label: string; consequence: string }[];
}

const str = (v: unknown): v is string => typeof v === "string";
const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function refOf(v: unknown): EvidenceRef | null {
  if (!obj(v)) return null;
  if (str(v["url"])) return { url: v["url"] };
  if (str(v["session"])) return { session: v["session"] };
  if (str(v["document"])) return { document: v["document"], ...(str(v["routine"]) ? { routine: v["routine"] } : {}), ...(typeof v["version"] === "number" ? { version: v["version"] } : {}) };
  if (str(v["routine"])) return { routine: v["routine"] };
  return null;
}

/** The card in an approval's spec; null for a plain approval (its body is all there is). */
export function decisionCard(spec: unknown): DecisionCard | null {
  if (!obj(spec) || !str(spec["reason"]) || !Array.isArray(spec["options"])) return null;
  const evidence: unknown[] = Array.isArray(spec["evidence"]) ? spec["evidence"] : [];
  const options: unknown[] = spec["options"];
  return {
    reason: spec["reason"],
    evidence: evidence.filter(obj).map((e) => ({ label: str(e["label"]) ? e["label"] : "", ref: refOf(e["ref"]), note: str(e["note"]) ? e["note"] : "" })),
    options: options.filter(obj).map((o) => {
      const name = str(o["name"]) ? o["name"] : "";
      return { name, label: str(o["label"]) && o["label"] ? o["label"] : name, consequence: str(o["consequence"]) ? o["consequence"] : "" };
    }),
  };
}

/** Where an evidence link goes: a dashboard page (`page`, for `to`), a URL, or a view opened in place (`document`, `session`). */
export function evidenceTarget(ref: EvidenceRef, routineId: string | null): { page: string } | { href: string } | { document: string; routine: string; version: number | null } | { session: string } | null {
  if ("url" in ref) return { href: ref.url };
  if ("session" in ref) return { session: ref.session };
  if ("document" in ref) {
    const routine = ref.routine ?? routineId;
    return routine ? { document: ref.document, routine, version: ref.version ?? null } : null;
  }
  return { page: `/routines/${ref.routine}` };
}

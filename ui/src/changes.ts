// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { Change, Json } from "./shapes.ts";

/**
 * A contract change in words, for the contract diff: a list as what came and
 * went, a JSON Schema as the fields that came, went or changed, an exit or a
 * decision by what it says, anything else as short JSON. Kept apart from the
 * view, which needs the DOM, so tests can use it.
 */

export type ChangeText =
  | { kind: "list"; added: string[]; removed: string[] }
  | { kind: "fields"; added: string[]; removed: string[]; changed: string[]; required: string[]; optional: string[] }
  | { kind: "value"; before: string | null; after: string | null };

const obj = (v: Json | undefined): Record<string, Json> => (v !== null && typeof v === "object" && !Array.isArray(v) ? v : {});
const text = (v: Json | undefined): string => (typeof v === "string" ? v : JSON.stringify(v ?? null));

export function clip(s: string, n = 140): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** A value, short: an exit as its target and label, a decision as its title and options. */
export function valueText(v: Json): string {
  const o = obj(v);
  if (typeof o["to"] === "string" && typeof o["label"] === "string") return `→ ${o["to"]}: ${o["label"]}${o["ensures"] ? " (with a guarantee)" : ""}`;
  if (typeof o["title"] === "string" && Array.isArray(o["options"])) return `"${o["title"]}" (${o["options"].map((x) => text(obj(x)["name"])).join(", ")})`;
  if (typeof o["consequence"] === "string") return o["consequence"];
  if (typeof o["kind"] === "string" && Array.isArray(o["exits"])) return `a ${o["kind"]} contract, exits ${o["exits"].map((x) => `${text(obj(x)["name"])}→${text(obj(x)["to"])}`).join(", ")}`;
  return clip(text(v));
}

/** A list item: an event handler as what it reacts to and does, anything else as short text. */
function itemText(x: Json): string {
  const o = obj(x);
  if (typeof o["event"] === "string") {
    const where = Array.isArray(o["in"]) ? (o["in"].length ? ` in ${o["in"].map(text).join(", ")}` : " (in no state)") : "";
    return `on ${o["event"]}${where} → ${o["cancel"] === true ? "cancel" : text(o["goto"])}`;
  }
  return clip(text(x), 100);
}

export function changeText(c: Change): ChangeText {
  const bp = obj(obj(c.before)["properties"]);
  const ap = obj(obj(c.after)["properties"]);
  if (Object.keys(bp).length && Object.keys(ap).length) {
    const req = (s: Json) => {
      const r = obj(s)["required"];
      return Array.isArray(r) ? r.map(text) : [];
    };
    const rb = req(c.before);
    const ra = req(c.after);
    return {
      kind: "fields",
      added: Object.keys(ap).filter((k) => !(k in bp)),
      removed: Object.keys(bp).filter((k) => !(k in ap)),
      changed: Object.keys(ap).filter((k) => k in bp && JSON.stringify(ap[k]) !== JSON.stringify(bp[k])),
      required: ra.filter((k) => !rb.includes(k)),
      optional: rb.filter((k) => !ra.includes(k)),
    };
  }
  if (Array.isArray(c.before) && Array.isArray(c.after)) {
    const b = c.before.map(itemText);
    const a = c.after.map(itemText);
    return { kind: "list", added: a.filter((x) => !b.includes(x)), removed: b.filter((x) => !a.includes(x)) };
  }
  return { kind: "value", before: c.before === null ? null : valueText(c.before), after: c.after === null ? null : valueText(c.after) };
}

/** What a change path is about, in words: "exit approved: target", "reads". */
export function pathText(path: string): string {
  const [head, name, ...rest] = path.split(".");
  const what: Record<string, string> = { to: "target", label: "label", ensures: "guarantee", consequence: "consequence", title: "title" };
  if (head === "exits" && name) return `exit ${name}${rest.length ? `: ${rest.map((r) => what[r] ?? r).join(" ")}` : ""}`;
  if (head === "decides") return `decision ${[name, ...rest].filter(Boolean).join(" ")}`;
  if (head === "requires") return "requires on entry";
  return path;
}

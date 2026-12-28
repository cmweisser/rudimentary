// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { Json } from "../core/json.ts";

/**
 * Sample values from a JSON Schema, for the contract explorer: not random
 * data, but one value per *branch* that code is likely to switch on. Every
 * enum value, both booleans, each `anyOf` branch, empty and non-empty arrays,
 * an optional field left out and put in, and every value listed in a schema's
 * `examples`. Object fields vary one at a time
 * around a base value, so the count grows with the number of branches, not
 * their product.
 */
export function samples(schema: Json, max = 8): Json[] {
  return dedupe(gen(schema, 0), max);
}

type S = Record<string, Json>;
const isObj = (v: Json): v is S => v !== null && typeof v === "object" && !Array.isArray(v);

function dedupe(vs: Json[], max: number): Json[] {
  const seen = new Set<string>();
  const out: Json[] = [];
  for (const v of vs) {
    const k = JSON.stringify(v);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(v);
    if (out.length >= max) break;
  }
  return out;
}

function gen(s: Json, depth: number): Json[] {
  if (!isObj(s) || depth > 6) return [null];
  // A default comes first; `examples` (zod: `.meta({ examples: [...] })`) are values the code is known to care about.
  const examples = Array.isArray(s["examples"]) ? s["examples"] : [];
  const withDefault = (vs: Json[]): Json[] => [...("default" in s ? [s["default"] ?? null] : []), ...examples, ...vs];
  if ("const" in s) return [s["const"] ?? null];
  if (Array.isArray(s["enum"])) return withDefault(s["enum"]);
  const branches = (s["anyOf"] ?? s["oneOf"]) as Json;
  if (Array.isArray(branches)) return withDefault(branches.flatMap((b) => gen(b, depth + 1)));
  if (Array.isArray(s["allOf"]) && s["allOf"].length) return gen(s["allOf"][0] ?? null, depth + 1);
  const type = s["type"];
  if (Array.isArray(type)) {
    const rest = Object.fromEntries(Object.entries(s).filter(([k]) => k !== "default"));
    return withDefault(type.flatMap((t) => gen({ ...rest, type: t }, depth + 1)));
  }
  switch (type) {
    case "string": {
      const min = typeof s["minLength"] === "number" ? s["minLength"] : 1;
      return withDefault(["x".repeat(Math.max(1, min))]);
    }
    case "number":
    case "integer":
      return withDefault([typeof s["minimum"] === "number" ? s["minimum"] : 1]);
    case "boolean":
      return withDefault([true, false]);
    case "null":
      return [null];
    case "array": {
      const items = gen(s["items"] ?? null, depth + 1);
      const min = typeof s["minItems"] === "number" ? s["minItems"] : 0;
      const filled = items.map((v) => Array.from({ length: Math.max(1, min) }, () => v));
      return withDefault(min === 0 ? [[], ...filled] : filled);
    }
    case "object":
      return withDefault(objects(s, depth));
    default:
      return withDefault([null]);
  }
}

function objects(s: S, depth: number): Json[] {
  const props = isObj(s["properties"] ?? null) ? (s["properties"] as S) : {};
  const required = new Set(Array.isArray(s["required"]) ? (s["required"] as string[]) : []);
  const each = Object.entries(props).map(([k, p]) => ({ k, vs: gen(p, depth + 1), optional: !required.has(k) && !(isObj(p) && "default" in p) }));
  const base: S = {};
  for (const { k, vs, optional } of each) if (!optional && vs.length) base[k] = vs[0] ?? null;
  const out: Json[] = [base];
  for (const { k, vs, optional } of each) {
    for (const [i, v] of vs.entries()) {
      if (i === 0 && !optional) continue;
      out.push({ ...base, [k]: v });
    }
  }
  return out;
}

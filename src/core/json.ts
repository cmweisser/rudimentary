// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
/** JSON values: everything that is journaled or persisted must be one of these. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A string field of a JSON object, or "" (for specs whose shape we wrote ourselves). */
export function field(value: unknown, key: string): string {
  if (!isRecord(value)) return "";
  const v = value[key];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}

/** Round-trip through JSON so stored values never alias live objects. */
export function toJson(value: unknown): Json {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value)) as Json;
}

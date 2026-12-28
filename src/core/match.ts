// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { isRecord, type Json } from "./json.ts";

/**
 * A serialisable filter: a partial shape of the payload.
 * - scalars must be equal
 * - objects match recursively
 * - arrays match when the payload array contains every listed element
 */
export type Where = { [key: string]: Json };

export function matches(payload: unknown, where: Json | undefined): boolean {
  if (where === undefined || where === null) return true;
  if (Array.isArray(where)) {
    if (!Array.isArray(payload)) return false;
    return where.every((w) => payload.some((p) => matches(p, w)));
  }
  if (isRecord(where)) {
    if (!isRecord(payload)) return false;
    return Object.entries(where).every(([k, w]) => matches(payload[k], w));
  }
  return payload === where;
}

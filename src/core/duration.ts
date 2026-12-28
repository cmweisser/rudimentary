// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** A duration as milliseconds or a string like "90s", "5m", "1h30m". */
export type Duration = number | string;

export function parseDuration(d: Duration): number {
  if (typeof d === "number") return d;
  const parts = [...d.matchAll(/(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/g)];
  const consumed = parts.map((p) => p[0]).join("");
  if (parts.length === 0 || consumed.replace(/\s/g, "") !== d.replace(/\s/g, "")) {
    throw new Error(`invalid duration: ${JSON.stringify(d)}`);
  }
  return parts.reduce((sum, p) => sum + Number(p[1]) * (UNITS[p[2] ?? "ms"] ?? 1), 0);
}

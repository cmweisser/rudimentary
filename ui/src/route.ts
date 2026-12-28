// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
/**
 * Where the dashboard is: `#/s/<space>/<page>/<arg>` inside a space,
 * `#/<page>/<arg>` across all of them. The URL is the only place the current
 * space lives, so links, reloads and the back button keep it.
 */

function parts(): string[] {
  return location.hash.replace(/^#\/?/, "").split("?")[0]?.split("/").filter(Boolean) ?? [];
}

/** The space in the URL ("global" for routines in no space); undefined: all spaces. */
export function currentSpace(): string | undefined {
  const p = parts();
  return p[0] === "s" && p[1] ? decodeURIComponent(p[1]) : undefined;
}

/** The page and its argument, without the space. */
export function routeParts(): string[] {
  const p = parts();
  return p[0] === "s" ? p.slice(2) : p;
}

/** A link to `path` (starting with "/") in `space`; undefined: across all spaces. */
export function toSpace(space: string | undefined, path = "/"): string {
  return space === undefined ? `#${path}` : `#/s/${encodeURIComponent(space)}${path === "/" ? "" : path}`;
}

/** A link to `path` in the space the dashboard is in now. */
export function to(path: string): string {
  return toSpace(currentSpace(), path);
}

/** `?space=…` / `&space=…` for API reads in the current space, or "" across all of them. */
export function spaceParam(sep: "?" | "&"): string {
  const s = currentSpace();
  return s === undefined ? "" : `${sep}space=${encodeURIComponent(s)}`;
}

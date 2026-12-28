// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { readFileSync } from "node:fs";

/**
 * The CLI's side of the HTTP API: client commands talk to
 * $RUDIMENTARY_URL (default http://127.0.0.1:7317) and send a bearer token:
 * $RUDIMENTARY_READ_TOKEN_FILE's (a read-only token, what agents that
 * inspect get), else $RUDIMENTARY_TOKEN, else $RUDIMENTARY_TOKEN_FILE's.
 */
export function clientToken(): string | undefined {
  const file = (name: string) => {
    const path = process.env[name];
    return path ? readFileSync(path, "utf8").trim() : undefined;
  };
  return file("RUDIMENTARY_READ_TOKEN_FILE") ?? process.env["RUDIMENTARY_TOKEN"] ?? file("RUDIMENTARY_TOKEN_FILE");
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const base = process.env["RUDIMENTARY_URL"] ?? "http://127.0.0.1:7317";
  const token = clientToken();
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers["authorization"] = `Bearer ${token}`;
  const res = await fetch(base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `${String(res.status)} ${res.statusText}`);
  return json;
}

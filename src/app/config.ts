// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Config } from "../core/define.ts";

export function defaultDataDir(): string {
  return process.env["RUDIMENTARY_HOME"] ?? resolve(homedir(), ".rudimentary");
}

/** First of: --config, $RUDIMENTARY_CONFIG, ./rudimentary.config.ts, <data dir>/config.ts. */
export function findConfig(explicit: string | undefined, dataDir: string): string {
  const candidates = [explicit, process.env["RUDIMENTARY_CONFIG"], "rudimentary.config.ts", resolve(dataDir, "config.ts")];
  for (const c of candidates) {
    if (c && existsSync(c)) return resolve(c);
  }
  throw new Error(`no config found; tried ${candidates.filter(Boolean).join(", ")}. See examples/rudimentary.config.ts`);
}

/** Load a config module from disk. This is the only way code enters the engine. */
export async function loadConfig(path: string): Promise<Config> {
  const mod = (await import(pathToFileURL(path).href)) as { default?: Config };
  if (!mod.default || !Array.isArray(mod.default.modules)) throw new Error(`${path} must default-export defineConfig({ modules: [...] })`);
  return mod.default;
}

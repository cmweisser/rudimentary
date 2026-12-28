// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { SessionInfo, Sessions } from "../../define.ts";
import type { SessionRecord } from "../../model.ts";
import type { SessionManager } from "../sessions.ts";
import type { VisitEnv } from "./env.ts";

export function makeSessions({ d, record, journal }: VisitEnv, sessions: SessionManager): Sessions {
  const info = (s: SessionRecord): SessionInfo => ({
    id: s.id,
    description: s.description,
    mode: s.mode,
    status: s.status,
    exitCode: s.exitCode,
    visit: s.visit,
    profile: s.profile,
    model: s.model,
    modelRequested: s.modelRequested,
    resumes: s.resumes,
    forkOf: s.forkOf,
    takeover: s.takeover,
    cwd: s.cwd,
    tags: s.tags,
    startedAt: s.startedAt,
    usage: s.usage,
  });
  const own = (id: string) => {
    const s = d.store.sessions.get(id);
    return s?.routineId === record.id ? s : undefined;
  };
  return {
    list: (f = {}) =>
      journal.typedStep("sessions", () =>
        d.store.sessions
          .list({ routineId: record.id })
          .filter((s) => (f.visit === undefined || s.visit === f.visit) && (f.status === undefined || s.status === f.status))
          .filter((s) => Object.entries(f.tags ?? {}).every(([k, v]) => s.tags[k] === v))
          .sort((a, b) => a.startedAt - b.startedAt)
          .map(info),
      ),
    get: (id) => journal.typedStep(`session:${id}`, () => {
      const s = own(id);
      return s ? info(s) : null;
    }),
    transcript: (id) =>
      journal.typedStep(`transcript:${id}`, async () => {
        if (!own(id)) throw new Error(`session ${id} is not one of this routine's`);
        return (await sessions.transcript(id)).text;
      }),
  };
}

// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { refName, type StartRequest, type StateContext, type WorkflowRef } from "../../define.ts";
import type { RoutineRecord } from "../../model.ts";
import type { VisitEnv } from "./env.ts";

export interface RoutineCommands {
  start(workflow: string, req: StartRequest, by: string, opts?: { parentId?: string; space?: string | null }): { routine: RoutineRecord; created: boolean };
  cancel(id: string, by: string, reason?: string): Promise<void>;
}

export function makeRoutines({ d, record, journal }: VisitEnv, commands: RoutineCommands): StateContext<string, unknown, unknown>["routines"] {
  return {
    cancel: (id, reason = "cancelled by parent") => journal.step(`cancel child:${id}`, async () => {
      if (d.store.routines.get(id)?.parentId !== record.id || d.store.kv.get(`owned:${id}`) !== true) throw new Error(`routine ${id} is not an owned child`);
      await commands.cancel(id, `routine:${record.id}`, reason);
    }),
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- implements both overloads, calls neither
    start: (ref: string | WorkflowRef<never>, req: StartRequest) => {
      const workflow = refName(ref);
      return journal.step(`start:${workflow}:${req.key ?? ""}`, () => {
        if (req.space !== undefined && req.space !== record.space) throw new Error(`a routine in ${record.space ?? "global"} cannot start one in ${req.space}`);
        const id = commands.start(workflow, req, `routine:${record.id}`, { parentId: record.id, space: record.space }).routine.id;
        if (req.owned) d.store.kv.set(`owned:${id}`, true);
        if (req.owned === true) d.store.kv.set(`owned-visit:${id}`, record.visit);
        return id;
      });
    },
  };
}

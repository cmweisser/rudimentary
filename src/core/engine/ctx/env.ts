// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { AnyWorkflow } from "../../define.ts";
import type { RoutineRecord } from "../../model.ts";
import type { EngineDeps } from "../kit.ts";
import type { VisitJournal } from "./journal.ts";

/** The shared inputs for a drive of a visit. `data` reflects the latest patch. */
export interface VisitEnv {
  readonly d: EngineDeps;
  readonly record: RoutineRecord;
  readonly def: AnyWorkflow;
  readonly signal: AbortSignal;
  readonly input: unknown;
  readonly data: unknown;
  readonly journal: VisitJournal;
}

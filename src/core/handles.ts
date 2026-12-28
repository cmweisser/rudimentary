// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { z } from "zod";

export interface TopicDef<P = unknown, PIn = P> {
  name: string;
  schema: z.ZodType<P, PIn>;
  description?: string;
  /** May be published from outside (HTTP API, CLI). Off by default. */
  external?: boolean;
}

/** A named signal and the schema used to parse its data. Not registered. */
export interface SignalDef<T> {
  name: string;
  schema: z.ZodType<T>;
  description?: string;
}

/**
 * The part of a workflow definition needed to start it, independent of its
 * state types. Returned by `defineWorkflow` and `workflowRef`.
 */
export interface WorkflowRef<IIn> {
  readonly name: string;
  readonly input: z.ZodType;
  /**
   * Type-only, never set at runtime: what starting the workflow accepts. A
   * function parameter, so `WorkflowRef<Sent>` takes a workflow whose input
   * accepts every `Sent`. The schema's input type alone would check the
   * opposite direction.
   */
  readonly "~accepts": (input: IIn) => void;
}

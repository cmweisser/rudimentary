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

/** The part of a workflow definition needed to start it, independent of its state types. */
export interface WorkflowRef<IIn> {
  readonly name: string;
  readonly input: z.ZodType<unknown, IIn>;
}

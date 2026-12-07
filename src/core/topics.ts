import { z } from "zod";
import { defineTopic } from "./define.ts";

/** Topics the engine itself publishes or consumes. */
export const builtinTopics = [
  defineTopic({
    name: "routine.started",
    schema: z.object({ routineId: z.string(), workflow: z.string(), key: z.string().nullable(), by: z.string() }),
  }),
  defineTopic({
    name: "routine.transition",
    schema: z.object({
      routineId: z.string(),
      workflow: z.string(),
      from: z.string(),
      to: z.string(),
      reason: z.string(),
      by: z.string(),
    }),
  }),
  defineTopic({
    name: "routine.finished",
    schema: z.object({ routineId: z.string(), workflow: z.string(), status: z.enum(["done", "failed", "cancelled"]) }),
  }),
  defineTopic({
    name: "routine.signal",
    description: "Sent by agents (rudimentary signal) or the UI to a waiting routine.",
    external: true,
    schema: z.object({ routineId: z.string(), name: z.string(), data: z.json().optional() }),
  }),
  defineTopic({
    name: "routine.session",
    description: "One of a routine's agent sessions started or ended; takeover: started from the dashboard's take over.",
    schema: z.object({
      routineId: z.string(),
      sessionId: z.string(),
      change: z.enum(["started", "ended"]),
      mode: z.enum(["interactive", "batch"]),
      takeover: z.boolean(),
      exitCode: z.number().nullable(),
      description: z.string(),
    }),
  }),
  defineTopic({
    name: "routine.published",
    description: "Free-form events routines publish for others to consume.",
    schema: z.json(),
  }),
  defineTopic({
    name: "session.ended",
    description: "An agent session of a routine ended (its own runs and take-overs alike), as the runner's status reported it.",
    schema: z.object({
      routineId: z.string(),
      sessionId: z.string(),
      mode: z.enum(["interactive", "batch"]),
      takeover: z.boolean(),
      resumes: z.string().nullable(),
      exitCode: z.number().nullable(),
      /** When the session started (ms), e.g. to tell whether a signal came from it. */
      startedAt: z.number(),
    }),
  }),
  defineTopic({ name: "job.failed", schema: z.object({ job: z.string(), error: z.string() }) }),
  defineTopic({ name: "trigger.failed", schema: z.object({ trigger: z.string(), seq: z.number().nullable(), error: z.string() }) }),
];

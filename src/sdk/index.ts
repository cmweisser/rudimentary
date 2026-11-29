/**
 * The public API for module authors. Modules import from here and nothing
 * else (enforced by dependency-cruiser), so the engine's internals can change
 * without breaking them.
 */
export { z } from "zod";
export {
  defineConfig,
  defineJob,
  defineModule,
  defineTopic,
  defineWorkflow,
  eventTrigger,
  job,
  scheduleTrigger,
} from "../core/define.ts";
export type {
  ApprovalRequest,
  ApprovalResponse,
  Config,
  EventTrigger,
  JobContext,
  JobDef,
  JobInstance,
  ModuleDef,
  PollOutcome,
  Schedule,
  ScheduleTrigger,
  SessionResult,
  StartRequest,
  StateContext,
  StateDef,
  TopicDef,
  Transition,
  TriggerDef,
  WaitProvider,
  WaitResult,
  Waits,
  WorkflowDef,
} from "../core/define.ts";
export type { Duration } from "../core/duration.ts";
export type { Json } from "../core/json.ts";
export type { Where } from "../core/match.ts";
export type { EventRecord } from "../core/model.ts";
export type { AgentRunner, AgentSpec, SessionStatus } from "../ports/runner.ts";
export type { ExecResult } from "../ports/system.ts";

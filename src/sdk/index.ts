// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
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
  defineSignal,
  defineTopic,
  defineWorkflow,
  eventTrigger,
  job,
  pool,
  scheduleTrigger,
  space,
  workflowRef,
} from "../core/define.ts";
export { renderReview, threadRepliesSchema } from "../core/review.ts";
export { agentQuestion, questionFields, suggest } from "../core/questions.ts";
export type { AgentQuestion } from "../core/questions.ts";
export { agentTurn, agentTurns, DEFAULT_CRASH_RETRY } from "../core/turns.ts";
export { isPrompt, joinPrompts, promptParts, promptText, renderParts, renderPrompt } from "../core/prompt.ts";
export { blocks, ContractViolation, RetryableError } from "../core/contract.ts";
export type { AgentStepTurn, Contract, ContractContext, ExitChoice, ExitDef, ReadKey, StateView } from "../core/contract.ts";
export { changedStates, diffState, diffWorkflows, previewRouting, schemaProblem } from "../core/contractdiff.ts";
export type { Change, ContractDiff, DiffStatus, RecordedVisit, RoutingItem, RoutingKind, StateDescription, StateDiff, WorkflowDescription, WorkflowDiff } from "../core/contractdiff.ts";
export { evidenceRefSchema, refText } from "../core/decision.ts";
export type { DecidesDef, DecisionOption, DecisionRequest, DecisionResponse, DecisionSpec, Evidence, EvidenceRef } from "../core/decision.ts";
export { critiqueLoop, critiqueSource, loopRecord, LOOP_OUTCOMES } from "../core/loop.ts";
export type { CritiqueLoopDef, LoopExecution, LoopOutcome, LoopOutput, LoopStateDef, LoopRecord, LoopRole, LoopRound, LoopTurn, Verdict } from "../core/loop.ts";
export type { PartValue, Prompt, PromptInput, PromptPart, PromptValue } from "../core/prompt.ts";
export type { CrashRetry, ExecutionBudget, TurnResult, TurnSpec } from "../core/turns.ts";
export { agentManifest } from "../core/define.ts";
export type {
  AgentDecl,
  AgentManifest,
  AgentStart,
  ApprovalRequest,
  ApprovalResponse,
  Artifact,
  ArtifactRef,
  Artifacts,
  AgentEnvValue,
  Config,
  EventHandler,
  EventTrigger,
  InputRequest,
  JobContext,
  JobDef,
  JobInstance,
  LocalAgentProfile,
  LocalRunnerConfig,
  ModuleDef,
  PollOutcome,
  PoolDef,
  ReviewAnchor,
  ReviewRequest,
  ReviewResponse,
  ReviewThread,
  RoutineResult,
  Schedule,
  ScheduleTrigger,
  SessionInfo,
  SessionResult,
  Sessions,
  SignalDef,
  SpaceDef,
  SpaceInfo,
  StartRequest,
  StateContext,
  StateDef,
  StateManifest,
  ThreadReply,
  TopicDef,
  Transition,
  TriggerDef,
  Uses,
  WaitProvider,
  WaitResult,
  Waits,
  WhereOf,
  WorkflowDef,
  WorkflowRef,
} from "../core/define.ts";
export type { Duration } from "../core/duration.ts";
export { parseDuration } from "../core/duration.ts";
export type { Json } from "../core/json.ts";
export type { Where } from "../core/match.ts";
export type { EventRecord } from "../core/model.ts";
export type { AgentChoices, AgentRunner, AgentSpec, ModelChoice, SessionStatus, SessionUsage } from "../ports/runner.ts";
export type { AgentOverride, AgentOverrides } from "../core/model.ts";
export type { AgentSlot } from "../core/overrides.ts";
export { ModelUnavailableError } from "../ports/runner.ts";
export type { ExecResult } from "../ports/system.ts";

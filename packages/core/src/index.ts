export { SessionStore } from './store'
export { openDb, type Db } from './db'
export { ChatLog, type ChatMessage } from './chatlog'
export {
  type BotPolicy,
  BRIEF_READS,
  type DecisionSource,
  decide,
  defaultPolicy,
  type GateOutcome,
  matches,
  type Mode,
  OUTSIDE,
  READ_LIMIT,
  READS_ONLY,
} from './gate'
export { type ApprovalRequest, ApprovalQueue, type Resolution } from './approvals'
export { HookServer } from './hook-server'
export {
  Bridge,
  type BridgeHost,
  type BridgeTransport,
  cardBody,
  cutMessage,
  LiveChecklist,
  type OutboundRef,
  type Sender,
  splitMessage,
  type StepStatus,
} from './bridge'
export { amendmentReason, type ApprovalReply, parseApprovalReply } from './reply'
export { fetchAudio, transcribe, type VoiceBackend, type VoiceConfig, voiceConfigFromEnv, VoiceUnavailable } from './voice'
export { type BudgetVerdict, checkBudget, type Guardrails, inQuietHours, recordTurn } from './budget'
export {
  appendRoutine,
  archivePersona,
  createPersona,
  installPersona,
  loadPersona,
  loadPersonas,
  memoryDir,
  type Persona,
  type PersonaPatch,
  readMemory,
  removeRoutine,
  setConfigValues,
  setRoutine,
  updatePersona,
  setPersonaMode,
  VALID_ID,
  writeMemory,
} from './persona'
export { TurnRunner, type TurnResult } from './runner'
export { LATE, routineName, type RoutineOutcome, type RoutineRun, RUN_NOW, Scheduler, SKIPPED } from './scheduler'
export { type CompileResult, compileRoutine, type RawAction, renderRoutineToml } from './recorder'
export {
  EXPECT_KINDS,
  type ExpectKind,
  loadRoutine,
  parseExpect,
  refuseReplayOnCodex,
  type Routine,
  type RoutineStep,
  type StepVerb,
  validateRoutine,
  verbTool,
} from './routine'
export { Owners, type Role } from './owners'
export { resolveInScope, safeMemoryName } from './scope'
export {
  loadPack,
  loadPacks,
  missingEnv,
  type Pack,
  type PackGrants,
  packGrants,
  type PackServer,
  refuseOnCodex,
  withPacks,
} from './packs'
export { TokenStore } from './tokens'
export { SecretStore } from './secrets'
export { cliEnv } from './cli-env'
export {
  failoverNotice,
  type FailoverStep,
  nextProvider,
  type ProviderChoice,
  shouldFailover,
} from './failover'
export { DEFAULT_HANDOFF_CAP, type Handoff, handoffCount, parseHandoffs, recordHandoff, tryHandoff } from './handoff'

// Normalized events every provider adapter emits. Kept exactly as big as the
// Claude adapter needs (PLAN Phase 0); grows only when a second adapter demands it.
export type AgentEvent =
  | { type: 'text'; text: string } // streamed assistant text delta
  | { type: 'tool_call'; name: string; input: unknown }
  // After a tool_call, when the adapter runs tools itself and so knows how it
  // went. ok is false for a refusal as well as a failure. The CLI adapters run
  // tools inside the vendor binary and never send it.
  | { type: 'tool_result'; name: string; ok: boolean }
  | {
      // Yielded only for successful turns; failures arrive as a thrown
      // AdapterError, so there is exactly one failure signal.
      type: 'result'
      sessionId: string
      resultText?: string
      costUsd?: number // provider's own estimate, not a measurement
      numTurns?: number
      raw: unknown
    }
  | { type: 'warning'; message: string }

export type AdapterErrorKind = 'auth' | 'limit' | 'killed' | 'other'

export class AdapterError extends Error {
  constructor(
    public kind: AdapterErrorKind,
    message: string,
    public hint?: string, // provider-specific remediation, ready to show a human
  ) {
    super(message)
    this.name = 'AdapterError'
  }
}

export interface ProviderAdapter {
  name: string
  // scripted: no model chooses the calls. They are steps the owner recorded
  // and read, so nothing a tool returns can steer the next one.
  capabilities: { streaming: boolean; tools: boolean; midTurnGating: boolean; scripted?: boolean }
  // One provider turn. Pass resume to continue an existing provider session;
  // the new/continued session id arrives on the 'result' event. Adapters accept
  // their own extra options (tool grants, gate wiring) on the same object.
  startTurn(input: string, opts?: { resume?: string; [k: string]: unknown }): AsyncIterable<AgentEvent>
}
export {
  appendBoard,
  boardPath,
  createRoom,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_MAX_TURNS,
  type Directives,
  type DiscussionResult,
  loadRoom,
  loadRooms,
  OUTSIDE_MARK,
  parseDirectives,
  type Phase,
  type Protocol,
  PROTOCOLS,
  readBoard,
  ROLES,
  type Room,
  RoomLog,
  type RoomHooks,
  type RoomMember,
  type RoomMessage,
  RoomOrchestrator,
  roomPrompt,
  type RoomSpec,
  type StopReason,
} from './room'
export {
  DirWatch,
  parseTriggers,
  RateLimiter,
  type Trigger,
  type TriggerKind,
  TriggerSecrets,
  verifyWebhook,
  watchPrompt,
  webhookPrompt,
} from './triggers'
export { loadSkills, readSkill, safeSkillName, type Skill, skillsBriefing } from './skills'

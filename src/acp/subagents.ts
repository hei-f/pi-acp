import type { SessionConfigOption, SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve as resolvePath } from 'node:path'
import {
  ChildSessionTailer,
  DELEGATION_LABEL,
  absolutePathString,
  asRecord,
  canonicalPath,
  canonicalizeMaybeMissing,
  delegationSessionMessage,
  fallbackTranscript,
  isPathInside,
  nonEmptyString,
  resolveParentSessionIdentity,
  resolveTrustedChildSessionFile,
  safeDisplayText,
  safeSingleLineLabel,
  type ChildSessionTrust,
  type ChildTranscriptUpdate,
  type DelegationMessageIds,
  type ParentSessionIdentity
} from './subagent-transcript.js'
import { normalizePiMessageText } from './translate/pi-messages.js'
import { hasHiddenMarker } from './subagent-text.js'
import {
  looksLikeRevivalPrompt,
  revivalPromptMatches,
  scanRevivalCandidates,
  type RevivalBoundaryCandidate,
  type RevivalExpectation,
  type RevivalPrompt
} from './subagent-revival.js'
import {
  metadataFromRow,
  metadataSnapshotFromState,
  mergeSubagentMetadata,
  subagentFooterConfigOptions,
  subagentMetadataCardCreate,
  subagentMetadataCardText,
  subagentMetadataCardUpdate,
  type SubagentMetadataSnapshot,
  type SubagentMetadataSource,
  type SubagentMetadataState
} from './subagent-metadata.js'
import {
  isPositionalTaskLaunchArgs,
  isSubagentLaunchArgs,
  parseLaunchChildren,
  parseResumeArgs,
  snapshotTaskFieldState,
  subagentToolKind,
  type LaunchChild,
  type ResumeArgs
} from './subagent-launch.js'
export {
  isSubagentTool,
  isSubagentLaunchArgs,
  isSubagentResumeTool,
  parseResumeArgs,
  subagentToolKind,
  type ResumeArgs
} from './subagent-launch.js'
export {
  SubagentNotificationRouter,
  SUBAGENT_INCREMENTAL_CHILD_NOTIFY_CUSTOM_TYPE,
  SUBAGENT_NOTIFY_CUSTOM_TYPE,
  isSubagentNotificationMessage
} from './subagent-notification-router.js'

// Exposes pi-subagents runs as ACP subagent sessions: https://agentclientprotocol.com/rfds/subagents

export { absolutePathString, asRecord, nonEmptyString }

export type SubagentStopReason = 'end_turn' | 'cancelled' | 'error'
type ChildStatus = 'running' | 'unknown' | SubagentStopReason

export type SubagentSessionUpdate = Extract<SessionUpdate, { sessionUpdate: 'subagent_update' }>
export type SubagentNotificationUpdate = SessionUpdate

export type SubagentPublisher = (sessionId: string, update: SubagentNotificationUpdate) => void

export type SubagentChildSnapshot = {
  key: string
  status: ChildStatus
  agent?: string
  label?: string
  sessionName?: string
  task?: string
  taskHidden?: boolean
  sessionFile?: string
  cwd?: string
  messages?: unknown[]
  finalOutput?: string
  error?: string
  currentTool?: string
  currentObject?: string
  startedAt?: number
  endedAt?: number
  durationMs?: number
  runId?: string
  childId?: string
  workflowKey?: string
  index?: number
  asyncDir?: string
  detached?: boolean
  metadataSnapshots?: SubagentMetadataSnapshot[]
}

type ResumeRelation =
  | { kind: 'child'; sourceRunId: string }
  | { kind: 'workflow'; sourceRunId: string; reusedFrom?: string }
  | { kind: 'external'; sourceRunIds: string[] }
  | { kind: 'conflict' }
  | { kind: 'none' }

type AsyncStatusRecord = {
  status: ChildStatus
  children: SubagentChildSnapshot[]
  truncated: boolean
  ordinaryParallel: boolean
  ordinaryAsyncSingle: boolean
  ordinaryAsyncChild: boolean
  stepCount: number
  sessionId?: string
  toolCallId?: string
  runId?: string
  sessionRoot?: string
  resumeRelation: ResumeRelation
}

const DEFAULT_POLL_INTERVAL_MS = 250
const MAX_STATUS_READ_FAILURES = 20
const MAX_STATUS_BYTES = 4 * 1024 * 1024
const MAX_FINAL_TAIL_ATTEMPTS = 20

export function clientSupportsSubagents(clientCapabilities: unknown): boolean {
  const capabilities = asRecord(clientCapabilities)
  return asRecord(capabilities?.subagents) !== null
}

function toStatus(raw: unknown): ChildStatus | undefined {
  switch (raw) {
    case 'running':
      return 'running'
    case 'complete':
    case 'completed':
      return 'end_turn'
    case 'stopped':
    case 'paused':
      return 'cancelled'
    case 'failed':
    case 'rejected':
    case 'partial':
      return 'error'
    // Detached from its run and left to finish on its own, where it is no longer followed.
    case 'detached':
      return 'unknown'
    default:
      return undefined
  }
}

function isSkippedStatus(raw: unknown): boolean {
  return raw === 'queued' || raw === 'pending'
}

function statusOrDefault(raw: unknown, fallback: ChildStatus): ChildStatus {
  const status = toStatus(raw)
  if (status) return status
  return raw === undefined || raw === null ? fallback : 'unknown'
}

function resultStatus(result: Record<string, unknown>): ChildStatus {
  if (result.stopped === true || result.interrupted === true) return 'cancelled'
  if (result.detached === true) return 'unknown'
  const progress = asRecord(result.progress)
  if (isSkippedStatus(result.status) || isSkippedStatus(progress?.status)) return 'unknown'
  const reported = toStatus(result.status) ?? toStatus(progress?.status)
  if (reported) return reported
  const failed = (typeof result.exitCode === 'number' && result.exitCode !== 0) || nonEmptyString(result.error)
  return failed ? 'error' : 'end_turn'
}

function isContainerRow(row: Record<string, unknown>): boolean {
  if (row.container === true || row.isContainer === true) return true
  if (nonEmptyString(row.kind) === 'workflow' && !nonEmptyString(row.workflowKey) && !nonEmptyString(row.childId))
    return true
  if (
    nonEmptyString(row.mode) === 'workflow' &&
    !nonEmptyString(row.workflowKey) &&
    !nonEmptyString(row.childId) &&
    !nonEmptyString(row.runId)
  )
    return true
  return false
}

// pi-subagents names a workflow child by its key (`workflowKey` on results and status steps,
// `childId` in workflowChildren) and any other child by its launch index, and keeps both stable
// from the first progress snapshot to the final result. Keying on them gives a child the same
// session ID live, in status.json and on replay.
function childKey(row: Record<string, unknown>, position: number): string {
  const index = typeof row.index === 'number' ? row.index : undefined
  const workflowKey = nonEmptyString(row.workflowKey) ?? nonEmptyString(row.childId)
  if (workflowKey) return index ? `${workflowKey}:${index}` : workflowKey
  const runId = nonEmptyString(row.runId)
  if (runId) return `run:${runId}`
  return String(index ?? position)
}

function mergeDefined<T extends object>(target: T, source: Partial<T>): T {
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined) (target as Record<string, unknown>)[name] = value
  }
  return target
}

function numeric(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function sessionMessageText(update: ChildTranscriptUpdate): string {
  if (update.sessionUpdate !== 'session_message' || !Array.isArray(update.content)) return ''
  return normalizePiMessageText(update.content)
}

function addChildren(
  children: Map<string, SubagentChildSnapshot>,
  rows: unknown,
  statusOf: (row: Record<string, unknown>) => ChildStatus | undefined,
  source: SubagentMetadataSource
): void {
  if (!Array.isArray(rows)) return

  rows.forEach((rawRow, position) => {
    const row = asRecord(rawRow)
    if (!row || isContainerRow(row)) return
    const progress = asRecord(row.progress)
    if (isSkippedStatus(row.status) || isSkippedStatus(row.state)) return
    const status = statusOf(row)
    if (!status) return
    const key = childKey(row, position)
    const child = children.get(key) ?? { key, status: 'running' }
    const activity = asRecord(row.activity)
    const progressSummary = asRecord(row.progressSummary)
    const rowTask = snapshotTaskFieldState(row, ['task', 'description'])
    const taskState =
      rowTask.task !== undefined || rowTask.taskHidden
        ? rowTask
        : snapshotTaskFieldState(progress ?? {}, ['task', 'description'])
    const metadataSnapshots = [...(child.metadataSnapshots ?? [])]
    const rowMetadata = metadataFromRow(row, source)
    if (rowMetadata) metadataSnapshots.push(rowMetadata)
    if (source !== 'status' && progress) {
      const progressMetadata = metadataFromRow(progress, 'progress')
      if (progressMetadata) metadataSnapshots.push(progressMetadata)
    }
    children.set(
      key,
      mergeDefined(child, {
        status,
        agent: nonEmptyString(row.agent) ?? nonEmptyString(progress?.agent),
        label: safeSingleLineLabel(row.label),
        sessionName: safeSingleLineLabel(row.sessionName) ?? safeSingleLineLabel(progress?.sessionName),
        task: taskState.task,
        taskHidden: taskState.taskHidden,
        sessionFile: absolutePathString(row.sessionFile) ?? absolutePathString(progress?.sessionFile),
        cwd: absolutePathString(row.worktreePath) ?? absolutePathString(row.cwd),
        messages: Array.isArray(row.messages) ? row.messages : undefined,
        finalOutput: safeDisplayText(row.finalOutput) ?? safeDisplayText(row.output),
        error: safeDisplayText(row.error) ?? safeDisplayText(progress?.error),
        currentTool:
          nonEmptyString(row.currentTool) ??
          nonEmptyString(activity?.currentTool) ??
          nonEmptyString(progress?.currentTool),
        currentObject: safeSingleLineLabel(row.currentPath, 120) ?? safeSingleLineLabel(progress?.currentPath, 120),
        startedAt: numeric(row.startedAt) ?? numeric(progress?.startedAt),
        endedAt: numeric(row.endedAt) ?? numeric(progress?.endedAt),
        durationMs:
          numeric(row.durationMs) ??
          numeric(activity?.durationMs) ??
          numeric(progress?.durationMs) ??
          numeric(progressSummary?.durationMs),
        runId: nonEmptyString(row.runId) ?? nonEmptyString(progress?.runId),
        childId: nonEmptyString(row.childId),
        workflowKey: nonEmptyString(row.workflowKey),
        index: typeof row.index === 'number' ? row.index : undefined,
        asyncDir: absolutePathString(row.asyncDir) ?? absolutePathString(progress?.asyncDir),
        detached: row.detached === true || row.state === 'detached' ? true : undefined,
        metadataSnapshots: metadataSnapshots.length > 0 ? metadataSnapshots : undefined
      })
    )
  })
}

// A workflow can return while children it launched in the background keep running. Its inventory
// is complete by then, and nothing in it says where such a child's own run reports its status, so
// the child can no longer be followed.
function addWorkflowChildren(
  children: Map<string, SubagentChildSnapshot>,
  workflowChildren: unknown,
  fallback: ChildStatus,
  source: SubagentMetadataSource
): void {
  const inventory = asRecord(workflowChildren)
  addChildren(
    children,
    inventory?.children,
    row => {
      const status = toStatus(row.state) ?? fallback
      return status === 'running' && inventory?.inventoryComplete === true ? 'unknown' : status
    },
    source
  )
}

type ParsedRun = {
  asyncDir?: string
  asyncId?: string
  children: SubagentChildSnapshot[]
  truncated: boolean
}

function parseSubagentResult(result: unknown): ParsedRun | null {
  const resultRecord = asRecord(result)
  const details = asRecord(resultRecord?.details)
  if (!details || !nonEmptyString(details.mode) || details.mode === 'management') return null

  const children = new Map<string, SubagentChildSnapshot>()
  addChildren(children, details.progress, row => statusOrDefault(row.status, 'running'), 'progress')
  addChildren(children, details.results, resultStatus, 'result')
  addWorkflowChildren(children, details.workflowChildren, 'running', 'result')
  const truncation = asRecord(details.truncation)
  return {
    asyncDir: absolutePathString(details.asyncDir),
    asyncId: nonEmptyString(details.asyncId) ?? nonEmptyString(details.runId),
    children: [...children.values()],
    truncated: truncation?.truncated === true || asRecord(details.workflowChildren)?.inventoryComplete === false
  }
}

/** Reads the children of a run from a `subagent` tool result, partial or final. */
export function extractSubagentRun(
  result: unknown
): { asyncDir: string | undefined; children: SubagentChildSnapshot[] } | null {
  const parsed = parseSubagentResult(result)
  if (!parsed) return null
  return { asyncDir: parsed.asyncDir, children: parsed.children }
}

function hasStatusWorkflowEvidence(status: Record<string, unknown>, steps: unknown[]): boolean {
  if (status.workflow !== undefined || status.workflowChildren !== undefined) return true
  if (nonEmptyString(status.parentWorkflowRunId) !== undefined || nonEmptyString(status.workflowKey) !== undefined) {
    return true
  }
  return steps.some(raw => {
    const row = asRecord(raw)
    return row !== null && (nonEmptyString(row.workflowKey) !== undefined || nonEmptyString(row.childId) !== undefined)
  })
}

function resumeRelationFromStatus(status: Record<string, unknown>): ResumeRelation {
  const revivedPresent = Object.hasOwn(status, 'revivedFrom') && status.revivedFrom !== undefined
  const revivedFrom = nonEmptyString(status.revivedFrom)
  const workflow = asRecord(status.workflow) ?? undefined
  const resumeOrigin = asRecord(workflow?.resumeOrigin) ?? undefined
  const originPresent = resumeOrigin !== undefined && Object.hasOwn(resumeOrigin, 'sourceRunId')
  const originSource = nonEmptyString(resumeOrigin?.sourceRunId)
  const reusedPresent =
    workflow !== undefined && Object.hasOwn(workflow, 'reusedFrom') && workflow.reusedFrom !== undefined
  const reusedFrom = nonEmptyString(workflow?.reusedFrom)
  const steps = Array.isArray(status.steps) ? status.steps : []
  const externalSources = steps.flatMap(raw => {
    const source = nonEmptyString(asRecord(asRecord(raw)?.externalJob)?.sourceRunId)
    return source ? [source] : []
  })
  const hasExternalJob = steps.some(raw => asRecord(raw)?.externalJob !== undefined)
  const hasExternal = externalSources.length > 0 || hasExternalJob
  const hasWorkflowEvidence = originPresent || reusedPresent || hasStatusWorkflowEvidence(status, steps)
  if (revivedPresent && !revivedFrom) return { kind: 'conflict' }
  if (originPresent && !originSource) return { kind: 'conflict' }
  if (reusedPresent && !reusedFrom) return { kind: 'conflict' }
  if (revivedFrom && (hasWorkflowEvidence || hasExternal)) return { kind: 'conflict' }
  if (revivedFrom) return { kind: 'child', sourceRunId: revivedFrom }
  if (reusedPresent && !originSource) return { kind: 'conflict' }
  if (originSource) {
    if (reusedFrom !== undefined && reusedFrom !== originSource) return { kind: 'conflict' }
    return { kind: 'workflow', sourceRunId: originSource, ...(reusedFrom !== undefined ? { reusedFrom } : {}) }
  }
  if (hasWorkflowEvidence) return { kind: 'conflict' }
  if (hasExternal) return { kind: 'external', sourceRunIds: externalSources }
  return { kind: 'none' }
}

/** Ordinary async parallel runs keep one positional status row per public task. */
function isOrdinaryParallelStatus(
  status: Record<string, unknown>,
  steps: unknown[],
  resumeRelation: ResumeRelation,
  truncated: boolean
): boolean {
  if (truncated || status.mode !== 'parallel' || resumeRelation.kind !== 'none') return false
  if (status.workflow !== undefined || status.workflowChildren !== undefined) return false
  if (nonEmptyString(status.parentWorkflowRunId) || nonEmptyString(status.workflowKey)) return false
  if (steps.length === 0) return false
  const groups = Array.isArray(status.parallelGroups) ? status.parallelGroups : null
  if (!groups || groups.length !== 1) return false
  const group = asRecord(groups[0])
  if (!group || group.start !== 0 || group.count !== steps.length || group.stepIndex !== 0) return false
  return steps.every(raw => {
    const row = asRecord(raw)
    if (!row || isContainerRow(row) || row.index !== undefined) return false
    if (nonEmptyString(row.workflowKey) || nonEmptyString(row.childId) || nonEmptyString(row.runId)) return false
    return nonEmptyString(row.agent) !== undefined
  })
}

function parseAsyncStatusRecord(status: Record<string, unknown>): AsyncStatusRecord {
  const rawState = status.state ?? 'running'
  const runState = rawState === 'queued' || rawState === 'pending' ? 'running' : (rawState as string | undefined)
  const resolved = toStatus(runState) ?? 'unknown'
  const children = new Map<string, SubagentChildSnapshot>()
  addChildren(children, status.steps, row => statusOrDefault(row.status, 'unknown'), 'status')
  addWorkflowChildren(children, status.workflowChildren, resolved, 'status')
  const truncation = asRecord(status.truncation)
  const workflowChildren = asRecord(status.workflowChildren)
  const truncated = truncation?.truncated === true || workflowChildren?.inventoryComplete === false
  const resumeRelation = resumeRelationFromStatus(status)
  const steps = Array.isArray(status.steps) ? status.steps : []
  const workflowEvidence =
    hasStatusWorkflowEvidence(status, steps) || steps.some(raw => asRecord(raw)?.externalJob !== undefined)
  const childList = [...children.values()]
  const ordinaryShape =
    !truncated && !workflowEvidence && steps.length === 1 && !isContainerRow(asRecord(steps[0]) ?? {})
  return {
    status: resolved,
    children: childList,
    truncated,
    ordinaryParallel: isOrdinaryParallelStatus(status, steps, resumeRelation, truncated),
    ordinaryAsyncSingle: ordinaryShape && resumeRelation.kind === 'none',
    ordinaryAsyncChild: ordinaryShape && resumeRelation.kind === 'child' && childList.length === 1,
    stepCount: steps.length,
    sessionId: nonEmptyString(status.sessionId),
    toolCallId: nonEmptyString(status.toolCallId),
    runId: nonEmptyString(status.runId),
    sessionRoot: absolutePathString(status.sessionRoot),
    resumeRelation
  }
}

type StatusFileRead =
  | { kind: 'ok'; realDir: string; raw: Record<string, unknown> }
  | { kind: 'transient' }
  | { kind: 'rejected' }

function readStatusFile(dir: unknown, allowedRoots?: readonly string[]): StatusFileRead {
  if (typeof dir !== 'string' || !dir.trim() || !isAbsolute(dir) || dir.includes('\u0000')) {
    return { kind: 'rejected' }
  }
  let realDir: string
  try {
    realDir = realpathSync(dir)
    if (!statSync(realDir).isDirectory()) return { kind: 'rejected' }
  } catch {
    return { kind: 'transient' }
  }
  if (allowedRoots && !allowedRoots.some(root => isPathInside(root, realDir))) return { kind: 'rejected' }

  let realStatus: string
  try {
    realStatus = realpathSync(join(realDir, 'status.json'))
    const info = statSync(realStatus)
    if (!info.isFile()) return { kind: 'transient' }
    if (info.size > MAX_STATUS_BYTES) return { kind: 'rejected' }
    if (!isPathInside(realDir, realStatus)) return { kind: 'rejected' }
  } catch {
    return { kind: 'transient' }
  }

  try {
    const raw = asRecord(JSON.parse(readFileSync(realStatus, 'utf8')))
    if (!raw) return { kind: 'transient' }
    return { kind: 'ok', realDir, raw }
  } catch {
    return { kind: 'transient' }
  }
}

/** Reads a background run's status.json; null while it is missing or half-written. */
export function readAsyncSubagentStatus(
  asyncDir: string
): { status: ChildStatus; children: SubagentChildSnapshot[] } | null {
  const read = readStatusFile(asyncDir)
  if (read.kind !== 'ok') return null
  const parsed = parseAsyncStatusRecord(read.raw)
  return { status: parsed.status, children: parsed.children }
}

type Batch = {
  cardToolCallId: string
  children: Set<Child>
  ordinals: Map<string, number>
  final: boolean
  declared: boolean
  lastFingerprint: string | null
}

type Delegation = {
  ids: DelegationMessageIds
  hasTranscriptContent: boolean
  text: string
}

type PendingFinalTail = {
  status: ChildStatus
  partial: boolean
  attempts: number
  /** Only a live-confirmed status may be reported after the delayed tail completes. */
  confirmed: boolean
  token?: symbol
}

type Child = {
  sessionId: string
  mapKey: string
  info: SubagentChildSnapshot
  ordinal: number
  tailer?: ChildSessionTailer
  validatedSessionFile?: string
  trustedFilePath?: string
  fileIdentity?: { dev: number; ino: number }
  launchIndex?: number
  launchToolCallId: string
  announced: boolean
  sent: { title?: string; description?: string; cwd?: string }
  status?: ChildStatus
  wireStatus?: ChildStatus
  /** Replay history starts unconfirmed; only a trusted live source can report a current state. */
  statusConfirmed: boolean
  taskHidden: boolean
  hiddenDelegationPending: boolean
  hiddenUserEntrySeen: boolean
  launchTask?: string
  startedAt?: number
  endedAt?: number
  durationMs?: number
  fallbackSent: boolean
  metadata: SubagentMetadataState
  metadataCardCreated: boolean
  metadataCardText?: string
  delegations: Delegation[]
  seenDelegationIds: Set<string>
  /** Retained ordinary async registry fields. */
  reusableOrdinaryAsync: boolean
  registered: boolean
  summaryBatch: Batch
  runIds: Set<string>
  mergeStopped: boolean
  activeRoundRun: Run | null
  activeToken?: symbol
  roundSeq: number
  roundUserMessagesSent: Set<string>
  roundFallbacksSent: Set<string>
  roundVisible: boolean
  roundBoundaryVerified: boolean
  roundSnapshot?: SubagentChildSnapshot
}

type ResumeRun = {
  args: ResumeArgs
}

type Run = {
  toolCallId: string
  kind: 'launch' | 'resume'
  resume?: ResumeRun
  batch: Batch
  replayed: boolean
  launchChildren: LaunchChild[]
  positionalTaskLaunch: boolean
  children: Map<string, Child>
  aliases: Map<string, string>
  /** Set once the tool call returned and left the run going in the background. */
  asyncDir?: string
  asyncId?: string
  background: boolean
  statusReadFailures: number
  cancelled: boolean
  truncated: boolean
  token: symbol
  reusedChild?: Child
  reuseDecided?: boolean
  publicResumeMessage?: string
  reuseFallbackOnly?: boolean
  resultHint?: SubagentChildSnapshot
  replayPlan?: ReplayRoundPlan
}

type StatusReadRun = Pick<Run, 'toolCallId' | 'kind' | 'asyncId' | 'resume'>

export type SubagentReplayCall = {
  toolCallId: string
  toolName: string
  args: unknown
  result: unknown
}

type ReplayRoundPlan = {
  kind: 'launch' | 'resume'
  reuseEntry: boolean
  boundaryVerified: boolean
  publishFile: boolean
  segmentEnd?: number
  fallbackOnly: boolean
  superseded: boolean
}

type PlanEntry = {
  sessionId: string
  launchToolCallId: string
  filePath: string
  fileIdentity: { dev: number; ino: number }
  runIds: Set<string>
  resumes: PlannedResume[]
}

type PlannedResume = {
  toolCallId: string
  publicMessage?: string
  sourceRunId: string
  verifiedBoundary: boolean
  segmentEnd?: number
  publishFile: boolean
  fallbackOnly: boolean
  superseded: boolean
}

export class SubagentTracker {
  private readonly parentSessionId: string
  private readonly parentCwd: string
  private readonly parentSessionFile: string | null
  private readonly publish: SubagentPublisher
  private readonly pollIntervalMs: number
  private readonly maxStatusReadFailures: number
  private readonly now: () => number
  private readonly runs = new Map<string, Run>()
  private readonly batches = new Set<Batch>()
  private readonly knownRunIds = new Map<string, string>()
  private currentBatch: Batch | null = null
  private readonly replayedCalls = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private replaying = false
  private replayResumed = false
  private disposed = false
  private identityCache: ParentSessionIdentity | null | undefined = undefined
  private trustCache: ChildSessionTrust | null = null
  private tempRootsCache: string[] | null = null
  private readonly pendingFinalTails = new Map<Child, PendingFinalTail>()
  private readonly footerOptions = new Map<string, SessionConfigOption[]>()
  private readonly sentFooterOptions = new Map<string, string>()
  private readonly retainedChildren = new Map<string, Child>()
  private replayPlans = new Map<string, ReplayRoundPlan>()
  private planningRunIds = new Set<string>()

  constructor(opts: {
    parentSessionId: string
    parentCwd: string
    parentSessionFile?: string | null
    publish: SubagentPublisher
    pollIntervalMs?: number
    maxStatusReadFailures?: number
    now?: () => number
  }) {
    this.parentSessionId = opts.parentSessionId
    this.parentCwd = opts.parentCwd
    this.parentSessionFile = opts.parentSessionFile ?? null
    this.publish = opts.publish
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.maxStatusReadFailures = opts.maxStatusReadFailures ?? MAX_STATUS_READ_FAILURES
    this.now = opts.now ?? Date.now
  }

  onToolStart(toolCallId: string, toolName: string, args: unknown, fromReplay = false): void {
    if (this.disposed) return
    const toolClass = subagentToolKind(toolName)
    if (toolClass !== 'launch' && toolClass !== 'resume') return
    if (this.runs.has(toolCallId)) return
    const resumeArgs = toolClass === 'resume' ? parseResumeArgs(args) : null
    if (toolClass === 'resume' && !resumeArgs) return
    if (toolClass === 'launch' && !isSubagentLaunchArgs(args)) return
    const record = asRecord(args)
    if (this.currentBatch && !this.currentBatch.final && !this.isBatchActive(this.currentBatch)) {
      this.currentBatch.final = true
      this.emitSummary(this.currentBatch)
    }
    let batch: Batch
    if (resumeArgs) batch = this.createBatch(`subagent-summary:${this.parentSessionId}:${toolCallId}`, false)
    else if (this.currentBatch && !this.currentBatch.final) batch = this.currentBatch
    else if (this.replaying && this.currentBatch) {
      this.currentBatch.final = false
      this.batches.add(this.currentBatch)
      batch = this.currentBatch
    } else batch = this.createBatch(`subagent-summary:${this.parentSessionId}:${toolCallId}`)
    this.runs.set(toolCallId, {
      toolCallId,
      kind: resumeArgs ? 'resume' : 'launch',
      resume: resumeArgs ? { args: resumeArgs } : undefined,
      batch,
      replayed: fromReplay,
      launchChildren: resumeArgs ? [] : parseLaunchChildren(args),
      positionalTaskLaunch: resumeArgs ? false : isPositionalTaskLaunchArgs(args),
      children: new Map(),
      aliases: new Map(),
      background: resumeArgs ? true : record?.async === true,
      statusReadFailures: 0,
      cancelled: false,
      truncated: false,
      token: Symbol(toolCallId)
    })
  }

  onToolUpdate(toolCallId: string, partialResult: unknown): void {
    if (this.disposed) return
    const run = this.runs.get(toolCallId)
    if (!run || run.kind === 'resume') return
    const parsed = parseSubagentResult(partialResult)
    if (!parsed) return
    this.sync(run, parsed.children, { partial: true })
    this.refreshSummary()
    this.schedule()
  }

  onToolEnd(toolCallId: string, result: unknown, isError: boolean): void {
    if (this.disposed) return
    const run = this.runs.get(toolCallId)
    if (!run) return

    const parsed = parseSubagentResult(result)
    if (parsed?.truncated) run.truncated = true
    if (parsed?.children.length) run.resultHint = parsed.children[0]
    if (run.kind === 'resume') {
      if (!isError && parsed?.asyncDir && parsed.asyncId) {
        run.asyncDir = parsed.asyncDir
        run.asyncId = parsed.asyncId
        run.cancelled = false
        this.knownRunIds.set(toolCallId, parsed.asyncId)
        this.poll(run)
      } else {
        const outcome: ChildStatus = run.cancelled ? 'cancelled' : isError ? 'error' : 'end_turn'
        this.settle(run, [], outcome)
      }
      this.refreshSummary()
      this.schedule()
      return
    }
    if (parsed?.asyncDir && (!isError || run.background)) {
      run.asyncDir = parsed.asyncDir
      run.asyncId = parsed.asyncId ?? run.asyncId
      if (run.asyncId) this.knownRunIds.set(toolCallId, run.asyncId)
      run.cancelled = false
      this.sync(run, parsed.children, { partial: true })
      this.poll(run)
    } else {
      const outcome: ChildStatus = run.cancelled ? 'cancelled' : isError ? 'error' : 'end_turn'
      this.settle(run, parsed?.children ?? [], outcome)
    }
    this.refreshSummary()
    this.schedule()
  }

  /** Cancelling the parent stops the children it is waiting on; background runs keep going. */
  onParentCancelled(): void {
    for (const run of this.runs.values()) {
      if (!run.asyncDir && !run.background) run.cancelled = true
    }
  }

  /** Closes a foreground run whose tool call never ended. Adopted background runs keep running. */
  abandon(toolCallId: string, outcome: ChildStatus = 'unknown'): void {
    if (this.disposed) return
    const run = this.runs.get(toolCallId)
    if (!run || run.asyncDir) return
    this.settle(run, [], run.background ? 'unknown' : outcome)
    this.refreshSummary()
    this.schedule()
  }

  /** Collects trusted parent history launch/resume order and boundaries before replay publishes. */
  prepareReplay(calls: readonly SubagentReplayCall[]): void {
    this.replayPlans = new Map()
    this.planningRunIds = new Set(this.knownRunIds.values())
    const entries = new Map<string, PlanEntry>()
    const resolvePlannedSource = (targetId: string): { entry: PlanEntry; fullRunId: string } | null => {
      const aliasRunId = this.knownRunIds.get(targetId)
      const exact = new Map<string, { entry: PlanEntry; fullRunId: string }>()
      const prefix = new Map<string, { entry: PlanEntry; fullRunId: string }>()
      for (const entry of entries.values()) {
        for (const runId of entry.runIds) {
          const key = `${entry.sessionId}\u0000${runId}`
          if (runId === targetId || (aliasRunId !== undefined && aliasRunId === runId)) {
            exact.set(key, { entry, fullRunId: runId })
          } else if (
            targetId.length >= 8 &&
            targetId.length < 36 &&
            runId.startsWith(targetId) &&
            aliasRunId === undefined
          ) {
            prefix.set(key, { entry, fullRunId: runId })
          }
        }
      }
      const choose = (map: Map<string, { entry: PlanEntry; fullRunId: string }>) =>
        map.size === 1 ? [...map.values()][0]! : null
      return choose(exact) ?? choose(prefix)
    }

    for (const call of calls) {
      const toolClass = subagentToolKind(call.toolName)
      if (toolClass !== 'launch' && toolClass !== 'resume') continue
      if (asRecord(call.result)?.isError === true) continue
      const parsedResult = parseSubagentResult(call.result)
      if (!parsedResult?.asyncDir || !parsedResult.asyncId) continue
      const isLaunch = toolClass === 'launch'
      if (isLaunch && !isSubagentLaunchArgs(call.args)) continue
      const resumeArgs = isLaunch ? null : parseResumeArgs(call.args)
      if (!isLaunch && !resumeArgs) continue
      this.knownRunIds.set(call.toolCallId, parsedResult.asyncId)
      const tempRun: StatusReadRun = {
        toolCallId: call.toolCallId,
        kind: isLaunch ? 'launch' : 'resume',
        ...(resumeArgs ? { resume: { args: resumeArgs } } : {}),
        asyncId: parsedResult.asyncId
      }
      const read = this.readTrustedAsyncStatus(tempRun, parsedResult.asyncDir)
      if (read.kind !== 'ok') continue
      const { status, children } = read
      this.planningRunIds.add(parsedResult.asyncId)
      if (status.runId) this.planningRunIds.add(status.runId)
      if (isLaunch) {
        if (!status.ordinaryAsyncSingle || parsedResult.truncated || status.truncated) continue
        if (children.length !== 1) continue
        const trust = this.directoryTrust()
        const snapshot = children[0]!
        const canonical =
          trust && snapshot.sessionFile ? resolveTrustedChildSessionFile(snapshot.sessionFile, trust) : undefined
        if (!canonical) continue
        let info
        try {
          info = statSync(canonical)
        } catch {
          continue
        }
        if (!info.isFile()) continue
        const sessionId = `subagent:${this.parentSessionId}:${call.toolCallId}:${snapshot.key}`
        const entry: PlanEntry = {
          sessionId,
          launchToolCallId: call.toolCallId,
          filePath: canonical,
          fileIdentity: { dev: info.dev, ino: info.ino },
          runIds: new Set(),
          resumes: []
        }
        entry.runIds.add(parsedResult.asyncId)
        if (status.runId) entry.runIds.add(status.runId)
        for (const runId of entry.runIds) this.planningRunIds.add(runId)
        entries.set(sessionId, entry)
        continue
      }
      const relation = status.resumeRelation
      if (!status.ordinaryAsyncChild || parsedResult.truncated || relation.kind !== 'child') continue
      if (children.length !== 1) continue
      const resolved = resolvePlannedSource(resumeArgs!.targetId)
      if (!resolved || resolved.fullRunId !== relation.sourceRunId) continue
      const entry = resolved.entry
      const trust = this.directoryTrust()
      const snapshot = children[0]!
      const raw = absolutePathString(snapshot.sessionFile)
      const canonical = raw && trust ? resolveTrustedChildSessionFile(raw, trust) : undefined
      if (!canonical || canonical !== entry.filePath) continue
      let info
      try {
        info = statSync(canonical)
      } catch {
        continue
      }
      if (!info.isFile()) continue
      if (entry.fileIdentity.dev !== info.dev || entry.fileIdentity.ino !== info.ino) continue
      const planned: PlannedResume = {
        toolCallId: call.toolCallId,
        publicMessage: typeof resumeArgs!.raw.message === 'string' ? resumeArgs!.raw.message : undefined,
        sourceRunId: relation.sourceRunId,
        verifiedBoundary: false,
        publishFile: false,
        fallbackOnly: true,
        superseded: false
      }
      entry.resumes.push(planned)
      entry.runIds.add(relation.sourceRunId)
      entry.runIds.add(parsedResult.asyncId)
      if (status.runId) entry.runIds.add(status.runId)
      for (const runId of entry.runIds) this.planningRunIds.add(runId)
    }

    for (const entry of entries.values()) {
      if (entry.resumes.length === 0) continue
      const filePath = entry.filePath
      let identityOk = true
      try {
        const info = statSync(filePath)
        if (!info.isFile() || entry.fileIdentity.dev !== info.dev || entry.fileIdentity.ino !== info.ino) {
          identityOk = false
        }
      } catch {
        identityOk = false
      }
      const candidates: RevivalBoundaryCandidate[] = identityOk ? scanRevivalCandidates(filePath) : []
      const expectations: RevivalExpectation[] = entry.resumes.map(resume => ({
        sourceRunId: resume.sourceRunId,
        canonicalSessionFile: filePath,
        parentCwd: this.parentCwd,
        publicMessage: resume.publicMessage
      }))
      const signature = (expected: RevivalExpectation) =>
        `${expected.sourceRunId}\u0000${(expected.publicMessage ?? '').replace(/\r\n/g, '\n').trim()}`
      const expectedCounts = new Map<string, number>()
      const firstIndexBySignature = new Map<string, number>()
      for (const [index, expected] of expectations.entries()) {
        const key = signature(expected)
        expectedCounts.set(key, (expectedCounts.get(key) ?? 0) + 1)
        if (!firstIndexBySignature.has(key)) firstIndexBySignature.set(key, index)
      }
      let failStart = Number.POSITIVE_INFINITY
      if (!identityOk) failStart = 0
      for (const [key, expectedCount] of expectedCounts) {
        const expectation = expectations.find(item => signature(item) === key)!
        const actualCount = candidates.filter(
          candidate => candidate.parsed !== null && revivalPromptMatches(candidate.parsed, expectation)
        ).length
        if (actualCount < expectedCount) {
          failStart = Math.min(failStart, firstIndexBySignature.get(key) ?? 0)
        }
      }
      let candidateIndex = 0
      let stopped = false
      const matchedCandidateIndex = new Map<number, number>()
      for (const [index, resume] of entry.resumes.entries()) {
        if (index >= failStart) stopped = true
        if (!stopped) {
          const candidate = candidates[candidateIndex]
          if (candidate && candidate.parsed && revivalPromptMatches(candidate.parsed, expectations[index]!)) {
            resume.verifiedBoundary = true
            matchedCandidateIndex.set(index, candidateIndex)
            candidateIndex += 1
          } else {
            stopped = true
          }
        }
        if (stopped || !resume.verifiedBoundary) {
          resume.verifiedBoundary = false
          resume.fallbackOnly = true
          resume.publishFile = false
        }
      }
      for (const [index, resume] of entry.resumes.entries()) {
        resume.superseded = index < entry.resumes.length - 1
        if (!resume.verifiedBoundary) continue
        const matchedIndex = matchedCandidateIndex.get(index)!
        if (index < entry.resumes.length - 1) {
          const nextOffset = candidates[matchedIndex + 1]?.offset
          if (nextOffset === undefined) {
            resume.publishFile = false
            resume.fallbackOnly = true
            continue
          }
          resume.segmentEnd = nextOffset
          resume.publishFile = true
          resume.fallbackOnly = false
        } else {
          resume.publishFile = true
          resume.fallbackOnly = false
        }
      }
      for (const resume of entry.resumes) {
        this.replayPlans.set(resume.toolCallId, {
          kind: 'resume',
          reuseEntry: true,
          boundaryVerified: resume.verifiedBoundary,
          publishFile: resume.publishFile,
          segmentEnd: resume.segmentEnd,
          fallbackOnly: resume.fallbackOnly,
          superseded: resume.superseded
        })
      }
      const firstBoundary = candidates[0]?.offset
      this.replayPlans.set(entry.launchToolCallId, {
        kind: 'launch',
        reuseEntry: false,
        boundaryVerified: firstBoundary !== undefined,
        publishFile: firstBoundary !== undefined,
        segmentEnd: firstBoundary,
        fallbackOnly: firstBoundary === undefined,
        superseded: true
      })
    }
  }

  /**
   * Replays a recorded `subagent` tool call for `session/load`. Replayed state is history and never
   * becomes current on its own, including replayed `running`; after the load response only a
   * trusted live status can confirm and report a child's current state.
   */
  replay(toolCallId: string, args: unknown, result: unknown, toolName = 'subagent'): void {
    if (this.disposed || this.replayedCalls.has(toolCallId)) return
    this.replayedCalls.add(toolCallId)
    this.replaying = true
    this.replayResumed = false
    this.onToolStart(toolCallId, toolName, args, true)
    const run = this.runs.get(toolCallId)
    const plan = this.replayPlans.get(toolCallId)
    if (run && plan) run.replayPlan = plan
    this.onToolEnd(toolCallId, result, Boolean(asRecord(result)?.isError))
    const active = this.runs.get(toolCallId)
    if (active && plan && (plan.fallbackOnly || !plan.publishFile)) {
      for (const child of active.children.values()) {
        if (plan.kind === 'resume' && child.activeRoundRun === active) {
          this.sendRoundFallback(child, active, child.status ?? 'unknown')
        } else if (plan.kind === 'launch' && !child.fallbackSent) {
          this.sendFallback(child)
        }
      }
    }
    if (plan?.superseded) {
      const current = this.runs.get(toolCallId)
      if (current) {
        for (const child of current.children.values()) {
          if (child.activeRoundRun === current) child.activeRoundRun = null
        }
        this.runs.delete(toolCallId)
      }
    }
  }

  /** Ends replay and picks up background runs; async runs first poll for trusted current state. */
  resume(): void {
    if (this.disposed) return
    this.replaying = false
    this.replayResumed = true
    for (const run of [...this.runs.values()]) {
      if (run.asyncDir) this.poll(run)
      else this.tailActive(run)
    }
    for (const [sessionId, options] of this.footerOptions) {
      this.publishFooterOptions(sessionId, options)
    }
    if (this.currentBatch?.final) {
      this.batches.delete(this.currentBatch)
      this.currentBatch = null
    }
    this.refreshSummary()
    this.schedule()
  }

  /** Stops following every run. Children that are still working keep going, unobserved. */
  dispose(): void {
    if (this.disposed) return
    this.replaying = false
    this.replayResumed = true
    for (const run of this.runs.values()) {
      for (const child of run.children.values()) {
        if (child.status === undefined || child.status === 'running') {
          child.endedAt ??= this.now()
          this.announce(child, 'unknown')
        }
      }
    }
    for (const [child, pending] of this.pendingFinalTails) {
      child.endedAt ??= this.now()
      this.announce(child, pending.status === 'running' ? 'unknown' : pending.status)
    }
    this.pendingFinalTails.clear()
    this.runs.clear()
    this.retainedChildren.clear()
    this.refreshSummary()
    this.batches.clear()
    this.currentBatch = null
    this.disposed = true
    this.schedule()
  }

  private registerRetainedChild(run: Run, child: Child, statusRunId?: string): void {
    if (!child.reusableOrdinaryAsync || !child.trustedFilePath || !child.tailer) return
    if (run.asyncId) child.runIds.add(run.asyncId)
    if (statusRunId) child.runIds.add(statusRunId)
    child.fileIdentity ??= child.tailer.fileIdentity ?? undefined
    if (child.registered) return
    child.registered = true
    child.summaryBatch = run.batch
    child.launchToolCallId = run.toolCallId
    this.retainedChildren.set(child.sessionId, child)
  }

  private resolveReusableSource(targetId: string): { child: Child; fullRunId: string } | null {
    const aliasRunId = this.knownRunIds.get(targetId)
    const exact = new Map<string, { child: Child; fullRunId: string }>()
    const prefix = new Map<string, { child: Child; fullRunId: string }>()
    for (const child of this.retainedChildren.values()) {
      if (!child.reusableOrdinaryAsync) continue
      for (const runId of child.runIds) {
        const key = `${child.sessionId}\u0000${runId}`
        if (runId === targetId || (aliasRunId !== undefined && aliasRunId === runId)) {
          exact.set(key, { child, fullRunId: runId })
        } else if (
          targetId.length >= 8 &&
          targetId.length < 36 &&
          runId.startsWith(targetId) &&
          aliasRunId === undefined
        ) {
          prefix.set(key, { child, fullRunId: runId })
        }
      }
    }
    const choose = (map: Map<string, { child: Child; fullRunId: string }>) => {
      if (map.size !== 1) return null
      return [...map.values()][0]!
    }
    return choose(exact) ?? choose(prefix)
  }

  private resumeDisplayText(rawArgs: Record<string, unknown>): string | undefined {
    if (hasHiddenMarker(rawArgs)) return undefined
    return safeDisplayText(rawArgs.message)
  }

  private emitRoundUserMessage(child: Child, run: Run): void {
    if (!child.roundUserMessagesSent.has(run.toolCallId)) {
      child.roundUserMessagesSent.add(run.toolCallId)
      const text = run.publicResumeMessage ?? DELEGATION_LABEL
      this.publish(child.sessionId, {
        sessionUpdate: 'session_message',
        messageId: `subagent-round:${child.sessionId}:${child.roundSeq}`,
        ...this.participants(child),
        content: [{ type: 'text', text }]
      })
    }
  }

  private sendRoundFallback(child: Child, run: Run, status: ChildStatus): void {
    if (child.roundFallbacksSent.has(run.toolCallId)) return
    child.roundFallbacksSent.add(run.toolCallId)
    this.emitRoundUserMessage(child, run)
    const snapshot = child.roundSnapshot
    const result = hasHiddenMarker(snapshot)
      ? undefined
      : (safeDisplayText(snapshot?.finalOutput) ?? safeDisplayText(snapshot?.error))
    const text =
      result && !looksLikeRevivalPrompt(result)
        ? result
        : status === 'end_turn'
          ? 'Subagent completed.'
          : status === 'error'
            ? 'Subagent failed.'
            : status === 'cancelled'
              ? 'Subagent cancelled.'
              : status === 'running'
                ? 'Subagent running.'
                : 'Subagent status unknown.'
    this.publish(child.sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text }
    })
  }

  private tryReuseResume(
    run: Run,
    status: AsyncStatusRecord,
    children: SubagentChildSnapshot[]
  ): 'reused' | 'rejected-overlap' | 'none' {
    if (!status.ordinaryAsyncChild || run.truncated) return 'none'
    const relation = status.resumeRelation
    if (relation.kind !== 'child' || children.length !== 1) return 'none'
    const args = run.resume?.args
    if (!args) return 'none'
    const resolved = this.resolveReusableSource(args.targetId)
    if (!resolved || resolved.fullRunId !== relation.sourceRunId) return 'none'
    const child = resolved.child
    if (!child.reusableOrdinaryAsync || !child.trustedFilePath || !child.tailer) return 'none'
    if (child.activeRoundRun && child.activeRoundRun !== run) return 'rejected-overlap'
    const trust = this.directoryTrust()
    const raw = absolutePathString(children[0]?.sessionFile)
    const canonical = raw && trust ? resolveTrustedChildSessionFile(raw, trust) : undefined
    if (!canonical || canonical !== child.trustedFilePath || canonical !== child.tailer.path) return 'none'
    if (child.tailer.integrityFailed || !child.tailer.verifyPrefix()) return 'none'
    let size: number
    try {
      const info = statSync(canonical)
      if (!info.isFile()) return 'none'
      if (child.fileIdentity && (child.fileIdentity.dev !== info.dev || child.fileIdentity.ino !== info.ino)) {
        return 'none'
      }
      size = info.size
    } catch {
      return 'none'
    }
    if (size < child.tailer.cursor) return 'none'

    const replayPlan = run.replayPlan
    if (run.batch !== child.summaryBatch) {
      if (run.batch.children.size === 0) this.batches.delete(run.batch)
      run.batch = child.summaryBatch
    }
    child.summaryBatch.final = false
    child.activeRoundRun = run
    child.activeToken = run.token
    child.roundSeq += 1
    child.roundVisible = false
    child.roundBoundaryVerified = false
    child.roundSnapshot = run.resultHint ? mergeDefined({ ...children[0]! }, run.resultHint) : { ...children[0]! }
    child.status = 'running'
    child.startedAt = this.now()
    child.endedAt = undefined
    child.durationMs = undefined
    child.runIds.add(relation.sourceRunId)
    if (run.asyncId) child.runIds.add(run.asyncId)
    run.reusedChild = child
    run.publicResumeMessage = this.resumeDisplayText(args.raw)
    const planFallback =
      replayPlan !== undefined &&
      replayPlan.kind === 'resume' &&
      replayPlan.reuseEntry &&
      (!replayPlan.publishFile || replayPlan.fallbackOnly || !replayPlan.boundaryVerified)
    run.reuseFallbackOnly = child.mergeStopped || planFallback
    if (planFallback) child.mergeStopped = true
    this.pendingFinalTails.delete(child)
    run.children.set(child.mapKey, child)
    for (const id of this.snapshotIdentifiers({ ...children[0]!, key: child.mapKey })) {
      run.aliases.set(id, child.mapKey)
    }
    if (run.reuseFallbackOnly) {
      this.emitRoundUserMessage(child, run)
    } else {
      const expectation: RevivalExpectation = {
        sourceRunId: relation.sourceRunId,
        canonicalSessionFile: child.trustedFilePath,
        parentCwd: this.parentCwd,
        publicMessage: typeof args.raw.message === 'string' ? args.raw.message : undefined
      }
      child.tailer.beginRevivalRound((prompt: RevivalPrompt) => revivalPromptMatches(prompt, expectation))
    }
    return 'reused'
  }

  private identity(): ParentSessionIdentity | null {
    if (this.identityCache !== undefined) return this.identityCache
    this.identityCache = this.parentSessionFile
      ? resolveParentSessionIdentity(this.parentSessionFile, this.parentSessionId)
      : null
    return this.identityCache
  }

  // Child files stay untrusted until the expected session directory exists as a real directory.
  private directoryTrust(identity = this.identity()): ChildSessionTrust | null {
    if (this.trustCache) return this.trustCache
    if (!identity) return null
    try {
      const realRoot = realpathSync(identity.sessionRoot)
      if (realRoot !== identity.sessionRoot || !statSync(realRoot).isDirectory()) return null
    } catch {
      return null
    }
    this.trustCache = identity
    return this.trustCache
  }

  private sync(
    run: Run,
    snapshots: SubagentChildSnapshot[],
    opts: {
      partial?: boolean
      outcome?: ChildStatus
      terminal?: boolean
      positionalTaskLaunch?: boolean
      ordinaryAsync?: boolean
      statusRunId?: string
    } = {}
  ): void {
    const { partial, outcome, terminal, positionalTaskLaunch = false } = opts
    const live = !run.replayed || this.replayResumed
    for (const snapshot of snapshots) {
      const child = this.child(run, snapshot, positionalTaskLaunch)
      if (child.activeToken && child.activeToken !== run.token) continue
      if (opts.ordinaryAsync) child.reusableOrdinaryAsync = true
      if (run.kind === 'launch') {
        this.registerRetainedChild(run, child, opts.statusRunId)
      }
      if (run.reusedChild === child) {
        child.roundSnapshot = mergeDefined({ ...(child.roundSnapshot ?? snapshot) }, snapshot)
        if (run.resultHint) child.roundSnapshot = mergeDefined({ ...child.roundSnapshot }, run.resultHint)
      }
      let status: ChildStatus
      if (snapshot.status === 'unknown') status = 'unknown'
      else if (snapshot.status === 'running') {
        if (outcome === 'cancelled') status = child.info.detached || child.info.asyncDir ? 'unknown' : 'cancelled'
        else if (outcome === 'error') status = child.info.detached || child.info.asyncDir ? 'unknown' : 'error'
        else if (outcome === 'end_turn' || outcome === 'unknown' || terminal) status = 'unknown'
        else status = 'running'
      } else status = snapshot.status
      if (outcome === 'cancelled' && snapshot.status === 'error') status = 'cancelled'
      if (live) {
        child.statusConfirmed = true
        if (status === 'running') this.pendingFinalTails.delete(child)
      }

      if (status === 'running') this.tail(child, false, status)
      else this.finish(child, status, partial)
    }
  }

  private settle(
    run: Run,
    snapshots: SubagentChildSnapshot[],
    outcome: ChildStatus,
    opts: {
      terminal?: boolean
      positionalTaskLaunch?: boolean
      ordinaryAsync?: boolean
      statusRunId?: string
    } = {}
  ): void {
    const terminal = opts.terminal === true
    const positionalTaskLaunch = opts.positionalTaskLaunch === true
    this.sync(
      run,
      snapshots,
      terminal
        ? {
            terminal: true,
            positionalTaskLaunch,
            ordinaryAsync: opts.ordinaryAsync,
            statusRunId: opts.statusRunId
          }
        : {
            outcome,
            positionalTaskLaunch,
            ordinaryAsync: opts.ordinaryAsync,
            statusRunId: opts.statusRunId
          }
    )
    for (const child of run.children.values()) {
      if (child.activeToken && child.activeToken !== run.token) continue
      if (child.status === undefined || child.status === 'running') {
        const status: ChildStatus = terminal
          ? 'unknown'
          : outcome === 'cancelled'
            ? child.info.detached || child.info.asyncDir
              ? 'unknown'
              : 'cancelled'
            : outcome === 'error'
              ? child.info.detached || child.info.asyncDir
                ? 'unknown'
                : 'error'
              : 'unknown'
        this.finish(child, status)
      } else {
        // Settlement is final: tail once more for late records and give fileless children a result.
        this.finish(child, child.status)
      }
    }
    const { missing, ambiguous } = this.launchGaps(run)
    const resumable = run.kind === 'resume'
    if (terminal) {
      if (!resumable && missing.length > 0) {
        this.materializeLaunchChildren(run, 'unknown', missing, ambiguous, positionalTaskLaunch)
      }
    } else if (
      run.truncated ||
      run.children.size === 0 ||
      outcome === 'cancelled' ||
      outcome === 'error' ||
      outcome === 'unknown'
    ) {
      if (missing.length > 0) {
        const placeholderStatus: ChildStatus = run.truncated || outcome === 'unknown' ? 'unknown' : outcome
        this.materializeLaunchChildren(run, placeholderStatus, missing, ambiguous, positionalTaskLaunch)
      } else if (
        !resumable &&
        run.children.size === 0 &&
        run.launchChildren.length === 0 &&
        (run.truncated || outcome === 'unknown')
      ) {
        const child = this.child(run, { key: '0', status: 'unknown' }, positionalTaskLaunch)
        if (child.status === undefined || child.status === 'running') this.finish(child, 'unknown')
      }
    }
    for (const child of run.children.values()) {
      if (child.activeRoundRun === run) child.activeRoundRun = null
    }
    this.runs.delete(run.toolCallId)
  }

  private launchGaps(run: Run): { missing: number[]; ambiguous: number } {
    const keyHints = new Map<string, number>()
    run.launchChildren.forEach((launch, index) => {
      if (launch.keyHint) keyHints.set(launch.keyHint, index)
    })
    const matched = new Set<number>()
    let ambiguous = 0
    for (const child of run.children.values()) {
      if (child.launchIndex !== undefined) {
        matched.add(child.launchIndex)
        continue
      }
      const hintIndex = keyHints.get(child.mapKey)
      if (hintIndex !== undefined) {
        matched.add(hintIndex)
        continue
      }
      ambiguous += 1
    }
    const missing: number[] = []
    run.launchChildren.forEach((_, index) => {
      if (matched.has(index)) return
      missing.push(index)
    })
    return { missing, ambiguous }
  }

  private materializeLaunchChildren(
    run: Run,
    status: ChildStatus,
    indexes: readonly number[],
    ambiguous = 0,
    positionalTaskLaunch = false
  ): void {
    // Ambiguous rows already occupy some launch slots. Fill only the remaining count without
    // attributing them to a specific launch, so task and agent content is never inferred.
    const safeMetadata = ambiguous === 0
    let remaining = safeMetadata ? indexes.length : Math.max(0, indexes.length - ambiguous)
    for (const index of indexes) {
      if (remaining <= 0) break
      const launch = safeMetadata ? run.launchChildren[index] : undefined
      if (safeMetadata && !launch) continue
      const key = String(index)
      // A placeholder must not reuse a real child key or the alias it would match.
      if (run.children.has(key) || run.aliases.has(`k:${key}`)) continue
      const snapshot: SubagentChildSnapshot = {
        key,
        status,
        ...(launch
          ? { index, agent: launch.agent, label: launch.label, task: launch.task, taskHidden: launch.taskHidden }
          : {})
      }
      const child = this.child(run, snapshot, positionalTaskLaunch)
      child.launchIndex = safeMetadata ? index : undefined
      if (child.status === undefined || child.status === 'running') this.finish(child, status)
      remaining -= 1
    }
  }

  private snapshotIdentifiers(snapshot: SubagentChildSnapshot): string[] {
    const ids: string[] = [`k:${snapshot.key}`]
    const key = snapshot.workflowKey ?? snapshot.childId
    if (key) ids.push(`key:${key}`)
    if (snapshot.runId) ids.push(`run:${snapshot.runId}`)
    if (!key && !snapshot.runId && typeof snapshot.index === 'number') ids.push(`idx:${snapshot.index}`)
    return ids
  }

  private child(run: Run, snapshot: SubagentChildSnapshot, positionalTaskLaunch = false): Child {
    const ids = this.snapshotIdentifiers(snapshot)
    let key: string | undefined
    let child: Child | undefined
    for (const id of ids) {
      const existing = run.aliases.get(id)
      if (existing !== undefined) {
        key = existing
        child = run.children.get(existing)
        if (child) break
      }
    }
    let taskHiddenTransition = false
    if (!child) {
      key = snapshot.key
      while (run.children.has(key)) key = `${snapshot.key}#`
      const launch = this.launchForSnapshot(run, snapshot)
      const taskHidden = snapshot.taskHidden === true || launch.taskHidden === true
      const info: SubagentChildSnapshot = {
        ...snapshot,
        agent: snapshot.agent ?? launch.agent,
        label: snapshot.label ?? launch.label
      }
      if (taskHidden) {
        info.taskHidden = true
        delete info.task
      }
      const role = info.agent ?? 'subagent'
      const ordinal = (run.batch.ordinals.get(role) ?? 0) + 1
      run.batch.ordinals.set(role, ordinal)
      child = {
        // Session IDs are unique per connection, and a forked parent session repeats its tool call IDs.
        sessionId: `subagent:${this.parentSessionId}:${run.toolCallId}:${key}`,
        mapKey: key,
        info,
        ordinal,
        launchIndex: this.slotIndexForSnapshot(run, snapshot),
        announced: false,
        sent: {},
        statusConfirmed: !run.replayed || this.replayResumed,
        startedAt: snapshot.startedAt,
        endedAt: snapshot.endedAt,
        durationMs: snapshot.durationMs,
        taskHidden,
        hiddenDelegationPending: taskHidden,
        hiddenUserEntrySeen: false,
        launchTask: taskHidden ? undefined : this.launchTaskForSnapshot(run, snapshot, positionalTaskLaunch),
        fallbackSent: false,
        metadata: {},
        metadataCardCreated: false,
        delegations: [],
        seenDelegationIds: new Set(),
        launchToolCallId: run.toolCallId,
        reusableOrdinaryAsync: false,
        registered: false,
        summaryBatch: run.batch,
        runIds: new Set(),
        mergeStopped: false,
        activeRoundRun: run,
        activeToken: run.token,
        roundSeq: 0,
        roundUserMessagesSent: new Set(),
        roundFallbacksSent: new Set(),
        roundVisible: false,
        roundBoundaryVerified: false
      }
      run.batch.children.add(child)
      run.children.set(key, child)
    } else {
      const wasHidden = child.taskHidden
      mergeDefined(child.info, snapshot)
      if (snapshot.taskHidden === true) child.taskHidden = true
      if (child.taskHidden) {
        if (!wasHidden) taskHiddenTransition = true
        child.info.taskHidden = true
        delete child.info.task
        child.launchTask = undefined
      }
    }
    for (const metadata of snapshot.metadataSnapshots ?? []) {
      child.metadata = mergeSubagentMetadata(child.metadata, metadata).state
    }
    if (taskHiddenTransition) {
      const first = child.delegations[0]
      child.hiddenDelegationPending = !first?.hasTranscriptContent
      if (first) first.hasTranscriptContent = true
    }
    // Keep aliases pointing at the canonical map key.
    for (const id of ids) run.aliases.set(id, child.mapKey)
    if (!child.taskHidden && child.launchTask === undefined) {
      const launchTask = this.launchTaskForSnapshot(run, snapshot, positionalTaskLaunch)
      if (launchTask !== undefined) child.launchTask = launchTask
    }
    if (child.launchIndex === undefined) {
      const slotIndex = this.slotIndexForSnapshot(run, snapshot)
      if (slotIndex !== undefined) child.launchIndex = slotIndex
    }

    if (snapshot.startedAt !== undefined) child.startedAt = snapshot.startedAt
    if (snapshot.endedAt !== undefined) child.endedAt = snapshot.endedAt
    if (snapshot.durationMs !== undefined) child.durationMs = snapshot.durationMs
    if (child.startedAt === undefined) {
      child.startedAt =
        typeof child.durationMs === 'number' && Number.isFinite(child.durationMs)
          ? this.now() - Math.max(0, child.durationMs)
          : this.now()
    }
    if (child.endedAt === undefined && snapshot.status !== 'running' && child.status !== undefined) {
      child.endedAt = this.now()
    }

    const trust = this.directoryTrust()
    const { sessionFile } = child.info
    if (sessionFile && trust && sessionFile !== child.validatedSessionFile) {
      const validated = resolveTrustedChildSessionFile(sessionFile, trust)
      if (validated) {
        child.validatedSessionFile = sessionFile
        child.trustedFilePath = validated
        try {
          const info = statSync(validated)
          child.fileIdentity ??= { dev: info.dev, ino: info.ino }
        } catch {
          // The tailer reports the failure on its next read.
        }
        if (validated !== child.tailer?.path) {
          child.tailer = new ChildSessionTailer(validated, {
            cwd: child.info.cwd ?? this.parentCwd,
            participants: this.participants(child),
            trust,
            strictIntegrity: true,
            onHiddenUserMessage: firstUserEntry => {
              if (firstUserEntry) child.hiddenUserEntrySeen = true
            }
          })
          if (run.kind === 'resume' && !run.reusedChild) child.tailer.consumeAnyRevivalWrappers()
        }
      }
    }
    return child
  }

  private uniqueLaunchIndexForSnapshot(
    run: Run,
    snapshot: SubagentChildSnapshot,
    positionalTaskLaunch = false
  ): number | undefined {
    const launches = run.launchChildren
    if (launches.length === 0) return undefined
    const key = snapshot.workflowKey ?? snapshot.childId
    if (key) {
      const matches = launches.flatMap((launch, index) => (launch.keyHint === key ? [index] : []))
      if (matches.length === 1) return matches[0]
      return launches.length === 1 ? 0 : undefined
    }
    if (
      !snapshot.runId &&
      typeof snapshot.index === 'number' &&
      Number.isInteger(snapshot.index) &&
      snapshot.index >= 0 &&
      snapshot.index < launches.length
    ) {
      return snapshot.index
    }
    if (
      positionalTaskLaunch &&
      !snapshot.workflowKey &&
      !snapshot.childId &&
      !snapshot.runId &&
      snapshot.index === undefined &&
      /^\d+$/.test(snapshot.key)
    ) {
      const position = Number(snapshot.key)
      if (
        Number.isInteger(position) &&
        position >= 0 &&
        position < launches.length &&
        snapshot.key === String(position)
      ) {
        return position
      }
    }
    return launches.length === 1 ? 0 : undefined
  }

  private slotIndexForSnapshot(run: Run, snapshot: SubagentChildSnapshot): number | undefined {
    if (snapshot.workflowKey || snapshot.childId || snapshot.runId) {
      return this.uniqueLaunchIndexForSnapshot(run, snapshot)
    }
    if (
      typeof snapshot.index === 'number' &&
      Number.isInteger(snapshot.index) &&
      snapshot.index >= 0 &&
      snapshot.index < run.launchChildren.length
    ) {
      return snapshot.index
    }
    if (/^\d+$/.test(snapshot.key)) {
      const index = Number(snapshot.key)
      if (Number.isInteger(index) && index >= 0 && index < run.launchChildren.length) return index
    }
    return run.launchChildren.length === 1 ? 0 : undefined
  }

  private launchForSnapshot(run: Run, snapshot: SubagentChildSnapshot): LaunchChild {
    const unique = this.uniqueLaunchIndexForSnapshot(run, snapshot)
    if (unique !== undefined && run.launchChildren[unique]) return run.launchChildren[unique]
    if (typeof snapshot.index === 'number' && run.launchChildren[snapshot.index]) {
      return run.launchChildren[snapshot.index]
    }
    if (run.launchChildren.length === 1) return run.launchChildren[0]
    return {}
  }

  private launchTaskForSnapshot(
    run: Run,
    snapshot: SubagentChildSnapshot,
    positionalTaskLaunch = false
  ): string | undefined {
    if (snapshot.taskHidden) return undefined
    const index = this.uniqueLaunchIndexForSnapshot(run, snapshot, positionalTaskLaunch)
    if (index === undefined) return undefined
    const launch = run.launchChildren[index]
    if (!launch || launch.taskHidden || launch.task === undefined) return undefined
    return launch.task
  }

  private participants(child: Child) {
    return { senderSessionId: this.parentSessionId, recipientSessionId: child.sessionId }
  }

  private tailActive(run: Run): void {
    for (const child of run.children.values()) {
      if (child.status === 'running') this.tail(child)
    }
  }

  private poll(run: Run): void {
    if (!run.asyncDir) return
    const result = this.readTrustedAsyncStatus(run, run.asyncDir)
    const historical = run.replayed && !this.replayResumed
    if (result.kind === 'rejected') {
      if (!historical) this.settle(run, [], 'unknown')
      return
    }
    if (result.kind === 'transient') {
      if (historical) return
      run.statusReadFailures += 1
      if (run.statusReadFailures >= this.maxStatusReadFailures) this.settle(run, [], 'unknown')
      return
    }
    run.statusReadFailures = 0
    const { status, children } = result
    if (status.truncated) run.truncated = true
    if (run.kind === 'resume' && !run.reusedChild && !run.reuseDecided) {
      const reuse = this.tryReuseResume(run, status, children)
      if (reuse === 'rejected-overlap') {
        run.reuseDecided = true
        if (run.children.size === 0) {
          this.runs.delete(run.toolCallId)
          this.refreshSummary()
          return
        }
      } else if (reuse === 'none') {
        run.reuseDecided = true
      }
    }
    const ordinaryAsync = run.kind === 'launch' && status.ordinaryAsyncSingle && !run.truncated
    const positionalTaskLaunch =
      run.kind === 'launch' &&
      run.positionalTaskLaunch &&
      !run.truncated &&
      status.ordinaryParallel &&
      status.stepCount === run.launchChildren.length
    if (status.status === 'running') {
      // A child can complete while the run still reports progress. Keep its transcript/results
      // pending until the run settles, so a late trusted file is not preceded by fallback content.
      this.sync(run, children, {
        partial: true,
        positionalTaskLaunch,
        ordinaryAsync,
        statusRunId: status.runId
      })
    } else if (historical) {
      // Status read before the load response is history; keep the run so resume can confirm live.
      this.sync(run, children, {
        terminal: true,
        positionalTaskLaunch,
        ordinaryAsync,
        statusRunId: status.runId
      })
    } else {
      this.settle(run, children, status.status, {
        terminal: true,
        positionalTaskLaunch,
        ordinaryAsync,
        statusRunId: status.runId
      })
    }
  }

  private tempRoots(): string[] {
    if (this.tempRootsCache) return this.tempRootsCache
    const roots = [canonicalPath(tmpdir())]
    const configured = process.env.PI_SUBAGENTS_TEMP_ROOT?.trim()
    if (configured) {
      const resolved = isAbsolute(configured) ? configured : resolvePath(this.parentCwd, configured)
      const real = canonicalPath(resolved)
      if (!roots.includes(real)) roots.push(real)
    }
    this.tempRootsCache = roots
    return roots
  }

  private ownsStatusSession(identity: ParentSessionIdentity | null, sessionId: string | undefined): boolean {
    if (!sessionId || sessionId.includes('\u0000')) return false
    if (sessionId === this.parentSessionId) return true
    if (!isAbsolute(sessionId)) return false
    return identity !== null && canonicalPath(sessionId) === identity.parentSessionFile
  }

  private matchesSessionRoot(identity: ParentSessionIdentity, sessionRoot: string): boolean {
    if (canonicalizeMaybeMissing(sessionRoot) !== identity.sessionRoot) return false
    try {
      return lstatSync(identity.sessionRoot).isDirectory()
    } catch (error) {
      // A first launch may still be creating the root. A dangling link is not a missing root.
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
  }

  private readTrustedAsyncStatus(
    run: StatusReadRun,
    asyncDir: string
  ):
    | { kind: 'ok'; status: AsyncStatusRecord; children: SubagentChildSnapshot[] }
    | { kind: 'transient' }
    | { kind: 'rejected' } {
    const identity = this.identity()
    const read = readStatusFile(asyncDir, this.tempRoots())
    if (read.kind !== 'ok') return read
    const parsed = parseAsyncStatusRecord(read.raw)
    if (!this.ownsStatusSession(identity, parsed.sessionId)) return { kind: 'rejected' }
    if (parsed.toolCallId && parsed.toolCallId !== run.toolCallId) return { kind: 'rejected' }
    if (run.kind === 'resume') {
      if (!parsed.runId || run.asyncId !== parsed.runId || basename(read.realDir) !== parsed.runId) {
        return { kind: 'rejected' }
      }
    } else if (parsed.runId) {
      if (basename(read.realDir) !== parsed.runId) return { kind: 'rejected' }
      if (run.asyncId && run.asyncId !== parsed.runId) return { kind: 'rejected' }
    }
    if (parsed.sessionRoot && (!identity || !this.matchesSessionRoot(identity, parsed.sessionRoot))) {
      return { kind: 'rejected' }
    }
    if (run.kind === 'resume') {
      const validated = this.validateResumeStatus(run.resume!.args, parsed)
      if (validated.kind !== 'ok') return validated
      return { kind: 'ok', status: parsed, children: validated.children }
    }
    return { kind: 'ok', status: parsed, children: parsed.children }
  }

  private matchesResumeSource(targetId: string, sourceRunId: string): boolean {
    if (targetId === sourceRunId) return true
    if (this.knownRunIds.get(targetId) === sourceRunId) return true
    // pi-subagents resolves unique async prefixes from 8 chars while the id is under 36 chars.
    if (targetId.length < 8 || targetId.length >= 36 || !sourceRunId.startsWith(targetId)) return false
    const candidates = new Set<string>()
    for (const candidate of this.knownRunIds.values()) {
      if (candidate.startsWith(targetId)) candidates.add(candidate)
    }
    for (const candidate of this.planningRunIds) {
      if (candidate.startsWith(targetId)) candidates.add(candidate)
    }
    for (const child of this.retainedChildren.values()) {
      for (const candidate of child.runIds) {
        if (candidate.startsWith(targetId)) candidates.add(candidate)
      }
    }
    return candidates.size <= 1
  }

  private validateResumeStatus(
    args: ResumeArgs,
    status: AsyncStatusRecord
  ): { kind: 'ok'; children: SubagentChildSnapshot[] } | { kind: 'transient' } | { kind: 'rejected' } {
    const relation = status.resumeRelation
    const running = status.status === 'running'
    if (relation.kind === 'conflict' || relation.kind === 'external') return { kind: 'rejected' }
    if (relation.kind === 'none') return running ? { kind: 'transient' } : { kind: 'rejected' }
    if (relation.kind === 'child') {
      if (!this.matchesResumeSource(args.targetId, relation.sourceRunId)) return { kind: 'rejected' }
      return this.validateResumeChildren(status.children, status, true)
    }
    if (Object.keys(args.raw).some(key => key !== 'id')) return { kind: 'rejected' }
    if (args.targetId !== relation.sourceRunId) return { kind: 'rejected' }
    if (relation.reusedFrom !== undefined && relation.reusedFrom !== relation.sourceRunId) return { kind: 'rejected' }
    return this.validateResumeChildren(status.children, status, false)
  }

  private validateResumeChildren(
    children: SubagentChildSnapshot[],
    status: AsyncStatusRecord,
    requireChild: boolean
  ): { kind: 'ok'; children: SubagentChildSnapshot[] } | { kind: 'transient' } | { kind: 'rejected' } {
    const running = status.status === 'running'
    if (requireChild && children.length === 0) return running ? { kind: 'transient' } : { kind: 'rejected' }
    const trust = this.directoryTrust()
    const trusted: SubagentChildSnapshot[] = []
    let transient = false
    for (const child of children) {
      if (!requireChild && !child.sessionFile) continue
      const classified = this.classifyResumeChildFile(child, trust, running)
      if (classified === 'rejected') return { kind: 'rejected' }
      if (classified === 'transient') transient = true
      else trusted.push(child)
    }
    if (transient) return { kind: 'transient' }
    return { kind: 'ok', children: trusted }
  }

  private classifyResumeChildFile(
    child: SubagentChildSnapshot,
    trust: ChildSessionTrust | null,
    running: boolean
  ): 'ok' | 'transient' | 'rejected' {
    if (!child.sessionFile) return running ? 'transient' : 'rejected'
    const raw = absolutePathString(child.sessionFile)
    if (!raw || raw.includes('\u0000')) return 'rejected'
    if (!trust) return running ? 'transient' : 'rejected'
    const absolute = canonicalizeMaybeMissing(raw)
    if (!isPathInside(trust.sessionRoot, absolute)) return 'rejected'
    if (resolveTrustedChildSessionFile(raw, trust)) return 'ok'
    try {
      lstatSync(absolute)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' && running ? 'transient' : 'rejected'
    }
    return 'rejected'
  }

  /** Publishes the transcript the child wrote since the last read, after the metadata it changed. */
  private tail(child: Child, final = false, status?: ChildStatus): void {
    const run = child.activeRoundRun
    const reusedRound = run?.reusedChild === child
    const plan = run?.replayed ? run.replayPlan : undefined
    const planSkipsFile = plan !== undefined && (!plan.publishFile || plan.fallbackOnly)
    const updates =
      reusedRound && run.reuseFallbackOnly
        ? []
        : planSkipsFile
          ? []
          : (child.tailer?.read(final, plan?.segmentEnd) ?? [])
    if (child.tailer?.integrityFailed || child.tailer?.revivalState === 'failed') child.mergeStopped = true
    if (child.tailer) {
      const tailMetadata = metadataSnapshotFromState(child.tailer.metadata, 'jsonl')
      if (tailMetadata) child.metadata = mergeSubagentMetadata(child.metadata, tailMetadata).state
    }
    if (reusedRound && !run.reuseFallbackOnly && child.tailer) {
      if (child.mergeStopped || child.tailer.revivalState === 'failed') {
        child.mergeStopped = true
        child.roundBoundaryVerified = false
      } else {
        if (child.tailer.revivalState === 'verified' && !child.roundBoundaryVerified) {
          child.roundBoundaryVerified = true
          this.emitRoundUserMessage(child, run)
        }
        if (child.tailer.revivalState === 'pending') return
      }
    }
    if (updates.length > 0) child.roundVisible = true
    this.announce(child, status)
    this.publishMetadataCard(child)
    this.publishTranscriptUpdates(child, updates)
  }

  private publishMetadataCard(child: Child): void {
    if (!child.announced) return
    const text = subagentMetadataCardText(child.metadata)
    if (!child.metadataCardCreated) {
      child.metadataCardCreated = true
      child.metadataCardText = text
      this.publish(child.sessionId, subagentMetadataCardCreate(child.sessionId, child.metadata))
    } else if (text !== child.metadataCardText) {
      child.metadataCardText = text
      this.publish(child.sessionId, subagentMetadataCardUpdate(child.sessionId, child.metadata))
    }
    this.publishFooter(child)
  }

  private publishFooter(child: Child): void {
    const options = subagentFooterConfigOptions(child.metadata)
    if (!options) return
    this.footerOptions.set(child.sessionId, options)
    this.publishFooterOptions(child.sessionId, options)
  }

  private publishFooterOptions(sessionId: string, options: SessionConfigOption[]): void {
    if (this.replaying) return
    const signature = JSON.stringify(options)
    if (this.sentFooterOptions.get(sessionId) === signature) return
    this.sentFooterOptions.set(sessionId, signature)
    this.publish(sessionId, { sessionUpdate: 'config_option_update', configOptions: options })
  }

  private publishTranscriptUpdates(child: Child, updates: readonly ChildTranscriptUpdate[]): void {
    if (child.hiddenUserEntrySeen) {
      child.hiddenUserEntrySeen = false
      this.applyHiddenUserEntry(child)
    }
    this.applyTaskHidden(child)
    for (const update of updates) {
      if (update.sessionUpdate === 'session_message') {
        this.publishDelegationMessage(child, update)
        continue
      }
      this.ensureDelegation(child)
      this.publish(child.sessionId, update)
    }
    this.ensureDelegation(child)
  }

  private ensureDelegation(child: Child): void {
    if (child.delegations.length === 0) this.createDelegation(child, DELEGATION_LABEL, false)
    this.applyTaskHidden(child)
  }

  private applyTaskHidden(child: Child): void {
    if (!child.taskHidden) return
    const first = child.delegations[0]
    if (!first || first.text === DELEGATION_LABEL) return
    first.text = DELEGATION_LABEL
    this.publish(
      child.sessionId,
      delegationSessionMessage('child', this.participants(child), first.ids, DELEGATION_LABEL)
    )
  }

  private createDelegation(child: Child, content: string, hasTranscriptContent: boolean): void {
    const index = child.delegations.length
    // Reserved IDs cannot collide with child transcript entry IDs, and stay stable per child delegation.
    const ids: DelegationMessageIds = {
      parentMessageId: `subagent-delegation:${child.sessionId}:parent:${index}`,
      childMessageId: `subagent-delegation:${child.sessionId}:child:${index}`
    }
    const delegation: Delegation = { ids, hasTranscriptContent, text: content }
    child.delegations.push(delegation)
    const participants = this.participants(child)
    this.publish(child.sessionId, delegationSessionMessage('child', participants, ids, content))
    this.publish(this.parentSessionId, delegationSessionMessage('parent', participants, ids, DELEGATION_LABEL))
  }

  private applyHiddenUserEntry(child: Child): void {
    child.taskHidden = true
    child.launchTask = undefined
    child.info.taskHidden = true
    delete child.info.task
    this.consumeFirstDelegation(child)
  }

  private consumeFirstDelegation(child: Child): void {
    child.hiddenDelegationPending = false
    const first = child.delegations[0]
    if (first) {
      first.hasTranscriptContent = true
      return
    }
    this.createDelegation(child, DELEGATION_LABEL, true)
  }

  private publishDelegationMessage(child: Child, update: ChildTranscriptUpdate): void {
    const content = sessionMessageText(update)
    if (!content.trim()) return
    const originalId = nonEmptyString((update as { messageId?: unknown }).messageId)
    if (originalId) {
      if (child.seenDelegationIds.has(originalId)) return
      child.seenDelegationIds.add(originalId)
    }
    if (child.taskHidden && child.hiddenDelegationPending) {
      // The initial task was hidden before its transcript record arrived. Consume that record
      // without publishing it; later distinct delegations still get their own pair.
      this.consumeFirstDelegation(child)
      return
    }
    const first = child.delegations[0]
    if (!first || !first.hasTranscriptContent) {
      // Only a uniquely attributed public launch task may fill the first child delegation. Any
      // other launch context keeps the neutral placeholder and never publishes the raw first prompt.
      const publicTask = child.taskHidden ? undefined : child.launchTask
      if (!publicTask) {
        if (first) this.consumeFirstDelegation(child)
        else this.createDelegation(child, DELEGATION_LABEL, true)
        return
      }
      if (!first) {
        this.createDelegation(child, publicTask, true)
        return
      }
      first.hasTranscriptContent = true
      first.text = publicTask
      this.publish(child.sessionId, delegationSessionMessage('child', this.participants(child), first.ids, publicTask))
      return
    }
    // The parent already has the one fixed linked entry for this logical child; later rounds
    // keep their child-side message without creating another parent entry.
    this.publish(child.sessionId, update)
  }

  private finish(child: Child, status: ChildStatus, partial = false): void {
    const pending = this.pendingFinalTails.get(child)
    const keepPendingStatus =
      pending !== undefined &&
      status === 'unknown' &&
      pending.status !== 'unknown' &&
      (pending.confirmed || !child.statusConfirmed)
    const resolved = keepPendingStatus && pending ? pending.status : status
    if (child.status !== resolved && (child.endedAt === undefined || resolved === 'unknown')) {
      child.endedAt = this.now()
    }
    this.tail(child, true)
    if (child.tailer?.hasPendingLine) {
      if (pending) {
        if (keepPendingStatus) {
          pending.partial = pending.partial && partial
        } else {
          pending.status = resolved
          pending.partial = partial
          pending.confirmed = child.statusConfirmed
        }
      } else {
        this.pendingFinalTails.set(child, {
          status: resolved,
          partial,
          attempts: 0,
          confirmed: child.statusConfirmed,
          token: child.activeToken
        })
      }
      this.schedule()
      return
    }
    this.pendingFinalTails.delete(child)
    this.completeFinish(child, resolved, partial)
  }

  private completeFinish(child: Child, status: ChildStatus, partial: boolean): void {
    const run = child.activeRoundRun
    if (run?.reusedChild === child) {
      if (!child.roundBoundaryVerified) child.mergeStopped = true
      if (!child.roundVisible && !partial) this.sendRoundFallback(child, run, status)
    } else if (!child.tailer?.hasMessages) {
      // A partial result has no output yet for a child that left no transcript; the final one does.
      if (!partial) this.sendFallback(child)
    }
    this.announce(child, status)
  }

  private retryPendingFinalTails(): void {
    for (const [child, pending] of [...this.pendingFinalTails]) {
      if (child.activeToken && pending.token && child.activeToken !== pending.token) {
        this.pendingFinalTails.delete(child)
        continue
      }
      this.tail(child, true)
      if (!child.tailer?.hasPendingLine || ++pending.attempts >= MAX_FINAL_TAIL_ATTEMPTS) {
        this.pendingFinalTails.delete(child)
        this.completeFinish(child, pending.status, pending.partial)
      }
    }
  }

  private sendFallback(child: Child): void {
    if (child.fallbackSent) return
    child.fallbackSent = true
    const cwd = child.tailer?.cwd ?? child.info.cwd ?? this.parentCwd
    const info = { ...child.info, taskHidden: child.taskHidden || child.info.taskHidden }
    if (info.taskHidden) delete info.task
    if (info.task === undefined && !info.taskHidden && child.launchTask !== undefined) info.task = child.launchTask
    this.publishTranscriptUpdates(child, fallbackTranscript(info, cwd, this.participants(child)))
  }

  /** Sends the parent what changed about the child; the first update announces it. */
  private announce(child: Child, status?: ChildStatus): void {
    const { info, tailer, sent } = child
    const title = this.childTitle(child)
    const cwd = tailer?.cwd ?? info.cwd
    const next = {
      title,
      description: info.agent?.toLowerCase() === title?.toLowerCase() ? undefined : info.agent,
      // An unreported cwd means the parent's.
      cwd: cwd === this.parentCwd ? undefined : cwd
    }

    const update: SubagentSessionUpdate = { sessionUpdate: 'subagent_update', sessionId: child.sessionId }
    let changed = !child.announced
    for (const field of ['title', 'description', 'cwd'] as const) {
      const value = next[field]
      if (!value || value === sent[field]) continue
      update[field] = sent[field] = value
      changed = true
    }
    if (status) {
      child.status = status
      if (child.statusConfirmed && status !== child.wireStatus) {
        child.wireStatus = status
        update.state =
          status === 'running' || status === 'unknown' ? { state: status } : { state: 'idle', stopReason: status }
        changed = true
      }
    }
    if (!changed) return

    child.announced = true
    this.publish(this.parentSessionId, update)
  }

  private createBatch(cardToolCallId: string, makeCurrent = true): Batch {
    const batch: Batch = {
      cardToolCallId,
      children: new Set(),
      ordinals: new Map(),
      final: false,
      declared: false,
      lastFingerprint: null
    }
    this.batches.add(batch)
    if (makeCurrent) this.currentBatch = batch
    return batch
  }

  private isBatchActive(batch: Batch): boolean {
    for (const run of this.runs.values()) if (run.batch === batch) return true
    for (const child of batch.children) {
      if (child.status === undefined || child.status === 'running') return true
    }
    return false
  }

  private refreshSummary(): void {
    for (const batch of [...this.batches]) {
      if (!batch.final && !this.isBatchActive(batch)) batch.final = true
      this.emitSummary(batch)
      const pending = [...this.pendingFinalTails.keys()].some(child => batch.children.has(child))
      const referenced = [...this.runs.values()].some(run => run.batch === batch)
      const retained = [...this.retainedChildren.values()].some(child => child.summaryBatch === batch)
      if (batch.final && !pending && !referenced && !retained) {
        this.batches.delete(batch)
        if (!this.replaying && this.currentBatch === batch) this.currentBatch = null
      }
    }
  }

  private childTitle(child: Child): string {
    return (
      child.info.label ??
      (child.tailer?.title ? safeSingleLineLabel(child.tailer.title) : undefined) ??
      child.info.sessionName ??
      `${child.info.agent ?? 'subagent'} #${child.ordinal}`
    )
  }

  private childElapsed(child: Child): string | undefined {
    if (child.startedAt === undefined) return undefined
    const endedAt = child.endedAt ?? this.now()
    const elapsed = Math.max(0, endedAt - child.startedAt)
    const seconds = Math.floor(elapsed / 1000)
    return `${seconds}s`
  }

  private emitSummary(batch: Batch): void {
    if (batch.children.size === 0) return
    let running = 0
    let completed = 0
    let failed = 0
    let cancelled = 0
    let unknown = 0
    const lines: string[] = []
    for (const child of batch.children) {
      const status = child.status ?? 'running'
      if (status === 'running') running += 1
      else if (status === 'end_turn') completed += 1
      else if (status === 'error') failed += 1
      else if (status === 'cancelled') cancelled += 1
      else unknown += 1

      const title = this.childTitle(child)
      const elapsed = this.childElapsed(child)
      const reason = child.info.error ? safeSingleLineLabel(child.info.error, 120) : undefined
      let detail: string
      if (status === 'running') {
        const tool = child.info.currentTool
        const object = child.info.currentObject
        const activity = tool ? `${tool}${object ? ` ${object}` : ''}` : undefined
        detail = ['running', activity, elapsed].filter(Boolean).join(' · ')
      } else if (status === 'end_turn') {
        detail = ['completed', elapsed].filter(Boolean).join(' · ')
      } else if (status === 'error') {
        detail = [`failed${reason ? `: ${reason}` : ''}`, elapsed].filter(Boolean).join(' · ')
      } else if (status === 'cancelled') {
        detail = ['cancelled', elapsed].filter(Boolean).join(' · ')
      } else {
        detail = ['unknown', elapsed].filter(Boolean).join(' · ')
      }
      lines.push(`- ${title} — ${detail}`)
    }

    const counts = `${running} running, ${completed} completed, ${failed} failed, ${cancelled} cancelled, ${unknown} unknown`
    const title = `Subagents (${counts})`
    const text = [`Subagents: ${counts}`, ...lines].join('\n')
    const status = batch.final
      ? failed > 0 || unknown > 0
        ? ('failed' as const)
        : ('completed' as const)
      : ('in_progress' as const)
    const fingerprint = JSON.stringify([title, status, text])
    if (fingerprint === batch.lastFingerprint) return
    batch.lastFingerprint = fingerprint

    const content = [{ type: 'content' as const, content: { type: 'text' as const, text } }]
    if (!batch.declared) {
      batch.declared = true
      this.publish(this.parentSessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: batch.cardToolCallId,
        title,
        kind: 'other',
        status,
        content
      })
      return
    }
    this.publish(this.parentSessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: batch.cardToolCallId,
      title,
      status,
      content
    })
  }

  private tick(): void {
    if (this.disposed) return
    for (const run of [...this.runs.values()]) {
      if (run.replayed && !this.replayResumed) continue
      if (run.asyncDir) {
        this.poll(run)
        continue
      }
      this.tailActive(run)
    }
    this.retryPendingFinalTails()
    this.refreshSummary()
    this.schedule()
  }

  private schedule(): void {
    const active =
      !this.disposed &&
      (this.pendingFinalTails.size > 0 || [...this.runs.values()].some(run => !run.replayed || this.replayResumed))
    if (active && !this.timer) {
      this.timer = setInterval(() => this.tick(), this.pollIntervalMs)
      this.timer.unref()
    } else if (!active && this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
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
  isRedactedMarkerText,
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
}

type AsyncStatusRecord = {
  status: ChildStatus
  children: SubagentChildSnapshot[]
  truncated: boolean
  sessionId?: string
  toolCallId?: string
  runId?: string
  sessionRoot?: string
}

const DEFAULT_POLL_INTERVAL_MS = 250
const MAX_STATUS_READ_FAILURES = 20
const MAX_STATUS_BYTES = 4 * 1024 * 1024
const MAX_FINAL_TAIL_ATTEMPTS = 20

export function clientSupportsSubagents(clientCapabilities: unknown): boolean {
  const capabilities = asRecord(clientCapabilities)
  return asRecord(capabilities?.subagents) !== null
}

export function isSubagentTool(toolName: string): boolean {
  return toolName === 'subagent'
}

/** The tool's management actions (status, steer, stop, ...) report on runs; only these start one. */
export function isSubagentLaunchArgs(args: unknown): boolean {
  const action = nonEmptyString(asRecord(args)?.action)
  return !action || action.toLowerCase() === 'resume'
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

type TaskFields = { task?: string; taskHidden?: boolean }

function taskFieldState(record: Record<string, unknown>, keys: readonly string[]): TaskFields {
  if (record.redacted === true || record.hidden === true || record.display === false) return { taskHidden: true }
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) continue
    const value = record[key]
    if (typeof value !== 'string') return { taskHidden: true }
    if (isRedactedMarkerText(value)) return { taskHidden: true }
    const text = safeDisplayText(value)
    return text ? { task: text } : { taskHidden: true }
  }
  return {}
}

function addChildren(
  children: Map<string, SubagentChildSnapshot>,
  rows: unknown,
  statusOf: (row: Record<string, unknown>) => ChildStatus | undefined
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
    const rowTask = taskFieldState(row, ['task', 'description'])
    const taskState =
      rowTask.task !== undefined || rowTask.taskHidden
        ? rowTask
        : taskFieldState(progress ?? {}, ['task', 'description'])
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
        detached: row.detached === true || row.state === 'detached' ? true : undefined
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
  fallback: ChildStatus
): void {
  const inventory = asRecord(workflowChildren)
  addChildren(children, inventory?.children, row => {
    const status = toStatus(row.state) ?? fallback
    return status === 'running' && inventory?.inventoryComplete === true ? 'unknown' : status
  })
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
  addChildren(children, details.progress, row => statusOrDefault(row.status, 'running'))
  addChildren(children, details.results, resultStatus)
  addWorkflowChildren(children, details.workflowChildren, 'running')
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

function parseAsyncStatusRecord(status: Record<string, unknown>): AsyncStatusRecord {
  const rawState = status.state ?? 'running'
  const runState = rawState === 'queued' || rawState === 'pending' ? 'running' : (rawState as string | undefined)
  const resolved = toStatus(runState) ?? 'unknown'
  const children = new Map<string, SubagentChildSnapshot>()
  addChildren(children, status.steps, row => statusOrDefault(row.status, 'unknown'))
  addWorkflowChildren(children, status.workflowChildren, resolved)
  const truncation = asRecord(status.truncation)
  const workflowChildren = asRecord(status.workflowChildren)
  return {
    status: resolved,
    children: [...children.values()],
    truncated: truncation?.truncated === true || workflowChildren?.inventoryComplete === false,
    sessionId: nonEmptyString(status.sessionId),
    toolCallId: nonEmptyString(status.toolCallId),
    runId: nonEmptyString(status.runId),
    sessionRoot: absolutePathString(status.sessionRoot)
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

type LaunchChild = { agent?: string; label?: string; task?: string; taskHidden?: boolean; keyHint?: string }

function parseLaunchChild(record: Record<string, unknown>): LaunchChild | null {
  const taskState = taskFieldState(record, ['task'])
  const child: LaunchChild = {
    agent: nonEmptyString(record.agent),
    label: safeSingleLineLabel(record.label),
    task: taskState.task,
    taskHidden: taskState.taskHidden
  }
  if (!child.agent && !child.task && !child.label && !child.taskHidden) return null
  return child
}

function parseLaunchChildren(args: unknown): LaunchChild[] {
  const record = asRecord(args)
  if (!record) return []
  const fromList = (list: unknown, keyHint?: (index: number) => string): LaunchChild[] => {
    if (!Array.isArray(list)) return []
    return list.flatMap((raw, index) => {
      const item = asRecord(raw)
      if (!item) return []
      const child = parseLaunchChild(item)
      if (!child) return []
      const hint = keyHint?.(index)
      if (hint) child.keyHint = hint
      return [child]
    })
  }
  if (Array.isArray(record.tasks)) return fromList(record.tasks, index => `task-${index + 1}`)
  if (Array.isArray(record.chain)) {
    // Production workflow scripts key sequential steps as step-N and parallel step items as step-N-M.
    return record.chain.flatMap((raw, stepIndex) => {
      const step = asRecord(raw)
      if (!step) return []
      const number = stepIndex + 1
      if (Array.isArray(step.parallel)) {
        return step.parallel.flatMap((rawItem, itemIndex) => {
          const item = asRecord(rawItem)
          const child = item ? parseLaunchChild(item) : null
          if (!child) return []
          child.keyHint = `step-${number}-${itemIndex + 1}`
          return [child]
        })
      }
      const child = parseLaunchChild(step)
      if (!child) return []
      child.keyHint = `step-${number}`
      return [child]
    })
  }
  const launchArgs = asRecord(record.args)
  if (nonEmptyString(record.workflow)?.toLowerCase() === 'parallel' && Array.isArray(launchArgs?.tasks)) {
    return fromList(launchArgs.tasks, index => `task-${index + 1}`)
  }
  if (Object.hasOwn(record, 'agent') || Object.hasOwn(record, 'task') || Object.hasOwn(record, 'label')) {
    const child = parseLaunchChild(record)
    return child ? [child] : []
  }
  return []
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
}

type Child = {
  sessionId: string
  mapKey: string
  info: SubagentChildSnapshot
  ordinal: number
  tailer?: ChildSessionTailer
  validatedSessionFile?: string
  launchIndex?: number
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
  delegations: Delegation[]
  seenDelegationIds: Set<string>
}

type Run = {
  toolCallId: string
  batch: Batch
  replayed: boolean
  launchChildren: LaunchChild[]
  children: Map<string, Child>
  aliases: Map<string, string>
  /** Set once the tool call returned and left the run going in the background. */
  asyncDir?: string
  asyncId?: string
  background: boolean
  statusReadFailures: number
  cancelled: boolean
  truncated: boolean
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
    if (this.disposed || !isSubagentTool(toolName) || !isSubagentLaunchArgs(args)) return
    if (this.runs.has(toolCallId)) return
    const record = asRecord(args)
    if (this.currentBatch && !this.currentBatch.final && !this.isBatchActive(this.currentBatch)) {
      this.currentBatch.final = true
      this.emitSummary(this.currentBatch)
    }
    let batch: Batch
    if (this.currentBatch && !this.currentBatch.final) batch = this.currentBatch
    else if (this.replaying && this.currentBatch) {
      this.currentBatch.final = false
      batch = this.currentBatch
    } else batch = this.createBatch(`subagent-summary:${this.parentSessionId}:${toolCallId}`)
    this.runs.set(toolCallId, {
      toolCallId,
      batch,
      replayed: fromReplay,
      launchChildren: parseLaunchChildren(args),
      children: new Map(),
      aliases: new Map(),
      background: record?.async === true,
      statusReadFailures: 0,
      cancelled: false,
      truncated: false
    })
  }

  onToolUpdate(toolCallId: string, partialResult: unknown): void {
    if (this.disposed) return
    const run = this.runs.get(toolCallId)
    if (!run) return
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
    if (parsed?.asyncDir && (!isError || run.background)) {
      run.asyncDir = parsed.asyncDir
      run.asyncId = parsed.asyncId ?? run.asyncId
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

  /**
   * Replays a recorded `subagent` tool call for `session/load`. Replayed state is history and never
   * becomes current on its own, including replayed `running`; after the load response only a
   * trusted live status can confirm and report a child's current state.
   */
  replay(toolCallId: string, args: unknown, result: unknown): void {
    if (this.disposed || this.replayedCalls.has(toolCallId)) return
    this.replayedCalls.add(toolCallId)
    this.replaying = true
    this.replayResumed = false
    this.onToolStart(toolCallId, 'subagent', args, true)
    this.onToolEnd(toolCallId, result, Boolean(asRecord(result)?.isError))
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
    this.refreshSummary()
    this.disposed = true
    this.schedule()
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
    opts: { partial?: boolean; outcome?: ChildStatus; terminal?: boolean } = {}
  ): void {
    const { partial, outcome, terminal } = opts
    const live = !run.replayed || this.replayResumed
    for (const snapshot of snapshots) {
      const child = this.child(run, snapshot)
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
    opts: { terminal?: boolean } = {}
  ): void {
    const terminal = opts.terminal === true
    this.sync(run, snapshots, terminal ? { terminal: true } : { outcome })
    for (const child of run.children.values()) {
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
    if (terminal) {
      if (missing.length > 0) this.materializeLaunchChildren(run, 'unknown', missing, ambiguous)
    } else if (
      run.truncated ||
      run.children.size === 0 ||
      outcome === 'cancelled' ||
      outcome === 'error' ||
      outcome === 'unknown'
    ) {
      if (missing.length > 0) {
        const placeholderStatus: ChildStatus = run.truncated || outcome === 'unknown' ? 'unknown' : outcome
        this.materializeLaunchChildren(run, placeholderStatus, missing, ambiguous)
      } else if (
        run.children.size === 0 &&
        run.launchChildren.length === 0 &&
        (run.truncated || outcome === 'unknown')
      ) {
        const child = this.child(run, { key: '0', status: 'unknown' })
        if (child.status === undefined || child.status === 'running') this.finish(child, 'unknown')
      }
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

  private materializeLaunchChildren(run: Run, status: ChildStatus, indexes: readonly number[], ambiguous = 0): void {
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
          ? { agent: launch.agent, label: launch.label, task: launch.task, taskHidden: launch.taskHidden }
          : {})
      }
      const child = this.child(run, snapshot)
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

  private child(run: Run, snapshot: SubagentChildSnapshot): Child {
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
        launchTask: taskHidden ? undefined : this.launchTaskForSnapshot(run, snapshot),
        fallbackSent: false,
        delegations: [],
        seenDelegationIds: new Set()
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
    if (taskHiddenTransition) {
      const first = child.delegations[0]
      child.hiddenDelegationPending = !first?.hasTranscriptContent
      if (first) first.hasTranscriptContent = true
    }
    // Keep aliases pointing at the canonical map key.
    for (const id of ids) run.aliases.set(id, child.mapKey)
    if (!child.taskHidden && child.launchTask === undefined) {
      const launchTask = this.launchTaskForSnapshot(run, snapshot)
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
        if (validated !== child.tailer?.path) {
          child.tailer = new ChildSessionTailer(validated, {
            cwd: child.info.cwd ?? this.parentCwd,
            participants: this.participants(child),
            trust,
            onHiddenUserMessage: () => {
              child.hiddenUserEntrySeen = true
            }
          })
        }
      }
    }
    return child
  }

  private uniqueLaunchIndexForSnapshot(run: Run, snapshot: SubagentChildSnapshot): number | undefined {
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

  private launchTaskForSnapshot(run: Run, snapshot: SubagentChildSnapshot): string | undefined {
    if (snapshot.task !== undefined || snapshot.taskHidden) return undefined
    const index = this.uniqueLaunchIndexForSnapshot(run, snapshot)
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
    const { status } = result
    if (status.truncated) run.truncated = true
    if (status.status === 'running') {
      // A child can complete while the run still reports progress. Keep its transcript/results
      // pending until the run settles, so a late trusted file is not preceded by fallback content.
      this.sync(run, status.children, { partial: true })
    } else if (historical) {
      // Status read before the load response is history; keep the run so resume can confirm live.
      this.sync(run, status.children, { terminal: true })
    } else {
      this.settle(run, status.children, status.status, { terminal: true })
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
    run: Run,
    asyncDir: string
  ): { kind: 'ok'; status: AsyncStatusRecord } | { kind: 'transient' } | { kind: 'rejected' } {
    const identity = this.identity()
    const read = readStatusFile(asyncDir, this.tempRoots())
    if (read.kind !== 'ok') return read
    const parsed = parseAsyncStatusRecord(read.raw)
    if (!this.ownsStatusSession(identity, parsed.sessionId)) return { kind: 'rejected' }
    if (parsed.toolCallId && parsed.toolCallId !== run.toolCallId) return { kind: 'rejected' }
    if (parsed.runId) {
      if (basename(read.realDir) !== parsed.runId) return { kind: 'rejected' }
      if (run.asyncId && run.asyncId !== parsed.runId) return { kind: 'rejected' }
    }
    if (parsed.sessionRoot && (!identity || !this.matchesSessionRoot(identity, parsed.sessionRoot))) {
      return { kind: 'rejected' }
    }
    return { kind: 'ok', status: parsed }
  }

  /** Publishes the transcript the child wrote since the last read, after the metadata it changed. */
  private tail(child: Child, final = false, status?: ChildStatus): void {
    const updates = child.tailer?.read(final) ?? []
    this.announce(child, status)
    this.publishTranscriptUpdates(child, updates)
  }

  private publishTranscriptUpdates(child: Child, updates: readonly ChildTranscriptUpdate[]): void {
    if (child.hiddenUserEntrySeen) {
      child.hiddenUserEntrySeen = false
      this.consumeHiddenDelegation(child)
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

  private consumeHiddenDelegation(child: Child): void {
    if (!child.hiddenDelegationPending) return
    child.hiddenDelegationPending = false
    const first = child.delegations[0]
    if (first) first.hasTranscriptContent = true
    else this.createDelegation(child, DELEGATION_LABEL, true)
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
      // The initial task was explicitly hidden before its transcript record arrived. Consume that
      // record without publishing it; later distinct delegations still get their own pair.
      this.consumeHiddenDelegation(child)
      return
    }
    const first = child.delegations[0]
    if (first && !first.hasTranscriptContent) {
      // The first visible delegation arrived after the placeholder entry. Replace its content by
      // ID without sending another parent card; the existing child entry keeps its link.
      first.hasTranscriptContent = true
      first.text = content
      this.publish(child.sessionId, delegationSessionMessage('child', this.participants(child), first.ids, content))
      return
    }
    this.createDelegation(child, content, true)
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
          confirmed: child.statusConfirmed
        })
      }
      this.schedule()
      return
    }
    this.pendingFinalTails.delete(child)
    this.completeFinish(child, resolved, partial)
  }

  private completeFinish(child: Child, status: ChildStatus, partial: boolean): void {
    if (!child.tailer?.hasMessages) {
      // A partial result has no output yet for a child that left no transcript; the final one does.
      if (!partial) this.sendFallback(child)
    }
    this.announce(child, status)
  }

  private retryPendingFinalTails(): void {
    for (const [child, pending] of [...this.pendingFinalTails]) {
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

  private createBatch(cardToolCallId: string): Batch {
    const batch: Batch = {
      cardToolCallId,
      children: new Set(),
      ordinals: new Map(),
      final: false,
      declared: false,
      lastFingerprint: null
    }
    this.currentBatch = batch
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
    const batch = this.currentBatch
    if (!batch) return
    if (!batch.final && !this.isBatchActive(batch)) batch.final = true
    this.emitSummary(batch)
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

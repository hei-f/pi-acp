import type { NotificationRouting, ToolCallUpdate } from './translate/notification-routing.js'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { isSubagentLaunchArgs, isSubagentResumeArgs } from './subagent-launch.js'
import { asRecord, nonEmptyString } from './subagent-text.js'
import {
  displayedCustomMessageText,
  isDisplayedCustomMessage,
  normalizePiMessageText
} from './translate/pi-messages.js'
import { toolResultToText, toolTextContent } from './translate/pi-tools.js'

export const SUBAGENT_NOTIFY_CUSTOM_TYPE = 'subagent-notify'
export const SUBAGENT_INCREMENTAL_CHILD_NOTIFY_CUSTOM_TYPE = 'subagent-incremental-child-notify'

export function isSubagentNotificationMessage(message: unknown): boolean {
  const record = asRecord(message)
  return (
    record?.role === 'custom' &&
    (record.customType === SUBAGENT_NOTIFY_CUSTOM_TYPE ||
      record.customType === SUBAGENT_INCREMENTAL_CHILD_NOTIFY_CUSTOM_TYPE)
  )
}

type SubagentLaunchRecord = {
  toolCallId: string
  appeared: boolean
  runIds: Set<string>
  asyncDirs: Set<string>
  baseText: string
  attachedTexts: string[]
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

function subagentNotificationIdentity(message: unknown): string {
  const record = asRecord(message)
  return createHash('sha256')
    .update(
      [
        String(record?.customType ?? ''),
        normalizePiMessageText(record?.content),
        stableStringify(record?.details)
      ].join('\u0000')
    )
    .digest('hex')
}

/** Card display keeps the upstream user-facing notification body; routing details stay internal. */
function notificationCardText(message: unknown): string {
  const record = asRecord(message)
  return normalizePiMessageText(record?.content).trim()
}

/**
 * Routes subagent completion notifications onto their original launch or resume tool card when
 * the client supports native subagents and the card can be matched uniquely. Unmatched,
 * ambiguous and no-card notifications keep the original assistant text.
 */
export class SubagentNotificationRouter {
  private readonly records = new Map<string, SubagentLaunchRecord>()
  private readonly handledReplay = new Set<string>()
  private readonly handledLiveAttached = new Set<string>()
  private readonly handledLiveFallback = new Set<string>()

  markCardAppeared(toolCallId: string, args?: unknown): void {
    if (!isSubagentLaunchArgs(args)) return
    this.record(toolCallId).appeared = true
  }

  markResumeCardAppeared(toolCallId: string, args?: unknown): void {
    if (!isSubagentResumeArgs(args)) return
    this.record(toolCallId).appeared = true
  }

  recordLaunchResult(toolCallId: string, result: unknown): void {
    const record = this.records.get(toolCallId)
    if (!record?.appeared) return
    const details = asRecord(asRecord(result)?.details)
    if (details) {
      for (const key of ['asyncId', 'runId', 'workflowRunId']) {
        const value = nonEmptyString(details[key])
        if (value) record.runIds.add(value)
      }
      const asyncDir = nonEmptyString(details.asyncDir)
      if (asyncDir) record.asyncDirs.add(asyncDir)
    }
    record.baseText = toolResultToText(result)
  }

  route(message: unknown, opts: { replay: boolean }): NotificationRouting {
    const record = asRecord(message)
    if (!record || !isSubagentNotificationMessage(message) || !isDisplayedCustomMessage(message)) {
      return { updates: [], texts: [] }
    }
    const identity = subagentNotificationIdentity(message)

    if (opts.replay) {
      if (this.handledReplay.has(identity) || this.handledLiveAttached.has(identity)) {
        return { updates: [], texts: [] }
      }
    } else if (
      this.handledReplay.has(identity) ||
      this.handledLiveAttached.has(identity) ||
      this.handledLiveFallback.has(identity)
    ) {
      return { updates: [], texts: [] }
    }

    const cardToolCallId =
      record.customType === SUBAGENT_NOTIFY_CUSTOM_TYPE
        ? this.matchSubagentNotify(message)
        : this.matchIncrementalChildNotify(message)
    const cardText = cardToolCallId ? notificationCardText(message) : ''
    if (cardToolCallId && cardText) {
      const launch = this.record(cardToolCallId)
      launch.attachedTexts.push(cardText)
      const update: ToolCallUpdate = {
        sessionUpdate: 'tool_call_update',
        toolCallId: cardToolCallId,
        content: [
          ...(launch.baseText ? toolTextContent(launch.baseText) : []),
          ...launch.attachedTexts.flatMap(text => toolTextContent(text))
        ]
      }
      if (opts.replay) this.handledReplay.add(identity)
      else this.handledLiveAttached.add(identity)
      return { updates: [update], texts: [] }
    }

    const text = displayedCustomMessageText(message)
    if (!text) return { updates: [], texts: [] }
    if (opts.replay) {
      this.handledReplay.add(identity)
    } else {
      this.handledLiveFallback.add(identity)
    }
    return { updates: [], texts: [text] }
  }

  clear(): void {
    this.records.clear()
    this.handledReplay.clear()
    this.handledLiveAttached.clear()
    this.handledLiveFallback.clear()
  }

  private record(toolCallId: string): SubagentLaunchRecord {
    let record = this.records.get(toolCallId)
    if (!record) {
      record = {
        toolCallId,
        appeared: false,
        runIds: new Set(),
        asyncDirs: new Set(),
        baseText: '',
        attachedTexts: []
      }
      this.records.set(toolCallId, record)
    }
    return record
  }

  private appearedRecords(): SubagentLaunchRecord[] {
    return [...this.records.values()].filter(record => record.appeared)
  }

  private matchSubagentNotify(message: unknown): string | null {
    const details = asRecord(asRecord(message)?.details)
    const runs = details?.runs
    if (!Array.isArray(runs) || runs.length === 0) return null
    let cardToolCallId: string | undefined
    for (const rawRun of runs) {
      const run = asRecord(rawRun)
      if (!run) return null
      if (run.source === 'foreground' || run.scheduleOrigin !== undefined || run.detached === true) {
        return null
      }
      const runIds = [nonEmptyString(run.runId), nonEmptyString(run.workflowRunId)].filter(
        (value): value is string => value !== undefined
      )
      const asyncDir = nonEmptyString(run.asyncDir)
      if (runIds.length === 0 && !asyncDir) return null

      const candidates = this.appearedRecords().filter(record => {
        if (record.runIds.size === 0 && record.asyncDirs.size === 0) return false
        const idMatch = runIds.length === 0 ? true : runIds.some(id => record.runIds.has(id))
        const dirMatch = asyncDir === undefined ? true : record.asyncDirs.size > 0 && record.asyncDirs.has(asyncDir)
        return idMatch && dirMatch
      })
      if (candidates.length !== 1) return null
      const candidate = candidates[0]!.toolCallId
      if (cardToolCallId !== undefined && cardToolCallId !== candidate) return null
      cardToolCallId = candidate
    }
    return cardToolCallId ?? null
  }

  private matchIncrementalChildNotify(message: unknown): string | null {
    const record = asRecord(message)
    const details = asRecord(record?.details)
    const childKey = nonEmptyString(details?.childKey)
    const content = normalizePiMessageText(record?.content)
    const match = content.match(/^Workflow run:\s*(\S+)\s*$/m)
    const workflowRunId = nonEmptyString(match?.[1])
    if (!childKey || !workflowRunId) return null

    const candidates = this.appearedRecords().filter(
      launch => launch.runIds.has(workflowRunId) || [...launch.asyncDirs].some(dir => basename(dir) === workflowRunId)
    )
    return candidates.length === 1 ? candidates[0]!.toolCallId : null
  }
}

import { basename } from 'node:path'
import { bashResultText, bashTerminalExitMeta, isBashTool } from './bash.js'
import { toolTextContent } from './pi-tools.js'
import { isDisplayedCustomMessage, normalizePiMessageText } from './pi-messages.js'
import { notificationParagraph, type NotificationRouting, type ToolCallUpdate } from './notification-routing.js'

export const BACKGROUND_TASK_NOTIFICATION_TYPE = 'background-task-notification'
export const BACKGROUND_TASK_RESULT_NOT_RECORDED = '未记录任务结果'
export const MAX_BACKGROUND_OUTPUT_CHARS = 2000
export const MAX_BACKGROUND_TASK_NAME_CHARS = 160

const TASK_ID_PATTERN = /^b[0-9a-f]{8}$/
const TASK_TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'killed', 'lost'])

type RecordLike = Record<string, unknown>

export type BackgroundTaskEntry = {
  taskId: string
  taskName?: string
  status: string
  exitCode?: number
  error?: string
  outputFile?: string
  summaryTail?: string
  summary?: string
}

export type BackgroundBashOutcome =
  | { kind: 'foreground' }
  | { kind: 'background'; taskId: string; updates: ToolCallUpdate[] }

function asRecord(value: unknown): RecordLike | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordLike) : null
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function decodeCodePoint(raw: string, radix: number): string | null {
  const value = Number.parseInt(raw, radix)
  if (!Number.isSafeInteger(value) || value < 0 || value > 0x10ffff) return null
  if (value >= 0xd800 && value <= 0xdfff) return null
  return String.fromCodePoint(value)
}

function decodeXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (match, entity: string) => {
    if (entity === 'amp') return '&'
    if (entity === 'lt') return '<'
    if (entity === 'gt') return '>'
    if (entity === 'quot') return '"'
    if (entity === 'apos') return "'"
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      return decodeCodePoint(entity.slice(2), 16) ?? match
    }
    return decodeCodePoint(entity.slice(1), 10) ?? match
  })
}

function tagValue(inner: string, name: string): string | undefined {
  const match = inner.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))
  return match ? decodeXml(match[1] ?? '') : undefined
}

export function boundBackgroundOutput(text: string, maxChars = MAX_BACKGROUND_OUTPUT_CHARS): string {
  const trimmed = text.trim()
  const limit = Number.isFinite(maxChars) ? Math.max(1, Math.floor(maxChars)) : MAX_BACKGROUND_OUTPUT_CHARS
  if (trimmed.length <= limit) return trimmed
  const keep = limit - 1
  if (keep <= 0) return '…'
  let units = 0
  const picked: string[] = []
  let index = trimmed.length - 1
  while (index >= 0) {
    const code = trimmed.charCodeAt(index)
    let start = index
    if (code >= 0xdc00 && code <= 0xdfff && index > 0) {
      const previous = trimmed.charCodeAt(index - 1)
      if (previous >= 0xd800 && previous <= 0xdbff) start = index - 1
    }
    const char = trimmed.slice(start, index + 1)
    if (units + char.length > keep) break
    picked.push(char)
    units += char.length
    index = start - 1
  }
  return `…${picked.reverse().join('')}`
}

export function isBackgroundBashArgs(args: unknown): boolean {
  return asRecord(args)?.run_in_background === true
}

export function parseBackgroundBashLaunch(
  args: unknown,
  result: unknown,
  isError: boolean
): { taskId: string; receiptText: string } | null {
  if (!isBackgroundBashArgs(args) || isError) return null
  const resultRecord = asRecord(result)
  const receiptText = bashResultText(result).trim()
  if (!receiptText) return null
  const firstLine = receiptText.split(/\r?\n/)[0]?.trim() ?? ''
  const match = firstLine.match(/^Started background task (.+?) \(([^()]+)\)$/)
  if (!match) return null
  const taskName = match[1]?.trim() ?? ''
  const taskId = match[2]?.trim() ?? ''
  if (!taskName || !TASK_ID_PATTERN.test(taskId)) return null

  const details = asRecord(resultRecord?.details)
  if (details && Object.hasOwn(details, 'fullOutputPath')) {
    const fullOutputPath = details.fullOutputPath
    if (typeof fullOutputPath !== 'string' || !fullOutputPath.trim()) return null
    if (basename(fullOutputPath.trim()) !== `${taskId}.output`) return null
  }
  return { taskId, receiptText }
}

function parseExitCode(raw: string | undefined): number | undefined | null {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (!/^-?\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : null
}

function parseNotificationBlock(inner: string): BackgroundTaskEntry | null {
  const taskId = tagValue(inner, 'task-id')?.trim() ?? ''
  if (!TASK_ID_PATTERN.test(taskId)) return null
  const status = tagValue(inner, 'status')?.trim() ?? ''
  if (!TASK_TERMINAL_STATUSES.has(status)) return null
  const exitCode = parseExitCode(tagValue(inner, 'exit-code'))
  if (exitCode === null) return null

  const taskName = nonEmptyString(tagValue(inner, 'task-name'))
  const error = nonEmptyString(tagValue(inner, 'error'))
  const outputFile = nonEmptyString(tagValue(inner, 'output-file'))
  const rawTail = tagValue(inner, 'summary-tail')
  const summaryTail = rawTail === undefined ? undefined : boundBackgroundOutput(rawTail)
  const summary = nonEmptyString(tagValue(inner, 'summary'))
  return {
    taskId,
    ...(taskName ? { taskName } : {}),
    status,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(error ? { error } : {}),
    ...(outputFile ? { outputFile } : {}),
    ...(summaryTail ? { summaryTail } : {}),
    ...(summary ? { summary } : {})
  }
}

function entryFromDetails(details: unknown): BackgroundTaskEntry | null {
  const record = asRecord(details)
  if (!record) return null
  const taskId = nonEmptyString(record.id) ?? ''
  if (!TASK_ID_PATTERN.test(taskId)) return null
  const status = nonEmptyString(record.status) ?? ''
  if (!TASK_TERMINAL_STATUSES.has(status)) return null
  const rawExit = record.exitCode
  if (rawExit !== undefined && rawExit !== null && (typeof rawExit !== 'number' || !Number.isSafeInteger(rawExit)))
    return null
  const exitCode = typeof rawExit === 'number' ? rawExit : undefined
  const taskName = nonEmptyString(record.name)
  const error = nonEmptyString(record.error)
  const outputFile = nonEmptyString(record.outputPath)
  return {
    taskId,
    ...(taskName ? { taskName } : {}),
    status,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(error ? { error } : {}),
    ...(outputFile ? { outputFile } : {})
  }
}

export function parseBackgroundTaskNotifications(content: unknown, details?: unknown): BackgroundTaskEntry[] {
  const text = normalizePiMessageText(content)
  const entries: BackgroundTaskEntry[] = []
  const blockPattern = /<background-task-notification>([\s\S]*?)<\/background-task-notification>/g
  for (const match of text.matchAll(blockPattern)) {
    const entry = parseNotificationBlock(match[1] ?? '')
    if (entry) entries.push(entry)
  }
  if (entries.length > 0) return entries
  const fromDetails = entryFromDetails(details)
  return fromDetails ? [fromDetails] : []
}

function taskLabel(entry: BackgroundTaskEntry): string {
  if (!entry.taskName) return entry.taskId
  return `${boundBackgroundOutput(entry.taskName, MAX_BACKGROUND_TASK_NAME_CHARS)} (${entry.taskId})`
}

function statusLine(entry: BackgroundTaskEntry): string {
  const exit = entry.exitCode === undefined ? '' : `, exit code ${entry.exitCode}`
  return `Background task ${taskLabel(entry)}: ${entry.status}${exit}`
}

function outputSummary(entry: BackgroundTaskEntry): string {
  const error = entry.error?.trim()
  const body = (entry.summaryTail ?? entry.summary)?.trim()
  if (error && body) {
    const remaining = MAX_BACKGROUND_OUTPUT_CHARS - error.length - 1
    const boundedBody = remaining > 1 ? boundBackgroundOutput(body, remaining) : ''
    return boundedBody ? boundBackgroundOutput(`${error}\n${boundedBody}`) : boundBackgroundOutput(error)
  }
  return boundBackgroundOutput(error ?? body ?? '')
}

export function formatBackgroundTaskSummary(entry: BackgroundTaskEntry): string {
  const output = outputSummary(entry)
  return output ? `${statusLine(entry)}\n${output}` : statusLine(entry)
}

function settlementUpdate(toolCallId: string, entry: BackgroundTaskEntry): ToolCallUpdate {
  const status = entry.status === 'completed' ? 'completed' : 'failed'
  const output = outputSummary(entry)
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status,
    content: toolTextContent(formatBackgroundTaskSummary(entry)),
    _meta: {
      ...(output ? { terminal_output: { terminal_id: toolCallId, data: output } } : {}),
      ...bashTerminalExitMeta(toolCallId, entry.exitCode)
    }
  }
}

function missingResultUpdate(toolCallId: string, taskId: string, taskName?: string): ToolCallUpdate {
  const label = taskName ? `${taskName} (${taskId})` : taskId
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: 'failed',
    content: toolTextContent(`Background task ${label}: ${BACKGROUND_TASK_RESULT_NOT_RECORDED}`),
    _meta: bashTerminalExitMeta(toolCallId)
  }
}

type ActiveBackgroundCall = {
  toolCallId: string
  taskId: string
}

type StashedNotification = { entry: BackgroundTaskEntry; replay: boolean; message?: unknown }

/**
 * Maps background bash launch receipts to their terminal notifications.
 * Shared by live event handling and history replay so both produce the same card updates.
 */
export class BackgroundBashTracker {
  private readonly pendingLaunches = new Map<string, unknown>()
  private readonly activeByCall = new Map<string, ActiveBackgroundCall>()
  private readonly callByTask = new Map<string, string>()
  private readonly stashed = new Map<string, StashedNotification>()
  private readonly handledReplay = new Set<string>()
  private readonly handledLiveCard = new Set<string>()
  private readonly handledLiveText = new Set<string>()

  onToolStart(toolCallId: string, toolName: string, args: unknown): void {
    if (!isBashTool(toolName) || !isBackgroundBashArgs(args)) return
    this.pendingLaunches.set(toolCallId, args)
  }

  /** Drops a pending launch for a call that ended without a launch receipt. */
  discardPendingLaunch(toolCallId: string): void {
    this.pendingLaunches.delete(toolCallId)
  }

  /** Drops all pending launches at turn settlement or replay end. */
  discardPendingLaunches(): void {
    this.pendingLaunches.clear()
  }

  onLaunchEnd(toolCallId: string, toolName: string, result: unknown, isError: boolean): BackgroundBashOutcome {
    const args = this.pendingLaunches.get(toolCallId)
    this.pendingLaunches.delete(toolCallId)
    if (!isBashTool(toolName) || !isBackgroundBashArgs(args)) return { kind: 'foreground' }
    const launch = parseBackgroundBashLaunch(args, result, isError)
    if (!launch) return { kind: 'foreground' }

    this.activeByCall.set(toolCallId, { toolCallId, taskId: launch.taskId })
    this.callByTask.set(launch.taskId, toolCallId)

    const receipt = boundBackgroundOutput(launch.receiptText)
    const updates: ToolCallUpdate[] = [
      {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'in_progress',
        _meta: { terminal_output: { terminal_id: toolCallId, data: receipt } }
      }
    ]

    const stashed = this.stashed.get(launch.taskId)
    if (stashed) {
      this.stashed.delete(launch.taskId)
      const opts = { replay: stashed.replay }
      if (!this.isHandled(opts, launch.taskId)) {
        updates.push(settlementUpdate(toolCallId, stashed.entry))
        this.markHandled(opts, launch.taskId, 'card')
      }
      this.activeByCall.delete(toolCallId)
      this.callByTask.delete(launch.taskId)
    }
    return { kind: 'background', taskId: launch.taskId, updates }
  }

  onNotificationMessage(message: unknown, opts: { replay?: boolean } = {}): NotificationRouting {
    if (!isBackgroundTaskNotificationMessage(message) || !isDisplayedCustomMessage(message)) {
      return { updates: [], texts: [] }
    }
    const record = asRecord(message)
    return this.onNotification(record?.content, record?.details, { ...opts, sourceMessage: message })
  }

  onNotification(
    content: unknown,
    details?: unknown,
    opts: { replay?: boolean; sourceMessage?: unknown } = {}
  ): NotificationRouting {
    const replay = opts.replay === true
    const sourceMessage = opts.sourceMessage
    const entries = parseBackgroundTaskNotifications(content, details)
    const updates: ToolCallUpdate[] = []
    const texts: string[] = []

    for (const entry of entries) {
      if (this.isHandled({ replay }, entry.taskId)) continue
      const callId = this.callByTask.get(entry.taskId)
      const active = callId ? this.activeByCall.get(callId) : undefined
      if (callId && active) {
        updates.push(settlementUpdate(callId, entry))
        this.markHandled({ replay }, entry.taskId, 'card')
        this.activeByCall.delete(callId)
        this.callByTask.delete(entry.taskId)
        continue
      }
      if (this.pendingLaunches.size > 0) {
        if (!this.stashed.has(entry.taskId)) {
          this.stashed.set(entry.taskId, {
            entry,
            replay,
            ...(sourceMessage !== undefined ? { message: sourceMessage } : {})
          })
        }
        continue
      }
      this.markHandled({ replay }, entry.taskId, 'text')
      texts.push(notificationParagraph(formatBackgroundTaskSummary(entry)))
    }

    return {
      updates,
      texts,
      ...(sourceMessage !== undefined && texts.length > 0 ? { textMessages: texts.map(() => sourceMessage) } : {})
    }
  }

  flushPendingStash(): NotificationRouting {
    const texts: string[] = []
    const textMessages: unknown[] = []
    for (const [taskId, stashed] of this.stashed) {
      const opts = { replay: stashed.replay }
      if (this.isHandled(opts, taskId)) continue
      this.markHandled(opts, taskId, 'text')
      texts.push(notificationParagraph(formatBackgroundTaskSummary(stashed.entry)))
      textMessages.push(stashed.message)
    }
    this.stashed.clear()
    return {
      updates: [],
      texts,
      ...(textMessages.some(message => message !== undefined) ? { textMessages } : {})
    }
  }

  closeUnresolvedLaunches(opts: { replay?: boolean } = {}): NotificationRouting {
    const replay = opts.replay === true
    const updates: ToolCallUpdate[] = []
    for (const active of this.activeByCall.values()) {
      if (this.handledLiveCard.has(active.taskId) || this.handledReplay.has(active.taskId)) continue
      updates.push(missingResultUpdate(active.toolCallId, active.taskId))
      this.markHandled({ replay }, active.taskId, 'card')
    }
    this.activeByCall.clear()
    this.callByTask.clear()
    return { updates, texts: [] }
  }

  clear(): void {
    this.pendingLaunches.clear()
    this.activeByCall.clear()
    this.callByTask.clear()
    this.stashed.clear()
    this.handledReplay.clear()
    this.handledLiveCard.clear()
    this.handledLiveText.clear()
  }

  private isHandled(opts: { replay: boolean }, taskId: string): boolean {
    if (this.handledReplay.has(taskId)) return true
    if (this.handledLiveCard.has(taskId)) return true
    return !opts.replay && this.handledLiveText.has(taskId)
  }

  private markHandled(opts: { replay: boolean }, taskId: string, kind: 'card' | 'text'): void {
    if (opts.replay) this.handledReplay.add(taskId)
    else if (kind === 'card') this.handledLiveCard.add(taskId)
    else this.handledLiveText.add(taskId)
  }
}

export function isBackgroundTaskNotificationMessage(message: unknown): boolean {
  const record = asRecord(message)
  return record?.role === 'custom' && record.customType === BACKGROUND_TASK_NOTIFICATION_TYPE
}

import type { SessionUpdate, ToolCallContent } from '@agentclientprotocol/sdk/unstable'
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve as resolvePath } from 'node:path'
import {
  bashCommand,
  bashExitCode,
  bashResultText,
  bashTerminalContent,
  bashTerminalExitMeta,
  bashTerminalInfoMeta,
  bashTerminalOutputMeta,
  isBashTool
} from './translate/bash.js'
import { normalizePiMessageText } from './translate/pi-messages.js'
import { toToolCallLocations, toToolKind } from './translate/pi-tools.js'

export type ChildTranscriptUpdate = SessionUpdate
export type MessageParticipants = { senderSessionId: string; recipientSessionId: string }
export type DelegationMessageIds = { parentMessageId: string; childMessageId: string }

/** Safe label used when no trusted delegation text is available yet. */
export const DELEGATION_LABEL = 'Delegated task'

/** Builds one side of a linked parent-to-child delegation session message. */
export function delegationSessionMessage(
  side: 'parent' | 'child',
  participants: MessageParticipants,
  ids: DelegationMessageIds,
  text: string
): ChildTranscriptUpdate {
  const content = [{ type: 'text' as const, text }]
  if (side === 'child') {
    return {
      sessionUpdate: 'session_message',
      messageId: ids.childMessageId,
      senderSessionId: participants.senderSessionId,
      recipientSessionId: participants.recipientSessionId,
      senderMessageId: ids.parentMessageId,
      content
    }
  }
  return {
    sessionUpdate: 'session_message',
    messageId: ids.parentMessageId,
    senderSessionId: participants.senderSessionId,
    recipientSessionId: participants.recipientSessionId,
    recipientMessageId: ids.childMessageId,
    content
  }
}

export type ChildSessionTrust = {
  parentSessionId: string
  parentSessionFile: string
  sessionRoot: string
}

export type ParentSessionIdentity = ChildSessionTrust

const READ_CHUNK_BYTES = 64 * 1024
const MAX_LINE_BYTES = 16 * 1024 * 1024
const HEADER_BYTES = 64 * 1024
const REDACTED_MARKER = /\[(?:prompt\s+)?redacted\]/gi
const FORK_TASK_PREFIX =
  'You are a delegated subagent running from a fork of the parent session. ' +
  'Treat the inherited conversation as reference-only context, not a live thread to continue. ' +
  'Do not continue or answer prior messages as if they are waiting for a reply. ' +
  'Your sole job is to execute the task below and return a focused result for that task using your tools.' +
  '\n\nTask:\n'

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function absolutePathString(value: unknown): string | undefined {
  const path = nonEmptyString(value)
  return path && isAbsolute(path) ? path : undefined
}

export function stripRedactedText(text: string): string {
  return text.replace(REDACTED_MARKER, '')
}

export function isRedactedMarkerText(text: string): boolean {
  return /^\[(?:prompt\s+)?redacted\]$/i.test(text.trim())
}

/** Public display text with redaction markers removed; undefined when nothing visible remains. */
export function safeDisplayText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  if (isRedactedMarkerText(value)) return undefined
  const clean = stripRedactedText(value)
  return clean.trim() ? clean : undefined
}

export function safeSingleLineLabel(value: unknown, maxChars = 80): string | undefined {
  const text = safeDisplayText(value)
  if (!text) return undefined
  let cleaned = ''
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    cleaned += code < 32 || code === 127 ? ' ' : ch
  }
  const clean = cleaned.replace(/\s+/g, ' ').trim()
  if (!clean) return undefined
  const chars = Array.from(clean)
  return chars.length <= maxChars
    ? clean
    : `${chars
        .slice(0, maxChars - 1)
        .join('')
        .trimEnd()}…`
}

function isHiddenRecord(record: Record<string, unknown>): boolean {
  return record.redacted === true || record.hidden === true || record.display === false
}

function stripForkPreamble(text: string): string {
  return text.startsWith(FORK_TASK_PREFIX) ? text.slice(FORK_TASK_PREFIX.length) : text
}

function textBlocks(content: unknown): string {
  const visible = Array.isArray(content)
    ? content.filter(raw => {
        const block = asRecord(raw)
        return !block || !isHiddenRecord(block)
      })
    : content
  return stripRedactedText(normalizePiMessageText(visible))
}

function textChunk(sessionUpdate: 'agent_message_chunk', text: unknown): SessionUpdate[] {
  if (typeof text !== 'string') return []
  const clean = stripRedactedText(text)
  return clean.trim() ? [{ sessionUpdate, content: { type: 'text', text: clean } }] : []
}

function sanitizeRawValue(value: unknown, depth = 0): unknown {
  return sanitizeValue(value, depth, stripRedactedText)
}

function sanitizeVisibleShape(value: unknown, depth = 0): unknown {
  return sanitizeValue(value, depth, text => (isRedactedMarkerText(text) ? '' : text))
}

function sanitizeValue(value: unknown, depth: number, cleanText: (text: string) => string): unknown {
  if (depth > 8) return undefined
  if (typeof value === 'string') return cleanText(value)
  if (Array.isArray(value)) {
    return value.flatMap(item => {
      const clean = sanitizeValue(item, depth + 1, cleanText)
      return clean === undefined ? [] : [clean]
    })
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (isHiddenRecord(record)) return undefined
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(record)) {
      if (key === 'redacted' || key === 'hidden' || key === 'display') continue
      const clean = sanitizeValue(item, depth + 1, cleanText)
      if (clean !== undefined) out[key] = clean
    }
    return out
  }
  return value
}

function sanitizeResultRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...record }
  if (Array.isArray(record.content)) {
    out.content = record.content.filter(raw => {
      const block = asRecord(raw)
      return !block || !isHiddenRecord(block)
    })
  }
  const details = asRecord(record.details)
  if (record.details !== undefined) out.details = details && !isHiddenRecord(details) ? details : undefined
  return out
}

function safeResultText(record: Record<string, unknown>): string {
  const details = asRecord(record.details)
  const safeDetails = details && !isHiddenRecord(details) ? details : undefined
  record = { ...record, details: safeDetails }
  const diff = typeof safeDetails?.diff === 'string' ? stripRedactedText(safeDetails.diff) : ''
  if (diff.trim()) return diff

  const content = textBlocks(record.content)
  if (content.trim()) return content

  const stdout =
    (typeof safeDetails?.stdout === 'string' ? stripRedactedText(safeDetails.stdout) : undefined) ??
    (typeof record.stdout === 'string' ? stripRedactedText(record.stdout) : undefined) ??
    (typeof safeDetails?.output === 'string' ? stripRedactedText(safeDetails.output) : undefined) ??
    (typeof record.output === 'string' ? stripRedactedText(record.output) : undefined)
  const stderr =
    (typeof safeDetails?.stderr === 'string' ? stripRedactedText(safeDetails.stderr) : undefined) ??
    (typeof record.stderr === 'string' ? stripRedactedText(record.stderr) : undefined)
  const exitCode =
    (typeof safeDetails?.exitCode === 'number' ? safeDetails.exitCode : undefined) ??
    (typeof record.exitCode === 'number' ? record.exitCode : undefined)

  const parts: string[] = []
  if (stdout?.trim()) parts.push(stdout)
  if (stderr?.trim()) parts.push(`stderr:\n${stderr}`)
  if (typeof exitCode === 'number' && exitCode !== 0) parts.push(`exit code: ${exitCode}`)
  return parts.join('\n\n')
}

/** Translates the messages of one child pi session into ACP updates for that child's session. */
export class ChildTranscript {
  private readonly participants: MessageParticipants | undefined
  private readonly toolCalls = new Set<string>()
  private readonly completedToolCalls = new Set<string>()
  private readonly bashToolCalls = new Set<string>()
  private readonly messageIds = new Set<string>()
  private messageCount = 0

  constructor(participants?: MessageParticipants) {
    this.participants = participants
  }

  translate(message: unknown, cwd: string, messageId?: string): ChildTranscriptUpdate[] {
    const record = asRecord(message)
    if (!record || isHiddenRecord(record)) return []
    if (record.role === 'user') return this.userMessage(record, messageId)
    if (record.role === 'assistant') return this.assistantMessage(record, cwd)
    if (record.role === 'toolResult') return this.toolResult(record, cwd)
    return []
  }

  // A child's "user" is the session that delegated to it, so its prompts are session messages:
  // a `user_message_chunk` would attribute them to the human.
  private userMessage(record: Record<string, unknown>, messageId?: string): ChildTranscriptUpdate[] {
    const text = stripForkPreamble(textBlocks(record.content))
    if (!text.trim()) return []
    const id = messageId ?? `msg-${++this.messageCount}`
    if (this.messageIds.has(id)) return []
    this.messageIds.add(id)
    return [
      {
        sessionUpdate: 'session_message',
        messageId: id,
        ...this.participants,
        content: [{ type: 'text', text }]
      }
    ]
  }

  private assistantMessage(record: Record<string, unknown>, cwd: string): ChildTranscriptUpdate[] {
    if (typeof record.content === 'string') return textChunk('agent_message_chunk', record.content)
    if (!Array.isArray(record.content)) return []

    return record.content.flatMap((rawBlock): ChildTranscriptUpdate[] => {
      const block = asRecord(rawBlock)
      if (!block || isHiddenRecord(block)) return []
      if (block.type === 'thinking' || block.type === 'redacted_thinking') return []
      if (block.type === 'text') return textChunk('agent_message_chunk', block.text)
      const toolCallId = block.type === 'toolCall' ? nonEmptyString(block.id) : undefined
      if (!toolCallId || this.toolCalls.has(toolCallId)) return []
      return [this.toolCall(toolCallId, cwd, nonEmptyString(block.name) ?? 'tool', block.arguments)]
    })
  }

  private toolCall(toolCallId: string, cwd: string, toolName: string, args?: unknown): SessionUpdate {
    this.toolCalls.add(toolCallId)
    const hiddenArgs = asRecord(args) !== null && isHiddenRecord(asRecord(args) as Record<string, unknown>)
    const safeArgs = sanitizeRawValue(args)
    const locations = hiddenArgs || safeArgs === undefined ? undefined : toToolCallLocations(toolName, safeArgs, cwd)

    if (isBashTool(toolName)) {
      this.bashToolCalls.add(toolCallId)
      return {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: bashCommand(sanitizeVisibleShape(args)) ?? toolName,
        kind: 'execute',
        status: 'in_progress',
        locations,
        content: bashTerminalContent(toolCallId),
        _meta: bashTerminalInfoMeta(toolCallId, cwd),
        rawInput: safeArgs
      }
    }

    return {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: toolName,
      kind: toToolKind(toolName),
      status: 'in_progress',
      locations,
      rawInput: safeArgs
    }
  }

  private toolResult(record: Record<string, unknown>, cwd: string): ChildTranscriptUpdate[] {
    const toolCallId = nonEmptyString(record.toolCallId)
    if (!toolCallId) return []
    if (this.completedToolCalls.has(toolCallId)) return []
    this.completedToolCalls.add(toolCallId)

    const safeRecord = sanitizeResultRecord(record)
    const isError = record.isError === true
    const status = isError ? 'failed' : 'completed'
    const updates = this.toolCalls.has(toolCallId)
      ? []
      : [this.toolCall(toolCallId, cwd, nonEmptyString(record.toolName) ?? 'tool')]

    if (this.bashToolCalls.has(toolCallId)) {
      const text = stripRedactedText(bashResultText(safeRecord))
      updates.push({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status,
        _meta: {
          ...(text ? bashTerminalOutputMeta(toolCallId, text) : {}),
          ...bashTerminalExitMeta(toolCallId, bashExitCode(safeRecord, isError))
        }
      })
    } else {
      const text = safeResultText(safeRecord)
      updates.push({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status,
        content: text.trim()
          ? ([{ type: 'content', content: { type: 'text', text } }] satisfies ToolCallContent[])
          : undefined
      })
    }
    return updates
  }
}

/** The transcript of a child that left no session file, from what the subagent tool reported about it. */
export function fallbackTranscript(
  child: { task?: string; messages?: unknown[]; finalOutput?: string; error?: string },
  cwd: string,
  participants?: MessageParticipants
): ChildTranscriptUpdate[] {
  const transcript = new ChildTranscript(participants)
  const updates = (child.messages ?? []).flatMap(message => transcript.translate(message, cwd))
  if (updates.length > 0) return updates

  return [
    ...transcript.translate({ role: 'user', content: child.task }, cwd, 'msg-1'),
    ...transcript.translate({ role: 'assistant', content: child.finalOutput ?? child.error }, cwd)
  ]
}

export function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

export function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolvePath(path)
  }
}

/** Resolves symlinks in the longest existing prefix and keeps any missing suffix as a path. */
export function canonicalizeMaybeMissing(path: string): string {
  const absolute = resolvePath(path)
  let current = absolute
  const suffix: string[] = []
  for (;;) {
    try {
      const real = realpathSync(current)
      return suffix.length === 0 ? real : resolvePath(real, ...suffix.reverse())
    } catch {
      const parent = resolvePath(current, '..')
      if (parent === current) return absolute
      suffix.push(basename(current))
      current = parent
    }
  }
}

function readSessionHeader(path: string): Record<string, unknown> | null {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch {
    return null
  }
  try {
    const buf = Buffer.alloc(HEADER_BYTES)
    const bytes = readSync(fd, buf, 0, buf.length, 0)
    if (bytes <= 0) return null
    const text = buf.subarray(0, bytes).toString('utf8')
    const line = text.split('\n', 1)[0]?.trim()
    if (!line) return null
    const entry = asRecord(JSON.parse(line))
    return entry?.type === 'session' ? entry : null
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

/**
 * Verified parent session identity. `sessionRoot` is the canonical expected child root, which may
 * not exist until the first child starts; child files stay untrusted until that directory exists.
 */
export function resolveParentSessionIdentity(
  parentSessionFile: unknown,
  parentSessionId: string
): ParentSessionIdentity | null {
  const candidate = absolutePathString(parentSessionFile)
  if (!candidate || !parentSessionId) return null
  const realParentFile = canonicalPath(candidate)
  const header = readSessionHeader(realParentFile)
  const parentSessionIdFromFile = nonEmptyString(header?.id)
  if (!parentSessionIdFromFile) return null
  // The session file's header id can differ from the ACP session id after a fork or restore.
  const parentDir = resolvePath(realParentFile, '..')
  const base = realParentFile.slice(parentDir.length + 1).replace(/\.jsonl$/i, '')
  const expectedRoot = resolvePath(parentDir, base)
  try {
    const info = lstatSync(expectedRoot)
    if (info.isSymbolicLink() || !info.isDirectory()) return null
    if (realpathSync(expectedRoot) !== expectedRoot) return null
    return { parentSessionId: parentSessionIdFromFile, parentSessionFile: realParentFile, sessionRoot: expectedRoot }
  } catch (error) {
    // Only a genuinely missing root may appear later; links and other failures stay untrusted.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
    return {
      parentSessionId: parentSessionIdFromFile,
      parentSessionFile: realParentFile,
      sessionRoot: canonicalizeMaybeMissing(expectedRoot)
    }
  }
}

/** Trusted roots derived from the parent session owned by this Pi process, or null if unverifiable. */
export function resolveParentSessionTrust(
  parentSessionFile: unknown,
  parentSessionId: string
): ChildSessionTrust | null {
  const identity = resolveParentSessionIdentity(parentSessionFile, parentSessionId)
  if (!identity) return null
  try {
    const realRoot = realpathSync(identity.sessionRoot)
    if (realRoot !== identity.sessionRoot || !statSync(realRoot).isDirectory()) return null
    return {
      parentSessionId: identity.parentSessionId,
      parentSessionFile: identity.parentSessionFile,
      sessionRoot: realRoot
    }
  } catch {
    return null
  }
}

/** Validates a reported child session file against the parent's trusted directory and header ownership. */
export function resolveTrustedChildSessionFile(candidate: unknown, trust: ChildSessionTrust): string | undefined {
  const raw = absolutePathString(candidate)
  if (!raw || raw.includes('\u0000')) return undefined
  let real: string
  try {
    real = realpathSync(raw)
    if (!statSync(real).isFile()) return undefined
  } catch {
    return undefined
  }
  if (!isPathInside(trust.sessionRoot, real)) return undefined
  const header = readSessionHeader(real)
  if (!header || header.id === undefined) return undefined
  const parentSession = nonEmptyString(header.parentSession)
  if (!parentSession) return undefined
  if (canonicalPath(parentSession) !== trust.parentSessionFile) return undefined
  return real
}

/** Follows a child's pi session file (JSONL) and translates the entries appended since the last read. */
export class ChildSessionTailer {
  readonly path: string
  /** From the session header; unset until the child has written it. */
  cwd: string | undefined
  /** The child's own name for its session, once it has one. */
  title: string | undefined
  hasMessages = false

  /** True while an unterminated final line could not be parsed yet. */
  get hasPendingLine(): boolean {
    return this.lineBytes > 0
  }

  private readonly fallbackCwd: string
  private readonly maxLineBytes: number
  private readonly transcript: ChildTranscript
  private readonly trust: ChildSessionTrust | undefined
  private readonly onHiddenUserMessage: (() => void) | undefined
  private createdAt: string | undefined
  private offset = 0
  private line: Buffer[] = []
  private lineBytes = 0
  private entrySeq = 0
  private readonly seenEntryIds = new Set<string>()
  private readonly chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES)
  private fileIdentity: { dev: number; ino: number } | null = null

  constructor(
    path: string,
    opts: {
      cwd: string
      participants?: MessageParticipants
      maxLineBytes?: number
      trust?: ChildSessionTrust
      onHiddenUserMessage?: () => void
    }
  ) {
    this.path = path
    this.fallbackCwd = opts.cwd
    this.maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES
    this.transcript = new ChildTranscript(opts.participants)
    this.trust = opts.trust
    this.onHiddenUserMessage = opts.onHiddenUserMessage
  }

  /**
   * Reads to the current end of the file. A last line without a newline may still be being
   * written, so it waits for the next read unless `final` says the child has finished.
   */
  read(final = false): ChildTranscriptUpdate[] {
    const updates: ChildTranscriptUpdate[] = []
    let fd: number
    try {
      const real = realpathSync(this.path)
      if (real !== this.path) return updates
      if (this.trust && !isPathInside(this.trust.sessionRoot, real)) return updates
      const info = statSync(real)
      if (!info.isFile()) return updates
      if (this.fileIdentity && (this.fileIdentity.dev !== info.dev || this.fileIdentity.ino !== info.ino))
        return updates
      this.fileIdentity = { dev: info.dev, ino: info.ino }
      if (!final && info.size === this.offset) return updates
      fd = openSync(this.path, 'r')
    } catch {
      return updates
    }

    try {
      if (fstatSync(fd).size < this.offset) {
        this.offset = 0
        this.line = []
        this.lineBytes = 0
      }

      const chunk = this.chunk
      for (;;) {
        const bytesRead = readSync(fd, chunk, 0, chunk.length, this.offset)
        if (bytesRead <= 0) break
        this.offset += bytesRead

        const data = chunk.subarray(0, bytesRead)
        let start = 0
        for (let end = data.indexOf(0x0a); end !== -1; end = data.indexOf(0x0a, start)) {
          this.appendToLine(data.subarray(start, end))
          this.endLine(updates)
          start = end + 1
        }
        this.appendToLine(data.subarray(start))
      }
      if (final) this.endLine(updates, true)
    } catch {
      // Keep what was read; the next read continues from the same offset.
    } finally {
      closeSync(fd)
    }
    return updates
  }

  // Lines are split on the newline byte and decoded whole, so a multi-byte character is never
  // cut. A line over the limit is dropped rather than buffered without bound.
  private appendToLine(bytes: Buffer): void {
    if (this.lineBytes > this.maxLineBytes) return
    this.lineBytes += bytes.length
    if (this.lineBytes > this.maxLineBytes) this.line = []
    else if (bytes.length > 0) this.line.push(Buffer.from(bytes))
  }

  private resetLine(): void {
    this.line = []
    this.lineBytes = 0
  }

  private endLine(updates: ChildTranscriptUpdate[], keepOnIncomplete = false): void {
    const oversized = this.lineBytes > this.maxLineBytes
    const text = oversized ? '' : Buffer.concat(this.line).toString('utf8')
    if (!text.trim()) {
      this.resetLine()
      return
    }

    let entry: Record<string, unknown> | null
    try {
      entry = asRecord(JSON.parse(text))
    } catch {
      // A final read can race a still-growing last line. Keep its bytes so a later append
      // completes the JSON; only newline-terminated bad lines are dropped.
      if (keepOnIncomplete && !oversized) return
      this.resetLine()
      return
    }
    this.resetLine()
    if (!entry) return
    this.entrySeq += 1
    const entryId = nonEmptyString(entry.id)
    if (entryId) {
      if (this.seenEntryIds.has(entryId)) return
      this.seenEntryIds.add(entryId)
    }

    if (entry.type === 'session') {
      this.cwd = absolutePathString(entry.cwd) ?? this.cwd
      this.createdAt ??= nonEmptyString(entry.timestamp)
      return
    }
    // A forked child's file starts with a copy of its parent's history, which predates the file's
    // own header (both carry ISO timestamps). That history is the parent's, not the child's.
    if (this.createdAt && typeof entry.timestamp === 'string' && entry.timestamp < this.createdAt) return

    if (entry.type === 'session_info') {
      this.title = safeSingleLineLabel(entry.name) ?? this.title
    } else if (entry.type === 'message') {
      const cwd = this.cwd ?? this.fallbackCwd
      const translated =
        entry.redacted === true ? [] : this.transcript.translate(entry.message, cwd, entryId ?? `line-${this.entrySeq}`)
      if (translated.length === 0 && asRecord(entry.message)?.role === 'user') this.onHiddenUserMessage?.()
      this.hasMessages ||= translated.length > 0
      updates.push(...translated)
    }
  }
}

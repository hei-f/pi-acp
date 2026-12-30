import type { SessionUpdate, ToolCallContent } from '@agentclientprotocol/sdk/unstable'
import { createHash, type Hash } from 'node:crypto'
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
import { getToolPath, toToolCallLocations, toToolCallTitle, toToolKind } from './translate/pi-tools.js'
import {
  captureEditPath,
  captureWritePreview,
  presentEditDiff,
  presentReadResult,
  presentWritePreview,
  type CapturedWritePreview
} from './subagent-tool-presentation.js'
import {
  metadataFromAssistantMessage,
  thinkingLevel,
  mergeSubagentMetadata,
  type SubagentMetadataState
} from './subagent-metadata.js'
import {
  MAX_WRITE_EVIDENCE_BYTES,
  MAX_WRITE_EVIDENCE_PENDING,
  MAX_WRITE_EVIDENCE_ROUND_BYTES,
  parseWriteEvidenceEntry,
  type WriteEvidenceRecord
} from './subagent-write-evidence.js'
import {
  inspectUserMessageBoundary,
  looksLikeRevivalPrompt,
  parseRevivalPrompt,
  type RevivalPrompt
} from './subagent-revival.js'
import {
  absolutePathString,
  asRecord,
  hasHiddenMarker,
  isHiddenRecord,
  isRedactedMarkerText,
  nonEmptyString,
  safeSingleLineLabel,
  stripRedactedText
} from './subagent-text.js'

export {
  absolutePathString,
  asRecord,
  isRedactedMarkerText,
  nonEmptyString,
  safeDisplayText,
  safeSingleLineLabel,
  stripRedactedText
} from './subagent-text.js'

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
const FORK_TASK_PREFIX =
  'You are a delegated subagent running from a fork of the parent session. ' +
  'Treat the inherited conversation as reference-only context, not a live thread to continue. ' +
  'Do not continue or answer prior messages as if they are waiting for a reply. ' +
  'Your sole job is to execute the task below and return a focused result for that task using your tools.' +
  '\n\nTask:\n'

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

type StoredToolInput =
  | { kind: 'read'; path?: string }
  | { kind: 'write'; preview: CapturedWritePreview }
  | { kind: 'edit'; path: string }

export type TranscriptEntryBranch = { entryId?: string; parentId?: string | null }

type StoredWriteEvidenceInput = {
  rawPath: string
  resolvedPath: string
  contentDigest: string
  /** Bounded copy of model-written content, used only to verify update hunk new sides. */
  content?: string
  entryId?: string
  epoch: number
}

type PendingWriteEvidence = {
  evidence: WriteEvidenceRecord
  entryId: string
  serializedBytes: number
  epoch: number
}

function contentDigestOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function standardWriteSuccess(record: Record<string, unknown>, path: string): boolean {
  return textBlocks(record.content).trim() === `Successfully wrote to ${path}`
}

/** Translates the messages of one child pi session into ACP updates for that child's session. */
export class ChildTranscript {
  private readonly participants: MessageParticipants | undefined
  private readonly projectCwd: string | undefined
  private readonly toolCalls = new Set<string>()
  private readonly toolInputs = new Map<string, StoredToolInput>()
  private readonly toolNames = new Map<string, 'read' | 'write' | 'edit'>()
  private readonly completedToolCalls = new Set<string>()
  private readonly bashToolCalls = new Set<string>()
  private readonly messageIds = new Set<string>()
  private readonly writeEvidenceInputs = new Map<string, StoredWriteEvidenceInput>()
  private readonly pendingWriteEvidence = new Map<string, PendingWriteEvidence>()
  private readonly writeEvidenceRejected = new Set<string>()
  private readonly ambiguousWriteCalls = new Set<string>()
  private readonly entryParents = new Map<string, string | null>()
  private sessionId: string | undefined
  private roundEpoch = 0
  private pendingWriteEvidenceBytes = 0
  private messageCount = 0

  constructor(participants?: MessageParticipants, projectCwd?: string) {
    this.participants = participants
    this.projectCwd = projectCwd
  }

  translate(
    message: unknown,
    cwd: string,
    messageId?: string,
    branch?: TranscriptEntryBranch
  ): ChildTranscriptUpdate[] {
    const record = asRecord(message)
    if (!record || isHiddenRecord(record)) return []
    if (record.role === 'user') return this.userMessage(record, messageId)
    if (record.role === 'assistant') return this.assistantMessage(record, cwd, branch)
    if (record.role === 'toolResult') return this.toolResult(record, cwd, branch)
    return []
  }

  setSessionId(sessionId: string | undefined): void {
    this.sessionId = sessionId
  }

  noteEntryBranch(entryId: string | undefined, parentId: string | null | undefined): void {
    if (!entryId) return
    this.entryParents.set(entryId, parentId ?? null)
  }

  /** Resets per-round write evidence state so different recovery rounds never cross. */
  startNewRound(): void {
    this.roundEpoch += 1
    this.pendingWriteEvidence.clear()
    this.pendingWriteEvidenceBytes = 0
    this.writeEvidenceRejected.clear()
    this.writeEvidenceInputs.clear()
  }

  clearPendingWriteEvidence(): void {
    this.pendingWriteEvidence.clear()
    this.pendingWriteEvidenceBytes = 0
  }

  private isBranchAncestor(ancestorId: string, descendantId: string): boolean {
    if (ancestorId === descendantId) return true
    if (!this.entryParents.has(descendantId)) return false
    let current = this.entryParents.get(descendantId)
    for (let steps = 0; current !== null && current !== undefined && steps < 10000; steps += 1) {
      if (current === ancestorId) return true
      if (!this.entryParents.has(current)) return false
      current = this.entryParents.get(current)
    }
    return false
  }

  private markAmbiguousWriteCall(toolCallId: string): void {
    if (!this.toolCalls.has(toolCallId) && !this.writeEvidenceInputs.has(toolCallId)) return
    this.ambiguousWriteCalls.add(toolCallId)
    const pending = this.pendingWriteEvidence.get(toolCallId)
    if (pending) {
      this.pendingWriteEvidenceBytes = Math.max(0, this.pendingWriteEvidenceBytes - pending.serializedBytes)
      this.pendingWriteEvidence.delete(toolCallId)
    }
  }

  /** Stores validated evidence appended by the child writer before its standard tool result. */
  registerWriteEvidenceEntry(entry: Record<string, unknown>, branch?: TranscriptEntryBranch): void {
    const entryId = nonEmptyString(branch?.entryId)
    if (!entryId) return
    const evidence = parseWriteEvidenceEntry(entry, this.sessionId)
    if (!evidence) return
    const toolCallId = evidence.toolCallId
    const input = this.writeEvidenceInputs.get(toolCallId)
    if (!input || input.epoch !== this.roundEpoch || !input.entryId) return
    if (this.completedToolCalls.has(toolCallId)) return
    if (this.ambiguousWriteCalls.has(toolCallId) || this.writeEvidenceRejected.has(toolCallId)) return
    if (!this.isBranchAncestor(input.entryId, entryId)) return
    if (this.pendingWriteEvidence.has(toolCallId)) {
      const existing = this.pendingWriteEvidence.get(toolCallId)
      if (existing)
        this.pendingWriteEvidenceBytes = Math.max(0, this.pendingWriteEvidenceBytes - existing.serializedBytes)
      this.pendingWriteEvidence.delete(toolCallId)
      this.writeEvidenceRejected.add(toolCallId)
      return
    }
    if (
      this.pendingWriteEvidence.size >= MAX_WRITE_EVIDENCE_PENDING ||
      this.pendingWriteEvidenceBytes + evidence.serializedBytes > MAX_WRITE_EVIDENCE_ROUND_BYTES
    ) {
      this.writeEvidenceRejected.add(toolCallId)
      return
    }
    this.pendingWriteEvidence.set(toolCallId, {
      evidence,
      entryId,
      serializedBytes: evidence.serializedBytes,
      epoch: this.roundEpoch
    })
    this.pendingWriteEvidenceBytes += evidence.serializedBytes
  }

  private takePendingWriteEvidence(toolCallId: string): PendingWriteEvidence | undefined {
    const pending = this.pendingWriteEvidence.get(toolCallId)
    if (!pending) return undefined
    this.pendingWriteEvidence.delete(toolCallId)
    this.pendingWriteEvidenceBytes = Math.max(0, this.pendingWriteEvidenceBytes - pending.serializedBytes)
    return pending
  }

  // A child's "user" is the session that delegated to it, so its prompts are session messages:
  // a `user_message_chunk` would attribute them to the human.
  private userMessage(record: Record<string, unknown>, messageId?: string): ChildTranscriptUpdate[] {
    const text = stripForkPreamble(textBlocks(record.content))
    if (!text.trim() || looksLikeRevivalPrompt(text)) return []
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

  private assistantMessage(
    record: Record<string, unknown>,
    cwd: string,
    branch?: TranscriptEntryBranch
  ): ChildTranscriptUpdate[] {
    if (typeof record.content === 'string') return textChunk('agent_message_chunk', record.content)
    if (!Array.isArray(record.content)) return []

    return record.content.flatMap((rawBlock): ChildTranscriptUpdate[] => {
      const block = asRecord(rawBlock)
      if (!block || isHiddenRecord(block)) return []
      if (block.type === 'thinking' || block.type === 'redacted_thinking') return []
      if (block.type === 'text') return textChunk('agent_message_chunk', block.text)
      const toolCallId = block.type === 'toolCall' ? nonEmptyString(block.id) : undefined
      if (!toolCallId) return []
      if (this.toolCalls.has(toolCallId)) {
        if (nonEmptyString(block.name) === 'write' || this.toolNames.get(toolCallId) === 'write') {
          this.markAmbiguousWriteCall(toolCallId)
        }
        return []
      }
      const toolName = nonEmptyString(block.name) ?? 'tool'
      return [this.toolCall(toolCallId, cwd, toolName, block.arguments, branch)]
    })
  }

  private toolCall(
    toolCallId: string,
    cwd: string,
    toolName: string,
    args?: unknown,
    branch?: TranscriptEntryBranch
  ): SessionUpdate {
    this.toolCalls.add(toolCallId)
    const hiddenArgs = asRecord(args) !== null && isHiddenRecord(asRecord(args) as Record<string, unknown>)
    const safeArgs = sanitizeRawValue(args)
    if (safeArgs !== undefined && toolName === 'read') {
      const path = getToolPath(safeArgs)
      if (path !== undefined) {
        this.toolInputs.set(toolCallId, { kind: 'read', path })
        this.toolNames.set(toolCallId, 'read')
      }
    } else if (safeArgs !== undefined && toolName === 'write') {
      const preview = captureWritePreview(safeArgs)
      if (preview) {
        this.toolInputs.set(toolCallId, { kind: 'write', preview })
        this.toolNames.set(toolCallId, 'write')
      }
      const rawRecord = asRecord(args)
      const rawPath = rawRecord ? getToolPath(rawRecord) : undefined
      const resolvedPath = hiddenArgs ? undefined : captureEditPath(args, cwd)
      const content = rawRecord && typeof rawRecord.content === 'string' ? rawRecord.content : undefined
      if (
        !hiddenArgs &&
        typeof rawPath === 'string' &&
        resolvedPath !== undefined &&
        content !== undefined &&
        !hasHiddenMarker(args)
      ) {
        const boundedContent = Buffer.byteLength(content, 'utf8') <= MAX_WRITE_EVIDENCE_BYTES ? content : undefined
        this.writeEvidenceInputs.set(toolCallId, {
          rawPath,
          resolvedPath,
          contentDigest: contentDigestOf(content),
          ...(boundedContent !== undefined ? { content: boundedContent } : {}),
          ...(branch?.entryId ? { entryId: branch.entryId } : {}),
          epoch: this.roundEpoch
        })
      }
    } else if (toolName === 'edit') {
      const editPath = captureEditPath(args, cwd)
      if (editPath !== undefined) {
        this.toolInputs.set(toolCallId, { kind: 'edit', path: editPath })
        this.toolNames.set(toolCallId, 'edit')
      }
    }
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
      title: toToolCallTitle(toolName, locations, this.projectCwd ?? cwd),
      kind: toToolKind(toolName),
      status: 'in_progress',
      locations,
      rawInput: safeArgs
    }
  }

  private toolResult(
    record: Record<string, unknown>,
    cwd: string,
    branch?: TranscriptEntryBranch
  ): ChildTranscriptUpdate[] {
    const toolCallId = nonEmptyString(record.toolCallId)
    if (!toolCallId) return []
    if (this.completedToolCalls.has(toolCallId)) {
      this.markAmbiguousWriteCall(toolCallId)
      return []
    }
    this.completedToolCalls.add(toolCallId)

    const safeRecord = sanitizeResultRecord(record)
    const isError = record.isError === true
    const status = isError ? 'failed' : 'completed'
    const storedInput = this.toolInputs.get(toolCallId)
    const storedName = this.toolNames.get(toolCallId)
    this.toolInputs.delete(toolCallId)
    this.toolNames.delete(toolCallId)
    const pendingEvidence = this.takePendingWriteEvidence(toolCallId)
    const writeEvidenceInput = this.writeEvidenceInputs.get(toolCallId)
    this.writeEvidenceInputs.delete(toolCallId)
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
      const resultText = safeResultText(safeRecord)
      const toolName = nonEmptyString(record.toolName) ?? storedName ?? 'tool'
      const rawDetails = asRecord(record.details)
      let content: ToolCallContent[] | undefined
      if (!isError && toolName === 'edit' && storedInput?.kind === 'edit' && !hasHiddenMarker(record) && rawDetails) {
        content = presentEditDiff(rawDetails.patch, storedInput.path, cwd)
      } else if (
        !isError &&
        toolName === 'write' &&
        storedInput?.kind === 'write' &&
        record.toolName === 'write' &&
        !hasHiddenMarker(record)
      ) {
        content = this.presentWriteDiff(pendingEvidence, writeEvidenceInput, record, cwd, branch)
      }
      let text = resultText
      if (!content && !isError && toolName === 'read') {
        text = presentReadResult(storedInput?.kind === 'read' ? { path: storedInput.path } : undefined, text)
      } else if (!content && !isError && toolName === 'write') {
        if (storedInput?.kind === 'write') text = presentWritePreview(storedInput.preview, text)
      }
      if (!content && text.trim()) {
        content = [{ type: 'content', content: { type: 'text', text } }] satisfies ToolCallContent[]
      }
      updates.push({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status,
        content
      })
    }
    return updates
  }

  private presentWriteDiff(
    pending: PendingWriteEvidence | undefined,
    input: StoredWriteEvidenceInput | undefined,
    record: Record<string, unknown>,
    cwd: string,
    branch?: TranscriptEntryBranch
  ): ToolCallContent[] | undefined {
    if (!pending || !input) return undefined
    const { evidence } = pending
    if (pending.epoch !== this.roundEpoch || input.epoch !== this.roundEpoch) return undefined
    if (this.ambiguousWriteCalls.has(evidence.toolCallId) || this.writeEvidenceRejected.has(evidence.toolCallId)) {
      return undefined
    }
    const callEntryId = input.entryId
    const resultEntryId = nonEmptyString(branch?.entryId)
    if (!callEntryId || !resultEntryId) return undefined
    if (!this.isBranchAncestor(callEntryId, pending.entryId)) return undefined
    if (!this.isBranchAncestor(pending.entryId, resultEntryId)) return undefined
    if (evidence.path !== input.rawPath || evidence.resolvedPath !== input.resolvedPath) return undefined
    if (evidence.inputDigest !== input.contentDigest) return undefined
    if (!standardWriteSuccess(record, evidence.path)) return undefined
    if (evidence.kind === 'create') {
      if (evidence.newText === undefined || contentDigestOf(evidence.newText) !== evidence.inputDigest) return undefined
      return [
        {
          type: 'diff',
          path: evidence.resolvedPath,
          oldText: null,
          newText: evidence.newText
        }
      ]
    }
    if (evidence.patch === undefined) return undefined
    if (input.content === undefined || contentDigestOf(input.content) !== input.contentDigest) return undefined
    const diffs = presentEditDiff(evidence.patch, evidence.resolvedPath, cwd, input.content)
    if (!diffs || diffs.length === 0) return undefined
    return diffs
  }
}

/** The transcript of a child that left no session file, from what the subagent tool reported about it. */
export function fallbackTranscript(
  child: { task?: string; messages?: unknown[]; finalOutput?: string; error?: string },
  cwd: string,
  participants?: MessageParticipants,
  projectCwd?: string
): ChildTranscriptUpdate[] {
  const transcript = new ChildTranscript(participants, projectCwd)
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
  /** Latest model and same-reply context estimate from the child's own assistant messages. */
  metadata: SubagentMetadataState = {}
  hasMessages = false

  /** True while an unterminated final line could not be parsed yet. */
  get hasPendingLine(): boolean {
    return this.lineBytes > 0
  }

  /** Byte offset of the next unread line (the trusted sent cursor). */
  get cursor(): number {
    return this.offset
  }

  get fileIdentity(): { dev: number; ino: number } | null {
    return this.fileIdentityValue ? { ...this.fileIdentityValue } : null
  }

  /** Set when a trusted file is truncated, replaced or swapped while tracking. */
  get integrityFailed(): boolean {
    return this.integrityBroken
  }

  /** Outcome of the revival boundary requested by `beginRevivalRound`. */
  get revivalState(): 'none' | 'pending' | 'verified' | 'failed' {
    return this.revivalOutcome
  }

  private readonly fallbackCwd: string
  private readonly maxLineBytes: number
  private readonly strictIntegrity: boolean
  private readonly transcript: ChildTranscript
  private readonly trust: ChildSessionTrust | undefined
  private readonly onHiddenUserMessage: ((firstUserEntry: boolean) => void) | undefined
  private createdAt: string | undefined
  private offset = 0
  private line: Buffer[] = []
  private lineBytes = 0
  private entrySeq = 0
  private userEntrySeen = false
  private seenEntryIds = new Set<string>()
  private readonly chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES)
  private sessionId: string | undefined
  private fileIdentityValue: { dev: number; ino: number } | null = null
  private integrityBroken = false
  private seekingRevival = false
  private awaitingRevival = false
  private revivalMatcher: ((prompt: RevivalPrompt, seeking: boolean) => boolean) | null = null
  private revivalOutcome: 'none' | 'pending' | 'verified' | 'failed' = 'none'
  private consumeRevivalWrappers = false
  private stopAtOffset: number | null = null
  private prefixHash: Hash = createHash('sha256')
  private prefixBytes = 0
  private prefixHashComplete = true

  constructor(
    path: string,
    opts: {
      cwd: string
      projectCwd?: string
      participants?: MessageParticipants
      maxLineBytes?: number
      trust?: ChildSessionTrust
      strictIntegrity?: boolean
      onHiddenUserMessage?: (firstUserEntry: boolean) => void
    }
  ) {
    this.path = path
    this.fallbackCwd = opts.cwd
    this.maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES
    this.strictIntegrity = opts.strictIntegrity === true
    this.transcript = new ChildTranscript(opts.participants, opts.projectCwd)
    this.trust = opts.trust
    this.onHiddenUserMessage = opts.onHiddenUserMessage
  }

  /** Share only file position and identity. The new window owns its translator and participants. */
  continueFrom(source: ChildSessionTailer): void {
    this.seekingRevival = false
    this.offset = source.cursor
    this.fileIdentityValue = source.fileIdentity
    this.prefixBytes = source.prefixBytes
    this.prefixHash = source.prefixHash.copy()
    this.createdAt = source.createdAt
    this.cwd = source.cwd
    this.sessionId = source.sessionId
    this.transcript.setSessionId(this.sessionId)
    this.seenEntryIds = source.seenEntryIds
    source.seenEntryIds = new Set()
  }

  /** Without a trusted cursor, skip earlier messages until a verified revival boundary. */
  beginRevivalRound(matcher: (prompt: RevivalPrompt, seeking: boolean) => boolean, seek = false): void {
    this.seekingRevival = seek
    this.transcript.startNewRound()
    this.awaitingRevival = true
    this.revivalMatcher = matcher
    this.revivalOutcome = 'pending'
  }

  /** Degraded/independent replay suppresses revival wrappers instead of stopping at them. */
  consumeAnyRevivalWrappers(): void {
    this.transcript.startNewRound()
    this.consumeRevivalWrappers = true
  }

  /** Strict mode treats later hidden or unparseable user records as unverifiable boundaries. */
  private shouldStopUnverifiableBoundary(): boolean {
    if (!this.strictIntegrity || this.consumeRevivalWrappers) return false
    return this.hasMessages || this.revivalOutcome === 'verified'
  }

  /** Verifies the consumed prefix is byte-identical before a reused round trusts the sent cursor. */
  verifyPrefix(): boolean {
    if (this.integrityBroken || !this.prefixHashComplete || this.lineBytes > 0) return false
    if (this.prefixBytes !== this.offset) return false
    if (this.prefixBytes === 0) return true
    let fd: number
    try {
      fd = openSync(this.path, 'r')
    } catch {
      return false
    }
    try {
      const hash = createHash('sha256')
      const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES)
      let position = 0
      while (position < this.prefixBytes) {
        const bytes = readSync(fd, buffer, 0, Math.min(buffer.length, this.prefixBytes - position), position)
        if (bytes <= 0) return false
        hash.update(buffer.subarray(0, bytes))
        position += bytes
      }
      return hash.digest('hex') === this.prefixHash.copy().digest('hex')
    } catch {
      return false
    } finally {
      closeSync(fd)
    }
  }

  /**
   * Reads to the current end of the file (or `limitOffset` when given). A last line without a
   * newline may still be being written, so it waits for the next read unless `final` says the
   * child has finished.
   */
  read(final = false, limitOffset?: number): ChildTranscriptUpdate[] {
    const updates: ChildTranscriptUpdate[] = []
    if (this.revivalOutcome === 'failed') return updates
    let fd: number
    try {
      const real = realpathSync(this.path)
      if (real !== this.path) return updates
      if (this.trust && !isPathInside(this.trust.sessionRoot, real)) return updates
      const info = statSync(real)
      if (!info.isFile()) return updates
      if (
        this.fileIdentityValue &&
        (this.fileIdentityValue.dev !== info.dev || this.fileIdentityValue.ino !== info.ino)
      ) {
        this.integrityBroken = true
        return updates
      }
      this.fileIdentityValue = { dev: info.dev, ino: info.ino }
      if (limitOffset !== undefined && this.offset >= limitOffset) return updates
      if (!final && info.size === this.offset) return updates
      fd = openSync(this.path, 'r')
    } catch {
      return updates
    }

    try {
      if (fstatSync(fd).size < this.offset) {
        if (this.strictIntegrity) {
          this.integrityBroken = true
          return updates
        }
        this.offset = 0
        this.line = []
        this.lineBytes = 0
        this.prefixHash = createHash('sha256')
        this.prefixBytes = 0
        this.prefixHashComplete = true
      }

      const chunk = this.chunk
      let lineStart = this.offset - this.lineBytes
      for (;;) {
        if (limitOffset !== undefined && this.offset >= limitOffset) break
        const remaining = limitOffset === undefined ? chunk.length : Math.min(chunk.length, limitOffset - this.offset)
        if (remaining <= 0) break
        const bytesRead = readSync(fd, chunk, 0, remaining, this.offset)
        if (bytesRead <= 0) break
        const chunkStart = this.offset
        this.offset += bytesRead

        const data = chunk.subarray(0, bytesRead)
        let start = 0
        for (let end = data.indexOf(0x0a); end !== -1; end = data.indexOf(0x0a, start)) {
          this.appendToLine(data.subarray(start, end))
          this.endLine(updates, false, lineStart, true)
          if (this.stopAtOffset !== null) {
            this.offset = this.stopAtOffset
            this.stopAtOffset = null
            this.resetLine()
            return updates
          }
          lineStart = chunkStart + end + 1
          start = end + 1
        }
        this.appendToLine(data.subarray(start))
      }
      if (final) {
        if (this.lineBytes > 0 || this.stopAtOffset === null) {
          this.endLine(updates, true, lineStart, false)
          if (this.stopAtOffset !== null) {
            this.offset = this.stopAtOffset
            this.stopAtOffset = null
            this.resetLine()
          }
        }
      }
    } catch {
      // Keep what was read; the next read continues from the same offset.
    } finally {
      closeSync(fd)
    }
    if (final) this.transcript.clearPendingWriteEvidence()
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

  private stopBefore(entryId: string | undefined, lineStart: number): void {
    if (entryId) this.seenEntryIds.delete(entryId)
    this.transcript.clearPendingWriteEvidence()
    this.stopAtOffset = lineStart
  }

  private commitPrefix(raw: Buffer | undefined, oversized: boolean, terminated: boolean): void {
    if (oversized || !raw) {
      this.prefixHashComplete = false
      return
    }
    this.prefixHash.update(raw)
    if (terminated) this.prefixHash.update(Buffer.from('\n'))
    this.prefixBytes += raw.length + (terminated ? 1 : 0)
  }

  private endLine(
    updates: ChildTranscriptUpdate[],
    keepOnIncomplete = false,
    lineStart = this.offset,
    terminated = true
  ): void {
    const oversized = this.lineBytes > this.maxLineBytes
    const raw = oversized ? undefined : Buffer.concat(this.line)
    const text = oversized ? '' : raw!.toString('utf8')
    if (!text.trim()) {
      if (
        oversized &&
        this.strictIntegrity &&
        !this.consumeRevivalWrappers &&
        (this.awaitingRevival || this.hasMessages || this.revivalOutcome === 'verified')
      ) {
        this.awaitingRevival = false
        this.revivalMatcher = null
        this.revivalOutcome = 'failed'
        this.resetLine()
        this.stopBefore(undefined, lineStart)
        return
      }
      this.resetLine()
      this.commitPrefix(raw, oversized, terminated)
      return
    }

    let entry: Record<string, unknown> | null
    try {
      entry = asRecord(JSON.parse(text))
    } catch {
      // A final read can race a still-growing last line. Keep its bytes so a later append
      // completes the JSON; only newline-terminated bad lines are dropped.
      if (keepOnIncomplete && !oversized) return
      if (
        this.strictIntegrity &&
        !this.consumeRevivalWrappers &&
        (this.awaitingRevival || this.hasMessages || this.revivalOutcome === 'verified')
      ) {
        this.awaitingRevival = false
        this.revivalMatcher = null
        this.revivalOutcome = 'failed'
        this.resetLine()
        this.stopBefore(undefined, lineStart)
        return
      }
      this.resetLine()
      this.commitPrefix(raw, oversized, terminated)
      return
    }
    this.resetLine()
    if (!entry) {
      this.commitPrefix(raw, oversized, terminated)
      return
    }
    this.entrySeq += 1
    const entryId = nonEmptyString(entry.id)
    try {
      if (entryId) {
        if (this.seenEntryIds.has(entryId)) return
        this.seenEntryIds.add(entryId)
      }

      if (entry.type === 'session') {
        this.cwd = absolutePathString(entry.cwd) ?? this.cwd
        this.createdAt ??= nonEmptyString(entry.timestamp)
        this.sessionId = nonEmptyString(entry.id) ?? this.sessionId
        this.transcript.setSessionId(this.sessionId)
        return
      }
      // A forked child's file starts with a copy of its parent's history, which predates the file's
      // own header (both carry ISO timestamps). That history is the parent's, not the child's.
      if (this.createdAt && typeof entry.timestamp === 'string' && entry.timestamp < this.createdAt) return

      if (this.seekingRevival && entry.type !== 'message') return
      const branch = {
        entryId: nonEmptyString(entry.id),
        parentId: typeof entry.parentId === 'string' ? entry.parentId : entry.parentId === null ? null : undefined
      }
      this.transcript.noteEntryBranch(branch.entryId, branch.parentId)
      if (entry.type === 'thinking_level_change') {
        const thinking = !isHiddenRecord(entry) && thinkingLevel(entry.thinkingLevel)
        if (thinking) this.metadata = mergeSubagentMetadata(this.metadata, { source: 'jsonl', thinking }).state
        return
      }
      if (entry.type === 'session_info') {
        this.title = safeSingleLineLabel(entry.name) ?? this.title
        return
      }
      if (entry.type === 'custom') {
        if (entry.redacted !== true) this.transcript.registerWriteEvidenceEntry(entry, branch)
        return
      }
      if (entry.type !== 'message') return

      const message = asRecord(entry.message)
      if (!message) {
        if (
          this.strictIntegrity &&
          !this.consumeRevivalWrappers &&
          (this.awaitingRevival || this.hasMessages || this.revivalOutcome === 'verified')
        ) {
          this.awaitingRevival = false
          this.revivalMatcher = null
          this.revivalOutcome = 'failed'
          this.stopBefore(entryId, lineStart)
        }
        return
      }
      const role = message.role
      const userInspection = role === 'user' ? inspectUserMessageBoundary(entry, message) : null
      if (this.awaitingRevival) {
        if (userInspection?.kind === 'visible') {
          const parsed = parseRevivalPrompt(userInspection.text)
          if (parsed !== null || looksLikeRevivalPrompt(userInspection.text)) {
            if (parsed && this.revivalMatcher?.(parsed, this.seekingRevival)) {
              this.seekingRevival = false
              this.awaitingRevival = false
              this.revivalMatcher = null
              this.revivalOutcome = 'verified'
              return
            }
          }
        }
        if (this.seekingRevival) return
        this.awaitingRevival = false
        this.revivalMatcher = null
        this.revivalOutcome = 'failed'
        this.stopBefore(entryId, lineStart)
        return
      }

      if (userInspection) {
        if (userInspection.kind === 'visible') {
          if (looksLikeRevivalPrompt(userInspection.text) || parseRevivalPrompt(userInspection.text) !== null) {
            if (this.consumeRevivalWrappers) return
            this.stopBefore(entryId, lineStart)
            return
          }
        } else {
          if (this.consumeRevivalWrappers) return
          if (this.shouldStopUnverifiableBoundary()) {
            this.revivalOutcome = 'failed'
            this.stopBefore(entryId, lineStart)
            return
          }
        }
      }

      const cwd = this.cwd ?? this.fallbackCwd
      if (entry.redacted !== true) {
        const metadata = metadataFromAssistantMessage(entry.message)
        if (metadata) this.metadata = mergeSubagentMetadata(this.metadata, metadata).state
      }
      const translated =
        entry.redacted === true || (this.strictIntegrity && userInspection?.kind === 'unverifiable')
          ? []
          : this.transcript.translate(entry.message, cwd, entryId ?? `line-${this.entrySeq}`, branch)
      const userEntry = role === 'user'
      if (translated.length === 0 && userEntry) this.onHiddenUserMessage?.(!this.userEntrySeen)
      if (userEntry) this.userEntrySeen = true
      this.hasMessages ||= translated.length > 0
      updates.push(...translated)
    } finally {
      if (this.stopAtOffset === null) this.commitPrefix(raw, oversized, terminated)
    }
  }
}

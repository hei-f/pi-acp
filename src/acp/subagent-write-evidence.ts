import { isAbsolute, resolve as resolvePath } from 'node:path'
import { asRecord, hasHiddenMarker, isHiddenRecord, stripRedactedText } from './subagent-text.js'
import { presentEditDiff } from './subagent-tool-presentation.js'

export const WRITE_EVIDENCE_ENTRY_TYPE = 'write-evidence'

/** Maximum serialized JSON bytes of one write evidence record's data. */
export const MAX_WRITE_EVIDENCE_BYTES = 128 * 1024
/** Maximum write evidence records waiting for a tool result in one round. */
export const MAX_WRITE_EVIDENCE_PENDING = 16
/** Maximum combined serialized bytes of pending evidence records in one round. */
export const MAX_WRITE_EVIDENCE_ROUND_BYTES = 256 * 1024

const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/
const DIGEST_HEX = /^[a-f0-9]{64}$/
const EVIDENCE_KEYS = new Set([
  'version',
  'sessionId',
  'toolCallId',
  'path',
  'resolvedPath',
  'kind',
  'inputDigest',
  'newText',
  'patch'
])

export type WriteEvidenceRecord = {
  version: 1
  sessionId: string
  toolCallId: string
  path: string
  resolvedPath: string
  inputDigest: string
  kind: 'create' | 'update'
  newText?: string
  patch?: string
  serializedBytes: number
}

function hasControlCharacter(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

function isVisibleEvidencePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value !== value.trim()) return false
  if (hasControlCharacter(value)) return false
  if (value.startsWith('~') || value.startsWith('//') || value.includes('\\')) return false
  if (URI_SCHEME.test(value)) return false
  if (stripRedactedText(value) !== value) return false
  return true
}

function isValidResolvedPath(value: unknown): value is string {
  if (!isVisibleEvidencePath(value) || !isAbsolute(value)) return false
  return resolvePath(value) === value && value !== '/'
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * Validates one custom session entry's `write-evidence` data. The entry must arrive through a
 * trusted child session tailer; this only checks structure, sizes, visible paths and markers.
 * Any malformed, hidden, redacted, oversized or mismatched record returns undefined.
 */
export function parseWriteEvidenceEntry(
  entry: Record<string, unknown>,
  expectedSessionId: string | undefined
): WriteEvidenceRecord | undefined {
  if (entry.type !== 'custom' || entry.customType !== WRITE_EVIDENCE_ENTRY_TYPE) return undefined
  if (isHiddenRecord(entry)) return undefined
  const data = asRecord(entry.data)
  if (!data || hasHiddenMarker(data)) return undefined
  if (Object.keys(data).some(key => !EVIDENCE_KEYS.has(key))) return undefined
  if (data.version !== 1 || !expectedSessionId) return undefined

  let serializedBytes: number
  try {
    serializedBytes = byteLength(JSON.stringify(data))
  } catch {
    return undefined
  }
  if (serializedBytes > MAX_WRITE_EVIDENCE_BYTES) return undefined

  const sessionId = typeof data.sessionId === 'string' && data.sessionId.trim() ? data.sessionId : undefined
  if (!sessionId || sessionId !== expectedSessionId) return undefined
  const toolCallId = typeof data.toolCallId === 'string' && data.toolCallId.trim() ? data.toolCallId : undefined
  if (!toolCallId || toolCallId.length > 256) return undefined
  if (!isVisibleEvidencePath(data.path) || !isValidResolvedPath(data.resolvedPath)) return undefined
  if (isAbsolute(data.path) && resolvePath(data.path) !== data.resolvedPath) return undefined
  if (typeof data.inputDigest !== 'string' || !DIGEST_HEX.test(data.inputDigest)) return undefined

  if (data.kind === 'create') {
    if (typeof data.newText !== 'string' || data.patch !== undefined) return undefined
    if (byteLength(data.newText) > MAX_WRITE_EVIDENCE_BYTES) return undefined
    if (stripRedactedText(data.newText) !== data.newText) return undefined
    return {
      version: 1,
      sessionId,
      toolCallId,
      path: data.path,
      resolvedPath: data.resolvedPath,
      inputDigest: data.inputDigest,
      kind: 'create',
      newText: data.newText,
      serializedBytes
    }
  }

  if (data.kind === 'update') {
    if (typeof data.patch !== 'string' || data.newText !== undefined) return undefined
    if (!data.patch || byteLength(data.patch) > MAX_WRITE_EVIDENCE_BYTES) return undefined
    if (stripRedactedText(data.patch) !== data.patch) return undefined
    const diffs = presentEditDiff(data.patch, data.resolvedPath, '/')
    if (!diffs || diffs.length === 0) return undefined
    return {
      version: 1,
      sessionId,
      toolCallId,
      path: data.path,
      resolvedPath: data.resolvedPath,
      inputDigest: data.inputDigest,
      kind: 'update',
      patch: data.patch,
      serializedBytes
    }
  }

  return undefined
}

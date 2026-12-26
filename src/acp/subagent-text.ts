import { isAbsolute } from 'node:path'

const REDACTED_MARKER = /\[(?:prompt\s+)?redacted\]/gi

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

export function isHiddenRecord(record: Record<string, unknown>): boolean {
  return record.redacted === true || record.hidden === true || record.display === false
}

/** True when the value or any nested container carries an explicit hidden marker. */
export function hasHiddenMarker(value: unknown, depth = 0): boolean {
  if (Array.isArray(value)) {
    if (depth > 16) return true
    return value.some(item => hasHiddenMarker(item, depth + 1))
  }
  const record = asRecord(value)
  if (!record) return false
  if (isHiddenRecord(record)) return true
  if (depth > 16) return true
  return Object.values(record).some(item => hasHiddenMarker(item, depth + 1))
}

export function stripRedactedText(text: string): string {
  return text.replace(REDACTED_MARKER, '')
}

const REDACTED_MARKER_TEXT = /^\[(?:(prompt)\s+)?redacted\]$/i

function matchRedactedMarker(text: string): RegExpExecArray | null {
  return REDACTED_MARKER_TEXT.exec(text.trim())
}

export function isRedactedMarkerText(text: string): boolean {
  return matchRedactedMarker(text) !== null
}

/** pi-subagents writes this routine placeholder into progress/status/result snapshots. */
export function isRoutineRedactedPlaceholder(text: string): boolean {
  return matchRedactedMarker(text)?.[1] !== undefined
}

/** Public display text with redaction markers removed; undefined when nothing visible remains. */
export function safeDisplayText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  if (isRedactedMarkerText(value)) return undefined
  const clean = stripRedactedText(value)
  return clean.trim() ? clean : undefined
}

/** Control characters become spaces and whitespace runs collapse to one line. */
export function singleLineText(value: string): string {
  let cleaned = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    cleaned += code < 32 || code === 127 ? ' ' : ch
  }
  return cleaned.replace(/\s+/g, ' ').trim()
}

export function safeSingleLineLabel(value: unknown, maxChars = 80): string | undefined {
  const text = safeDisplayText(value)
  if (!text) return undefined
  const clean = singleLineText(text)
  if (!clean) return undefined
  const chars = Array.from(clean)
  return chars.length <= maxChars
    ? clean
    : `${chars
        .slice(0, maxChars - 1)
        .join('')
        .trimEnd()}…`
}

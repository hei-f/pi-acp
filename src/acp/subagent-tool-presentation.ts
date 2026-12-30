import type { ToolCallContent } from '@agentclientprotocol/sdk/unstable'
import { extname, resolve as resolvePath } from 'node:path'
import { getToolPath } from './translate/pi-tools.js'
import { asRecord, hasHiddenMarker, safeDisplayText, singleLineText, stripRedactedText } from './subagent-text.js'

/** Maximum code points of written content shown in a subagent tool result preview. */
export const MAX_WRITE_PREVIEW_CHARS = 12_000

export const MAX_EDIT_PATCH_BYTES = 128 * 1024
export const MAX_EDIT_PATCH_HUNKS = 32
export const MAX_EDIT_PATCH_LINES = 4096
export const MAX_EDIT_DIFF_BYTES = 256 * 1024

const NO_NEWLINE_MARKER = '\\ No newline at end of file'
const HUNK_HEADER = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/

const CODE_LANGUAGE_BY_EXTENSION: Record<string, string> = {
  '.bash': 'bash',
  '.c': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cs': 'csharp',
  '.css': 'css',
  '.dart': 'dart',
  '.go': 'go',
  '.graphql': 'graphql',
  '.h': 'c',
  '.hpp': 'cpp',
  '.html': 'html',
  '.java': 'java',
  '.js': 'javascript',
  '.json': 'json',
  '.jsx': 'javascript',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.less': 'less',
  '.lua': 'lua',
  '.md': 'markdown',
  '.mjs': 'javascript',
  '.php': 'php',
  '.pl': 'perl',
  '.proto': 'protobuf',
  '.py': 'python',
  '.rb': 'ruby',
  '.rs': 'rust',
  '.scala': 'scala',
  '.scss': 'scss',
  '.sh': 'bash',
  '.sql': 'sql',
  '.swift': 'swift',
  '.toml': 'toml',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.vue': 'vue',
  '.xml': 'xml',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.zsh': 'bash'
}

function languageForPath(path: string | undefined): string | undefined {
  if (!path) return undefined
  return CODE_LANGUAGE_BY_EXTENSION[extname(path).toLowerCase()]
}

// A fence longer than any backtick run in the text cannot be closed early by the text itself.
function fencedCode(text: string, language: string | undefined): string {
  let longestRun = 0
  for (const match of text.matchAll(/`+/g)) longestRun = Math.max(longestRun, match[0].length)
  const fence = '`'.repeat(Math.max(3, longestRun + 1))
  const body = text.endsWith('\n') ? text : `${text}\n`
  return `${fence}${language ?? ''}\n${body}${fence}`
}

function truncateCodePoints(text: string, maxChars: number): { text: string; truncated: boolean } {
  let count = 0
  let end = 0
  for (const char of text) {
    if (count === maxChars) return { text: text.slice(0, end), truncated: true }
    count += 1
    end += char.length
  }
  return { text, truncated: false }
}

/** Wraps a successful `read` result in a language-tagged fence when its path has a known code type. */
export function presentReadResult(args: unknown, text: string): string {
  if (!text.trim()) return text
  const language = languageForPath(getToolPath(args))
  if (!language) return text
  return fencedCode(text, language)
}

export type CapturedWritePreview = { path?: string; content: string; truncated: boolean }

/** Captures bounded, Unicode-safe write preview data from sanitized call arguments. */
export function captureWritePreview(args: unknown): CapturedWritePreview | undefined {
  const record = asRecord(args)
  if (!record || typeof record.content !== 'string') return undefined
  const preview = truncateCodePoints(record.content, MAX_WRITE_PREVIEW_CHARS)
  const path = getToolPath(record)
  return {
    ...(path !== undefined ? { path } : {}),
    content: preview.text,
    truncated: preview.truncated
  }
}

/** Formats a captured write preview, keeping its truncation notice, never as a diff. */
export function presentWritePreview(preview: CapturedWritePreview, resultText: string): string {
  const language = languageForPath(preview.path)
  const label = singleLineText(safeDisplayText(preview.path ?? '') ?? '')
  const heading = `Written content (not a diff)${label ? `: ${label}` : ''}`
  const sections = [resultText.trim(), `${heading}\n\n${fencedCode(preview.content, language)}`]
  if (preview.truncated) sections.push(`… [preview truncated at ${MAX_WRITE_PREVIEW_CHARS} characters]`)
  return sections.filter(Boolean).join('\n\n')
}

/** Formats successful `write` call arguments as bounded written-content preview, never as a diff. */
export function presentWriteResult(args: unknown, resultText: string): string | undefined {
  const preview = captureWritePreview(args)
  return preview ? presentWritePreview(preview, resultText) : undefined
}

function hasControlCharacter(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

/** Shared by edit calls, patch headers and write evidence. Only local paths are eligible. */
export function isVisibleDiffPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value !== value.trim()) return false
  if (hasControlCharacter(value) || value.startsWith('~') || stripRedactedText(value) !== value) return false
  if (process.platform !== 'win32') {
    return !value.startsWith('//') && !value.includes('\\') && !URI_SCHEME.test(value)
  }
  // Allow a local drive prefix, but reject UNC, device namespaces, streams and drive-relative paths.
  const path = value.replaceAll('\\', '/').replace(/^[A-Za-z]:(?=\/)/, '')
  if (path.startsWith('//') || path.includes(':')) return false
  return !/(?:^|\/)(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:[./]|$)/i.test(path)
}

function resolveVisibleEditPath(rawPath: unknown, cwd: string): string | undefined {
  if (!isVisibleDiffPath(rawPath)) return undefined
  const resolved = resolvePath(cwd, rawPath)
  return isVisibleDiffPath(resolved) ? resolved : undefined
}

/** Retains only a validated, resolved path from visible edit call arguments. */
export function captureEditPath(args: unknown, cwd: string): string | undefined {
  const record = asRecord(args)
  if (!record || hasHiddenMarker(record)) return undefined
  return resolveVisibleEditPath(getToolPath(record), cwd)
}

type ParsedHunk = {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  oldText: string
  newText: string
  newParts: string[]
  newNoNewline: boolean
}

function splitNewContentLines(content: string): { lines: string[]; endsWithNewline: boolean } {
  if (content === '') return { lines: [], endsWithNewline: false }
  if (content.endsWith('\n')) return { lines: content.slice(0, -1).split('\n'), endsWithNewline: true }
  return { lines: content.split('\n'), endsWithNewline: false }
}

/**
 * Cross-checks every hunk's new/context lines, newStart/newCount bounds and EOF newline
 * semantics against the complete model-written content. Old-side lines cannot be checked
 * without the previous file version, but the complete new side must match exactly.
 */
function hunksMatchNewContent(hunks: readonly ParsedHunk[], content: string): boolean {
  const { lines, endsWithNewline } = splitNewContentLines(content)
  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const hunk = hunks[hunkIndex]!
    if (hunk.newCount === 0) {
      if (hunk.newStart !== 0 || lines.length !== 0 || hunk.newNoNewline) return false
      continue
    }
    if (hunk.newStart < 1 || hunk.newCount !== hunk.newParts.length) return false
    if (hunk.newStart + hunk.newCount - 1 > lines.length) return false
    for (let lineIndex = 0; lineIndex < hunk.newParts.length; lineIndex += 1) {
      const absoluteIndex = hunk.newStart - 1 + lineIndex
      if (lines[absoluteIndex] !== hunk.newParts[lineIndex]) return false
    }
    const lastAbsoluteIndex = hunk.newStart - 1 + hunk.newCount - 1
    const atEof = lastAbsoluteIndex === lines.length - 1
    if (hunk.newNoNewline) {
      if (!atEof || endsWithNewline || hunkIndex !== hunks.length - 1) return false
    } else if (atEof && !endsWithNewline) {
      return false
    }
  }
  return true
}

function parseHunkNumber(value: string | undefined): number | undefined {
  if (!value) return undefined
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined
}

function validHunkStart(start: number, count: number): boolean {
  return count === 0 ? start >= 0 : start >= 1 && Number.isSafeInteger(start + count)
}

function parseHunkBody(
  lines: readonly string[],
  startIndex: number,
  oldCount: number,
  newCount: number
):
  | {
      oldParts: string[]
      newParts: string[]
      oldNoNewline: boolean
      newNoNewline: boolean
      changed: boolean
      nextIndex: number
    }
  | undefined {
  const oldParts: string[] = []
  const newParts: string[] = []
  let oldSeen = 0
  let newSeen = 0
  let oldNoNewline = false
  let newNoNewline = false
  let changed = false
  let previousPrefix: string | undefined
  let index = startIndex

  for (;;) {
    if (index >= lines.length) {
      if (oldSeen !== oldCount || newSeen !== newCount) return undefined
      break
    }
    const line = lines[index]!
    if (line === NO_NEWLINE_MARKER) {
      if (!previousPrefix) return undefined
      if (previousPrefix === ' ' || previousPrefix === '-') {
        if (oldSeen !== oldCount || oldNoNewline) return undefined
        oldNoNewline = true
      }
      if (previousPrefix === ' ' || previousPrefix === '+') {
        if (newSeen !== newCount || newNoNewline) return undefined
        newNoNewline = true
      }
      previousPrefix = undefined
      index += 1
      continue
    }
    if (oldSeen >= oldCount && newSeen >= newCount) break
    if (!line) return undefined
    const prefix = line[0]
    if (prefix !== ' ' && prefix !== '+' && prefix !== '-') return undefined
    const content = line.slice(1)
    if (prefix === ' ' || prefix === '-') {
      if (oldSeen >= oldCount) return undefined
      oldParts.push(content)
      oldSeen += 1
    }
    if (prefix === ' ' || prefix === '+') {
      if (newSeen >= newCount) return undefined
      newParts.push(content)
      newSeen += 1
    }
    if (prefix === '-' || prefix === '+') changed = true
    previousPrefix = prefix
    index += 1
  }

  if (oldSeen !== oldCount || newSeen !== newCount) return undefined
  return { oldParts, newParts, oldNoNewline, newNoNewline, changed, nextIndex: index }
}

function joinHunkSide(parts: readonly string[], noNewline: boolean): string {
  return parts.map((line, index) => (noNewline && index === parts.length - 1 ? line : `${line}\n`)).join('')
}

function hunkComesAfter(previous: ParsedHunk, next: ParsedHunk): boolean {
  if (next.oldStart < previous.oldStart || next.newStart < previous.newStart) return false
  if (previous.oldCount > 0 && next.oldStart <= previous.oldStart + previous.oldCount - 1) return false
  if (previous.newCount > 0 && next.newStart <= previous.newStart + previous.newCount - 1) return false
  return true
}

/**
 * Converts a complete Pi unified patch into one ACP diff per hunk. The call-time path is trusted;
 * patch header paths are only cross-checked against it. Any malformed, truncated, hidden, redacted
 * or oversized input returns undefined so the caller keeps the existing text display.
 */
export function presentEditDiff(
  patch: unknown,
  callPath: string,
  cwd: string,
  expectedNewContent?: string
): ToolCallContent[] | undefined {
  if (typeof patch !== 'string' || !patch) return undefined
  if (stripRedactedText(patch) !== patch) return undefined
  if (Buffer.byteLength(patch, 'utf8') > MAX_EDIT_PATCH_BYTES) return undefined
  if (patch.includes('\r') || !patch.endsWith('\n')) return undefined

  const lines = patch.slice(0, -1).split('\n')
  if (lines.length > MAX_EDIT_PATCH_LINES) return undefined
  const oldHeader = lines[0]
  const newHeader = lines[1]
  if (!oldHeader?.startsWith('--- ') || !newHeader?.startsWith('+++ ')) return undefined
  const oldPath = resolveVisibleEditPath(oldHeader.slice(4), cwd)
  const newPath = resolveVisibleEditPath(newHeader.slice(4), cwd)
  if (!oldPath || !newPath || oldPath !== callPath || newPath !== callPath) return undefined

  const hunks: ParsedHunk[] = []
  let index = 2
  while (index < lines.length) {
    if (hunks.length >= MAX_EDIT_PATCH_HUNKS) return undefined
    const match = HUNK_HEADER.exec(lines[index]!)
    if (!match) return undefined
    const oldStart = parseHunkNumber(match[1])
    const oldCount = parseHunkNumber(match[2])
    const newStart = parseHunkNumber(match[3])
    const newCount = parseHunkNumber(match[4])
    if (oldStart === undefined || oldCount === undefined || newStart === undefined || newCount === undefined) {
      return undefined
    }
    if (!validHunkStart(oldStart, oldCount) || !validHunkStart(newStart, newCount)) return undefined
    const body = parseHunkBody(lines, index + 1, oldCount, newCount)
    if (!body || !body.changed) return undefined
    if ((body.oldNoNewline || body.newNoNewline) && body.nextIndex < lines.length) return undefined
    const oldText = joinHunkSide(body.oldParts, body.oldNoNewline)
    const newText = joinHunkSide(body.newParts, body.newNoNewline)
    if (oldText === newText) return undefined
    const hunk: ParsedHunk = {
      oldStart,
      oldCount,
      newStart,
      newCount,
      oldText,
      newText,
      newParts: body.newParts,
      newNoNewline: body.newNoNewline
    }
    const previous = hunks.at(-1)
    if (previous && !hunkComesAfter(previous, hunk)) return undefined
    hunks.push(hunk)
    index = body.nextIndex
  }
  if (hunks.length === 0) return undefined
  if (expectedNewContent !== undefined && !hunksMatchNewContent(hunks, expectedNewContent)) return undefined

  const diffs: ToolCallContent[] = hunks.map(hunk => ({
    type: 'diff',
    path: callPath,
    oldText: hunk.oldText,
    newText: hunk.newText
  }))
  if (Buffer.byteLength(JSON.stringify(diffs), 'utf8') > MAX_EDIT_DIFF_BYTES) return undefined
  return diffs
}

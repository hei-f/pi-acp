import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import { asRecord, isHiddenRecord } from './subagent-text.js'

/** Fields extracted from the revival prompt Pi 0.91.0 writes as the first user record of a resumed round. */
export type RevivalPrompt = {
  originalRun: string
  originalAgent: string
  originalSessionFile?: string
  followUp: string
}

export type RevivalExpectation = {
  /** Full source run id the wrapper's `Original run` line must name. */
  sourceRunId: string
  /** Canonical trusted child session file. */
  canonicalSessionFile: string
  /** Parent session cwd used to resolve a relative `Original session file`. */
  parentCwd: string
  /** Trusted public `message` passed to the resume tool. */
  publicMessage?: string
}

const REVIVAL_HEADER = 'You are reviving a previous subagent conversation.'
const OUTPUT_SUFFIX =
  /\r?\n\r?\n---\r?\n\*\*Output:\*\*\r?\n(?:(?:Write your findings to exactly this path: [^\r\n]+)|(?:Return the complete artifact in your final response\.\r?\nThe runtime will persist it to exactly this path: [^\r\n]+\r?\nDo not call contact_supervisor merely because no write-capable tool is available\.))\r?\nThis path is authoritative for this run\.\r?\nIgnore any other output filename or output path mentioned elsewhere, including output destinations in the system prompt or the task instructions\.\s*$/
const REVIVAL_BODY =
  /^You are reviving a previous subagent conversation\.\n\nOriginal run: ([^\n]+)\nOriginal agent: ([^\n]+)\n(?:Original session file: ([^\n]+)\n)?\nUse the stored session context as background\. Answer the orchestrator's follow-up below\. Do not assume the original child session is still running\.\n\nFollow-up:\n([\s\S]*)$/

function stripOuterPrefixes(text: string): string {
  let body = text
  for (let index = 0; index < 2; index++) {
    if (body.startsWith('Task: ')) {
      body = body.slice('Task: '.length)
      continue
    }
    const read = body.match(/^\[Read from: [^\]\r\n]+\]\r?\n\r?\n/)
    if (read) {
      body = body.slice(read[0].length)
      continue
    }
    break
  }
  return body
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

/** The prompt with the fixed outer wrappers the async runner may add removed. */
export function stripRevivalOuterWrappers(text: string): string {
  let body = stripOuterPrefixes(text)
  const withoutOutput = body.replace(OUTPUT_SUFFIX, '')
  if (withoutOutput !== body) body = withoutOutput
  return normalizeLineEndings(body)
}

/** True when a visible user record starts like a revival prompt, even if its wrapper is malformed. */
export function looksLikeRevivalPrompt(text: string): boolean {
  return stripRevivalOuterWrappers(text).trimStart().startsWith(REVIVAL_HEADER)
}

/** Parses the fixed Pi 0.91.0 revival wrapper; malformed or arbitrary text returns null. */
export function parseRevivalPrompt(text: string): RevivalPrompt | null {
  const body = stripRevivalOuterWrappers(text)
  const match = body.match(REVIVAL_BODY)
  if (!match) return null
  const originalRun = match[1]!.trim()
  const originalAgent = match[2]!.trim()
  const originalSessionFile = match[3]?.trim()
  if (!originalRun || !originalAgent) return null
  return {
    originalRun,
    originalAgent,
    ...(originalSessionFile ? { originalSessionFile } : {}),
    followUp: match[4] ?? ''
  }
}

/** Complete-tail match for `Follow-up`; preceding queued briefs may end in a blank line before it. */
export function revivalFollowUpMatches(followUp: string, publicMessage: string | undefined): boolean {
  if (typeof publicMessage !== 'string') return false
  const target = normalizeLineEndings(publicMessage).trim()
  if (!target) return false
  const body = normalizeLineEndings(followUp).trim()
  if (body === target) return true
  return body.endsWith(`\n\n${target}`)
}

export function revivalPromptMatches(prompt: RevivalPrompt, expected: RevivalExpectation): boolean {
  if (prompt.originalRun !== expected.sourceRunId) return false
  if (!prompt.originalSessionFile) return false
  const candidate = isAbsolute(prompt.originalSessionFile)
    ? prompt.originalSessionFile
    : resolvePath(expected.parentCwd, prompt.originalSessionFile)
  let realCandidate: string
  try {
    realCandidate = realpathSync(candidate)
  } catch {
    realCandidate = resolvePath(candidate)
  }
  if (realCandidate !== expected.canonicalSessionFile) return false
  return revivalFollowUpMatches(prompt.followUp, expected.publicMessage)
}

export type RevivalBoundaryCandidate = {
  /** Byte offset of the start of the JSONL line containing the revival user record. */
  offset: number
  /** Parsed fixed wrapper, or null when the record starts like a revival prompt but is malformed. */
  parsed: RevivalPrompt | null
}

/** Visible user text, or unverifiable when the record hides or cannot represent its content. */
export type UserBoundaryInspection = { kind: 'visible'; text: string } | { kind: 'unverifiable' }

/** Classifies one user record for strict revival-boundary handling without publishing it. */
export function inspectUserMessageBoundary(
  entry: Record<string, unknown>,
  message: Record<string, unknown>
): UserBoundaryInspection {
  if (isHiddenRecord(entry)) return { kind: 'unverifiable' }
  const content = message.content
  if (typeof content === 'string') return { kind: 'visible', text: content }
  if (!Array.isArray(content)) return { kind: 'unverifiable' }
  let text = ''
  for (const raw of content) {
    const block = asRecord(raw)
    if (!block || isHiddenRecord(block)) return { kind: 'unverifiable' }
    if (block.type === 'text') {
      if (typeof block.text !== 'string') return { kind: 'unverifiable' }
      text += block.text
    }
  }
  return { kind: 'visible', text }
}

/** Scans a trusted child session file for revival-looking or unverifiable user boundaries in file order. */
export function scanRevivalCandidates(filePath: string): RevivalBoundaryCandidate[] {
  let data: Buffer
  try {
    data = readFileSync(filePath)
  } catch {
    return []
  }
  const candidates: RevivalBoundaryCandidate[] = []
  let createdAt: string | undefined
  let seenVisible = false
  let seenCandidate = false
  let start = 0
  for (;;) {
    const newline = data.indexOf(0x0a, start)
    if (newline === -1 && start >= data.length) break
    const end = newline === -1 ? data.length : newline
    const line = data.subarray(start, end).toString('utf8').trim()
    const offset = start
    start = newline === -1 ? data.length : newline + 1
    if (!line) {
      if (newline === -1) break
      continue
    }
    let entry: Record<string, unknown> | null = null
    try {
      const parsed = JSON.parse(line)
      entry = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    } catch {
      if (seenVisible || seenCandidate) {
        candidates.push({ offset, parsed: null })
        seenCandidate = true
      }
      if (newline === -1) break
      continue
    }
    if (!entry) {
      if (newline === -1) break
      continue
    }
    if (entry.type === 'session') {
      createdAt ??= typeof entry.timestamp === 'string' ? entry.timestamp : undefined
    } else if (!createdAt || typeof entry.timestamp !== 'string' || entry.timestamp >= createdAt) {
      if (entry.type === 'message') {
        const message = asRecord(entry.message)
        if (!message) {
          if (seenVisible || seenCandidate) {
            candidates.push({ offset, parsed: null })
            seenCandidate = true
          }
        } else if (message.role === 'user') {
          const inspected = inspectUserMessageBoundary(entry, message)
          if (inspected.kind === 'unverifiable') {
            if (seenVisible || seenCandidate) {
              candidates.push({ offset, parsed: null })
              seenCandidate = true
            }
          } else {
            const parsed = parseRevivalPrompt(inspected.text)
            if (parsed || looksLikeRevivalPrompt(inspected.text)) {
              candidates.push({ offset, parsed })
              seenCandidate = true
            } else {
              seenVisible = true
            }
          }
        } else if (message && !isHiddenRecord(entry)) {
          seenVisible = true
        }
      }
    }
    if (newline === -1) break
  }
  return candidates
}

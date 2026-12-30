import type { SessionConfigOption } from '@agentclientprotocol/sdk/unstable'
import { asRecord, isHiddenRecord, nonEmptyString, safeDisplayText, safeSingleLineLabel } from './subagent-text.js'

export const MAX_MODEL_LABEL_CHARS = 120
export const SUBAGENT_FOOTER_CONTEXT_CONFIG_ID = 'subagent_context'
export const SUBAGENT_FOOTER_MODEL_CONFIG_ID = 'subagent_model'
const SUBAGENT_FOOTER_CONTEXT_VALUE_ID = 'context'
const SUBAGENT_FOOTER_MODEL_VALUE_ID = 'model'

export type SubagentMetadataSource = 'status' | 'progress' | 'result' | 'jsonl'

export type SubagentMetadataSnapshot = {
  model?: string
  modelActual?: boolean
  thinking?: string
  used?: number
  size?: number
  source?: SubagentMetadataSource
  sequence?: number
}

type FieldSource = { rank: number; sequence?: number }

export type SubagentMetadataState = {
  model?: string
  modelActual?: boolean
  thinking?: string
  used?: number
  size?: number
  sources?: Partial<Record<'model' | 'thinking' | 'used' | 'size', FieldSource>>
  lastSequence?: number
}

const SOURCE_RANK: Record<SubagentMetadataSource, number> = {
  status: 4,
  result: 3,
  progress: 3,
  jsonl: 2
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return asRecord(value) ?? undefined
}

function visibleRecord(value: unknown): Record<string, unknown> | undefined {
  const record = recordOf(value)
  return record && !isHiddenRecord(record) ? record : undefined
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function numeric(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function sanitizeModelLabel(value: unknown): string | undefined {
  const text = safeDisplayText(value)
  if (!text) return undefined
  return safeSingleLineLabel(text, MAX_MODEL_LABEL_CHARS)
}

export function thinkingLevel(value: unknown): string | undefined {
  return typeof value === 'string' && /^(off|minimal|low|medium|high|xhigh|max)$/.test(value) ? value : undefined
}

function qualifiedModel(model: unknown, provider: unknown): string | undefined {
  const name = sanitizeModelLabel(model)
  if (!name) return undefined
  const providerName = sanitizeModelLabel(provider)
  if (!providerName || name.startsWith(`${providerName}/`)) return name
  return sanitizeModelLabel(`${providerName}/${name}`)
}

function resolvedModelName(value: unknown): string | undefined {
  const record = visibleRecord(value)
  if (!record) return undefined
  return qualifiedModel(record.model, record.provider)
}

function acceptField(
  current: FieldSource | undefined,
  exists: boolean,
  rank: number,
  sequence: number | undefined
): boolean {
  if (!exists) return true
  const currentRank = current?.rank ?? 0
  if (rank > currentRank) return true
  if (rank < currentRank) return false
  if (sequence !== undefined && current?.sequence !== undefined && sequence < current.sequence) return false
  return true
}

/**
 * Merges one metadata snapshot without letting empty, hidden, or older data overwrite visible
 * values. Returns `changed` only when the visible footer values change.
 */
export function mergeSubagentMetadata(
  current: SubagentMetadataState | undefined,
  snapshot: SubagentMetadataSnapshot
): { state: SubagentMetadataState; changed: boolean } {
  const base = current ?? {}
  if (snapshot.sequence !== undefined && base.lastSequence !== undefined && snapshot.sequence < base.lastSequence) {
    return { state: base, changed: false }
  }
  const next: SubagentMetadataState = { ...base, sources: { ...base.sources } }
  if (snapshot.sequence !== undefined) {
    next.lastSequence = Math.max(base.lastSequence ?? snapshot.sequence, snapshot.sequence)
  }
  const rank = snapshot.source ? SOURCE_RANK[snapshot.source] : 2
  const sequence = snapshot.sequence
  let changed = false

  const model = sanitizeModelLabel(snapshot.model)
  if (model) {
    const actual = snapshot.modelActual !== false
    const currentActual = base.modelActual ?? false
    const startupAllowed = actual || base.model === undefined || !currentActual
    const overridesStartup = actual && base.model !== undefined && !currentActual
    if (
      startupAllowed &&
      (overridesStartup || acceptField(base.sources?.model, base.model !== undefined, rank, sequence))
    ) {
      if (base.model !== model) {
        next.model = model
        changed = true
      }
      next.modelActual = actual || (base.model === model && currentActual)
      next.sources = { ...next.sources, model: { rank, ...(sequence !== undefined ? { sequence } : {}) } }
    }
  }

  const thinking = thinkingLevel(snapshot.thinking)
  // Foreground results retain the launch setting even when replies use a different level.
  const thinkingRank = snapshot.source === 'result' || snapshot.modelActual === false ? 1 : rank
  if (thinking && acceptField(base.sources?.thinking, base.thinking !== undefined, thinkingRank, sequence)) {
    if (base.thinking !== thinking) changed = true
    next.thinking = thinking
    next.sources = { ...next.sources, thinking: { rank: thinkingRank, sequence } }
  }

  const used = nonNegativeInt(snapshot.used)
  if (used !== undefined && acceptField(base.sources?.used, base.used !== undefined, rank, sequence)) {
    if (base.used !== used) {
      next.used = used
      changed = true
    }
    next.sources = { ...next.sources, used: { rank, ...(sequence !== undefined ? { sequence } : {}) } }
  }

  const size = positiveInt(snapshot.size)
  if (size !== undefined && acceptField(base.sources?.size, base.size !== undefined, rank, sequence)) {
    if (base.size !== size) {
      next.size = size
      changed = true
    }
    next.sources = { ...next.sources, size: { rank, ...(sequence !== undefined ? { sequence } : {}) } }
  }

  return { state: next, changed }
}

function hasProgressReply(record: Record<string, unknown>): boolean {
  const turnCount = numeric(record.turnCount)
  return (
    nonNegativeInt(record.window) !== undefined ||
    (turnCount !== undefined && turnCount > 0) ||
    (nonEmptyString(record.launchModel) !== undefined &&
      sanitizeModelLabel(record.model) !== undefined &&
      sanitizeModelLabel(record.launchModel) !== sanitizeModelLabel(record.model))
  )
}

function metadataFieldsFromRecord(
  record: Record<string, unknown>,
  source: SubagentMetadataSource
): SubagentMetadataSnapshot {
  const snapshot: SubagentMetadataSnapshot = { source }
  const thinking =
    thinkingLevel(record.thinkingLevel) ?? thinkingLevel(record.thinking) ?? thinkingLevel(record.launchThinking)
  if (thinking) snapshot.thinking = thinking
  const resolved = resolvedModelName(record.resolvedModel)
  const model = sanitizeModelLabel(record.model)
  const launchModel = sanitizeModelLabel(record.launchModel)
  if (source === 'status') {
    // Status `model` starts as the launch selection and becomes observed after a reply.
    const tokens = visibleRecord(record.tokens)
    const hasReply =
      tokens !== undefined ||
      (typeof record.turnCount === 'number' && record.turnCount > 0) ||
      (launchModel !== undefined && model !== undefined && launchModel !== model)
    if (resolved) {
      snapshot.model = resolved
      snapshot.modelActual = true
    } else if (model) {
      snapshot.model = model
      snapshot.modelActual = hasReply
    } else if (launchModel) {
      snapshot.model = launchModel
      snapshot.modelActual = false
    }
  } else if (source === 'progress') {
    if (resolved) {
      snapshot.model = resolved
      snapshot.modelActual = true
    } else if (model) {
      snapshot.model = model
      snapshot.modelActual = hasProgressReply(record)
    } else if (launchModel) {
      snapshot.model = launchModel
      snapshot.modelActual = false
    }
  } else if (source === 'result') {
    // Foreground result.model starts as the configured/launch model and must not pose as observed.
    if (resolved) {
      snapshot.model = resolved
      snapshot.modelActual = true
    } else if (model) {
      snapshot.model = model
      snapshot.modelActual = false
    } else if (launchModel) {
      snapshot.model = launchModel
      snapshot.modelActual = false
    }
  } else {
    if (resolved) {
      snapshot.model = resolved
      snapshot.modelActual = true
    } else if (model) {
      snapshot.model = model
      snapshot.modelActual = true
    } else if (launchModel) {
      snapshot.model = launchModel
      snapshot.modelActual = false
    }
  }

  const nested = visibleRecord(record.progress)
  const tokens = visibleRecord(record.tokens)
  const used = nonNegativeInt(record.window) ?? nonNegativeInt(tokens?.window) ?? nonNegativeInt(nested?.window)
  if (used !== undefined) snapshot.used = used
  const size =
    positiveInt(record.contextLimit) ??
    positiveInt(record.contextWindow) ??
    positiveInt(nested?.contextLimit) ??
    positiveInt(nested?.contextWindow)
  if (size !== undefined) snapshot.size = size
  const sequence = numeric(record.lastActivityAt)
  if (sequence !== undefined) snapshot.sequence = sequence
  return snapshot
}

/** Extracts metadata from an async status step, foreground progress row or foreground result row. */
export function metadataFromRow(row: unknown, source: SubagentMetadataSource): SubagentMetadataSnapshot | undefined {
  const record = visibleRecord(row)
  if (!record) return undefined
  return metadataFieldsFromRecord(record, source)
}

/** Extracts the latest valid model and same-reply context estimate from a child JSONL assistant message. */
export function metadataFromAssistantMessage(message: unknown): SubagentMetadataSnapshot | undefined {
  const record = visibleRecord(message)
  if (!record || record.role !== 'assistant') return undefined
  const model = qualifiedModel(record.model, record.provider)
  if (!model) return undefined
  const thinking = thinkingLevel(record.thinkingLevel)
  const usage = visibleRecord(record.usage)
  const input = nonNegativeInt(usage?.input ?? usage?.inputTokens)
  const cacheRead = nonNegativeInt(usage?.cacheRead ?? usage?.cacheReadTokens)
  const used = input !== undefined && cacheRead !== undefined ? input + cacheRead : undefined
  return {
    model,
    modelActual: true,
    ...(thinking ? { thinking } : {}),
    ...(used !== undefined ? { used } : {}),
    source: 'jsonl'
  }
}

/** Re-labels a stored state as a snapshot for a lower-priority source such as JSONL. */
export function metadataSnapshotFromState(
  state: SubagentMetadataState | undefined,
  source: SubagentMetadataSource
): SubagentMetadataSnapshot | undefined {
  if (!state) return undefined
  const snapshot: SubagentMetadataSnapshot = { source }
  const model = sanitizeModelLabel(state.model)
  if (model) {
    snapshot.model = model
    snapshot.modelActual = state.modelActual ?? true
  }
  if (state.thinking) snapshot.thinking = state.thinking
  const used = nonNegativeInt(state.used)
  if (used !== undefined) snapshot.used = used
  const size = positiveInt(state.size)
  if (size !== undefined) snapshot.size = size
  return snapshot.model || snapshot.thinking || snapshot.used !== undefined || snapshot.size !== undefined
    ? snapshot
    : undefined
}

function formatTenths(tenths: number): string {
  const whole = Math.floor(tenths / 10)
  const fraction = tenths % 10
  return fraction === 0 ? String(whole) : `${whole}.${fraction}`
}

/** Formats a non-negative token count in decimal k/m units, rounded to one decimal. */
export function formatSubagentTokenCount(count: number): string {
  if (count < 1_000) return String(count)
  if (count < 1_000_000) {
    const tenths = Math.round(count / 100)
    if (tenths >= 10_000) return '1m'
    return `${formatTenths(tenths)}k`
  }
  return `${formatTenths(Math.round(count / 100_000))}m`
}

function footerValues(state: SubagentMetadataState): { model: string; context: string } | undefined {
  const model = sanitizeModelLabel(state.model)
  const used = nonNegativeInt(state.used)
  const size = positiveInt(state.size)
  if (model === undefined && used === undefined && size === undefined) return undefined
  let context: string
  if (used !== undefined && size !== undefined) {
    context = `${formatSubagentTokenCount(used)} / ${formatSubagentTokenCount(size)} tokens`
  } else if (used !== undefined) {
    context = `${formatSubagentTokenCount(used)} tokens`
  } else if (size !== undefined) {
    context = `unknown / ${formatSubagentTokenCount(size)} tokens`
  } else {
    context = 'unknown'
  }
  const level = thinkingLevel(state.thinking)
  const suffix = level ? ` · Thinking: ${level}` : ''
  return { model: `Model: ${model ?? 'unknown'}${suffix}`, context: `Context: ${context}` }
}

// Zed displays read-only config options in reverse order.
export function subagentFooterConfigOptions(
  state: SubagentMetadataState,
  agent?: string
): SessionConfigOption[] | null {
  const options: SessionConfigOption[] = []
  const values = footerValues(state)
  if (values) {
    options.push(
      {
        type: 'select',
        id: SUBAGENT_FOOTER_CONTEXT_CONFIG_ID,
        name: 'Context',
        currentValue: SUBAGENT_FOOTER_CONTEXT_VALUE_ID,
        options: [{ value: SUBAGENT_FOOTER_CONTEXT_VALUE_ID, name: values.context }]
      },
      {
        type: 'select',
        id: SUBAGENT_FOOTER_MODEL_CONFIG_ID,
        name: 'Model',
        currentValue: SUBAGENT_FOOTER_MODEL_VALUE_ID,
        options: [{ value: SUBAGENT_FOOTER_MODEL_VALUE_ID, name: values.model }]
      }
    )
  }
  const type = safeSingleLineLabel(agent)
  if (type && type !== 'subagent' && type !== 'unknown') {
    options.push({
      type: 'select',
      id: 'subagent_type',
      name: 'Agent',
      currentValue: 'agent',
      options: [{ value: 'agent', name: `Agent: ${type}` }]
    })
  }
  return options.length ? options : null
}

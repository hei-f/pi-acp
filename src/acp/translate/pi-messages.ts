export function normalizePiMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((c: any) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('')
}

export type PiUserReplayBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

/**
 * User message content blocks in their original order for session replay.
 * Keeps text and image blocks; unlike normalizePiMessageText it does not drop images.
 */
export function piUserReplayBlocks(content: unknown): PiUserReplayBlock[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  if (!Array.isArray(content)) return []
  const blocks: PiUserReplayBlock[] = []
  for (const raw of content as unknown[]) {
    if (!raw || typeof raw !== 'object') continue
    const block = raw as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown }
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      blocks.push({ type: 'text', text: block.text })
    } else if (
      block.type === 'image' &&
      typeof block.data === 'string' &&
      block.data.trim() &&
      typeof block.mimeType === 'string' &&
      block.mimeType.trim()
    ) {
      blocks.push({ type: 'image', data: block.data, mimeType: block.mimeType })
    }
  }
  return blocks
}

export type AssistantReplayChunk = { sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk'; text: string }

/**
 * Text and thinking blocks of a saved assistant message, in order, as the chunks streaming sent.
 * Thinking matters most for aborted messages, which often hold nothing else.
 */
export function piAssistantReplayChunks(content: unknown): AssistantReplayChunk[] {
  if (!Array.isArray(content)) return []
  const chunks: AssistantReplayChunk[] = []
  for (const c of content as unknown[]) {
    if (!c || typeof c !== 'object') continue
    const block = c as { type?: unknown; text?: unknown; thinking?: unknown; redacted?: unknown }
    let chunk: AssistantReplayChunk | undefined
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      chunk = { sessionUpdate: 'agent_message_chunk', text: block.text }
    } else if (
      block.type === 'thinking' &&
      block.redacted !== true &&
      typeof block.thinking === 'string' &&
      block.thinking
    ) {
      chunk = { sessionUpdate: 'agent_thought_chunk', text: block.thinking }
    }
    if (!chunk) continue
    const last = chunks.at(-1)
    if (last?.sessionUpdate === chunk.sessionUpdate) last.text += chunk.text
    else chunks.push(chunk)
  }
  return chunks
}

const HIDDEN_CUSTOM_MESSAGE_TYPES = new Set(['pi-rules-injection', 'pi-rules-nudge'])

/**
 * Text of a custom message an extension asked pi to display (`display: true`), or '' otherwise.
 * Clients join adjacent agent chunks, so it is set off as its own paragraph.
 * Automatic rule injections are hidden by their custom type.
 */
export function isDisplayedCustomMessage(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  const m = message as { role?: unknown; display?: unknown; customType?: unknown }
  if (m.role !== 'custom' || m.display !== true) return false
  return !(typeof m.customType === 'string' && HIDDEN_CUSTOM_MESSAGE_TYPES.has(m.customType))
}

export function displayedCustomMessageText(message: unknown): string {
  if (!isDisplayedCustomMessage(message)) return ''
  const text = normalizePiMessageText((message as { content?: unknown }).content).trim()
  return text ? `\n\n${text}\n\n` : ''
}

type CustomMessageFields = { role?: unknown; customType?: unknown; content?: unknown; timestamp?: unknown }

/**
 * Whether `saved`, from the session history, is the stored copy of the live custom message `live`.
 * pi timestamps the stored entry separately, a little after the live message, so the timestamps
 * only bound the match: an identical message saved earlier (e.g. a previous welcome) is not it.
 */
export function isSavedCustomMessage(saved: unknown, live: unknown): boolean {
  if (!saved || typeof saved !== 'object' || !live || typeof live !== 'object') return false
  const s = saved as CustomMessageFields
  const l = live as CustomMessageFields
  return (
    s.role === 'custom' &&
    l.role === 'custom' &&
    s.customType === l.customType &&
    typeof s.timestamp === 'number' &&
    typeof l.timestamp === 'number' &&
    s.timestamp >= l.timestamp &&
    normalizePiMessageText(s.content) === normalizePiMessageText(l.content)
  )
}

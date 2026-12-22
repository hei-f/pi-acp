export const NEUTRAL_DELEGATION_TEXT = 'Delegated task'
export const RESERVED_DELEGATION_ID_PREFIX = 'subagent-delegation:'

export type FinalDelegationMessage = {
  messageId: string
  senderSessionId: string
  recipientSessionId: string
  senderMessageId?: string
  recipientMessageId?: string
  text: string
}

type SessionUpdateEntry = [string, unknown] | { sessionId: string; update: unknown }

export function finalSessionMessages(
  entries: Iterable<SessionUpdateEntry>,
  sessionId: string
): FinalDelegationMessage[] {
  const messages = new Map<string, FinalDelegationMessage>()
  for (const entry of entries) {
    const [outerSessionId, update] = 'sessionId' in entry ? [entry.sessionId, entry.update] : entry
    const record = update as any
    if (outerSessionId !== sessionId || record.sessionUpdate !== 'session_message') continue
    const text = Array.isArray(record.content)
      ? record.content
          .map((block: any) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
          .join('')
      : ''
    messages.set(record.messageId, {
      messageId: record.messageId,
      senderSessionId: record.senderSessionId,
      recipientSessionId: record.recipientSessionId,
      senderMessageId: record.senderMessageId,
      recipientMessageId: record.recipientMessageId,
      text
    })
  }
  return [...messages.values()]
}

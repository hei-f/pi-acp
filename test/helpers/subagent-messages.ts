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

export type RevivalPromptOptions = {
  runId: string
  sessionFile: string
  message: string
  agent?: string
  taskPrefix?: boolean
  readFrom?: string
  outputPath?: string
}

/** Builds the real Pi 0.91.0 revival wrapper with optional async-runner outer wrappers. */
export function buildRevivalPrompt(opts: RevivalPromptOptions): string {
  const base = [
    'You are reviving a previous subagent conversation.',
    '',
    `Original run: ${opts.runId}`,
    `Original agent: ${opts.agent ?? 'worker'}`,
    `Original session file: ${opts.sessionFile}`,
    '',
    "Use the stored session context as background. Answer the orchestrator's follow-up below. Do not assume the original child session is still running.",
    '',
    'Follow-up:',
    opts.message
  ].join('\n')
  const withReads = opts.readFrom ? `[Read from: ${opts.readFrom}]\n\n${base}` : base
  const withOutput = opts.outputPath
    ? `${withReads}\n\n---\n**Output:**\nWrite your findings to exactly this path: ${opts.outputPath}\nThis path is authoritative for this run.\nIgnore any other output filename or output path mentioned elsewhere, including output destinations in the system prompt or the task instructions.`
    : withReads
  return opts.taskPrefix === false ? withOutput : `Task: ${withOutput}`
}

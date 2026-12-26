import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'

export type ToolCallUpdate = Extract<SessionUpdate, { sessionUpdate: 'tool_call_update' }>

export type NotificationRouting = {
  updates: ToolCallUpdate[]
  /** Display-ready paragraph text for each routed chat message. */
  texts: string[]
  /** Source custom message for each text at the same index, used for load-time dedupe. */
  textMessages?: unknown[]
}

export function notificationParagraph(text: string): string {
  return `\n\n${text}\n\n`
}

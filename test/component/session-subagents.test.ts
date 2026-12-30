import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { client as createClientApp, methods, ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { connectPiAcpAgent } from '../../src/acp/connection.js'
import { PiAcpSession, SessionManager } from '../../src/acp/session.js'
import { SUBAGENT_FOOTER_CONTEXT_CONFIG_ID, SUBAGENT_FOOTER_MODEL_CONFIG_ID } from '../../src/acp/subagent-metadata.js'
import { SessionStore } from '../../src/acp/session-store.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'
import {
  NEUTRAL_DELEGATION_TEXT,
  RESERVED_DELEGATION_ID_PREFIX,
  buildRevivalPrompt,
  finalSessionMessages
} from '../helpers/subagent-messages.js'

const jsonl = (...entries: unknown[]) => entries.map(entry => JSON.stringify(entry) + '\n').join('')

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise<void>(resolve => setImmediate(resolve))
}

type Fixture = { root: string; parentSessionFile: string; sessionRoot: string; workCwd: string }

function makeFixture(t: TestContext, id = 'parent-1'): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-session-subagents-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sessions = join(root, 'sessions')
  mkdirSync(sessions, { recursive: true })
  const parentSessionFile = join(sessions, `2026_${id}.jsonl`)
  writeFileSync(
    parentSessionFile,
    jsonl({ type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: root })
  )
  const sessionRoot = join(sessions, `2026_${id}`)
  mkdirSync(sessionRoot, { recursive: true })
  const workCwd = join(root, 'work')
  mkdirSync(workCwd)
  // 静默启动避免测试触发真实 pi 版本探测。
  mkdirSync(join(root, '.pi'), { recursive: true })
  writeFileSync(join(root, '.pi', 'settings.json'), JSON.stringify({ quietStartup: true }))
  return { root, parentSessionFile, sessionRoot, workCwd }
}

function writeChildFile(
  fixture: Fixture,
  name: string,
  entries: unknown[] = [],
  header: Record<string, unknown> = {}
): string {
  const dir = join(fixture.sessionRoot, 'run-0')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(
    file,
    jsonl(
      {
        type: 'session',
        version: 3,
        id: `child-${name}`,
        timestamp: '2026-01-01T00:00:10.000Z',
        cwd: fixture.workCwd,
        parentSession: fixture.parentSessionFile,
        ...header
      },
      ...entries
    )
  )
  return file
}

function withEnv(t: TestContext, values: Record<string, string | undefined>): void {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

function subagentUpdates(conn: FakeAgentSideConnection): any[] {
  return conn.updates.filter(({ update }) => update.sessionUpdate === 'subagent_update').map(({ update }) => update)
}

function childUpdates(conn: FakeAgentSideConnection, childId: string): any[] {
  return conn.updates.filter(({ sessionId }) => sessionId === childId).map(({ update }) => update)
}

function summaryUpdates(conn: FakeAgentSideConnection): any[] {
  return conn.updates
    .map(({ update }) => update as any)
    .filter(
      update =>
        (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
        String(update.toolCallId ?? '').startsWith('subagent-summary:')
    )
}

function countParentWindowEntries(
  conn: FakeAgentSideConnection,
  parentId: string,
  childIds: readonly string[]
): { linked: number; refs: number; total: number } {
  const ids = new Set(childIds)
  const linked = new Set<string>()
  for (const { sessionId, update } of conn.updates) {
    if (sessionId !== parentId) continue
    const record = update as any
    if (
      record.sessionUpdate === 'session_message' &&
      ids.has(record.recipientSessionId) &&
      record.senderSessionId === parentId
    ) {
      linked.add(record.messageId)
    }
  }
  const refs = new Set<string>()
  const walk = (value: unknown, path: string): void => {
    if (typeof value === 'string') {
      for (const id of ids) if (value.includes(id)) refs.add(`${path}:${id}`)
      return
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}.${index}`))
      return
    }
    if (!value || typeof value !== 'object') return
    const record = value as Record<string, unknown>
    if (record.type === 'session' && typeof record.sessionId === 'string' && ids.has(record.sessionId)) {
      refs.add(`${path}.session:${record.sessionId}`)
    }
    for (const [key, item] of Object.entries(record)) walk(item, `${path}.${key}`)
  }
  for (const { sessionId, update } of conn.updates) {
    if (sessionId !== parentId) continue
    const record = update as any
    if (record.sessionUpdate !== 'tool_call' && record.sessionUpdate !== 'tool_call_update') continue
    walk(
      {
        toolCallId: record.toolCallId,
        title: record.title,
        content: record.content,
        rawInput: record.rawInput,
        rawOutput: record.rawOutput,
        _meta: record._meta
      },
      `card:${record.toolCallId}`
    )
  }
  return { linked: linked.size, refs: refs.size, total: linked.size + refs.size }
}

function makeAsyncFixture(t: TestContext, runId: string, status: Record<string, unknown>): string {
  const base = mkdtempSync(join(tmpdir(), 'pi-acp-session-async-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dir = join(base, runId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'status.json'), JSON.stringify({ runId, ...status }))
  return dir
}

class ScriptedProc extends FakePiRpcProcess {
  state: Record<string, unknown> = {}
  messages: unknown[] = []
  promptScript: (() => void) | null = null

  override async getState(): Promise<any> {
    return this.state
  }

  override async getMessages(): Promise<any> {
    return { messages: this.messages }
  }

  override async prompt(message: string, attachments: unknown[] = []): Promise<void> {
    await super.prompt(message, attachments)
    this.promptScript?.()
  }
}

class ExitProc extends FakePiRpcProcess {
  exitHandler: ((error: Error) => void) | undefined
  unsubscribed = false

  onExit(handler: (error: Error) => void): () => void {
    this.exitHandler = handler
    return () => {
      this.unsubscribed = true
    }
  }
}

test('component: PiAcpSession streams parallel subagents with distinct IDs and no raw output leak', async t => {
  const fixture = makeFixture(t, 'parent-1')
  const childFile = writeChildFile(fixture, 'parallel.jsonl', [
    { type: 'session_info', id: 'si', timestamp: '2026-01-01T00:00:11.000Z', name: 'Parallel child' },
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Delegated [redacted] task' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'SECRET_THINKING' },
          { type: 'text', text: 'Working' },
          { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'src/a.ts' } }
        ]
      }
    },
    {
      type: 'message',
      id: 'tr1',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'read-1',
        toolName: 'read',
        content: [{ type: 'text', text: 'file contents' }]
      }
    }
  ])
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentNow: () => 1_000,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())

  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-par',
    toolName: 'subagent',
    args: {
      tasks: [
        { agent: 'worker', task: 'same' },
        { agent: 'worker', task: 'same' }
      ]
    }
  })
  const partial = {
    content: [{ type: 'text', text: 'partial text' }],
    details: {
      mode: 'parallel',
      progress: [
        {
          index: 0,
          agent: 'worker',
          sessionFile: childFile,
          status: 'running',
          currentTool: 'read',
          currentPath: 'src/a.ts'
        },
        { index: 1, agent: 'worker', status: 'running' }
      ]
    }
  }
  proc.emit({ type: 'tool_execution_update', toolCallId: 'tc-par', partialResult: partial })
  const endResult = {
    content: [{ type: 'text', text: 'done text' }],
    details: {
      mode: 'parallel',
      results: [
        { index: 0, agent: 'worker', sessionFile: childFile, status: 'complete', finalOutput: 'Result A', exitCode: 0 },
        { index: 1, agent: 'worker', status: 'complete', finalOutput: 'Result B', exitCode: 0 }
      ]
    }
  }
  proc.emit({ type: 'tool_execution_end', toolCallId: 'tc-par', toolName: 'subagent', result: endResult })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()

  const parentUpdates = conn.updates
    .filter(({ sessionId }) => sessionId === 'parent-1')
    .map(({ update }) => update as any)
  const parentToolCall = parentUpdates.find(
    update => update.sessionUpdate === 'tool_call' && update.toolCallId === 'tc-par'
  )
  assert.ok(parentToolCall)
  assert.equal(parentToolCall.status, 'in_progress')
  assert.equal(parentToolCall.rawInput.tasks.length, 2)
  const partialUpdate = parentUpdates.find(
    update =>
      update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'tc-par' && update.status === 'in_progress'
  )
  assert.equal(partialUpdate.rawOutput, undefined)
  assert.equal(partialUpdate.content[0].content.text, 'partial text')
  const finalUpdate = parentUpdates.find(
    update =>
      update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'tc-par' && update.status === 'completed'
  )
  assert.equal(finalUpdate.rawOutput, undefined)
  assert.equal(finalUpdate.content[0].content.text, 'done text')
  assert.equal(
    parentUpdates.some(
      update => update.sessionUpdate === 'agent_message_chunk' && String(update.content?.text).includes('Subagents')
    ),
    false
  )

  const childIds = [...new Set(subagentUpdates(conn).map(update => update.sessionId))]
  assert.deepEqual(childIds, ['subagent:parent-1:tc-par:0', 'subagent:parent-1:tc-par:1'])
  assert.equal(new Set(childIds).size, 2)
  for (const childId of childIds) {
    const announceAt = conn.updates.findIndex(
      ({ sessionId, update }) =>
        sessionId === 'parent-1' && update.sessionUpdate === 'subagent_update' && (update as any).sessionId === childId
    )
    const childEntryAt = conn.updates.findIndex(
      ({ sessionId, update }) => sessionId === childId && update.sessionUpdate === 'session_message'
    )
    const parentEntryAt = conn.updates.findIndex(
      ({ sessionId, update }) =>
        sessionId === 'parent-1' &&
        update.sessionUpdate === 'session_message' &&
        (update as any).recipientSessionId === childId
    )
    assert.ok(announceAt >= 0 && childEntryAt > announceAt && parentEntryAt > childEntryAt)
  }
  const parallelChildMessages = childIds.map(childId => finalSessionMessages(conn.updates, childId))
  const parallelParentMessages = finalSessionMessages(conn.updates, 'parent-1')
  for (const [index, childId] of childIds.entries()) {
    const childMessages = parallelChildMessages[index]!
    const parentMessagesForChild = parallelParentMessages.filter(message => message.recipientSessionId === childId)
    assert.equal(childMessages.length, 1)
    assert.equal(parentMessagesForChild.length, 1)
    assert.equal(parentMessagesForChild[0]!.text, NEUTRAL_DELEGATION_TEXT)
    assert.equal(childMessages[0]!.senderSessionId, 'parent-1')
    assert.equal(childMessages[0]!.recipientSessionId, childId)
    assert.equal(parentMessagesForChild[0]!.senderSessionId, 'parent-1')
    assert.equal(parentMessagesForChild[0]!.recipientSessionId, childId)
    assert.equal(childMessages[0]!.senderMessageId, parentMessagesForChild[0]!.messageId)
    assert.equal(parentMessagesForChild[0]!.recipientMessageId, childMessages[0]!.messageId)
    assert.equal(childMessages[0]!.messageId.startsWith(`${RESERVED_DELEGATION_ID_PREFIX}${childId}:child:0`), true)
    assert.equal(
      parentMessagesForChild[0]!.messageId.startsWith(`${RESERVED_DELEGATION_ID_PREFIX}${childId}:parent:0`),
      true
    )
  }
  assert.equal(parallelChildMessages[0]![0]!.text, 'same')
  assert.equal(parallelChildMessages[1]![0]!.text, 'same')
  assert.notEqual(parallelParentMessages[0]!.messageId, parallelParentMessages[1]!.messageId)
  assert.equal(JSON.stringify(parallelParentMessages).includes('same'), false)
  const firstChildUpdates = childUpdates(conn, childIds[0]!)
  assert.deepEqual(
    firstChildUpdates.map(update => update.sessionUpdate),
    ['tool_call', 'session_message', 'agent_message_chunk', 'tool_call', 'tool_call_update']
  )
  assert.equal(firstChildUpdates[0].toolCallId, `subagent-metadata:${childIds[0]}`)
  assert.equal(firstChildUpdates[0].content[0].content.text, 'Model: unknown\nContext: unknown')
  assert.equal(firstChildUpdates[1].senderSessionId, 'parent-1')
  assert.equal(firstChildUpdates[1].recipientSessionId, childIds[0])
  assert.equal(firstChildUpdates[1].content[0].text, 'same')
  assert.deepEqual(firstChildUpdates[3].locations, [{ path: join(fixture.workCwd, 'src/a.ts') }])
  assert.equal(firstChildUpdates[4].content[0].content.text, '```typescript\nfile contents\n```')
  assert.equal(firstChildUpdates[4].rawOutput, undefined)

  const textsByChild = new Map(
    childIds.map(id => [
      id,
      childUpdates(conn, id)
        .filter(u => u.sessionUpdate === 'agent_message_chunk')
        .map(u => u.content.text)
    ])
  )
  assert.equal(textsByChild.get(childIds[0]!)?.includes('Result A'), false)
  assert.equal(textsByChild.get(childIds[0]!)?.includes('Working'), true)
  assert.equal(JSON.stringify(conn.updates).includes('SECRET_THINKING'), false)
  assert.equal(JSON.stringify(conn.updates).includes('prompt redacted'), false)
  assert.equal(JSON.stringify(conn.updates).includes('Result B'), true)
  assert.equal(JSON.stringify(subagentUpdates(conn)).includes('SECRET'), false)

  const summaries = summaryUpdates(conn)
  assert.equal(summaries[0].sessionUpdate, 'tool_call')
  assert.equal(
    summaries.every(update => update.toolCallId === 'subagent-summary:parent-1:tc-par'),
    true
  )
  assert.match(summaries.at(-1).title, /2 completed/)
  assert.equal(summaries.at(-1).status, 'completed')
  // 派发调用本身保持真实完成状态，不被摘要卡片覆盖。
  assert.equal(finalUpdate.status, 'completed')
  assert.notEqual(finalUpdate.toolCallId, summaries.at(-1).toolCallId)
})

test('component: running delegation links parent and child before terminal and updates late task by ID', async t => {
  const fixture = makeFixture(t, 'parent-late')
  const childFile = join(fixture.sessionRoot, 'run-0', 'late.jsonl')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-late',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())
  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-late',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Late visible task', label: 'Late' }
  })
  const progress = {
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'worker', status: 'running', sessionFile: childFile, currentTool: 'read' }]
    }
  }
  proc.emit({ type: 'tool_execution_update', toolCallId: 'tc-late', partialResult: progress })
  await flush()

  const childId = 'subagent:parent-late:tc-late:0'
  assert.deepEqual(
    subagentUpdates(conn)
      .filter(update => update.sessionId === childId)
      .at(-1)?.state,
    { state: 'running' }
  )
  const initialChildMessages = finalSessionMessages(conn.updates, childId)
  const initialParentMessages = finalSessionMessages(conn.updates, 'parent-late').filter(
    message => message.recipientSessionId === childId
  )
  assert.deepEqual(
    initialChildMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.deepEqual(
    initialParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(
    initialChildMessages[0]!.messageId.startsWith(`${RESERVED_DELEGATION_ID_PREFIX}${childId}:child:0`),
    true
  )
  assert.equal(
    initialParentMessages[0]!.messageId.startsWith(`${RESERVED_DELEGATION_ID_PREFIX}${childId}:parent:0`),
    true
  )
  assert.equal(initialChildMessages[0]!.senderMessageId, initialParentMessages[0]!.messageId)
  assert.equal(initialParentMessages[0]!.recipientMessageId, initialChildMessages[0]!.messageId)
  const announceAt = conn.updates.findIndex(
    ({ sessionId, update }) =>
      sessionId === 'parent-late' && update.sessionUpdate === 'subagent_update' && (update as any).sessionId === childId
  )
  const childEntryAt = conn.updates.findIndex(
    ({ sessionId, update }) => sessionId === childId && update.sessionUpdate === 'session_message'
  )
  const parentEntryAt = conn.updates.findIndex(
    ({ sessionId, update }) =>
      sessionId === 'parent-late' &&
      update.sessionUpdate === 'session_message' &&
      (update as any).recipientSessionId === childId
  )
  assert.ok(announceAt >= 0 && childEntryAt > announceAt && parentEntryAt > childEntryAt)

  writeChildFile(fixture, 'late.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Late visible task' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Working' },
          { type: 'toolCall', id: 'local-read', name: 'read', arguments: { path: 'src/late.ts' } }
        ]
      }
    },
    {
      type: 'message',
      id: 'tr1',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'local-read',
        toolName: 'read',
        content: [{ type: 'text', text: 'late contents' }]
      }
    }
  ])
  proc.emit({ type: 'tool_execution_update', toolCallId: 'tc-late', partialResult: progress })
  await flush()
  const rawChildMessages = childUpdates(conn, childId).filter(update => update.sessionUpdate === 'session_message')
  assert.equal(rawChildMessages.length, 2)
  assert.equal((rawChildMessages[0] as any).messageId, initialChildMessages[0]!.messageId)
  assert.equal((rawChildMessages[1] as any).messageId, initialChildMessages[0]!.messageId)
  const updatedChildMessages = finalSessionMessages(conn.updates, childId)
  const updatedParentMessages = finalSessionMessages(conn.updates, 'parent-late').filter(
    message => message.recipientSessionId === childId
  )
  assert.deepEqual(
    updatedChildMessages.map(message => message.text),
    ['Late visible task']
  )
  assert.equal(updatedChildMessages[0]!.messageId, initialChildMessages[0]!.messageId)
  assert.equal(updatedChildMessages[0]!.senderMessageId, initialParentMessages[0]!.messageId)
  assert.deepEqual(
    updatedParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(updatedParentMessages[0]!.messageId, initialParentMessages[0]!.messageId)
  assert.equal(updatedParentMessages[0]!.recipientMessageId, updatedChildMessages[0]!.messageId)
  assert.equal(
    childUpdates(conn, childId).some(
      update => update.sessionUpdate === 'tool_call' && (update as any).toolCallId === 'local-read'
    ),
    true
  )
  assert.equal(
    childUpdates(conn, childId).some(
      update =>
        update.sessionUpdate === 'tool_call_update' &&
        (update as any).toolCallId === 'local-read' &&
        (update as any).content?.[0]?.content?.text === '```typescript\nlate contents\n```'
    ),
    true
  )
  assert.equal(
    conn.updates
      .filter(({ sessionId }) => sessionId === 'parent-late')
      .some(({ update }) => (update as any).toolCallId === 'local-read'),
    false
  )

  appendFileSync(
    childFile,
    jsonl(
      {
        type: 'message',
        id: 'u2',
        timestamp: '2026-01-01T00:00:15.000Z',
        message: { role: 'user', content: 'Second visible task' }
      },
      {
        type: 'message',
        id: 'a2',
        timestamp: '2026-01-01T00:00:16.000Z',
        message: { role: 'assistant', content: 'Second reply' }
      }
    )
  )
  proc.emit({ type: 'tool_execution_update', toolCallId: 'tc-late', partialResult: progress })
  await flush()
  const finalChildMessages = finalSessionMessages(conn.updates, childId)
  const finalParentMessages = finalSessionMessages(conn.updates, 'parent-late').filter(
    message => message.recipientSessionId === childId
  )
  assert.deepEqual(
    finalChildMessages.map(message => message.text),
    ['Late visible task', 'Second visible task']
  )
  assert.deepEqual(
    finalParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(finalParentMessages[0]!.messageId, initialParentMessages[0]!.messageId)
  assert.equal(finalParentMessages[0]!.recipientMessageId, finalChildMessages[0]!.messageId)
  assert.equal(finalChildMessages[0]!.messageId, initialChildMessages[0]!.messageId)
  assert.notEqual(finalChildMessages[1]!.messageId, finalChildMessages[0]!.messageId)
  assert.equal(finalChildMessages[1]!.messageId.startsWith(RESERVED_DELEGATION_ID_PREFIX), false)
  assert.equal(finalChildMessages[1]!.senderMessageId, undefined)
  assert.equal(
    childUpdates(conn, childId).some(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'Second reply'
    ),
    true
  )

  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-late',
    toolName: 'subagent',
    result: {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', sessionFile: childFile, finalOutput: 'unused' }]
      }
    }
  })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()
  assert.equal(finalSessionMessages(conn.updates, childId).length, 2)
  const completedParentMessages = finalSessionMessages(conn.updates, 'parent-late').filter(
    message => message.recipientSessionId === childId
  )
  assert.equal(completedParentMessages.length, 1)
  assert.equal(
    completedParentMessages.every(message => message.text === NEUTRAL_DELEGATION_TEXT),
    true
  )
  const parentDelegationWire = JSON.stringify(
    finalSessionMessages(conn.updates, 'parent-late').map(message => message.text)
  )
  assert.equal(parentDelegationWire.includes('Late visible task'), false)
  assert.equal(parentDelegationWire.includes('Second visible task'), false)
  assert.equal(parentDelegationWire.includes('late contents'), false)
})

test('component: explicit late hiding retracts shown child delegation by ID and keeps later public delegation', async t => {
  const fixture = makeFixture(t, 'parent-hide')
  const childFile = join(fixture.sessionRoot, 'run-0', 'hide-shown.jsonl')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-hide',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())
  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-hide',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'VISIBLE_TASK', label: 'Hide' }
  })
  const progress = {
    content: [{ type: 'text', text: 'running' }],
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'worker', status: 'running', sessionFile: childFile }]
    }
  }
  proc.emit({ type: 'tool_execution_update', toolCallId: 'tc-hide', partialResult: progress })
  await flush()
  const childId = 'subagent:parent-hide:tc-hide:0'
  const initialChildMessages = finalSessionMessages(conn.updates, childId)
  const initialParentMessages = finalSessionMessages(conn.updates, 'parent-hide').filter(
    message => message.recipientSessionId === childId
  )
  assert.deepEqual(
    initialChildMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(initialParentMessages.length, 1)
  const reservedChildMessageId = initialChildMessages[0]!.messageId

  writeChildFile(fixture, 'hide-shown.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: {
        role: 'user',
        content: 'Task: [Read from: /tmp/hide]\n\nVISIBLE_TASK\n\n---\n**Output:**\nHIDE_WRAPPED_SECRET'
      }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Shown reply' },
          { type: 'toolCall', id: 'local-read', name: 'read', arguments: { path: 'src/hide.ts' } }
        ]
      }
    },
    {
      type: 'message',
      id: 'tr1',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'local-read',
        toolName: 'read',
        content: [{ type: 'text', text: 'Shown tool result' }]
      }
    }
  ])
  proc.emit({ type: 'tool_execution_update', toolCallId: 'tc-hide', partialResult: progress })
  await flush()
  const shownChildMessages = finalSessionMessages(conn.updates, childId)
  assert.deepEqual(
    shownChildMessages.map(message => message.text),
    ['VISIBLE_TASK']
  )
  const wireBeforeHide = JSON.stringify(conn.updates)
  for (const marker of ['HIDE_WRAPPED_SECRET', '[Read from:', '**Output:**', '[prompt redacted]']) {
    assert.equal(wireBeforeHide.includes(marker), false, marker)
  }
  assert.equal(shownChildMessages[0]!.messageId, reservedChildMessageId)

  const hideProgress = {
    content: [{ type: 'text', text: 'running' }],
    details: {
      mode: 'single',
      progress: [
        {
          index: 0,
          agent: 'worker',
          status: 'running',
          task: '[prompt redacted]',
          hidden: true,
          sessionFile: childFile
        }
      ]
    }
  }
  const messagesBeforeHide = childUpdates(conn, childId).filter(
    update => update.sessionUpdate === 'session_message'
  ).length
  proc.emit({ type: 'tool_execution_update', toolCallId: 'tc-hide', partialResult: hideProgress })
  await flush()
  const hiddenChildMessages = finalSessionMessages(conn.updates, childId)
  assert.deepEqual(
    hiddenChildMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(hiddenChildMessages[0]!.messageId, reservedChildMessageId)
  const rawMessagesAfterHide = childUpdates(conn, childId).filter(update => update.sessionUpdate === 'session_message')
  assert.equal(rawMessagesAfterHide.length, messagesBeforeHide + 1)
  assert.equal(rawMessagesAfterHide.at(-1)!.messageId, reservedChildMessageId)
  assert.equal(
    childUpdates(conn, childId).some(
      update =>
        update.sessionUpdate === 'tool_call_update' &&
        update.content?.[0]?.content?.text === '```typescript\nShown tool result\n```'
    ),
    true
  )
  const parentAfterHide = finalSessionMessages(conn.updates, 'parent-hide').filter(
    message => message.recipientSessionId === childId
  )
  assert.equal(parentAfterHide.length, 1)
  assert.equal(JSON.stringify(parentAfterHide).includes('VISIBLE_TASK'), false)
  assert.equal(JSON.stringify(parentAfterHide).includes('HIDE_WRAPPED_SECRET'), false)
  const wireAfterHide = JSON.stringify(conn.updates)
  for (const marker of ['HIDE_WRAPPED_SECRET', '[Read from:', '**Output:**', '[prompt redacted]']) {
    assert.equal(wireAfterHide.includes(marker), false, marker)
  }

  appendFileSync(
    childFile,
    jsonl(
      {
        type: 'message',
        id: 'u2',
        timestamp: '2026-01-01T00:00:15.000Z',
        message: { role: 'user', content: 'SECOND_PUBLIC_TASK' }
      },
      {
        type: 'message',
        id: 'a2',
        timestamp: '2026-01-01T00:00:16.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Second reply' }] }
      }
    )
  )
  proc.emit({ type: 'tool_execution_update', toolCallId: 'tc-hide', partialResult: hideProgress })
  await flush()
  const finalChildMessages = finalSessionMessages(conn.updates, childId)
  const finalParentMessages = finalSessionMessages(conn.updates, 'parent-hide').filter(
    message => message.recipientSessionId === childId
  )
  assert.deepEqual(
    finalChildMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT, 'SECOND_PUBLIC_TASK']
  )
  assert.equal(finalChildMessages[0]!.messageId, reservedChildMessageId)
  assert.notEqual(finalChildMessages[1]!.messageId, reservedChildMessageId)
  assert.equal(finalChildMessages[1]!.senderMessageId, undefined)
  assert.deepEqual(
    finalParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(
    childUpdates(conn, childId).some(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'Second reply'
    ),
    true
  )

  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-hide',
    toolName: 'subagent',
    result: {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', redacted: true, sessionFile: childFile }]
      }
    }
  })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()
  assert.deepEqual(
    finalSessionMessages(conn.updates, childId).map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT, 'SECOND_PUBLIC_TASK']
  )
})

test('component: hidden late child task is not backfilled and later public delegation stays linked', async t => {
  const fixture = makeFixture(t, 'parent-hidden-late')
  const childFile = join(fixture.sessionRoot, 'run-0', 'hidden-late.jsonl')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-hidden-late',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())
  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-hidden-late',
    toolName: 'subagent',
    args: { agent: 'worker', task: '[redacted]' }
  })
  const progress = {
    content: [{ type: 'text', text: 'running' }],
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'worker', status: 'running', task: '[redacted]', sessionFile: childFile }]
    }
  }
  proc.emit({ type: 'tool_execution_update', toolCallId: 'tc-hidden-late', partialResult: progress })
  await flush()
  const childId = 'subagent:parent-hidden-late:tc-hidden-late:0'
  assert.deepEqual(
    finalSessionMessages(conn.updates, childId).map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )

  writeChildFile(fixture, 'hidden-late.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'HIDDEN_LATE_TASK' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Public output' }] }
    },
    {
      type: 'message',
      id: 'u2',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: { role: 'user', content: 'FOLLOWUP_PUBLIC_TASK' }
    }
  ])
  proc.emit({ type: 'tool_execution_update', toolCallId: 'tc-hidden-late', partialResult: progress })
  await flush()
  const childWire = JSON.stringify(childUpdates(conn, childId))
  assert.equal(childWire.includes('HIDDEN_LATE_TASK'), false)
  assert.equal(childWire.includes('redacted'), false)
  assert.equal(childWire.includes('Public output'), true)
  const childMessages = finalSessionMessages(conn.updates, childId)
  const parentMessages = finalSessionMessages(conn.updates, 'parent-hidden-late').filter(
    message => message.recipientSessionId === childId
  )
  assert.deepEqual(
    childMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT, 'FOLLOWUP_PUBLIC_TASK']
  )
  assert.deepEqual(
    parentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(childMessages[1]!.senderMessageId, undefined)

  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-hidden-late',
    toolName: 'subagent',
    result: {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', sessionFile: childFile }]
      }
    }
  })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()
  assert.deepEqual(
    finalSessionMessages(conn.updates, childId).map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT, 'FOLLOWUP_PUBLIC_TASK']
  )
})

test('component: routine snapshot redaction links public task and replay keeps it without wrapped prompt', async t => {
  const fixture = makeFixture(t, 'parent-routine')
  const publicTask = 'COMPONENT_PUBLIC_TASK'
  const wrappedPrompt = `Task: [Read from: /tmp/source]\n\nTask:\n${publicTask}\n\n---\n**Output:**\nINTERNAL_COMPONENT_OUTPUT`
  const childFile = writeChildFile(fixture, 'routine.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: wrappedPrompt }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Routine reply' }] }
    }
  ])
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-routine',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())
  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-routine',
    toolName: 'subagent',
    args: { agent: 'worker', task: publicTask }
  })
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 'tc-routine',
    partialResult: {
      details: {
        mode: 'single',
        progress: [
          {
            index: 0,
            agent: 'worker',
            status: 'running',
            task: '[prompt redacted]',
            description: '[prompt redacted]',
            sessionFile: childFile
          }
        ]
      }
    }
  })
  await flush()
  const childId = 'subagent:parent-routine:tc-routine:0'
  const childMessages = finalSessionMessages(conn.updates, childId)
  const parentMessages = finalSessionMessages(conn.updates, 'parent-routine').filter(
    message => message.recipientSessionId === childId
  )
  assert.deepEqual(
    childMessages.map(message => message.text),
    [publicTask]
  )
  assert.deepEqual(
    parentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(childMessages[0]!.messageId.startsWith(`${RESERVED_DELEGATION_ID_PREFIX}${childId}:child:0`), true)
  assert.equal(childMessages[0]!.senderMessageId, parentMessages[0]!.messageId)
  assert.equal(parentMessages[0]!.recipientMessageId, childMessages[0]!.messageId)
  const nativeChild = childUpdates(conn, childId)
  assert.equal(
    nativeChild.some(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'Routine reply'
    ),
    true
  )
  const liveWire = JSON.stringify(nativeChild)
  for (const marker of ['[Read from:', '**Output:**', 'INTERNAL_COMPONENT_OUTPUT', '[prompt redacted]']) {
    assert.equal(liveWire.includes(marker), false, marker)
  }
  assert.equal(JSON.stringify(parentMessages).includes(publicTask), false)

  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()

  await session.replaySubagentCall(
    'tc-routine-replay',
    Object.freeze({ agent: 'worker', task: publicTask }),
    Object.freeze({
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            agent: 'worker',
            status: 'complete',
            task: '[prompt redacted]',
            description: '[prompt redacted]',
            sessionFile: childFile
          }
        ]
      }
    })
  )
  session.resumeSubagents()
  await flush()
  const replayChildId = 'subagent:parent-routine:tc-routine-replay:0'
  const replayChildMessages = finalSessionMessages(conn.updates, replayChildId)
  const replayParentMessages = finalSessionMessages(conn.updates, 'parent-routine').filter(
    message => message.recipientSessionId === replayChildId
  )
  assert.deepEqual(
    replayChildMessages.map(message => message.text),
    [publicTask]
  )
  assert.deepEqual(
    replayParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(childUpdates(conn, replayChildId).filter(update => update.sessionUpdate === 'session_message').length, 1)
  const replayWire = JSON.stringify(childUpdates(conn, replayChildId))
  for (const marker of ['[Read from:', '**Output:**', 'INTERNAL_COMPONENT_OUTPUT', '[prompt redacted]']) {
    assert.equal(replayWire.includes(marker), false, marker)
  }
})

test('component: ordinary async parallel positional status links public tasks without wrapped prompts', async t => {
  const fixture = makeFixture(t, 'parent-par-async')
  const wrapped = (label: string) =>
    `Task: [Read from: /tmp/${label}]\n\nYou are a delegated subagent running from a fork of the parent session.\n` +
    `Task:\nCOMPONENT_PAR_${label}\n\n---\n**Output:**\nINTERNAL_COMPONENT_PAR_${label}`
  const childA = writeChildFile(fixture, 'par-async-a.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: wrapped('A') }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Reply A' }] }
    }
  ])
  const childB = writeChildFile(fixture, 'par-async-b.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: wrapped('B') }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Reply B' }] }
    }
  ])
  const asyncDir = makeAsyncFixture(t, 'run-par-async', {
    sessionId: 'parent-par-async',
    toolCallId: 'tc-par-async',
    sessionRoot: fixture.sessionRoot,
    mode: 'parallel',
    state: 'complete',
    chainStepCount: 1,
    parallelGroups: [{ start: 0, count: 2, stepIndex: 0 }],
    steps: [
      { agent: 'worker', description: '[prompt redacted]', status: 'complete', sessionFile: childA },
      { agent: 'worker', description: '[prompt redacted]', status: 'complete', sessionFile: childB }
    ]
  })
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-par-async',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())
  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-par-async',
    toolName: 'subagent',
    args: {
      tasks: [
        { agent: 'worker', task: 'COMPONENT_PAR_PUBLIC_A' },
        { agent: 'worker', task: 'COMPONENT_PAR_PUBLIC_B' }
      ],
      async: true
    }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-par-async',
    toolName: 'subagent',
    result: { details: { mode: 'parallel', asyncId: 'run-par-async', asyncDir, results: [] } }
  })
  await flush()
  for (const [index, expected, other, letter] of [
    [0, 'COMPONENT_PAR_PUBLIC_A', 'COMPONENT_PAR_PUBLIC_B', 'A'],
    [1, 'COMPONENT_PAR_PUBLIC_B', 'COMPONENT_PAR_PUBLIC_A', 'B']
  ] as const) {
    const childId = `subagent:parent-par-async:tc-par-async:${index}`
    const childMessages = finalSessionMessages(conn.updates, childId)
    const parentMessages = finalSessionMessages(conn.updates, 'parent-par-async').filter(
      message => message.recipientSessionId === childId
    )
    assert.deepEqual(
      childMessages.map(message => message.text),
      [expected]
    )
    assert.deepEqual(
      parentMessages.map(message => message.text),
      [NEUTRAL_DELEGATION_TEXT]
    )
    assert.equal(childMessages[0]!.senderMessageId, parentMessages[0]!.messageId)
    assert.equal(parentMessages[0]!.recipientMessageId, childMessages[0]!.messageId)
    const wire = JSON.stringify(childUpdates(conn, childId))
    for (const marker of [
      `COMPONENT_PAR_${letter}`,
      `INTERNAL_COMPONENT_PAR_${letter}`,
      other,
      '[Read from:',
      '**Output:**',
      '[prompt redacted]'
    ]) {
      assert.equal(wire.includes(marker), false, marker)
    }
    assert.equal(wire.includes(`Reply ${letter}`), true)
  }
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()
})

test('component: parallel same-name subagents keep distinct linked delegations with identical local entry IDs', async t => {
  const fixture = makeFixture(t, 'parent-par')
  const childA = writeChildFile(fixture, 'same-a.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Task A' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Working A' },
          { type: 'toolCall', id: 'local-call', name: 'read', arguments: { path: 'src/a.ts' } }
        ]
      }
    },
    {
      type: 'message',
      id: 'tr1',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'local-call',
        toolName: 'read',
        content: [{ type: 'text', text: 'Output A' }]
      }
    }
  ])
  const childB = writeChildFile(fixture, 'same-b.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Task B' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Working B' },
          { type: 'toolCall', id: 'local-call', name: 'read', arguments: { path: 'src/b.ts' } }
        ]
      }
    },
    {
      type: 'message',
      id: 'tr1',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'local-call',
        toolName: 'read',
        content: [{ type: 'text', text: 'Output B' }]
      }
    }
  ])
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-par',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())
  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-par',
    toolName: 'subagent',
    args: {
      tasks: [
        { agent: 'worker', task: 'Task A' },
        { agent: 'worker', task: 'Task B' }
      ]
    }
  })
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 'tc-par',
    partialResult: {
      details: {
        mode: 'parallel',
        progress: [
          { index: 0, agent: 'worker', status: 'running', sessionFile: childA, currentTool: 'read' },
          { index: 1, agent: 'worker', status: 'running', sessionFile: childB, currentTool: 'read' }
        ]
      }
    }
  })
  await flush()

  const childIds = ['subagent:parent-par:tc-par:0', 'subagent:parent-par:tc-par:1']
  const parentMessages = finalSessionMessages(conn.updates, 'parent-par')
  assert.equal(parentMessages.length, 2)
  assert.notEqual(parentMessages[0]!.messageId, parentMessages[1]!.messageId)
  assert.equal(
    parentMessages.every(message => message.text === NEUTRAL_DELEGATION_TEXT),
    true
  )
  for (const [index, childId] of childIds.entries()) {
    const childMessages = finalSessionMessages(conn.updates, childId)
    const expectedTask = index === 0 ? 'Task A' : 'Task B'
    const expectedOutput = index === 0 ? 'Output A' : 'Output B'
    const expectedPath = join(fixture.workCwd, index === 0 ? 'src/a.ts' : 'src/b.ts')
    assert.deepEqual(
      childMessages.map(message => message.text),
      [expectedTask]
    )
    const linkedParent = parentMessages.filter(message => message.recipientSessionId === childId)
    assert.equal(linkedParent.length, 1)
    assert.equal(linkedParent[0]!.text, NEUTRAL_DELEGATION_TEXT)
    assert.equal(childMessages[0]!.senderMessageId, linkedParent[0]!.messageId)
    assert.equal(linkedParent[0]!.recipientMessageId, childMessages[0]!.messageId)
    assert.equal(childMessages[0]!.messageId.startsWith(`${RESERVED_DELEGATION_ID_PREFIX}${childId}:child:0`), true)
    assert.equal(linkedParent[0]!.messageId.startsWith(`${RESERVED_DELEGATION_ID_PREFIX}${childId}:parent:0`), true)
    const toolCalls = childUpdates(conn, childId).filter(
      update => update.sessionUpdate === 'tool_call' && (update as any).toolCallId === 'local-call'
    )
    assert.equal(toolCalls.length, 1)
    assert.deepEqual((toolCalls[0] as any).locations, [{ path: expectedPath }])
    assert.equal(
      childUpdates(conn, childId).some(
        update =>
          update.sessionUpdate === 'tool_call_update' &&
          (update as any).toolCallId === 'local-call' &&
          (update as any).content?.[0]?.content?.text === '```typescript\n' + expectedOutput + '\n```'
      ),
      true
    )
    const announceAt = conn.updates.findIndex(
      ({ sessionId, update }) =>
        sessionId === 'parent-par' &&
        update.sessionUpdate === 'subagent_update' &&
        (update as any).sessionId === childId
    )
    const childEntryAt = conn.updates.findIndex(
      ({ sessionId, update }) => sessionId === childId && update.sessionUpdate === 'session_message'
    )
    const parentEntryAt = conn.updates.findIndex(
      ({ sessionId, update }) =>
        sessionId === 'parent-par' &&
        update.sessionUpdate === 'session_message' &&
        (update as any).recipientSessionId === childId
    )
    assert.ok(announceAt >= 0 && childEntryAt > announceAt && parentEntryAt > childEntryAt)
  }
  const parentWire = JSON.stringify(parentMessages)
  assert.equal(parentWire.includes('Task A'), false)
  assert.equal(parentWire.includes('Task B'), false)
  assert.equal(parentWire.includes('Output A'), false)
  assert.equal(parentWire.includes('Output B'), false)

  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-par',
    toolName: 'subagent',
    result: {
      details: {
        mode: 'parallel',
        results: [
          { index: 0, agent: 'worker', sessionFile: childA, status: 'complete', exitCode: 0 },
          { index: 1, agent: 'worker', sessionFile: childB, status: 'complete', exitCode: 0 }
        ]
      }
    }
  })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()
  assert.equal(finalSessionMessages(conn.updates, 'parent-par').length, 2)
})

test('component: PiAcpSession downgrades when client lacks subagent capability', async t => {
  const fixture = makeFixture(t, 'parent-1')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: false,
    sessionFile: fixture.parentSessionFile
  })
  t.after(() => session.dispose())

  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-old',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Legacy' }
  })
  const partial = { details: { mode: 'single', progress: [{ index: 0, agent: 'worker', status: 'running' }] } }
  proc.emit({ type: 'tool_execution_update', toolCallId: 'tc-old', partialResult: partial })
  const result = { details: { mode: 'single', results: [{ index: 0, agent: 'worker', status: 'complete' }] } }
  proc.emit({ type: 'tool_execution_end', toolCallId: 'tc-old', toolName: 'subagent', result })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()

  assert.equal(
    conn.updates.some(({ update }) => update.sessionUpdate === 'subagent_update'),
    false
  )
  assert.equal(
    conn.updates.some(({ update }) => update.sessionUpdate === 'session_message'),
    false
  )
  assert.equal(
    conn.updates.every(({ sessionId }) => sessionId === 'parent-1'),
    true
  )
  const updates = conn.updates.map(({ update }) => update as any)
  assert.deepEqual(
    updates.find(u => u.sessionUpdate === 'tool_call_update' && u.status === 'in_progress')?.rawOutput,
    partial
  )
  assert.deepEqual(
    updates.find(u => u.sessionUpdate === 'tool_call_update' && u.status === 'completed')?.rawOutput,
    result
  )

  // 无跟踪器时重放与恢复是无操作。
  const before = conn.updates.length
  await session.replaySubagentCall('tc-replay', { agent: 'w', task: 'x' }, result)
  session.resumeSubagents()
  await flush()
  assert.equal(conn.updates.length, before)
})

test('component: PiAcpSession cancel, dispose and abnormal exit release subagent tracking', async t => {
  const fixture = makeFixture(t, 'parent-1')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())

  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-cancel',
    toolName: 'subagent',
    args: {
      tasks: [
        { agent: 'worker', task: 'A' },
        { agent: 'worker', task: 'B' }
      ]
    }
  })
  await session.cancel()
  proc.emit({ type: 'tool_execution_end', toolCallId: 'tc-cancel', toolName: 'subagent', result: {} })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'cancelled')
  await flush()
  assert.equal(
    subagentUpdates(conn)
      .filter(u => u.sessionId === 'subagent:parent-1:tc-cancel:0')
      .at(-1)?.state?.stopReason,
    'cancelled'
  )
  assert.equal(
    subagentUpdates(conn)
      .filter(u => u.sessionId === 'subagent:parent-1:tc-cancel:1')
      .at(-1)?.state?.stopReason,
    'cancelled'
  )

  // 后台子任务在会话 dispose 时标为 unknown，且之后不再发送更新。
  const asyncDir = makeAsyncFixture(t, 'run-dispose', {
    sessionId: 'parent-1',
    toolCallId: 'tc-bg',
    state: 'running',
    steps: [{ agent: 'worker', status: 'running' }]
  })
  const conn2 = new FakeAgentSideConnection()
  const proc2 = new FakePiRpcProcess()
  const session2 = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc2 as any,
    conn: asAgentConn(conn2),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  const turn2 = session2.prompt('go')
  proc2.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-bg',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Background', async: true }
  })
  proc2.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-bg',
    toolName: 'subagent',
    result: { details: { mode: 'single', asyncId: 'run-dispose', asyncDir, results: [] } }
  })
  proc2.emit({ type: 'agent_settled' })
  assert.equal(await turn2, 'end_turn')
  await flush()
  const childId = 'subagent:parent-1:tc-bg:0'
  assert.equal(
    subagentUpdates(conn2)
      .filter(u => u.sessionId === childId)
      .at(-1)?.state?.state,
    'running'
  )
  session2.dispose()
  await flush()
  assert.equal(
    subagentUpdates(conn2)
      .filter(u => u.sessionId === childId)
      .at(-1)?.state?.state,
    'unknown'
  )
  assert.equal((session2 as any).subagents.timer, null)
  const afterClose = conn2.updates.length
  proc2.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-late',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Late' }
  })
  ;(session2 as unknown as { emitForSession: (sessionId: string, update: unknown) => void }).emitForSession(
    'parent-1',
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after dispose' } }
  )
  await flush()
  assert.equal(conn2.updates.length, afterClose)

  // 进程异常退出时退订监听、释放定时器并把运行中子任务标为 unknown。
  const asyncDir3 = makeAsyncFixture(t, 'run-exit', {
    sessionId: 'parent-1',
    toolCallId: 'tc-exit',
    state: 'running',
    steps: [{ agent: 'worker', status: 'running' }]
  })
  const conn3 = new FakeAgentSideConnection()
  const proc3 = new ExitProc()
  const session3 = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc3 as any,
    conn: asAgentConn(conn3),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  const turn3 = session3.prompt('go')
  proc3.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-exit',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Exit', async: true }
  })
  proc3.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-exit',
    toolName: 'subagent',
    result: { details: { mode: 'single', asyncId: 'run-exit', asyncDir: asyncDir3, results: [] } }
  })
  await flush()
  const exitChild = 'subagent:parent-1:tc-exit:0'
  assert.equal(
    subagentUpdates(conn3)
      .filter(u => u.sessionId === exitChild)
      .at(-1)?.state?.state,
    'running'
  )
  proc3.exitHandler?.(new Error('pi crashed'))
  await assert.rejects(turn3, /pi crashed/)
  await flush()
  assert.equal(proc3.unsubscribed, true)
  assert.equal(
    subagentUpdates(conn3)
      .filter(u => u.sessionId === exitChild)
      .at(-1)?.state?.state,
    'unknown'
  )
  assert.equal((session3 as any).subagents.timer, null)
  const afterExit = conn3.updates.length
  proc3.emit({ type: 'agent_settled' })
  await flush()
  assert.equal(conn3.updates.length, afterExit)
  session3.dispose()
})

test('component: PiAcpSession ignores subagent notification delivery errors', async t => {
  const fixture = makeFixture(t, 'parent-1')
  const conn = new FakeAgentSideConnection()
  const delivered: unknown[] = []
  conn.sessionUpdate = async msg => {
    if (String(msg.sessionId).startsWith('subagent:')) throw new Error('client gone')
    delivered.push(msg)
  }
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())
  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-err',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'T' }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-err',
    toolName: 'subagent',
    result: {
      details: { mode: 'single', results: [{ index: 0, agent: 'worker', status: 'complete', finalOutput: 'Done' }] }
    }
  })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()
  assert.equal(
    delivered.some(
      item => (item as any).sessionId === 'parent-1' && (item as any).update.sessionUpdate === 'subagent_update'
    ),
    true
  )
  assert.equal(
    delivered.some(item => (item as any).sessionId === 'parent-1' && (item as any).update.toolCallId === 'tc-err'),
    true
  )
})

test('component: replay is isolated per parent session and idempotent', async t => {
  const fixtureA = makeFixture(t, 'parent-a')
  const fixtureB = makeFixture(t, 'parent-b')
  const childA = writeChildFile(fixtureA, 'child.jsonl', [
    {
      type: 'message',
      id: 'u-a',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'Task from A' }
    },
    {
      type: 'message',
      id: 'a-a',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'assistant', content: 'Reply A' }
    }
  ])
  const childB = writeChildFile(fixtureB, 'child.jsonl', [
    {
      type: 'message',
      id: 'u-b',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'Task from B' }
    },
    {
      type: 'message',
      id: 'a-b',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'assistant', content: 'Reply B' }
    }
  ])
  const connA = new FakeAgentSideConnection()
  const connB = new FakeAgentSideConnection()
  const procA = new FakePiRpcProcess()
  const procB = new FakePiRpcProcess()
  const sessionA = new PiAcpSession({
    sessionId: 'parent-a',
    cwd: fixtureA.workCwd,
    mcpServers: [],
    proc: procA as any,
    conn: asAgentConn(connA),
    supportsSubagents: true,
    sessionFile: fixtureA.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  const sessionB = new PiAcpSession({
    sessionId: 'parent-b',
    cwd: fixtureB.workCwd,
    mcpServers: [],
    proc: procB as any,
    conn: asAgentConn(connB),
    supportsSubagents: true,
    sessionFile: fixtureB.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => {
    sessionA.dispose()
    sessionB.dispose()
  })
  const resultA = {
    details: {
      mode: 'single',
      results: [{ index: 0, agent: 'worker', sessionFile: childA, exitCode: 0, finalOutput: 'Reply A' }]
    }
  }
  const resultB = {
    details: {
      mode: 'single',
      results: [{ index: 0, agent: 'worker', sessionFile: childB, exitCode: 0, finalOutput: 'Reply B' }]
    }
  }
  await sessionA.replaySubagentCall('tc-same', { agent: 'worker', task: 'T', label: 'L' }, resultA)
  await sessionB.replaySubagentCall('tc-same', { agent: 'worker', task: 'T', label: 'L' }, resultB)
  await sessionA.replaySubagentCall('tc-same', { agent: 'worker', task: 'T', label: 'L' }, resultA)
  sessionA.resumeSubagents()
  sessionB.resumeSubagents()
  await flush()

  const allowedA = new Set(['parent-a', 'subagent:parent-a:tc-same:0'])
  const allowedB = new Set(['parent-b', 'subagent:parent-b:tc-same:0'])
  assert.equal(
    connA.updates.every(({ sessionId }) => allowedA.has(sessionId)),
    true
  )
  assert.equal(
    connB.updates.every(({ sessionId }) => allowedB.has(sessionId)),
    true
  )
  assert.equal(JSON.stringify(connA.updates).includes('Task from B'), false)
  assert.equal(JSON.stringify(connB.updates).includes('Task from A'), false)
  const messagesA = childUpdates(connA, 'subagent:parent-a:tc-same:0').filter(
    u => u.sessionUpdate === 'session_message'
  )
  assert.equal(messagesA.length, 1)
  assert.equal(messagesA[0].senderSessionId, 'parent-a')
  assert.equal(messagesA[0].recipientSessionId, 'subagent:parent-a:tc-same:0')
  assert.equal(
    childUpdates(connA, 'subagent:parent-a:tc-same:0').some(u => u.content?.text === 'Reply A'),
    true
  )
  assert.equal(
    childUpdates(connB, 'subagent:parent-b:tc-same:0').some(u => u.content?.text === 'Reply B'),
    true
  )
})

test('component: PiAcpAgent newSession forwards capability and parent session file', async t => {
  const fixture = makeFixture(t, 's-new')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const childFile = writeChildFile(fixture, 'child.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'New session child task' }
    }
  ])
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-new.json')) })
  const proc = new ScriptedProc()
  proc.state = { sessionId: 's-new', sessionFile: fixture.parentSessionFile, thinkingLevel: 'medium', model: null }
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  const res = await agent.newSession({ cwd: fixture.root, mcpServers: [] } as any)
  assert.equal(res.sessionId, 's-new')
  t.mock.timers.tick(0)
  await flush()

  const turn = agent.prompt({ sessionId: 's-new', prompt: [{ type: 'text', text: 'go' }] } as any)
  await flush()
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-new',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Run' }
  })
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 'tc-new',
    partialResult: {
      details: { mode: 'single', progress: [{ index: 0, agent: 'worker', status: 'running', sessionFile: childFile }] }
    }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-new',
    toolName: 'subagent',
    result: {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', sessionFile: childFile, exitCode: 0 }]
      }
    }
  })
  proc.emit({ type: 'agent_settled' })
  assert.equal((await turn).stopReason, 'end_turn')
  await flush()

  assert.equal(
    subagentUpdates(conn).some(u => u.sessionId === 'subagent:s-new:tc-new:0'),
    true
  )
  const childMessages = childUpdates(conn, 'subagent:s-new:tc-new:0')
  assert.equal(
    childMessages.some(u => u.sessionUpdate === 'session_message' && u.content[0].text === 'Run'),
    true
  )
  const parentToolUpdate = conn.updates
    .filter(({ sessionId }) => sessionId === 's-new')
    .map(({ update }) => update as any)
    .find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tc-new' && u.status === 'in_progress')
  assert.equal(parentToolUpdate.rawOutput, undefined)
})

test('component: PiAcpAgent loadSession replays subagent history in order with deduplication', async t => {
  const fixture = makeFixture(t, 's-load')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const childFile = writeChildFile(fixture, 'child.jsonl', [
    { type: 'session_info', id: 'si', timestamp: '2026-01-01T00:00:11.000Z', name: 'Audit child' },
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Child delegated task' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'SECRET_THINK' },
          { type: 'text', text: 'Child working' },
          { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'src/a.ts' } }
        ]
      }
    },
    {
      type: 'message',
      id: 'tr1',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'read-1',
        toolName: 'read',
        content: [{ type: 'text', text: 'child file text' }]
      }
    },
    {
      type: 'message',
      id: 'a2',
      timestamp: '2026-01-01T00:00:15.000Z',
      message: { role: 'assistant', content: 'Child done' }
    }
  ])
  const proc = new ScriptedProc()
  proc.state = { thinkingLevel: 'medium', model: null }
  proc.messages = [
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-read', name: 'read', arguments: { path: 'README.md' } }]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-read',
      toolName: 'read',
      isError: false,
      content: [{ type: 'text', text: 'normal tool output' }]
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tc-sub',
          name: 'subagent',
          arguments: { agent: 'scout', task: 'Delegated task', label: 'Audit' }
        }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-sub',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'Child reply' }],
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            agent: 'scout',
            task: 'Delegated task',
            sessionFile: childFile,
            exitCode: 0,
            finalOutput: 'Child reply'
          }
        ]
      }
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-sub',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'Child reply' }],
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            agent: 'scout',
            task: 'Delegated task',
            sessionFile: childFile,
            exitCode: 0,
            finalOutput: 'Child reply'
          }
        ]
      }
    },
    { role: 'assistant', content: [{ type: 'text', text: 'After child' }] }
  ]
  // 加载读取历史期间向子会话追加重复行和新增事件。
  let insertedDuringLoad = false
  const readMessages = proc.getMessages.bind(proc)
  proc.getMessages = async () => {
    if (!insertedDuringLoad) {
      insertedDuringLoad = true
      appendFileSync(
        childFile,
        jsonl(
          {
            type: 'message',
            id: 'u1',
            timestamp: '2026-01-01T00:00:12.000Z',
            message: { role: 'user', content: 'Child delegated task' }
          },
          {
            type: 'message',
            id: 'a3',
            timestamp: '2026-01-01T00:00:16.000Z',
            message: { role: 'assistant', content: 'Inserted during load' }
          }
        )
      )
    }
    return readMessages()
  }
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-load.json')) })
  ;(agent as any).store.upsert({ sessionId: 's-load', cwd: fixture.root, sessionFile: fixture.parentSessionFile })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  await agent.loadSession({ sessionId: 's-load', cwd: fixture.root, mcpServers: [] } as any)
  const beforeResumeTick = conn.updates.length
  t.mock.timers.tick(0)
  await flush()

  const updates = conn.updates.map(({ sessionId, update }) => ({ sessionId, update: update as any }))
  const readCall = updates.find(
    ({ sessionId, update }) =>
      sessionId === 's-load' && update.toolCallId === 'tc-read' && update.sessionUpdate === 'tool_call'
  )
  assert.ok(readCall && 'rawOutput' in readCall.update)
  const readResult = updates.find(
    ({ sessionId, update }) =>
      sessionId === 's-load' && update.toolCallId === 'tc-read' && update.sessionUpdate === 'tool_call_update'
  )
  assert.ok(readResult && 'rawOutput' in readResult.update)

  const subCall = updates.find(
    ({ sessionId, update }) =>
      sessionId === 's-load' && update.toolCallId === 'tc-sub' && update.sessionUpdate === 'tool_call'
  )
  assert.ok(subCall && !('rawOutput' in subCall.update))
  const subResult = updates.find(
    ({ sessionId, update }) =>
      sessionId === 's-load' && update.toolCallId === 'tc-sub' && update.sessionUpdate === 'tool_call_update'
  )
  assert.ok(subResult && !('rawOutput' in subResult.update))

  const childId = 'subagent:s-load:tc-sub:0'
  const announce = updates.find(
    ({ sessionId, update }) =>
      sessionId === 's-load' && update.sessionUpdate === 'subagent_update' && update.sessionId === childId
  )
  assert.ok(announce)
  assert.equal(announce.update.state, undefined)
  const firstChildAt = updates.findIndex(({ sessionId }) => sessionId === childId)
  const parentResultAt = updates.findIndex(
    ({ sessionId, update }) =>
      sessionId === 's-load' && update.toolCallId === 'tc-sub' && update.sessionUpdate === 'tool_call_update'
  )
  const afterAt = updates.find(
    ({ sessionId, update }) =>
      sessionId === 's-load' && update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'After child'
  )
  assert.ok(firstChildAt > parentResultAt)
  assert.ok(updates.indexOf(afterAt!) > firstChildAt)
  const replayedAnnounceAt = updates.findIndex(
    ({ sessionId, update }) =>
      sessionId === 's-load' && update.sessionUpdate === 'subagent_update' && (update as any).sessionId === childId
  )
  const replayedChildAt = updates.findIndex(
    ({ sessionId, update }) => sessionId === childId && update.sessionUpdate === 'session_message'
  )
  const replayedParentAt = updates.findIndex(
    ({ sessionId, update }) =>
      sessionId === 's-load' &&
      update.sessionUpdate === 'session_message' &&
      (update as any).recipientSessionId === childId
  )
  assert.ok(replayedAnnounceAt >= 0 && replayedChildAt > replayedAnnounceAt && replayedParentAt > replayedChildAt)
  const replayedChildMessages = finalSessionMessages(conn.updates, childId)
  const replayedParentMessages = finalSessionMessages(conn.updates, 's-load').filter(
    message => message.recipientSessionId === childId
  )
  assert.deepEqual(
    replayedChildMessages.map(message => message.text),
    ['Delegated task']
  )
  assert.deepEqual(
    replayedParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(replayedChildMessages[0]!.senderMessageId, replayedParentMessages[0]!.messageId)
  assert.equal(replayedParentMessages[0]!.recipientMessageId, replayedChildMessages[0]!.messageId)

  const child = updates.filter(({ sessionId }) => sessionId === childId).map(({ update }) => update)
  assert.equal(child.filter(update => update.sessionUpdate === 'session_message').length, 1)
  assert.equal(child.find(update => update.sessionUpdate === 'session_message').content[0].text, 'Delegated task')
  assert.equal(
    child.some(update => update.sessionUpdate === 'agent_message_chunk' && update.content.text === 'Child done'),
    true
  )
  assert.equal(
    child.filter(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content.text === 'Inserted during load'
    ).length,
    1
  )
  assert.equal(
    child.some(update => update.sessionUpdate === 'tool_call' && update.toolCallId === 'read-1'),
    true
  )
  assert.equal(JSON.stringify(conn.updates).includes('SECRET_THINK'), false)
  assert.equal(JSON.stringify(conn.updates).includes('prompt redacted'), false)

  // resumeSubagents 在 load 响应后触发且不重复重放。
  const childAfterResume = conn.updates.filter(({ sessionId }) => sessionId === childId).length
  assert.equal(childAfterResume > 0, true)
  assert.equal(conn.updates.length >= beforeResumeTick, true)
})

test('component: PiAcpAgent load without capability keeps legacy output and replay is no-op', async t => {
  const fixture = makeFixture(t, 's-legacy')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const childFile = writeChildFile(fixture, 'child.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Legacy child task' }
    }
  ])
  const proc = new ScriptedProc()
  proc.state = { thinkingLevel: 'medium', model: null }
  proc.messages = [
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-sub', name: 'subagent', arguments: { agent: 'scout', task: 'Delegated' } }]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-sub',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'Legacy reply' }],
      details: { mode: 'single', results: [{ index: 0, agent: 'scout', sessionFile: childFile, exitCode: 0 }] }
    }
  ]
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-legacy.json')) })
  ;(agent as any).store.upsert({ sessionId: 's-legacy', cwd: fixture.root, sessionFile: fixture.parentSessionFile })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: {} } as any)
  await agent.loadSession({ sessionId: 's-legacy', cwd: fixture.root, mcpServers: [] } as any)
  t.mock.timers.tick(0)
  await flush()

  const updates = conn.updates.map(({ sessionId, update }) => ({ sessionId, update: update as any }))
  assert.equal(
    updates.some(({ update }) => update.sessionUpdate === 'subagent_update'),
    false
  )
  assert.equal(
    updates.some(({ sessionId }) => sessionId.includes('subagent:')),
    false
  )
  const subCall = updates.find(
    ({ sessionId, update }) =>
      sessionId === 's-legacy' && update.toolCallId === 'tc-sub' && update.sessionUpdate === 'tool_call'
  )
  assert.ok(subCall && 'rawOutput' in subCall.update)
  const subResult = updates.find(
    ({ sessionId, update }) =>
      sessionId === 's-legacy' && update.toolCallId === 'tc-sub' && update.sessionUpdate === 'tool_call_update'
  )
  assert.ok(subResult && 'rawOutput' in subResult.update)
})

test('component: PiAcpAgent load resumes background subagent after response and resumeSession does not replay', async t => {
  const fixture = makeFixture(t, 's-bg')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const childFile = writeChildFile(fixture, 'bg.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'Background task' }
    }
  ])
  const asyncDir = makeAsyncFixture(t, 'run-bg', {
    sessionId: 's-bg',
    toolCallId: 'tc-bg',
    sessionRoot: fixture.sessionRoot,
    state: 'running',
    steps: [{ agent: 'worker', sessionName: 'BG job', sessionFile: childFile, status: 'running', startedAt: 1_000 }]
  })
  const proc = new ScriptedProc()
  proc.state = { thinkingLevel: 'medium', model: null }
  proc.messages = [
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tc-bg',
          name: 'subagent',
          arguments: { agent: 'worker', task: 'Background task', async: true, label: 'BG' }
        }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-bg',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'Async started' }],
      details: { mode: 'single', asyncId: 'run-bg', asyncDir, results: [] }
    }
  ]
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-bg.json')) })
  ;(agent as any).store.upsert({ sessionId: 's-bg', cwd: fixture.root, sessionFile: fixture.parentSessionFile })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  await agent.loadSession({ sessionId: 's-bg', cwd: fixture.root, mcpServers: [] } as any)
  const childId = 'subagent:s-bg:tc-bg:0'
  const stateBefore = conn.updates
    .filter(
      ({ sessionId, update }) =>
        sessionId === 's-bg' && update.sessionUpdate === 'subagent_update' && (update as any).sessionId === childId
    )
    .map(({ update }) => (update as any).state)
  assert.equal(
    stateBefore.every(state => state === undefined),
    true
  )
  t.mock.timers.tick(0)
  await flush()
  assert.equal(
    conn.updates.some(
      ({ sessionId, update }) =>
        sessionId === 's-bg' &&
        update.sessionUpdate === 'subagent_update' &&
        (update as any).sessionId === childId &&
        (update as any).state?.state === 'running'
    ),
    true
  )

  appendFileSync(
    childFile,
    jsonl({
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'assistant', content: 'Background done' }
    })
  )
  writeFileSync(
    join(asyncDir, 'status.json'),
    JSON.stringify({
      runId: 'run-bg',
      sessionId: 's-bg',
      toolCallId: 'tc-bg',
      sessionRoot: fixture.sessionRoot,
      state: 'complete',
      steps: [{ agent: 'worker', sessionName: 'BG job', sessionFile: childFile, status: 'complete', startedAt: 1_000 }]
    })
  )
  t.mock.timers.tick(250)
  await flush()
  assert.equal(
    childUpdates(conn, childId).some(update => update.content?.text === 'Background done'),
    true
  )
  assert.equal(
    subagentUpdates(conn).some(update => update.sessionId === childId && update.state?.stopReason === 'end_turn'),
    true
  )
  const summary = summaryUpdates(conn).at(-1)
  assert.match(summary.title, /1 completed/)

  // resumeSession 不获取消息、不重放子代理历史。
  const proc2 = new ScriptedProc()
  proc2.state = { thinkingLevel: 'medium', model: null }
  let messagesCalls = 0
  proc2.getMessages = async () => {
    messagesCalls += 1
    return { messages: [] }
  }
  const conn2 = new FakeAgentSideConnection()
  const agent2 = new PiAcpAgent(asAgentConn(conn2))
  Object.defineProperty(agent2, 'store', { value: new SessionStore(join(fixture.root, 'map-resume.json')) })
  ;(agent2 as any).store.upsert({ sessionId: 's-resume', cwd: fixture.root, sessionFile: fixture.parentSessionFile })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc2 as unknown as PiRpcProcess)
  t.after(() => agent2.dispose())
  await agent2.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  await agent2.resumeSession({ sessionId: 's-resume', cwd: fixture.root, mcpServers: [] } as any)
  t.mock.timers.tick(0)
  await flush()
  assert.equal(messagesCalls, 0)
  assert.equal(
    conn2.updates.some(({ update }) => update.sessionUpdate === 'subagent_update'),
    false
  )
  assert.equal(
    conn2.updates.every(({ sessionId }) => sessionId === 's-resume'),
    true
  )
})

test('component: PiAcpAgent fork forwards capability and fork session file', async t => {
  const fixture = makeFixture(t, 'source')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const sourceFile = fixture.parentSessionFile
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-fork.json')) })
  ;(agent as any).store.upsert({ sessionId: 'source', cwd: fixture.root, sessionFile: sourceFile })
  let forkFile = ''
  const forkProcRef: { value: ScriptedProc | null } = { value: null }
  t.mock.method(PiRpcProcess, 'spawn', async (params: any) => {
    const forkId = params.fork.sessionId
    forkFile = join(fixture.root, 'sessions', `0001_${forkId}.jsonl`)
    writeFileSync(
      forkFile,
      jsonl({ type: 'session', version: 3, id: forkId, timestamp: '2026-01-01T00:00:00.000Z', cwd: fixture.root })
    )
    const created = new ScriptedProc()
    created.state = { sessionId: forkId, sessionFile: forkFile, thinkingLevel: 'medium', model: null }
    forkProcRef.value = created
    return created as unknown as PiRpcProcess
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  const forked = await agent.unstable_forkSession({ sessionId: 'source', cwd: fixture.root, mcpServers: [] } as any)
  t.mock.timers.tick(0)
  await flush()
  assert.equal(forked.sessionId.length > 0, true)
  const forkFixture: Fixture = {
    ...fixture,
    parentSessionFile: forkFile,
    sessionRoot: join(fixture.root, 'sessions', `0001_${forked.sessionId}`),
    workCwd: join(fixture.root, 'work')
  }
  mkdirSync(forkFixture.sessionRoot, { recursive: true })
  const childFile = writeChildFile(forkFixture, 'fork-child.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'Fork child task' }
    }
  ])
  const forkProc = forkProcRef.value
  assert.ok(forkProc)
  forkProc.messages = [
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'tc-fork', name: 'subagent', arguments: { agent: 'worker', task: 'Fork task' } }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-fork',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'Fork child reply' }],
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', sessionFile: childFile, exitCode: 0, finalOutput: 'Fork child reply' }]
      }
    }
  ]
  await agent.loadSession({ sessionId: forked.sessionId, cwd: fixture.root, mcpServers: [] } as any)
  t.mock.timers.tick(0)
  await flush()
  const childId = `subagent:${forked.sessionId}:tc-fork:0`
  assert.equal(
    childUpdates(conn, childId).some(
      update => update.sessionUpdate === 'session_message' && update.content[0].text === 'Fork task'
    ),
    true
  )
})

test('component: PiAcpSession manager forwards subagent options through create and getOrCreate', async t => {
  const fixture = makeFixture(t, 'parent-1')
  const childFile = writeChildFile(fixture, 'manager.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'Manager child task' }
    }
  ])
  const conn = new FakeAgentSideConnection()
  const manager = new SessionManager()
  const proc = new ScriptedProc()
  proc.state = { sessionId: 'parent-1', sessionFile: fixture.parentSessionFile }
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  const created = await manager.create({
    cwd: fixture.workCwd,
    mcpServers: [],
    conn: asAgentConn(conn) as any,
    supportsSubagents: true
  })
  t.after(() => created.dispose())
  created.announce()
  const turn = created.prompt('go')
  await flush()
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-manager',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'M' }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-manager',
    toolName: 'subagent',
    result: {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', sessionFile: childFile, exitCode: 0 }]
      }
    }
  })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()
  assert.equal(
    childUpdates(conn, 'subagent:parent-1:tc-manager:0').some(
      update => update.sessionUpdate === 'session_message' && update.content[0].text === 'M'
    ),
    true
  )

  const fixture2 = makeFixture(t, 'manager-restore')
  const childFile2 = writeChildFile(fixture2, 'manager.jsonl', [
    {
      type: 'message',
      id: 'u2',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'Manager child task' }
    }
  ])
  const conn2 = new FakeAgentSideConnection()
  const proc2 = new ScriptedProc()
  const existing = manager.getOrCreate('manager-restore', {
    cwd: fixture2.workCwd,
    mcpServers: [],
    conn: asAgentConn(conn2) as any,
    supportsSubagents: true,
    sessionFile: fixture2.parentSessionFile,
    proc: proc2 as any
  })
  t.after(() => existing.dispose())
  existing.announce()
  const turn2 = existing.prompt('go')
  await flush()
  proc2.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-restore',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'R' }
  })
  proc2.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-restore',
    toolName: 'subagent',
    result: {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', sessionFile: childFile2, exitCode: 0 }]
      }
    }
  })
  proc2.emit({ type: 'agent_settled' })
  assert.equal(await turn2, 'end_turn')
  await flush()
  assert.equal(
    childUpdates(conn2, 'subagent:manager-restore:tc-restore:0').some(
      update => update.sessionUpdate === 'session_message' && update.content[0].text === 'R'
    ),
    true
  )
})

test('component: SDK stdio initialize preserves client capabilities and routes subagent updates', async t => {
  const fixture = makeFixture(t, 'sdk-parent')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const proc = new ScriptedProc()
  proc.state = { sessionId: 'sdk-parent', sessionFile: fixture.parentSessionFile, thinkingLevel: 'medium', model: null }
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  proc.promptScript = () => {
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-sdk',
      toolName: 'subagent',
      args: {
        tasks: [
          { agent: 'worker', task: 'same' },
          { agent: 'worker', task: 'same' }
        ]
      }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'tc-sdk',
      partialResult: {
        details: {
          mode: 'workflow',
          progress: [
            { index: 0, agent: 'worker', status: 'running' },
            { index: 1, agent: 'worker', status: 'running' }
          ]
        }
      }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-sdk',
      toolName: 'subagent',
      result: {
        details: {
          mode: 'workflow',
          results: [
            { index: 0, agent: 'worker', status: 'complete', finalOutput: 'SDK A', exitCode: 0 },
            { index: 1, agent: 'worker', status: 'complete', finalOutput: 'SDK B', exitCode: 0 }
          ]
        }
      }
    })
    proc.emit({ type: 'agent_settled' })
  }

  const toAgent = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      t.after(() => controller.terminate())
    }
  })
  const toClient = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      t.after(() => controller.terminate())
    }
  })
  const observer = new FakeAgentSideConnection()
  const { agent: peer } = createClientApp()
    .onNotification(methods.client.session.update, ({ params }) => observer.sessionUpdate(params))
    .connect(ndJsonStream(toAgent.writable, toClient.readable))
  const { agent } = connectPiAcpAgent(ndJsonStream(toClient.writable, toAgent.readable))
  t.after(() => agent.dispose())

  const init = await peer.request<any>(methods.agent.initialize, {
    protocolVersion: 1,
    clientCapabilities: { subagents: {}, _meta: { 'terminal-auth': true } }
  })
  assert.equal(init.protocolVersion, 1)
  assert.equal(
    init.authMethods.some((method: any) => method._meta?.['terminal-auth']),
    true
  )

  const created = await peer.request<any>(methods.agent.session.new, { cwd: fixture.root, mcpServers: [] })
  t.mock.timers.tick(0)
  await flush()
  const prompted = await peer.request<any>(methods.agent.session.prompt, {
    sessionId: created.sessionId,
    prompt: [{ type: 'text', text: 'go' }]
  })
  assert.equal(prompted.stopReason, 'end_turn')
  await flush()

  const updates = observer.updates
  const subagent = updates
    .filter(({ update }) => update.sessionUpdate === 'subagent_update')
    .map(({ update }) => update as any)
  const childIds = [...new Set(subagent.map(update => update.sessionId))]
  assert.deepEqual(childIds, ['subagent:sdk-parent:tc-sdk:0', 'subagent:sdk-parent:tc-sdk:1'])
  for (const childId of childIds) {
    const announceAt = updates.findIndex(
      ({ sessionId, update }) =>
        sessionId === created.sessionId &&
        update.sessionUpdate === 'subagent_update' &&
        (update as any).sessionId === childId
    )
    const childEntryAt = updates.findIndex(
      ({ sessionId, update }) => sessionId === childId && update.sessionUpdate === 'session_message'
    )
    const parentEntryAt = updates.findIndex(
      ({ sessionId, update }) =>
        sessionId === created.sessionId &&
        update.sessionUpdate === 'session_message' &&
        (update as any).recipientSessionId === childId
    )
    assert.ok(announceAt >= 0 && childEntryAt > announceAt && parentEntryAt > childEntryAt)
    const childMessages = finalSessionMessages(observer.updates, childId)
    const parentMessages = finalSessionMessages(observer.updates, created.sessionId).filter(
      message => message.recipientSessionId === childId
    )
    assert.equal(childMessages.length, 1)
    assert.equal(parentMessages.length, 1)
    assert.equal(parentMessages[0]!.text, NEUTRAL_DELEGATION_TEXT)
    assert.equal(childMessages[0]!.senderSessionId, created.sessionId)
    assert.equal(childMessages[0]!.recipientSessionId, childId)
    assert.equal(parentMessages[0]!.senderSessionId, created.sessionId)
    assert.equal(parentMessages[0]!.recipientSessionId, childId)
    assert.equal(childMessages[0]!.senderMessageId, parentMessages[0]!.messageId)
    assert.equal(parentMessages[0]!.recipientMessageId, childMessages[0]!.messageId)
  }
  const parentUpdates = updates
    .filter(({ sessionId }) => sessionId === created.sessionId)
    .map(({ update }) => update as any)
  assert.equal(
    parentUpdates.some(update => update.toolCallId === 'tc-sdk' && 'rawOutput' in update),
    false
  )
  const childTexts = updates
    .filter(({ sessionId }) => sessionId.startsWith('subagent:'))
    .flatMap(({ update }) =>
      update.sessionUpdate === 'agent_message_chunk' ? [String((update.content as any).text)] : []
    )
  assert.equal(childTexts.includes('SDK A'), true)
  assert.equal(childTexts.includes('SDK B'), true)
  assert.equal(JSON.stringify(updates).includes('prompt redacted'), false)
})

test('component: PiAcpSession without a trusted parent file still uses fallback subagent results', async t => {
  const fixture = makeFixture(t, 'parent-1')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())
  await session.replaySubagentCall(
    'tc-fallback',
    { agent: 'worker', task: 'Fallback task', label: 'Fallback' },
    {
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            agent: 'worker',
            sessionFile: join(fixture.sessionRoot, 'untrusted.jsonl'),
            status: 'complete',
            finalOutput: 'Fallback result',
            exitCode: 0
          }
        ]
      }
    }
  )
  const childId = 'subagent:parent-1:tc-fallback:0'
  assert.equal(
    childUpdates(conn, childId).some(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content.text === 'Fallback result'
    ),
    true
  )
})

test('component: launched task appears in fallback child session when no transcript exists', async t => {
  const fixture = makeFixture(t, 'parent-1')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())
  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-fallback-task',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Delegated launch task', label: 'Fallback' }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-fallback-task',
    toolName: 'subagent',
    result: { details: { mode: 'single', results: [] } }
  })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()
  const childId = 'subagent:parent-1:tc-fallback-task:0'
  const messages = childUpdates(conn, childId).filter(update => update.sessionUpdate === 'session_message')
  const childMessages = finalSessionMessages(conn.updates, childId)
  const parentMessages = finalSessionMessages(conn.updates, 'parent-1').filter(
    message => message.recipientSessionId === childId
  )
  assert.equal(new Set(messages.map(update => (update as any).messageId)).size, 1)
  assert.deepEqual(
    childMessages.map(message => message.text),
    ['Delegated launch task']
  )
  assert.deepEqual(
    parentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(childMessages[0]!.senderMessageId, parentMessages[0]!.messageId)
  assert.equal(parentMessages[0]!.recipientMessageId, childMessages[0]!.messageId)
  const announceAt = conn.updates.findIndex(
    ({ sessionId, update }) =>
      sessionId === 'parent-1' && update.sessionUpdate === 'subagent_update' && (update as any).sessionId === childId
  )
  const childEntryAt = conn.updates.findIndex(
    ({ sessionId, update }) => sessionId === childId && update.sessionUpdate === 'session_message'
  )
  const parentEntryAt = conn.updates.findIndex(
    ({ sessionId, update }) =>
      sessionId === 'parent-1' &&
      update.sessionUpdate === 'session_message' &&
      (update as any).recipientSessionId === childId
  )
  assert.ok(announceAt >= 0 && childEntryAt > announceAt && parentEntryAt > childEntryAt)
})

test('component: replay fallback uses launch task safely without duplicates or hiding leaks', async t => {
  const fixture = makeFixture(t, 'parent-1')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())

  const visibleArgs = Object.freeze({ agent: 'worker', task: 'Replay launch task', label: 'Replay' })
  const visibleArgsBefore = JSON.stringify(visibleArgs)
  const visibleResult = Object.freeze({
    details: {
      mode: 'single',
      results: [{ index: 0, agent: 'worker', status: 'complete', finalOutput: 'Replay done' }]
    }
  })
  await session.replaySubagentCall('tc-replay-visible', visibleArgs, visibleResult)
  await session.replaySubagentCall('tc-replay-visible', visibleArgs, visibleResult)
  session.resumeSubagents()
  await flush()
  assert.equal(JSON.stringify(visibleArgs), visibleArgsBefore)
  const visibleChildId = 'subagent:parent-1:tc-replay-visible:0'
  const visibleChild = childUpdates(conn, visibleChildId)
  const visibleChildMessages = finalSessionMessages(conn.updates, visibleChildId)
  const visibleParentMessages = finalSessionMessages(conn.updates, 'parent-1').filter(
    message => message.recipientSessionId === visibleChildId
  )
  assert.deepEqual(
    visibleChildMessages.map(message => message.text),
    ['Replay launch task']
  )
  assert.deepEqual(
    visibleParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(visibleChildMessages[0]!.senderMessageId, visibleParentMessages[0]!.messageId)
  assert.equal(visibleParentMessages[0]!.recipientMessageId, visibleChildMessages[0]!.messageId)
  assert.equal(
    visibleChild.filter(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content.text === 'Replay done'
    ).length,
    1
  )

  const hiddenArgs = Object.freeze({ agent: 'worker', task: '[prompt redacted]', label: 'Hidden' })
  const hiddenArgsBefore = JSON.stringify(hiddenArgs)
  const hiddenResult = Object.freeze({
    details: {
      mode: 'single',
      results: [{ index: 0, agent: 'worker', status: 'complete', finalOutput: 'Hidden done' }]
    }
  })
  await session.replaySubagentCall('tc-replay-hidden', hiddenArgs, hiddenResult)
  await session.replaySubagentCall('tc-replay-hidden', hiddenArgs, hiddenResult)
  session.resumeSubagents()
  await flush()
  assert.equal(JSON.stringify(hiddenArgs), hiddenArgsBefore)
  const hiddenChildId = 'subagent:parent-1:tc-replay-hidden:0'
  const hiddenChild = childUpdates(conn, hiddenChildId)
  const hiddenChildMessages = finalSessionMessages(conn.updates, hiddenChildId)
  const hiddenParentMessages = finalSessionMessages(conn.updates, 'parent-1').filter(
    message => message.recipientSessionId === hiddenChildId
  )
  assert.deepEqual(
    hiddenChildMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.deepEqual(
    hiddenParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(hiddenChildMessages[0]!.senderMessageId, hiddenParentMessages[0]!.messageId)
  assert.equal(hiddenParentMessages[0]!.recipientMessageId, hiddenChildMessages[0]!.messageId)
  assert.equal(
    hiddenChild.some(update => update.content?.text === 'Hidden done'),
    true
  )
  const wire = JSON.stringify(conn.updates)
  assert.equal(wire.includes('prompt redacted'), false)
  assert.equal(JSON.stringify(hiddenParentMessages).includes('Hidden done'), false)
})

test('component: PiAcpSession abandons unfinished subagent call when the parent settles', async t => {
  const fixture = makeFixture(t, 'parent-1')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())

  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-noend',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'No end event' }
  })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()

  const parentUpdates = conn.updates
    .filter(({ sessionId }) => sessionId === 'parent-1')
    .map(({ update }) => update as any)
  const failedCall = parentUpdates.find(
    update => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'tc-noend'
  )
  assert.equal(failedCall?.status, 'failed')
  const childId = 'subagent:parent-1:tc-noend:0'
  assert.deepEqual(
    subagentUpdates(conn)
      .filter(update => update.sessionId === childId)
      .at(-1)?.state,
    { state: 'unknown' }
  )
  const summary = summaryUpdates(conn).at(-1)!
  assert.equal(summary.status, 'failed')
  assert.match(summary.title, /1 unknown/)
  assert.equal((session as any).subagents.timer, null)
})

test('component: PiAcpSession keeps adopted background subagent after cancel and completes polling', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeFixture(t, 'parent-1')
  const asyncDir = makeAsyncFixture(t, 'run-bg-cancel', {
    sessionId: fixture.parentSessionFile,
    toolCallId: 'tc-bg-cancel',
    state: 'running',
    steps: [{ agent: 'worker', status: 'running' }]
  })
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 1_000
  })
  t.after(() => session.dispose())

  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-bg-cancel',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Background', async: true }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-bg-cancel',
    toolName: 'subagent',
    isError: false,
    result: { details: { mode: 'single', asyncId: 'run-bg-cancel', asyncDir, results: [] } }
  })
  await session.cancel()
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'cancelled')
  await flush()
  const childId = 'subagent:parent-1:tc-bg-cancel:0'
  assert.equal(
    subagentUpdates(conn)
      .filter(update => update.sessionId === childId)
      .at(-1)?.state?.state,
    'running'
  )

  writeFileSync(
    join(asyncDir, 'status.json'),
    JSON.stringify({
      runId: 'run-bg-cancel',
      sessionId: fixture.parentSessionFile,
      toolCallId: 'tc-bg-cancel',
      state: 'complete',
      steps: [{ agent: 'worker', status: 'complete' }]
    })
  )
  t.mock.timers.tick(1_000)
  await flush()
  assert.deepEqual(
    subagentUpdates(conn)
      .filter(update => update.sessionId === childId)
      .at(-1)?.state,
    { state: 'idle', stopReason: 'end_turn' }
  )
  const summary = summaryUpdates(conn).at(-1)!
  assert.equal(summary.status, 'completed')
  assert.match(summary.title, /1 completed/)
  assert.equal((session as any).subagents.timer, null)
})

test('component: PiAcpSession orders live subagent events after replay and gates prompts until resume', async t => {
  const fixture = makeFixture(t, 'parent-1')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000,
    announced: false
  })
  t.after(() => session.dispose())

  await session.replaySubagentCall(
    'tc-hist',
    { agent: 'worker', task: 'History task' },
    {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', finalOutput: 'History done' }]
      }
    }
  )
  const histId = 'subagent:parent-1:tc-hist:0'
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-live',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Live task' }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-live',
    toolName: 'subagent',
    isError: false,
    result: {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', finalOutput: 'Live done' }]
      }
    }
  })
  const promptPromise = session.prompt('after load')
  await flush()
  assert.equal(proc.prompts.length, 0)

  session.announce([])
  session.deferSubagentResume()
  await flush()
  assert.equal(proc.prompts.length, 0)

  const liveId = 'subagent:parent-1:tc-live:0'
  const updates = conn.updates.map(({ sessionId, update }) => ({ sessionId, update: update as any }))
  const histFirst = updates.findIndex(({ sessionId }) => sessionId === histId)
  const liveParentCall = updates.findIndex(
    ({ sessionId, update }) =>
      sessionId === 'parent-1' && update.sessionUpdate === 'tool_call' && update.toolCallId === 'tc-live'
  )
  const liveAnnounce = updates.findIndex(
    ({ sessionId, update }) =>
      sessionId === 'parent-1' && update.sessionUpdate === 'subagent_update' && update.sessionId === liveId
  )
  const liveChild = updates.findIndex(({ sessionId }) => sessionId === liveId)
  assert.equal(histFirst >= 0, true)
  assert.equal(liveParentCall > histFirst, true)
  assert.equal(liveAnnounce > liveParentCall, true)
  assert.equal(liveChild > liveAnnounce, true)
  const liveTerminal = subagentUpdates(conn).filter(
    update => update.sessionId === liveId && update.state?.stopReason === 'end_turn'
  )
  assert.equal(liveTerminal.length, 1)
  assert.equal(
    subagentUpdates(conn).some(update => update.sessionId === histId && update.state !== undefined),
    false
  )

  session.resumeSubagents()
  await flush()
  assert.equal(proc.prompts.length, 1)
  proc.emit({ type: 'agent_settled' })
  assert.equal(await promptPromise, 'end_turn')
  assert.equal((session as any).subagents.timer, null)
})

test('component: PiAcpAgent loadSession gates prompts until post-response subagent resume', async t => {
  const fixture = makeFixture(t, 's-gate')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const proc = new ScriptedProc()
  proc.state = { thinkingLevel: 'medium', model: null }
  let releaseMessages = () => {}
  const messagesGate = new Promise<void>(resolve => {
    releaseMessages = resolve
  })
  let getMessagesStarted = false
  proc.getMessages = async () => {
    getMessagesStarted = true
    await messagesGate
    return { messages: [] }
  }
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-gate.json')) })
  ;(agent as any).store.upsert({ sessionId: 's-gate', cwd: fixture.root, sessionFile: fixture.parentSessionFile })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  const loadPromise = agent.loadSession({ sessionId: 's-gate', cwd: fixture.root, mcpServers: [] } as any)
  await flush()
  assert.equal(getMessagesStarted, true)

  const promptPromise = agent.prompt({
    sessionId: 's-gate',
    prompt: [{ type: 'text', text: 'after load' }]
  } as any)
  await flush()
  assert.equal(proc.prompts.length, 0)

  releaseMessages()
  await loadPromise
  await flush()
  assert.equal(proc.prompts.length, 0)

  t.mock.timers.tick(0)
  await flush()
  assert.equal(proc.prompts.length, 1)
  proc.emit({ type: 'agent_settled' })
  assert.equal((await promptPromise).stopReason, 'end_turn')
})

test('component: PiAcpSession rejects a gated prompt when the session fails before resume', async t => {
  const fixture = makeFixture(t, 'parent-1')
  const conn = new FakeAgentSideConnection()
  const proc = new ExitProc()
  const session = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000,
    announced: false
  })
  t.after(() => session.dispose())
  session.deferSubagentResume()
  const promptPromise = session.prompt('blocked by load')
  await flush()
  proc.exitHandler?.(new Error('load failed'))
  await assert.rejects(promptPromise, /load failed/)
  assert.equal(proc.unsubscribed, true)
  assert.equal((session as any).subagents.timer, null)
})

// --- subagent notification routing ---

const subagentLaunchResult = (details: Record<string, unknown>, text = 'launch ok') => ({
  content: [{ type: 'text', text }],
  details
})

const subagentNotify = (content: string, details: unknown, timestamp?: number) => ({
  role: 'custom',
  customType: 'subagent-notify',
  display: true,
  content,
  details,
  ...(timestamp !== undefined ? { timestamp } : {})
})

const incrementalNotify = (content: string, details: unknown, timestamp?: number) => ({
  role: 'custom',
  customType: 'subagent-incremental-child-notify',
  display: true,
  content,
  details,
  ...(timestamp !== undefined ? { timestamp } : {})
})

const parentToolUpdates = (conn: FakeAgentSideConnection, parentSessionId: string, toolCallId: string) =>
  conn.updates
    .filter(({ sessionId }) => sessionId === parentSessionId)
    .map(({ update }) => update as any)
    .filter(
      update =>
        (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
        update.toolCallId === toolCallId
    )

const parentMessageTexts = (conn: FakeAgentSideConnection, parentSessionId: string) =>
  conn.updates
    .filter(({ sessionId }) => sessionId === parentSessionId)
    .map(({ update }) => update as any)
    .filter(update => update.sessionUpdate === 'agent_message_chunk')
    .map(update => (update.content?.type === 'text' ? update.content.text : ''))

test('component: subagent-notify attaches to the original launch card once and accumulates in order', async t => {
  const fixture = makeFixture(t, 'parent-notify')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-notify',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentNow: () => 1_000,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())

  const turn = session.prompt('go')
  proc.emit({ type: 'agent_start' })
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-sub',
    toolName: 'subagent',
    args: { agent: 'scout', task: 'delegated' }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-sub',
    toolName: 'subagent',
    isError: false,
    result: subagentLaunchResult({
      mode: 'single',
      asyncId: 'run-1',
      asyncDir: '/tmp/pi-acp-notify/run-1',
      results: []
    })
  })
  await flush()

  const first = subagentNotify('Background task failed: **scout**\nError: boom', {
    runs: [
      {
        agent: 'scout',
        status: 'failed',
        runId: 'run-1',
        asyncDir: '/tmp/pi-acp-notify/run-1',
        childOutputs: [{ workflowKey: 'plan', savedOutputPath: '/tmp/out.md' }]
      }
    ]
  })
  proc.emit({ type: 'message_end', message: first })
  await flush()

  const attached = parentToolUpdates(conn, 'parent-notify', 'tc-sub').filter(update =>
    (JSON.stringify(update.content) ?? '').includes('Background task failed')
  )
  assert.equal(attached.length, 1)
  const attachedJson = JSON.stringify(attached[0].content)
  assert.match(attachedJson, /launch ok/)
  assert.match(attachedJson, /boom/)
  assert.equal(attachedJson.includes('Details:'), false)
  assert.equal(attachedJson.includes('savedOutputPath'), false)
  assert.equal(
    parentMessageTexts(conn, 'parent-notify').some(text => text.includes('Background task failed')),
    false
  )

  proc.emit({ type: 'message_end', message: first })
  await flush()
  assert.equal(
    parentToolUpdates(conn, 'parent-notify', 'tc-sub').filter(update =>
      (JSON.stringify(update.content) ?? '').includes('Background task failed')
    ).length,
    1,
    'duplicate notification is not appended again'
  )

  const second = subagentNotify('Workflow finished: /tmp/receipt.md', {
    runs: [{ agent: 'workflow', status: 'completed', workflowRunId: 'run-1', asyncDir: '/tmp/pi-acp-notify/run-1' }]
  })
  proc.emit({ type: 'message_end', message: second })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()

  const finalUpdate = parentToolUpdates(conn, 'parent-notify', 'tc-sub').at(-1)
  const finalText = JSON.stringify(finalUpdate.content)
  assert.match(finalText, /Background task failed/)
  assert.match(finalText, /Workflow finished/)
  assert.ok(finalText.indexOf('Background task failed') < finalText.indexOf('Workflow finished'))
  assert.equal(
    parentMessageTexts(conn, 'parent-notify').some(text => text.includes('Workflow finished')),
    false
  )
})

test('component: workflow and incremental subagent notifications attach to their unique workflow card', async t => {
  const fixture = makeFixture(t, 'parent-workflow')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-workflow',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentNow: () => 1_000,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())

  for (const [toolCallId, runId] of [
    ['tc-wf-a', 'wf-run-a'],
    ['tc-wf-b', 'wf-run-b']
  ] as const) {
    proc.emit({
      type: 'tool_execution_start',
      toolCallId,
      toolName: 'subagent',
      args: { workflow: 'parallel', args: { tasks: [{ agent: 'plan' }] } }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId,
      toolName: 'subagent',
      isError: false,
      result: subagentLaunchResult({
        mode: 'workflow',
        runId,
        asyncId: runId,
        asyncDir: `/tmp/pi-acp-notify/${runId}`,
        results: [],
        workflowChildren: { children: [{ childId: 'plan' }, { childId: 'review' }] }
      })
    })
  }
  await flush()

  // Same child key exists in both workflow cards; the explicit Workflow run id picks the right one.
  proc.emit({
    type: 'message_end',
    message: incrementalNotify(
      'Workflow child paused (needs attention): **plan**\nWorkflow run: wf-run-b\nOutput: /tmp/plan.md\nError: needs input\nStatus: workflow still running',
      { childKey: 'plan', outcome: 'paused' }
    )
  })
  // Workflow-level notify keeps receipt, output references, errors and status details.
  proc.emit({
    type: 'message_end',
    message: subagentNotify('Workflow failed: receipt /tmp/receipt.md\nError: workflow boom', {
      runs: [
        {
          agent: 'workflow',
          status: 'failed',
          runId: 'wf-run-a',
          workflowRunId: 'wf-run-a',
          asyncDir: '/tmp/pi-acp-notify/wf-run-a',
          workflowReceiptPath: '/tmp/receipt.md',
          childOutputs: [{ workflowKey: 'plan', savedOutputPath: '/tmp/plan.md', error: 'child error' }]
        }
      ]
    })
  })
  await flush()

  const cardA = JSON.stringify(parentToolUpdates(conn, 'parent-workflow', 'tc-wf-a').at(-1)?.content)
  const cardB = JSON.stringify(parentToolUpdates(conn, 'parent-workflow', 'tc-wf-b').at(-1)?.content)
  assert.match(cardB, /paused \(needs attention\)/)
  assert.match(cardB, /needs input/)
  assert.match(cardB, /\/tmp\/plan\.md/)
  assert.match(cardB, /workflow still running/)
  assert.equal(cardB.includes('cancelled'), false)
  assert.equal(cardA.includes('paused (needs attention)'), false)
  assert.match(cardA, /workflow boom/)
  assert.match(cardA, /\/tmp\/receipt\.md/)
  assert.equal(cardA.includes('workflowReceiptPath'), false)
  assert.equal(cardA.includes('savedOutputPath'), false)
  assert.equal(cardA.includes('child error'), false)
  assert.equal(cardA.includes('/tmp/plan.md'), false)
  assert.equal(
    parentMessageTexts(conn, 'parent-workflow').some(
      text => text.includes('workflow boom') || text.includes('paused (needs attention)')
    ),
    false
  )
})

test('component: subagent notification before its original card keeps the original text display', async t => {
  const fixture = makeFixture(t, 'parent-early')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-early',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentNow: () => 1_000,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())

  proc.emit({
    type: 'message_end',
    message: subagentNotify('Early fallback notice', {
      runs: [{ agent: 'scout', status: 'failed', runId: 'run-early', asyncDir: '/tmp/pi-acp-notify/run-early' }]
    })
  })
  await flush()
  assert.ok(parentMessageTexts(conn, 'parent-early').some(text => text.includes('Early fallback notice')))

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-early',
    toolName: 'subagent',
    args: { agent: 'scout', task: 'late launch' }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-early',
    toolName: 'subagent',
    isError: false,
    result: subagentLaunchResult({
      mode: 'single',
      asyncId: 'run-early',
      asyncDir: '/tmp/pi-acp-notify/run-early',
      results: []
    })
  })
  await flush()

  const cardText = JSON.stringify(parentToolUpdates(conn, 'parent-early', 'tc-early'))
  assert.equal(cardText.includes('Early fallback notice'), false)
  assert.equal(
    parentMessageTexts(conn, 'parent-early').filter(text => text.includes('Early fallback notice')).length,
    1
  )
})

test('component: without subagent capability the original notification text is kept', async t => {
  const fixture = makeFixture(t, 'parent-legacy-notify')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-legacy-notify',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    sessionFile: fixture.parentSessionFile
  })
  t.after(() => session.dispose())

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-legacy',
    toolName: 'subagent',
    args: { agent: 'scout', task: 'legacy' }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-legacy',
    toolName: 'subagent',
    isError: false,
    result: subagentLaunchResult({
      mode: 'single',
      asyncId: 'run-legacy',
      asyncDir: '/tmp/pi-acp-notify/run-legacy',
      results: []
    })
  })
  proc.emit({
    type: 'message_end',
    message: subagentNotify('Legacy notification body', {
      runs: [{ agent: 'scout', status: 'failed', runId: 'run-legacy', asyncDir: '/tmp/pi-acp-notify/run-legacy' }]
    })
  })
  await flush()

  assert.ok(parentMessageTexts(conn, 'parent-legacy-notify').some(text => text.includes('Legacy notification body')))
  assert.equal(
    JSON.stringify(parentToolUpdates(conn, 'parent-legacy-notify', 'tc-legacy')).includes('Legacy notification body'),
    false
  )
})

test('component: load replay attaches subagent notification once across live duplicate and history', async t => {
  const fixture = makeFixture(t, 'parent-load-notify')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const saved = subagentNotify(
    'Loaded failure: **scout**\nError: load boom',
    {
      runs: [
        {
          agent: 'scout',
          status: 'failed',
          runId: 'run-load',
          asyncDir: '/tmp/pi-acp-notify/run-load',
          childOutputs: [{ savedOutputPath: '/tmp/load-out.md' }]
        }
      ]
    },
    101
  )
  const live = subagentNotify(
    'Loaded failure: **scout**\nError: load boom',
    {
      runs: [
        {
          agent: 'scout',
          status: 'failed',
          runId: 'run-load',
          asyncDir: '/tmp/pi-acp-notify/run-load',
          childOutputs: [{ savedOutputPath: '/tmp/load-out.md' }]
        }
      ]
    },
    100
  )
  const proc = new ScriptedProc()
  proc.state = { thinkingLevel: 'medium', model: null }
  proc.messages = [
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-load', name: 'subagent', arguments: { agent: 'scout', task: 'loaded' } }]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-load',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'launch ok' }],
      details: { mode: 'single', asyncId: 'run-load', asyncDir: '/tmp/pi-acp-notify/run-load', results: [] }
    },
    saved
  ]
  let injectedLive = false
  const readMessages = proc.getMessages.bind(proc)
  proc.getMessages = async () => {
    if (!injectedLive) {
      injectedLive = true
      proc.emit({ type: 'message_end', message: live })
    }
    return readMessages()
  }
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-notify.json')) })
  ;(agent as any).store.upsert({ sessionId: 's-notify', cwd: fixture.root, sessionFile: fixture.parentSessionFile })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  await agent.loadSession({ sessionId: 's-notify', cwd: fixture.root, mcpServers: [] } as any)
  t.mock.timers.tick(0)
  await flush()

  const attached = parentToolUpdates(conn, 's-notify', 'tc-load').filter(update =>
    (JSON.stringify(update.content) ?? '').includes('Loaded failure')
  )
  assert.equal(attached.length, 1)
  const attachedJson = JSON.stringify(attached[0].content)
  assert.match(attachedJson, /load boom/)
  assert.equal(attachedJson.includes('Details:'), false)
  assert.equal(attachedJson.includes('savedOutputPath'), false)
  assert.equal(attachedJson.includes('load-out.md'), false)
  assert.equal(
    parentMessageTexts(conn, 's-notify').some(text => text.includes('Loaded failure')),
    false
  )

  proc.emit({ type: 'message_end', message: { ...live, timestamp: 200 } })
  await flush()
  assert.equal(
    parentToolUpdates(conn, 's-notify', 'tc-load').filter(update =>
      (JSON.stringify(update.content) ?? '').includes('Loaded failure')
    ).length,
    1
  )
})

test('component: load replay keeps a notification that precedes its original card as text only', async t => {
  const fixture = makeFixture(t, 'parent-load-early')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const proc = new ScriptedProc()
  proc.state = { thinkingLevel: 'medium', model: null }
  proc.messages = [
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'tc-load-early', name: 'subagent', arguments: { agent: 'scout', task: 'loaded' } }
      ]
    },
    subagentNotify('Replay early notice', {
      runs: [
        { agent: 'scout', status: 'failed', runId: 'run-load-early', asyncDir: '/tmp/pi-acp-notify/run-load-early' }
      ]
    }),
    {
      role: 'toolResult',
      toolCallId: 'tc-load-early',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'launch ok' }],
      details: {
        mode: 'single',
        asyncId: 'run-load-early',
        asyncDir: '/tmp/pi-acp-notify/run-load-early',
        results: []
      }
    }
  ]
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-notify-early.json')) })
  ;(agent as any).store.upsert({
    sessionId: 's-notify-early',
    cwd: fixture.root,
    sessionFile: fixture.parentSessionFile
  })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  await agent.loadSession({ sessionId: 's-notify-early', cwd: fixture.root, mcpServers: [] } as any)
  t.mock.timers.tick(0)
  await flush()

  assert.ok(parentMessageTexts(conn, 's-notify-early').some(text => text.includes('Replay early notice')))
  assert.equal(
    JSON.stringify(parentToolUpdates(conn, 's-notify-early', 'tc-load-early')).includes('Replay early notice'),
    false
  )
})

test('component: load replay keeps the newest subagent card snapshot over an older held live update', async t => {
  const fixture = makeFixture(t, 'parent-held-snapshot')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const proc = new ScriptedProc()
  proc.state = { thinkingLevel: 'medium', model: null }
  const launchDetails = {
    mode: 'single',
    asyncId: 'run-held',
    asyncDir: '/tmp/pi-acp-notify/run-held',
    results: []
  }
  const savedNotice = subagentNotify(
    'Hist A failure: **scout**\nError: hist boom',
    { runs: [{ agent: 'scout', status: 'failed', runId: 'run-held', asyncDir: '/tmp/pi-acp-notify/run-held' }] },
    101
  )
  const liveNotice = subagentNotify(
    'Live B failure: **scout**\nError: live boom',
    { runs: [{ agent: 'scout', status: 'failed', runId: 'run-held', asyncDir: '/tmp/pi-acp-notify/run-held' }] },
    100
  )
  proc.messages = [
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-held', name: 'subagent', arguments: { agent: 'scout', task: 'loaded' } }]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-held',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'launch ok' }],
      details: launchDetails
    },
    savedNotice
  ]
  const readMessages = proc.getMessages.bind(proc)
  let injectedLive = false
  proc.getMessages = async () => {
    if (!injectedLive) {
      injectedLive = true
      proc.emit({
        type: 'tool_execution_start',
        toolCallId: 'tc-held',
        toolName: 'subagent',
        args: { agent: 'scout', task: 'loaded' }
      })
      proc.emit({
        type: 'tool_execution_end',
        toolCallId: 'tc-held',
        toolName: 'subagent',
        isError: false,
        result: { content: [{ type: 'text', text: 'launch ok' }], details: launchDetails }
      })
      proc.emit({ type: 'message_end', message: liveNotice })
    }
    return readMessages()
  }
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-held.json')) })
  ;(agent as any).store.upsert({
    sessionId: 's-held',
    cwd: fixture.root,
    sessionFile: fixture.parentSessionFile
  })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  await agent.loadSession({ sessionId: 's-held', cwd: fixture.root, mcpServers: [] } as any)
  t.mock.timers.tick(0)
  await flush()

  const contentUpdates = parentToolUpdates(conn, 's-held', 'tc-held').filter(
    update => update.content && JSON.stringify(update.content).includes('launch ok')
  )
  assert.ok(contentUpdates.length > 0)
  const finalText = JSON.stringify(contentUpdates.at(-1).content)
  assert.match(finalText, /Live B failure/)
  assert.match(finalText, /Hist A failure/)
})

// --- subagent resume ---

test('component: PiAcpSession opens a separate child window on live resume and routes its completion', async t => {
  const fixture = makeFixture(t, 'parent-resume')
  const childFile = writeChildFile(fixture, 'shared.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Task: Initial task' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Launch reply' }] }
    }
  ])
  const oldDir = makeAsyncFixture(t, 'old-run', {
    sessionId: 'parent-resume',
    toolCallId: 'tc-old',
    state: 'complete',
    steps: [{ agent: 'worker', status: 'complete', sessionFile: childFile }]
  })
  const newDir = makeAsyncFixture(t, 'new-run', {
    sessionId: 'parent-resume',
    revivedFrom: 'old-run',
    state: 'running',
    steps: [
      {
        agent: 'worker',
        status: 'running',
        description: '[prompt redacted]',
        sessionFile: childFile,
        resolvedModel: { provider: 'anthropic', model: 'claude-sonnet' },
        tokens: { input: 120, window: 300 },
        contextLimit: 1_000
      }
    ]
  })
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-resume',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentNow: () => 1_000,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-old',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Initial task', async: true }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-old',
    toolName: 'subagent',
    result: {
      content: [{ type: 'text', text: 'Async: worker [old-run]' }],
      details: { mode: 'single', runId: 'old-run', asyncId: 'old-run', asyncDir: oldDir, results: [] }
    }
  })
  await flush()
  const childId = 'subagent:parent-resume:tc-old:0'
  assert.deepEqual(
    finalSessionMessages(conn.updates, childId).map(message => message.text),
    ['Initial task']
  )

  appendFileSync(
    childFile,
    jsonl(
      {
        type: 'message',
        id: 'u2',
        timestamp: '2026-01-01T00:00:20.000Z',
        message: {
          role: 'user',
          content: buildRevivalPrompt({
            runId: 'old-run',
            sessionFile: childFile,
            message: 'Continue task',
            readFrom: '/tmp/resume-context.md',
            outputPath: '/tmp/resume-out.txt'
          })
        }
      },
      {
        type: 'message',
        id: 'a2',
        timestamp: '2026-01-01T00:00:21.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Resumed reply' }] }
      }
    )
  )
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-resume',
    toolName: 'subagent_resume',
    args: { id: 'old-run', message: 'Continue task' }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-resume',
    toolName: 'subagent_resume',
    result: {
      content: [{ type: 'text', text: 'Revived worker subagent from old-run.\nRevived run: new-run' }],
      details: { mode: 'single', runId: 'new-run', asyncId: 'new-run', asyncDir: newDir, results: [] }
    }
  })
  await flush()

  const resumeCall = conn.updates.find(
    ({ sessionId, update }) =>
      sessionId === 'parent-resume' &&
      update.sessionUpdate === 'tool_call' &&
      (update as any).toolCallId === 'tc-resume'
  )
  assert.ok(resumeCall)
  assert.equal((resumeCall!.update as any).title, 'subagent_resume')
  assert.deepEqual((resumeCall!.update as any).rawInput, { id: 'old-run', message: 'Continue task' })
  const resumeResult = conn.updates.find(
    ({ sessionId, update }) =>
      sessionId === 'parent-resume' &&
      update.sessionUpdate === 'tool_call_update' &&
      (update as any).toolCallId === 'tc-resume' &&
      (update as any).status === 'completed'
  )
  assert.ok(resumeResult)
  assert.match((resumeResult!.update as any).content[0].content.text, /Revived worker subagent from old-run\./)

  const resumedId = 'subagent:parent-resume:tc-resume:0'
  const childIds = [...new Set(subagentUpdates(conn).map(update => update.sessionId))]
  assert.deepEqual(childIds, [childId, resumedId])
  for (const [id, task, reply] of [
    [childId, 'Initial task', 'Launch reply'],
    [resumedId, 'Continue task', 'Resumed reply']
  ] as const) {
    assert.deepEqual(
      finalSessionMessages(conn.updates, id).map(message => message.text),
      [task]
    )
    assert.deepEqual(
      childUpdates(conn, id)
        .filter(update => update.sessionUpdate === 'agent_message_chunk')
        .map(update => update.content.text),
      [reply]
    )
  }
  const stateOf = (id: string) =>
    subagentUpdates(conn)
      .filter(update => update.sessionId === id)
      .at(-1)?.state
  assert.deepEqual(stateOf(childId), { state: 'idle', stopReason: 'end_turn' })
  assert.deepEqual(stateOf(resumedId), { state: 'running' })
  const hasFooter = (id: string) =>
    childUpdates(conn, id).some(
      update => update.sessionUpdate === 'config_option_update' && JSON.stringify(update).includes('claude-sonnet')
    )
  assert.equal(hasFooter(childId), false)
  assert.equal(hasFooter(resumedId), true)
  assert.deepEqual(
    [...new Set(summaryUpdates(conn).map(update => update.toolCallId))],
    ['subagent-summary:parent-resume:tc-old', 'subagent-summary:parent-resume:tc-resume']
  )
  assert.equal(countParentWindowEntries(conn, 'parent-resume', childIds).total, 2)
  const wire = JSON.stringify(conn.updates)
  for (const marker of [
    'reviving a previous subagent',
    'Original run:',
    'Original session file:',
    childFile,
    '[Read from:',
    '/tmp/resume-out.txt',
    '[prompt redacted]'
  ]) {
    assert.equal(wire.includes(marker), false, marker)
  }

  const notification = {
    role: 'custom',
    customType: 'subagent-notify',
    display: true,
    content: '\n\nResume finished\n\n',
    details: { runs: [{ agent: 'worker', status: 'complete', runId: 'new-run', asyncDir: newDir }] }
  }
  proc.emit({ type: 'message_end', message: notification })
  proc.emit({ type: 'message_end', message: notification })
  await flush()
  const resumeAttached = conn.updates.filter(
    ({ sessionId, update }) =>
      sessionId === 'parent-resume' &&
      update.sessionUpdate === 'tool_call_update' &&
      (update as any).toolCallId === 'tc-resume' &&
      JSON.stringify(update).includes('Resume finished')
  )
  assert.equal(resumeAttached.length, 1)
  assert.match(JSON.stringify((resumeAttached[0]!.update as any).content), /Revived worker subagent from old-run\./)
  assert.equal(
    conn.updates.some(
      ({ update }) =>
        update.sessionUpdate === 'tool_call_update' &&
        (update as any).toolCallId === 'tc-old' &&
        JSON.stringify(update).includes('Resume finished')
    ),
    false
  )
  assert.equal(
    conn.updates.some(
      ({ update }) =>
        update.sessionUpdate === 'agent_message_chunk' && JSON.stringify(update).includes('Resume finished')
    ),
    false
  )
})

test('component: subagent_resume without subagent capability keeps the ordinary tool card', async t => {
  const fixture = makeFixture(t, 'parent-legacy-resume')
  const childFile = writeChildFile(fixture, 'legacy.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Legacy task' }
    }
  ])
  const newDir = makeAsyncFixture(t, 'legacy-run', {
    sessionId: 'parent-legacy-resume',
    revivedFrom: 'old-run',
    state: 'running',
    steps: [{ agent: 'worker', status: 'running', sessionFile: childFile }]
  })
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-legacy-resume',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: false,
    sessionFile: fixture.parentSessionFile
  })
  t.after(() => session.dispose())

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-resume',
    toolName: 'subagent_resume',
    args: { id: 'old-run', message: 'Continue' }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-resume',
    toolName: 'subagent_resume',
    result: {
      content: [{ type: 'text', text: 'Revived run: legacy-run' }],
      details: { mode: 'single', runId: 'legacy-run', asyncId: 'legacy-run', asyncDir: newDir, results: [] }
    }
  })
  await flush()

  const call = conn.updates.find(
    ({ sessionId, update }) =>
      sessionId === 'parent-legacy-resume' &&
      update.sessionUpdate === 'tool_call' &&
      (update as any).toolCallId === 'tc-resume'
  )
  assert.ok(call)
  assert.equal((call!.update as any).title, 'subagent_resume')
  const result = conn.updates.find(
    ({ sessionId, update }) =>
      sessionId === 'parent-legacy-resume' &&
      update.sessionUpdate === 'tool_call_update' &&
      (update as any).toolCallId === 'tc-resume' &&
      (update as any).status === 'completed'
  )
  assert.ok(result)
  assert.match(JSON.stringify((result!.update as any).content), /Revived run: legacy-run/)
  assert.equal(subagentUpdates(conn).length, 0)
  assert.equal(
    conn.updates.some(({ update }) => update.sessionUpdate === 'session_message'),
    false
  )
})

test('component: PiAcpAgent load replays trusted resume cards and keeps untrusted resume as an ordinary card', async t => {
  const fixture = makeFixture(t, 's-rload')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const childPath = join(fixture.sessionRoot, 'run-0', 'resume-child.jsonl')
  const childFile = writeChildFile(fixture, 'resume-child.jsonl', [
    {
      type: 'message',
      id: 'before-resume',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Previous reply' }] }
    },
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: {
        role: 'user',
        content: buildRevivalPrompt({
          runId: 'old-run',
          sessionFile: childPath,
          message: 'Continue',
          readFrom: '/tmp/resumed',
          outputPath: '/tmp/resumed-out.txt'
        })
      }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Historical reply' }] }
    }
  ])
  const trustedDir = makeAsyncFixture(t, 'resume-trusted', {
    sessionId: 's-rload',
    revivedFrom: 'old-run',
    state: 'complete',
    steps: [
      {
        agent: 'worker',
        status: 'complete',
        description: '[prompt redacted]',
        sessionFile: childFile
      }
    ]
  })
  const untrustedDir = makeAsyncFixture(t, 'resume-untrusted', {
    sessionId: 's-rload',
    revivedFrom: 'other-old-run',
    state: 'complete',
    steps: [{ agent: 'worker', status: 'complete', sessionFile: childFile }]
  })
  const proc = new ScriptedProc()
  proc.state = { thinkingLevel: 'medium', model: null }
  proc.messages = [
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'tc-r1', name: 'subagent_resume', arguments: { id: 'old-run', message: 'Continue' } }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-r1',
      toolName: 'subagent_resume',
      isError: false,
      content: [{ type: 'text', text: 'Revived run: resume-trusted' }],
      details: { mode: 'single', runId: 'resume-trusted', asyncId: 'resume-trusted', asyncDir: trustedDir, results: [] }
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tc-r2',
          name: 'subagent_resume',
          arguments: { id: 'missing-source', message: 'Continue' }
        }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-r2',
      toolName: 'subagent_resume',
      isError: false,
      content: [{ type: 'text', text: 'Revived run: resume-untrusted' }],
      details: {
        mode: 'single',
        runId: 'resume-untrusted',
        asyncId: 'resume-untrusted',
        asyncDir: untrustedDir,
        results: []
      }
    }
  ]
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-resume-load.json')) })
  ;(agent as any).store.upsert({ sessionId: 's-rload', cwd: fixture.root, sessionFile: fixture.parentSessionFile })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  await agent.loadSession({ sessionId: 's-rload', cwd: fixture.root, mcpServers: [] } as any)
  const trustedChildId = 'subagent:s-rload:tc-r1:0'
  const untrustedChildId = 'subagent:s-rload:tc-r2:0'
  const replayUpdates = conn.updates.map(({ sessionId, update }) => ({ sessionId, update: update as any }))
  for (const toolCallId of ['tc-r1', 'tc-r2']) {
    const call = replayUpdates.find(
      ({ sessionId, update }) =>
        sessionId === 's-rload' && update.sessionUpdate === 'tool_call' && update.toolCallId === toolCallId
    )
    assert.ok(call)
    assert.equal(call!.update.title, 'subagent_resume')
    assert.equal('rawOutput' in call!.update, false)
    const result = replayUpdates.find(
      ({ sessionId, update }) =>
        sessionId === 's-rload' && update.sessionUpdate === 'tool_call_update' && update.toolCallId === toolCallId
    )
    assert.ok(result)
    assert.equal('rawOutput' in result!.update, false)
  }
  const replayAnnounce = replayUpdates.find(
    ({ sessionId, update }) =>
      sessionId === 's-rload' && update.sessionUpdate === 'subagent_update' && update.sessionId === trustedChildId
  )
  assert.ok(replayAnnounce)
  // Replayed history is unconfirmed until the post-load resume poll.
  assert.equal(replayAnnounce!.update.state, undefined)
  assert.deepEqual(
    finalSessionMessages(conn.updates, trustedChildId).map(message => message.text),
    ['Continue']
  )
  const trustedChildWire = JSON.stringify(childUpdates(conn, trustedChildId))
  for (const marker of [
    'Previous reply',
    'Resumed history task',
    'reviving a previous subagent',
    'Original run:',
    'Original session file:',
    childFile,
    '[Read from:',
    '/tmp/resumed-out.txt',
    '**Output:**',
    'REVIVED_HISTORY_SECRET',
    '[prompt redacted]'
  ]) {
    assert.equal(trustedChildWire.includes(marker), false, marker)
  }
  assert.equal(
    childUpdates(conn, trustedChildId).some(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'Historical reply'
    ),
    true
  )
  assert.equal(
    replayUpdates.some(
      ({ update }) => update.sessionUpdate === 'subagent_update' && (update as any).sessionId === untrustedChildId
    ),
    false
  )
  assert.equal(
    replayUpdates.some(({ sessionId }) => sessionId === untrustedChildId),
    false
  )

  t.mock.timers.tick(0)
  await flush()
  const afterResume = conn.updates
    .filter(({ sessionId, update }) => sessionId === 's-rload' && (update as any).sessionId === trustedChildId)
    .map(({ update }) => update as any)
  assert.deepEqual(afterResume.at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })
  assert.equal(
    conn.updates.some(({ sessionId }) => sessionId === untrustedChildId),
    false
  )
})

test('component: PiAcpAgent loadSession replays a resume chain in separate windows and reopening stays consistent', async t => {
  const fixture = makeFixture(t, 's-chain')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const childFile = writeChildFile(fixture, 'chain.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Task: Initial task' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Launch reply' }] }
    }
  ])
  const appendRound = (suffix: string, originalRun: string, message: string, reply: string) => {
    appendFileSync(
      childFile,
      jsonl(
        {
          type: 'message',
          id: `u-${suffix}`,
          timestamp: `2026-01-01T00:00:2${suffix}.000Z`,
          message: {
            role: 'user',
            content: buildRevivalPrompt({ runId: originalRun, sessionFile: childFile, message })
          }
        },
        {
          type: 'message',
          id: `a-${suffix}`,
          timestamp: `2026-01-01T00:00:3${suffix}.000Z`,
          message: { role: 'assistant', content: [{ type: 'text', text: reply }] }
        }
      )
    )
  }
  const run1 = '11111111-aaaa-bbbb-cccc-1234567890ab'
  const run2 = '22222222-aaaa-bbbb-cccc-1234567890ab'
  const run3 = '33333333-aaaa-bbbb-cccc-1234567890ab'
  appendRound('2', run1, 'second', 'Reply 2')
  appendRound('3', run2, 'third', 'Reply 3')
  const oldDir = makeAsyncFixture(t, run1, {
    sessionId: 's-chain',
    toolCallId: 'tc-old',
    state: 'complete',
    steps: [{ agent: 'worker', status: 'complete', sessionFile: childFile }]
  })
  const r2Dir = makeAsyncFixture(t, run2, {
    sessionId: 's-chain',
    revivedFrom: run1,
    state: 'complete',
    steps: [
      {
        agent: 'worker',
        status: 'complete',
        sessionFile: childFile,
        resolvedModel: { provider: 'anthropic', model: 'claude-sonnet' },
        tokens: { input: 200, window: 400 },
        contextLimit: 1_000
      }
    ]
  })
  const r3Dir = makeAsyncFixture(t, run3, {
    sessionId: 's-chain',
    revivedFrom: run2,
    state: 'complete',
    steps: [
      {
        agent: 'worker',
        status: 'complete',
        sessionFile: childFile,
        resolvedModel: { provider: 'anthropic', model: 'claude-sonnet' },
        tokens: { input: 300, window: 500 },
        contextLimit: 1_000
      }
    ]
  })
  const makeMessages = () => [
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tc-old',
          name: 'subagent',
          arguments: { agent: 'worker', task: 'Initial task', async: true }
        }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-old',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'Async: worker' }],
      details: { mode: 'single', runId: run1, asyncId: run1, asyncDir: oldDir, results: [] }
    },
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-status', name: 'subagent_status', arguments: { id: run1 } }]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-status',
      toolName: 'subagent_status',
      isError: false,
      content: [{ type: 'text', text: 'Status: completed' }],
      details: { mode: 'management', results: [{ sessionId: 'subagent:s-chain:tc-old:0' }] }
    },
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-r2', name: 'subagent_resume', arguments: { id: run1, message: 'second' } }]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-r2',
      toolName: 'subagent_resume',
      isError: false,
      content: [{ type: 'text', text: 'Revived run: run2' }],
      details: { mode: 'single', runId: run2, asyncId: run2, asyncDir: r2Dir, results: [] }
    },
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-r3', name: 'subagent_resume', arguments: { id: run2, message: 'third' } }]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-r3',
      toolName: 'subagent_resume',
      isError: false,
      content: [{ type: 'text', text: 'Revived run: run3' }],
      details: { mode: 'single', runId: run3, asyncId: run3, asyncDir: r3Dir, results: [] }
    }
  ]
  const procs = [0, 1].map(() => {
    const proc = new ScriptedProc()
    proc.state = { thinkingLevel: 'medium', model: null }
    proc.messages = makeMessages()
    return proc
  })
  let procIndex = 0
  t.mock.method(PiRpcProcess, 'spawn', async () => procs[procIndex++] as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })

  const loadOnce = async (suffix: string) => {
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, `map-chain-${suffix}.json`)) })
    ;(agent as any).store.upsert({ sessionId: 's-chain', cwd: fixture.root, sessionFile: fixture.parentSessionFile })
    t.after(() => agent.dispose())
    await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
    await agent.loadSession({ sessionId: 's-chain', cwd: fixture.root, mcpServers: [] } as any)
    t.mock.timers.tick(0)
    await flush()
    return conn
  }

  const conns = [await loadOnce('a'), await loadOnce('b')]
  const snapshots = conns.map(conn => {
    const calls = ['tc-old', 'tc-r2', 'tc-r3']
    const childIds = calls.map(call => `subagent:s-chain:${call}:0`)
    assert.deepEqual([...new Set(subagentUpdates(conn).map(update => update.sessionId))], childIds)
    const rounds = childIds.map((id, index) => {
      const childWire = childUpdates(conn, id)
      const messages = finalSessionMessages(conn.updates, id).map(message => message.text)
      const replies = childWire
        .filter(update => update.sessionUpdate === 'agent_message_chunk')
        .map(update => update.content.text)
      assert.deepEqual(
        subagentUpdates(conn)
          .filter(update => update.sessionId === id)
          .at(-1)?.state,
        { state: 'idle', stopReason: 'end_turn' }
      )
      if (index > 0) {
        const footer = childWire.filter(update => update.sessionUpdate === 'config_option_update')
        assert.equal(footer.length, 1)
        assert.deepEqual(
          footer[0].configOptions.map((option: { options: { name: string }[] }) => option.options[0]!.name),
          [`Context: ${index === 1 ? 400 : 500} / 1k tokens`, 'Model: anthropic/claude-sonnet']
        )
      }
      return { messages, replies }
    })
    assert.deepEqual(rounds, [
      { messages: ['Initial task'], replies: ['Launch reply'] },
      { messages: ['second'], replies: ['Reply 2'] },
      { messages: ['third'], replies: ['Reply 3'] }
    ])
    assert.deepEqual(
      [...new Set(summaryUpdates(conn).map(update => update.toolCallId))],
      calls.map(call => `subagent-summary:s-chain:${call}`)
    )
    assert.equal(countParentWindowEntries(conn, 's-chain', childIds).total, 3)
    const statusCall = conn.updates.find(
      ({ sessionId, update }) =>
        sessionId === 's-chain' && update.sessionUpdate === 'tool_call' && (update as any).toolCallId === 'tc-status'
    )
    assert.ok(statusCall)
    assert.equal('rawOutput' in (statusCall!.update as any), false)
    const wire = JSON.stringify(conn.updates)
    for (const marker of ['reviving a previous subagent', 'Original run:', 'Original session file:', childFile]) {
      assert.equal(wire.includes(marker), false, marker)
    }
    return rounds
  })
  assert.deepEqual(snapshots[0], snapshots[1])
})

test('component: replayed resume rounds keep each old message and native edit diff once', async t => {
  const fixture = makeFixture(t, 's-resume-diff')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const patch = '--- src/a.ts\n+++ src/a.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n'
  const childFile = writeChildFile(fixture, 'resume-diff.jsonl', [
    {
      type: 'message',
      id: 'du1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Task: Edit initial' }
    },
    {
      type: 'message',
      id: 'da1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'edit-a',
            name: 'edit',
            arguments: { path: 'src/a.ts', edits: [{ oldText: 'two', newText: 'TWO' }] }
          }
        ]
      }
    },
    {
      type: 'message',
      id: 'dr1',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'edit-a',
        toolName: 'edit',
        content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in src/a.ts.' }],
        details: { patch }
      }
    }
  ])
  appendFileSync(
    childFile,
    jsonl(
      {
        type: 'message',
        id: 'du2',
        timestamp: '2026-01-01T00:00:20.000Z',
        message: {
          role: 'user',
          content: buildRevivalPrompt({ runId: 'edit-old', sessionFile: childFile, message: 'Next edit' })
        }
      },
      {
        type: 'message',
        id: 'da2',
        timestamp: '2026-01-01T00:00:21.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'edit-b',
              name: 'edit',
              arguments: { path: 'src/a.ts', edits: [{ oldText: 'two', newText: 'TWO' }] }
            }
          ]
        }
      },
      {
        type: 'message',
        id: 'dr2',
        timestamp: '2026-01-01T00:00:22.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'edit-b',
          toolName: 'edit',
          content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in src/a.ts.' }],
          details: { patch }
        }
      }
    )
  )
  const oldDir = makeAsyncFixture(t, 'edit-old', {
    sessionId: 's-resume-diff',
    toolCallId: 'tc-edit-old',
    state: 'complete',
    steps: [{ agent: 'worker', status: 'complete', sessionFile: childFile }]
  })
  const newDir = makeAsyncFixture(t, 'edit-new', {
    sessionId: 's-resume-diff',
    revivedFrom: 'edit-old',
    state: 'complete',
    steps: [{ agent: 'worker', status: 'complete', sessionFile: childFile }]
  })
  const proc = new ScriptedProc()
  proc.state = { thinkingLevel: 'medium', model: null }
  proc.messages = [
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tc-edit-old',
          name: 'subagent',
          arguments: { agent: 'worker', task: 'Edit initial', async: true }
        }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-edit-old',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'Async: worker' }],
      details: { mode: 'single', runId: 'edit-old', asyncId: 'edit-old', asyncDir: oldDir, results: [] }
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tc-edit-resume',
          name: 'subagent_resume',
          arguments: { id: 'edit-old', message: 'Next edit' }
        }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-edit-resume',
      toolName: 'subagent_resume',
      isError: false,
      content: [{ type: 'text', text: 'Revived run: edit-new' }],
      details: { mode: 'single', runId: 'edit-new', asyncId: 'edit-new', asyncDir: newDir, results: [] }
    }
  ]
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-resume-diff.json')) })
  ;(agent as any).store.upsert({
    sessionId: 's-resume-diff',
    cwd: fixture.root,
    sessionFile: fixture.parentSessionFile
  })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())
  await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  await agent.loadSession({ sessionId: 's-resume-diff', cwd: fixture.root, mcpServers: [] } as any)
  t.mock.timers.tick(0)
  await flush()
  const childIds = ['subagent:s-resume-diff:tc-edit-old:0', 'subagent:s-resume-diff:tc-edit-resume:0']
  assert.deepEqual([...new Set(subagentUpdates(conn).map(update => update.sessionId))], childIds)
  for (const [index, id] of childIds.entries()) {
    assert.deepEqual(
      finalSessionMessages(conn.updates, id).map(message => message.text),
      [index === 0 ? 'Edit initial' : 'Next edit']
    )
    const childWire = childUpdates(conn, id)
    const edits = childWire.filter(
      update => update.sessionUpdate === 'tool_call' && ['edit-a', 'edit-b'].includes(update.toolCallId)
    )
    const diffs = childWire.filter(
      update => update.sessionUpdate === 'tool_call_update' && update.content?.[0]?.type === 'diff'
    )
    for (const updates of [edits, diffs]) {
      assert.deepEqual(
        updates.map(update => update.toolCallId),
        [index === 0 ? 'edit-a' : 'edit-b']
      )
    }
  }
  assert.equal(countParentWindowEntries(conn, 's-resume-diff', childIds).total, 2)
  assert.equal(JSON.stringify(conn.updates).includes('reviving a previous subagent'), false)
})

test('component: child metadata cards stay isolated per child and only update when visible values change', async t => {
  const fixture = makeFixture(t, 'parent-meta')
  const childA = writeChildFile(fixture, 'meta-a.jsonl', [
    { type: 'message', id: 'ua', timestamp: '2026-01-01T00:00:12.000Z', message: { role: 'user', content: 'Task A' } }
  ])
  const childB = writeChildFile(fixture, 'meta-b.jsonl', [
    { type: 'message', id: 'ub', timestamp: '2026-01-01T00:00:12.000Z', message: { role: 'user', content: 'Task B' } }
  ])
  const runDir = makeAsyncFixture(t, 'meta-run', {
    sessionId: 'parent-meta',
    toolCallId: 'tc-par',
    state: 'running',
    steps: [
      {
        agent: 'worker-a',
        status: 'running',
        sessionFile: childA,
        resolvedModel: { provider: 'anthropic', model: 'opus' },
        tokens: { input: 1, output: 1, total: 2, window: 100 },
        contextLimit: 200_000,
        lastActivityAt: 1_000
      },
      {
        agent: 'worker-b',
        status: 'running',
        sessionFile: childB,
        resolvedModel: { provider: 'google', model: 'gemini' },
        tokens: { input: 1, output: 1, total: 2, window: 200 },
        contextLimit: 1_000_000,
        lastActivityAt: 1_000
      }
    ]
  })
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-meta',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentNow: () => 1_000,
    subagentPollIntervalMs: 1_000
  })
  t.mock.timers.enable({ apis: ['setInterval'] })
  t.after(() => session.dispose())

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-par',
    toolName: 'subagent',
    args: {
      tasks: [
        { agent: 'worker-a', task: 'Task A' },
        { agent: 'worker-b', task: 'Task B' }
      ],
      async: true
    }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-par',
    toolName: 'subagent',
    result: {
      content: [{ type: 'text', text: 'started' }],
      details: { mode: 'single', runId: 'meta-run', asyncId: 'meta-run', asyncDir: runDir, results: [] }
    }
  })
  await flush()

  const childAId = 'subagent:parent-meta:tc-par:0'
  const childBId = 'subagent:parent-meta:tc-par:1'
  const metadataUpdates = (childId: string) =>
    childUpdates(conn, childId).filter((update: any) =>
      String(update.toolCallId ?? '').startsWith('subagent-metadata:')
    )
  const metaA = metadataUpdates(childAId)
  const metaB = metadataUpdates(childBId)
  assert.equal(metaA.length, 1)
  assert.equal(metaB.length, 1)
  assert.equal(metaA[0].sessionUpdate, 'tool_call')
  assert.equal(metaA[0].toolCallId, `subagent-metadata:${childAId}`)
  assert.equal(metaA[0].content[0].content.text, 'Model: anthropic/opus\nContext: 100 / 200000 tokens')
  assert.equal(metaB[0].toolCallId, `subagent-metadata:${childBId}`)
  assert.equal(metaB[0].content[0].content.text, 'Model: google/gemini\nContext: 200 / 1000000 tokens')
  assert.equal(
    childUpdates(conn, childAId).some((update: any) => update.toolCallId === `subagent-metadata:${childBId}`),
    false
  )
  assert.equal(
    childUpdates(conn, childBId).some((update: any) => update.toolCallId === `subagent-metadata:${childAId}`),
    false
  )

  // Unchanged polls must not emit duplicate metadata updates.
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(metadataUpdates(childAId).length, 1)
  assert.equal(metadataUpdates(childBId).length, 1)

  writeFileSync(
    join(runDir, 'status.json'),
    JSON.stringify({
      runId: 'meta-run',
      sessionId: 'parent-meta',
      toolCallId: 'tc-par',
      state: 'running',
      steps: [
        {
          agent: 'worker-a',
          status: 'running',
          sessionFile: childA,
          resolvedModel: { provider: 'openai', model: 'gpt' },
          tokens: { input: 2, output: 2, total: 4, window: 150 },
          contextLimit: 200_000,
          lastActivityAt: 2_000
        },
        {
          agent: 'worker-b',
          status: 'running',
          sessionFile: childB,
          resolvedModel: { provider: 'google', model: 'gemini' },
          tokens: { input: 1, output: 1, total: 2, window: 200 },
          contextLimit: 1_000_000,
          lastActivityAt: 1_000
        }
      ]
    })
  )
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(metadataUpdates(childAId).length, 2)
  assert.equal(metadataUpdates(childAId)[1].sessionUpdate, 'tool_call_update')
  assert.equal(metadataUpdates(childAId)[1].content[0].content.text, 'Model: openai/gpt\nContext: 150 / 200000 tokens')
  assert.equal(metadataUpdates(childBId).length, 1)

  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(metadataUpdates(childAId).length, 2)
  assert.equal(metadataUpdates(childBId).length, 1)
})

test('component: replayed child sessions expose JSONL-derived metadata cards after registration', async t => {
  const fixture = makeFixture(t, 's-meta-load')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const childFile = writeChildFile(fixture, 'meta-child.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Meta task' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: {
        role: 'assistant',
        provider: 'anthropic',
        model: 'claude-sonnet',
        usage: { input: 1_000, cacheRead: 250, output: 20 },
        content: [{ type: 'text', text: 'Meta reply' }]
      }
    },
    {
      type: 'message',
      id: 'a2',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: { role: 'assistant', model: '', usage: { input: 99, cacheRead: 1 }, content: [] }
    }
  ])
  const proc = new ScriptedProc()
  proc.state = { thinkingLevel: 'medium', model: null }
  proc.messages = [
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-sub', name: 'subagent', arguments: { agent: 'scout', task: 'Meta task' } }]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-sub',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'Meta reply' }],
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'scout', sessionFile: childFile, exitCode: 0, finalOutput: 'Meta reply' }]
      }
    }
  ]
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-meta-load.json')) })
  ;(agent as any).store.upsert({ sessionId: 's-meta-load', cwd: fixture.root, sessionFile: fixture.parentSessionFile })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  await agent.loadSession({ sessionId: 's-meta-load', cwd: fixture.root, mcpServers: [] } as any)
  const childId = 'subagent:s-meta-load:tc-sub:0'
  const updates = conn.updates.map(({ sessionId, update }) => ({ sessionId, update: update as any }))
  const announceAt = updates.findIndex(
    ({ sessionId, update }) =>
      sessionId === 's-meta-load' && update.sessionUpdate === 'subagent_update' && update.sessionId === childId
  )
  const metadataAt = updates.findIndex(
    ({ sessionId, update }) =>
      sessionId === childId &&
      update.toolCallId === `subagent-metadata:${childId}` &&
      update.sessionUpdate === 'tool_call'
  )
  const transcriptAt = updates.findIndex(
    ({ sessionId, update }) => sessionId === childId && update.sessionUpdate === 'session_message'
  )
  assert.ok(announceAt >= 0 && metadataAt > announceAt && transcriptAt > metadataAt)
  const metadataCard = updates[metadataAt]!.update
  assert.equal(metadataCard.title, 'Model and context · anthropic/claude-sonnet · 1250 tokens')
  assert.equal(
    metadataCard.content[0].content.text,
    'Model: anthropic/claude-sonnet\nContext: 1250 tokens (window unknown)'
  )
  assert.equal(
    updates.some(
      ({ sessionId, update }) =>
        sessionId === childId &&
        update.toolCallId === `subagent-metadata:${childId}` &&
        update.sessionUpdate === 'tool_call_update'
    ),
    false
  )

  assert.equal(
    updates.some(({ sessionId, update }) => sessionId === childId && update.sessionUpdate === 'config_option_update'),
    false
  )

  t.mock.timers.tick(0)
  await flush()
  const metadataAfterResume = conn.updates.filter(
    ({ sessionId, update }) => sessionId === childId && (update as any).toolCallId === `subagent-metadata:${childId}`
  )
  assert.equal(metadataAfterResume.length, 1)
  const footerAfterResume = conn.updates.filter(
    ({ sessionId, update }) => sessionId === childId && update.sessionUpdate === 'config_option_update'
  )
  assert.equal(footerAfterResume.length, 1)
  assert.deepEqual(
    (footerAfterResume[0]!.update as any).configOptions.map((option: any) => option.options[0].name),
    ['Context: 1.3k tokens', 'Model: anthropic/claude-sonnet']
  )
})

test('component: child footer config options stay formatted, deduped by display value and isolated per child', async t => {
  const fixture = makeFixture(t, 'parent-footer')
  const childA = writeChildFile(fixture, 'footer-a.jsonl', [
    { type: 'message', id: 'ua', timestamp: '2026-01-01T00:00:12.000Z', message: { role: 'user', content: 'Task A' } }
  ])
  const childB = writeChildFile(fixture, 'footer-b.jsonl', [
    { type: 'message', id: 'ub', timestamp: '2026-01-01T00:00:12.000Z', message: { role: 'user', content: 'Task B' } }
  ])
  const runDir = makeAsyncFixture(t, 'footer-run', {
    sessionId: 'parent-footer',
    toolCallId: 'tc-footer',
    state: 'running',
    steps: [
      {
        agent: 'worker-a',
        status: 'running',
        sessionFile: childA,
        resolvedModel: { provider: 'anthropic', model: 'opus' },
        tokens: { input: 1, output: 1, total: 2, window: 1_200 },
        contextLimit: 200_000,
        lastActivityAt: 1_000
      },
      {
        agent: 'worker-b',
        status: 'running',
        sessionFile: childB,
        resolvedModel: { provider: 'google', model: 'gemini' },
        tokens: { input: 1, output: 1, total: 2, window: 200 },
        contextLimit: 1_000_000,
        lastActivityAt: 1_000
      }
    ]
  })
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-footer',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentNow: () => 1_000,
    subagentPollIntervalMs: 1_000
  })
  t.mock.timers.enable({ apis: ['setInterval'] })
  t.after(() => session.dispose())

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-footer',
    toolName: 'subagent',
    args: {
      tasks: [
        { agent: 'worker-a', task: 'Task A' },
        { agent: 'worker-b', task: 'Task B' }
      ],
      async: true
    }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-footer',
    toolName: 'subagent',
    result: {
      content: [{ type: 'text', text: 'started' }],
      details: { mode: 'single', runId: 'footer-run', asyncId: 'footer-run', asyncDir: runDir, results: [] }
    }
  })
  await flush()

  const childAId = 'subagent:parent-footer:tc-footer:0'
  const childBId = 'subagent:parent-footer:tc-footer:1'
  const footerUpdates = (childId: string) =>
    childUpdates(conn, childId).filter(update => update.sessionUpdate === 'config_option_update')
  const registerAt = (childId: string) =>
    conn.updates.findIndex(
      ({ sessionId, update }) =>
        sessionId === 'parent-footer' &&
        update.sessionUpdate === 'subagent_update' &&
        (update as any).sessionId === childId
    )
  const exactFooterA = () =>
    conn.updates.findIndex(
      ({ sessionId, update }) => sessionId === childAId && update.sessionUpdate === 'config_option_update'
    )

  assert.equal(footerUpdates(childAId).length, 1)
  assert.equal(footerUpdates(childBId).length, 1)
  const optionsA = (footerUpdates(childAId)[0]!.configOptions ?? []) as any[]
  const optionsB = (footerUpdates(childBId)[0]!.configOptions ?? []) as any[]
  assert.equal(optionsA.length, 2)
  assert.equal(optionsA[0].type, 'select')
  assert.equal(optionsA[0].id, SUBAGENT_FOOTER_CONTEXT_CONFIG_ID)
  assert.equal(optionsA[0].name, 'Context')
  assert.equal(optionsA[0].options.length, 1)
  assert.equal(optionsA[0].options[0].value, optionsA[0].currentValue)
  assert.equal(optionsA[0].options[0].name, 'Context: 1.2k / 200k tokens')
  assert.equal(optionsA[1].type, 'select')
  assert.equal(optionsA[1].id, SUBAGENT_FOOTER_MODEL_CONFIG_ID)
  assert.equal(optionsA[1].name, 'Model')
  assert.equal(optionsA[1].options.length, 1)
  assert.equal(optionsA[1].options[0].value, optionsA[1].currentValue)
  assert.equal(optionsA[1].options[0].name, 'Model: anthropic/opus')
  assert.deepEqual(
    optionsB.map((option: any) => option.options[0].name),
    ['Context: 200 / 1m tokens', 'Model: google/gemini']
  )
  assert.equal(optionsA[0].options[0].value, optionsB[0].options[0].value)
  assert.equal(optionsA[1].options[0].value, optionsB[1].options[0].value)

  // Each child only receives its own footer, and the parent keeps its own configuration and usage.
  assert.equal(
    childUpdates(conn, childAId).some(update => JSON.stringify(update).includes('gemini')),
    false
  )
  assert.equal(
    childUpdates(conn, childBId).some(update => JSON.stringify(update).includes('opus')),
    false
  )
  assert.equal(
    conn.updates.some(
      ({ sessionId, update }) => sessionId === 'parent-footer' && update.sessionUpdate === 'config_option_update'
    ),
    false
  )
  assert.equal(
    childUpdates(conn, childAId).some(update => update.sessionUpdate === 'usage_update'),
    false
  )
  assert.equal(
    childUpdates(conn, childAId).some(
      update => update.sessionUpdate === 'tool_call' && update.toolCallId === `subagent-metadata:${childAId}`
    ),
    true
  )
  assert.ok(registerAt(childAId) >= 0 && exactFooterA() > registerAt(childAId))

  // Unchanged polls do not duplicate either footer.
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(footerUpdates(childAId).length, 1)
  assert.equal(footerUpdates(childBId).length, 1)

  const writeStatus = (windowA: number, activity: number) =>
    writeFileSync(
      join(runDir, 'status.json'),
      JSON.stringify({
        runId: 'footer-run',
        sessionId: 'parent-footer',
        toolCallId: 'tc-footer',
        state: 'running',
        steps: [
          {
            agent: 'worker-a',
            status: 'running',
            sessionFile: childA,
            resolvedModel: { provider: 'anthropic', model: 'opus' },
            tokens: { input: 1, output: 1, total: 2, window: windowA },
            contextLimit: 200_000,
            lastActivityAt: activity
          },
          {
            agent: 'worker-b',
            status: 'running',
            sessionFile: childB,
            resolvedModel: { provider: 'google', model: 'gemini' },
            tokens: { input: 1, output: 1, total: 2, window: 200 },
            contextLimit: 1_000_000,
            lastActivityAt: 1_000
          }
        ]
      })
    )

  // A change hidden by display rounding updates the card but not the footer.
  writeStatus(1_240, 2_000)
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(footerUpdates(childAId).length, 1)
  assert.equal(
    childUpdates(conn, childAId).filter(
      update => update.sessionUpdate === 'tool_call_update' && update.toolCallId === `subagent-metadata:${childAId}`
    ).length,
    1
  )

  // A visible display change sends the complete array again for that child only.
  writeStatus(1_300, 3_000)
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(footerUpdates(childAId).length, 2)
  assert.equal(footerUpdates(childBId).length, 1)
  const latestA = (footerUpdates(childAId)[1]!.configOptions ?? []) as any[]
  assert.equal(latestA.length, 2)
  assert.deepEqual(
    latestA.map((option: any) => option.options[0].name),
    ['Context: 1.3k / 200k tokens', 'Model: anthropic/opus']
  )
})

test('component: child footer waits for trusted metadata before sending unknown placeholders', async t => {
  const fixture = makeFixture(t, 'parent-footer-wait')
  const runDir = makeAsyncFixture(t, 'wait-run', {
    sessionId: 'parent-footer-wait',
    toolCallId: 'tc-wait',
    state: 'running',
    steps: [{ agent: 'worker', status: 'running', lastActivityAt: 1_000 }]
  })
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-footer-wait',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentNow: () => 1_000,
    subagentPollIntervalMs: 1_000
  })
  t.mock.timers.enable({ apis: ['setInterval'] })
  t.after(() => session.dispose())

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-wait',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Wait', async: true }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-wait',
    toolName: 'subagent',
    result: {
      content: [{ type: 'text', text: 'started' }],
      details: { mode: 'single', runId: 'wait-run', asyncId: 'wait-run', asyncDir: runDir, results: [] }
    }
  })
  await flush()

  const childId = 'subagent:parent-footer-wait:tc-wait:0'
  const footers = () => childUpdates(conn, childId).filter(update => update.sessionUpdate === 'config_option_update')
  assert.equal(
    childUpdates(conn, childId).some(
      update => update.sessionUpdate === 'tool_call' && update.toolCallId === `subagent-metadata:${childId}`
    ),
    true
  )
  assert.equal(footers().length, 0)

  writeFileSync(
    join(runDir, 'status.json'),
    JSON.stringify({
      runId: 'wait-run',
      sessionId: 'parent-footer-wait',
      toolCallId: 'tc-wait',
      state: 'running',
      steps: [
        {
          agent: 'worker',
          status: 'running',
          tokens: { input: 1, output: 0, total: 1, window: 900 },
          lastActivityAt: 2_000
        }
      ]
    })
  )
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(footers().length, 1)
  assert.deepEqual(
    ((footers()[0]!.configOptions ?? []) as any[]).map((option: any) => option.options[0].name),
    ['Context: 900 tokens', 'Model: unknown']
  )
})

test('component: online connectPiAcpAgent defers child footers until after the load response', async t => {
  const fixture = makeFixture(t, 's-online-footer')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const completedChildFile = writeChildFile(fixture, 'online-done.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Done task' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: {
        role: 'assistant',
        provider: 'anthropic',
        model: 'claude-sonnet',
        usage: { input: 1_000, cacheRead: 200, output: 20 },
        content: [{ type: 'text', text: 'Done reply' }]
      }
    }
  ])
  const runDir = makeAsyncFixture(t, 'online-run', {
    sessionId: fixture.parentSessionFile,
    toolCallId: 'tc-running',
    state: 'running',
    steps: [
      {
        index: 0,
        agent: 'worker',
        status: 'running',
        resolvedModel: { provider: 'openai', model: 'gpt-5' },
        tokens: { input: 1, output: 1, total: 2, window: 3_200 },
        contextLimit: 1_000_000,
        lastActivityAt: 1_000
      }
    ]
  })
  const proc = new ScriptedProc()
  proc.state = { thinkingLevel: 'medium', model: null }
  proc.messages = [
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'tc-done', name: 'subagent', arguments: { agent: 'scout', task: 'Done task' } },
        {
          type: 'toolCall',
          id: 'tc-running',
          name: 'subagent',
          arguments: { agent: 'worker', task: 'Running task', async: true }
        }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-done',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'Done reply' }],
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            agent: 'scout',
            status: 'complete',
            sessionFile: completedChildFile,
            contextLimit: 200_000,
            exitCode: 0,
            finalOutput: 'Done reply'
          }
        ]
      }
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-running',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'started' }],
      details: { mode: 'single', runId: 'online-run', asyncId: 'online-run', asyncDir: runDir, results: [] }
    }
  ]
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })

  const frames: any[] = []
  let pendingLine = ''
  const tap = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pendingLine += new TextDecoder().decode(chunk)
      for (;;) {
        const index = pendingLine.indexOf('\n')
        if (index < 0) break
        const line = pendingLine.slice(0, index).trim()
        pendingLine = pendingLine.slice(index + 1)
        if (line) frames.push(JSON.parse(line))
      }
      controller.enqueue(chunk)
    }
  })
  const toAgent = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      t.after(() => controller.terminate())
    }
  })
  const toClient = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      t.after(() => controller.terminate())
    }
  })
  const tapped = toClient.readable.pipeThrough(tap)
  const { agent } = connectPiAcpAgent(ndJsonStream(toClient.writable, toAgent.readable), client => {
    const a = new PiAcpAgent(client)
    Object.defineProperty(a, 'store', {
      value: new SessionStore(join(fixture.root, 'map-online-footer.json'))
    })
    ;(a as any).store.upsert({
      sessionId: 's-online-footer',
      cwd: fixture.root,
      sessionFile: fixture.parentSessionFile
    })
    return a
  })
  t.after(() => agent.dispose())
  const peer = createClientApp()
    .onNotification(methods.client.session.update, () => {})
    .connect(ndJsonStream(toAgent.writable, tapped)).agent

  await peer.request<any>(methods.agent.initialize, {
    protocolVersion: 1,
    clientCapabilities: { subagents: {} }
  })
  await peer.request<any>(methods.agent.session.load, {
    sessionId: 's-online-footer',
    cwd: fixture.root,
    mcpServers: []
  })
  const isResponse = (frame: any) => !('method' in frame) && 'id' in frame
  const isConfigUpdate = (frame: any) =>
    frame.method === methods.client.session.update && frame.params?.update?.sessionUpdate === 'config_option_update'
  const responseIndexes = frames.flatMap((frame, index) => (isResponse(frame) ? [index] : []))
  const loadResponseAt = responseIndexes[responseIndexes.length - 1] ?? -1
  assert.ok(loadResponseAt >= 0)
  assert.equal(
    frames.filter(isConfigUpdate).length,
    0,
    'replayed history and pre-response frames must not contain child footers'
  )

  t.mock.timers.tick(0)
  for (let i = 0; i < 100 && frames.filter(isConfigUpdate).length < 2; i++) await flush()

  const doneId = 'subagent:s-online-footer:tc-done:0'
  const runningId = 'subagent:s-online-footer:tc-running:0'
  const footerFrames = (childId: string) =>
    frames
      .map((frame, index) => ({ frame, index }))
      .filter(
        ({ frame }) =>
          frame.method === methods.client.session.update &&
          frame.params?.sessionId === childId &&
          frame.params?.update?.sessionUpdate === 'config_option_update'
      )
  const registerAt = (childId: string) =>
    frames.findIndex(
      frame =>
        frame.method === methods.client.session.update &&
        frame.params?.sessionId === 's-online-footer' &&
        frame.params?.update?.sessionUpdate === 'subagent_update' &&
        frame.params?.update?.sessionId === childId
    )
  const names = (entry: { frame: any }) =>
    (entry.frame.params.update.configOptions as any[]).map(option => option.options[0].name)

  assert.ok(frames.filter(isConfigUpdate).every(frame => frames.indexOf(frame) > loadResponseAt))
  const doneFooters = footerFrames(doneId)
  const runningFooters = footerFrames(runningId)
  assert.equal(doneFooters.length, 1)
  assert.equal(runningFooters.length, 1)
  assert.deepEqual(names(doneFooters[0]!), ['Context: 1.2k / 200k tokens', 'Model: anthropic/claude-sonnet'])
  assert.deepEqual(names(runningFooters[0]!), ['Context: 3.2k / 1m tokens', 'Model: openai/gpt-5'])
  assert.ok(registerAt(doneId) >= 0 && registerAt(doneId) < doneFooters[0]!.index)
  assert.ok(registerAt(runningId) >= 0 && registerAt(runningId) < runningFooters[0]!.index)
  assert.ok(doneFooters[0]!.index > loadResponseAt && runningFooters[0]!.index > loadResponseAt)
  assert.equal(
    frames.some(
      frame =>
        frame.method === methods.client.session.update &&
        frame.params?.sessionId === 's-online-footer' &&
        frame.params?.update?.sessionUpdate === 'config_option_update'
    ),
    false
  )
})

test('component: live child edit becomes a native diff while write keeps its content preview', async t => {
  const fixture = makeFixture(t, 'parent-edit-live')
  const patch = '--- src/a.ts\n+++ src/a.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n'
  const childFile = writeChildFile(fixture, 'edit-live.jsonl', [
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'edit-1',
            name: 'edit',
            arguments: { path: 'src/a.ts', edits: [{ oldText: 'two', newText: 'TWO' }] }
          },
          {
            type: 'toolCall',
            id: 'write-1',
            name: 'write',
            arguments: { path: 'src/out.ts', content: 'export const x = 1\n' }
          }
        ]
      }
    },
    {
      type: 'message',
      id: 'r1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'edit-1',
        toolName: 'edit',
        content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in src/a.ts.' }],
        details: { patch }
      }
    },
    {
      type: 'message',
      id: 'r2',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'write-1',
        toolName: 'write',
        content: [{ type: 'text', text: 'Successfully wrote to src/out.ts' }]
      }
    }
  ])
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-edit-live',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())

  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-edit-live',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Edit' }
  })
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 'tc-edit-live',
    partialResult: {
      details: {
        mode: 'single',
        progress: [{ index: 0, agent: 'worker', status: 'running', sessionFile: childFile }]
      }
    }
  })
  await flush()
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-edit-live',
    toolName: 'subagent',
    result: {
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            agent: 'worker',
            status: 'complete',
            sessionFile: childFile,
            exitCode: 0,
            finalOutput: 'Done'
          }
        ]
      }
    }
  })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()

  const childId = 'subagent:parent-edit-live:tc-edit-live:0'
  const updates = childUpdates(conn, childId)
  const editUpdates = updates.filter(
    update => update.sessionUpdate === 'tool_call_update' && (update as any).toolCallId === 'edit-1'
  )
  assert.equal(editUpdates.length, 1)
  assert.deepEqual((editUpdates[0] as any).content, [
    {
      type: 'diff',
      path: `${fixture.workCwd}/src/a.ts`,
      oldText: 'one\ntwo\nthree\n',
      newText: 'one\nTWO\nthree\n'
    }
  ])
  const writeUpdate = updates.find(
    update => update.sessionUpdate === 'tool_call_update' && (update as any).toolCallId === 'write-1'
  ) as any
  assert.equal(writeUpdate?.content?.[0]?.type, 'content')
  assert.match(writeUpdate?.content?.[0]?.content?.text, /Written content \(not a diff\): src\/out\.ts/)
  const parentEdits = conn.updates
    .filter(({ sessionId }) => sessionId === 'parent-edit-live')
    .flatMap(({ update }) => (Array.isArray((update as any).content) ? (update as any).content : []))
  assert.equal(
    parentEdits.some((item: any) => item.type === 'diff'),
    false
  )
})

test('component: replaying a loaded child session reproduces the same edit diff once', async t => {
  const fixture = makeFixture(t, 's-edit-load')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const patch = '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n'
  const childFile = writeChildFile(fixture, 'edit-load.jsonl', [
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'edit-load-1',
            name: 'edit',
            arguments: { path: 'src/a.ts' }
          }
        ]
      }
    },
    {
      type: 'message',
      id: 'r1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'edit-load-1',
        toolName: 'edit',
        content: [{ type: 'text', text: 'done' }],
        details: { patch }
      }
    }
  ])
  const proc = new ScriptedProc()
  proc.state = { thinkingLevel: 'medium', model: null }
  proc.messages = [
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tc-edit-load',
          name: 'subagent',
          arguments: { agent: 'worker', task: 'Edit replay' }
        }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-edit-load',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'Done' }],
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            agent: 'worker',
            status: 'complete',
            sessionFile: childFile,
            exitCode: 0,
            finalOutput: 'Done'
          }
        ]
      }
    }
  ]
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-edit-load.json')) })
  ;(agent as any).store.upsert({ sessionId: 's-edit-load', cwd: fixture.root, sessionFile: fixture.parentSessionFile })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  await agent.loadSession({ sessionId: 's-edit-load', cwd: fixture.root, mcpServers: [] } as any)
  const childId = 'subagent:s-edit-load:tc-edit-load:0'
  const editUpdates = () =>
    conn.updates.filter(
      ({ sessionId, update }) =>
        sessionId === childId &&
        update.sessionUpdate === 'tool_call_update' &&
        (update as any).toolCallId === 'edit-load-1'
    )
  assert.equal(editUpdates().length, 1)
  assert.deepEqual((editUpdates()[0]!.update as any).content, [
    {
      type: 'diff',
      path: `${fixture.workCwd}/src/a.ts`,
      oldText: 'a\n',
      newText: 'b\n'
    }
  ])

  t.mock.timers.tick(0)
  await flush()
  assert.equal(editUpdates().length, 1)
})

test('component: child fallback edit result without a trusted call path stays text', async t => {
  const fixture = makeFixture(t, 'parent-edit-fallback')
  const patch = '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n'
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-edit-fallback',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())

  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-edit-fallback',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Fallback edit' }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-edit-fallback',
    toolName: 'subagent',
    result: {
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            agent: 'worker',
            status: 'complete',
            cwd: fixture.workCwd,
            messages: [
              {
                role: 'toolResult',
                toolCallId: 'edit-no-call',
                toolName: 'edit',
                content: [{ type: 'text', text: 'edit fallback text' }],
                details: { patch }
              }
            ]
          }
        ]
      }
    }
  })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()

  const childId = 'subagent:parent-edit-fallback:tc-edit-fallback:0'
  const updates = childUpdates(conn, childId)
  assert.equal(
    updates.some(
      update =>
        update.sessionUpdate === 'tool_call_update' &&
        Array.isArray(update.content) &&
        update.content.some((item: any) => item.type === 'diff')
    ),
    false
  )
  const update = updates.find(
    candidate => candidate.sessionUpdate === 'tool_call_update' && (candidate as any).toolCallId === 'edit-no-call'
  ) as any
  assert.equal(update?.content?.[0]?.content?.text, 'edit fallback text')
})

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function writeEvidenceChildEntries(options: {
  sessionId: string
  cwd: string
  firstContent: string
  secondContent: string
}): unknown[] {
  const path = 'src/out.ts'
  const resolvedPath = `${options.cwd}/${path}`
  const patch = `--- ${resolvedPath}\n+++ ${resolvedPath}\n@@ -1,1 +1,1 @@\n-${options.firstContent.replace(/\n$/, '')}\n+${options.secondContent.replace(/\n$/, '')}\n`
  return [
    {
      type: 'message',
      id: 'a1',
      parentId: null,
      timestamp: '2026-01-01T00:00:11.000Z',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'write-create',
            name: 'write',
            arguments: { path, content: options.firstContent }
          }
        ]
      }
    },
    {
      type: 'custom',
      id: 'e1',
      parentId: 'a1',
      timestamp: '2026-01-01T00:00:12.000Z',
      customType: 'write-evidence',
      data: {
        version: 1,
        sessionId: options.sessionId,
        toolCallId: 'write-create',
        path,
        resolvedPath,
        kind: 'create',
        inputDigest: sha256Text(options.firstContent),
        newText: options.firstContent
      }
    },
    {
      type: 'message',
      id: 'r1',
      parentId: 'e1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'write-create',
        toolName: 'write',
        content: [{ type: 'text', text: `Successfully wrote to ${path}` }]
      }
    },
    {
      type: 'message',
      id: 'a2',
      parentId: 'r1',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'write-update',
            name: 'write',
            arguments: { path, content: options.secondContent }
          }
        ]
      }
    },
    {
      type: 'custom',
      id: 'e2',
      parentId: 'a2',
      timestamp: '2026-01-01T00:00:15.000Z',
      customType: 'write-evidence',
      data: {
        version: 1,
        sessionId: options.sessionId,
        toolCallId: 'write-update',
        path,
        resolvedPath,
        kind: 'update',
        inputDigest: sha256Text(options.secondContent),
        patch
      }
    },
    {
      type: 'message',
      id: 'r2',
      parentId: 'e2',
      timestamp: '2026-01-01T00:00:16.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'write-update',
        toolName: 'write',
        content: [{ type: 'text', text: `Successfully wrote to ${path}` }]
      }
    }
  ]
}

test('component: live child write evidence renders create and update diffs with one parent entry', async t => {
  const fixture = makeFixture(t, 'parent-write-diff-live')
  const childName = 'write-diff-live.jsonl'
  const childFile = writeChildFile(
    fixture,
    childName,
    writeEvidenceChildEntries({
      sessionId: `child-${childName}`,
      cwd: fixture.workCwd,
      firstContent: 'export const a = 1\n',
      secondContent: 'export const a = 2\n'
    })
  )
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 'parent-write-diff-live',
    cwd: fixture.workCwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsSubagents: true,
    sessionFile: fixture.parentSessionFile,
    subagentPollIntervalMs: 60_000
  })
  t.after(() => session.dispose())

  const turn = session.prompt('go')
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-write-live',
    toolName: 'subagent',
    args: { agent: 'worker', task: 'Write' }
  })
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 'tc-write-live',
    partialResult: {
      details: {
        mode: 'single',
        progress: [{ index: 0, agent: 'worker', status: 'running', sessionFile: childFile }]
      }
    }
  })
  await flush()
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-write-live',
    toolName: 'subagent',
    result: {
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            agent: 'worker',
            status: 'complete',
            sessionFile: childFile,
            exitCode: 0,
            finalOutput: 'Done'
          }
        ]
      }
    }
  })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
  await flush()

  const childId = 'subagent:parent-write-diff-live:tc-write-live:0'
  const updates = childUpdates(conn, childId)
  const byToolCall = (toolCallId: string) =>
    updates.find(update => update.sessionUpdate === 'tool_call_update' && update.toolCallId === toolCallId) as any
  assert.deepEqual(byToolCall('write-create').content, [
    {
      type: 'diff',
      path: `${fixture.workCwd}/src/out.ts`,
      oldText: null,
      newText: 'export const a = 1\n'
    }
  ])
  assert.deepEqual(byToolCall('write-update').content, [
    {
      type: 'diff',
      path: `${fixture.workCwd}/src/out.ts`,
      oldText: 'export const a = 1\n',
      newText: 'export const a = 2\n'
    }
  ])
  assert.equal(
    updates.filter(update => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'write-create')
      .length,
    1
  )
  assert.equal(
    conn.updates
      .filter(({ sessionId }) => sessionId === 'parent-write-diff-live')
      .flatMap(({ update }) => (Array.isArray((update as any).content) ? (update as any).content : []))
      .some((item: any) => item.type === 'diff'),
    false
  )
  assert.equal(countParentWindowEntries(conn, 'parent-write-diff-live', [childId]).total, 1)
})

test('component: loading a child session replays write evidence diffs once without new parent entries', async t => {
  const fixture = makeFixture(t, 's-write-diff-load')
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const childName = 'write-diff-load.jsonl'
  const childFile = writeChildFile(
    fixture,
    childName,
    writeEvidenceChildEntries({
      sessionId: `child-${childName}`,
      cwd: fixture.workCwd,
      firstContent: 'export const a = 1\n',
      secondContent: 'export const a = 2\n'
    })
  )
  const proc = new ScriptedProc()
  proc.state = { thinkingLevel: 'medium', model: null }
  proc.messages = [
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tc-write-load',
          name: 'subagent',
          arguments: { agent: 'worker', task: 'Write replay' }
        }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-write-load',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'Done' }],
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            agent: 'worker',
            status: 'complete',
            sessionFile: childFile,
            exitCode: 0,
            finalOutput: 'Done'
          }
        ]
      }
    }
  ]
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new SessionStore(join(fixture.root, 'map-write-diff-load.json')) })
  ;(agent as any).store.upsert({
    sessionId: 's-write-diff-load',
    cwd: fixture.root,
    sessionFile: fixture.parentSessionFile
  })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.after(() => agent.dispose())
  await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as any)
  await agent.loadSession({ sessionId: 's-write-diff-load', cwd: fixture.root, mcpServers: [] } as any)

  const childId = 'subagent:s-write-diff-load:tc-write-load:0'
  const diffUpdates = () =>
    conn.updates.filter(
      ({ sessionId, update }) =>
        sessionId === childId &&
        update.sessionUpdate === 'tool_call_update' &&
        ['write-create', 'write-update'].includes((update as any).toolCallId) &&
        Array.isArray((update as any).content) &&
        (update as any).content.some((item: any) => item.type === 'diff')
    )
  assert.equal(diffUpdates().length, 2)
  const createUpdate = diffUpdates().find(({ update }) => (update as any).toolCallId === 'write-create')!.update as any
  const updateUpdate = diffUpdates().find(({ update }) => (update as any).toolCallId === 'write-update')!.update as any
  assert.deepEqual(createUpdate.content, [
    {
      type: 'diff',
      path: `${fixture.workCwd}/src/out.ts`,
      oldText: null,
      newText: 'export const a = 1\n'
    }
  ])
  assert.deepEqual(updateUpdate.content, [
    {
      type: 'diff',
      path: `${fixture.workCwd}/src/out.ts`,
      oldText: 'export const a = 1\n',
      newText: 'export const a = 2\n'
    }
  ])
  assert.equal(countParentWindowEntries(conn, 's-write-diff-load', [childId]).total, 1)
  t.mock.timers.tick(0)
  await flush()
  assert.equal(diffUpdates().length, 2)
  assert.equal(countParentWindowEntries(conn, 's-write-diff-load', [childId]).total, 1)
})

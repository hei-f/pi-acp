import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { client as createClientApp, methods, ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { connectPiAcpAgent } from '../../src/acp/connection.js'
import { PiAcpSession, SessionManager } from '../../src/acp/session.js'
import { SessionStore } from '../../src/acp/session-store.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'
import {
  NEUTRAL_DELEGATION_TEXT,
  RESERVED_DELEGATION_ID_PREFIX,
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
  assert.equal(parallelChildMessages[0]![0]!.text, 'Delegated  task')
  assert.equal(parallelChildMessages[1]![0]!.text, 'same')
  assert.notEqual(parallelParentMessages[0]!.messageId, parallelParentMessages[1]!.messageId)
  assert.equal(JSON.stringify(parallelParentMessages).includes('Delegated  task'), false)
  const firstChildUpdates = childUpdates(conn, childIds[0]!)
  assert.deepEqual(
    firstChildUpdates.map(update => update.sessionUpdate),
    ['session_message', 'agent_message_chunk', 'tool_call', 'tool_call_update']
  )
  assert.equal(firstChildUpdates[0].senderSessionId, 'parent-1')
  assert.equal(firstChildUpdates[0].recipientSessionId, childIds[0])
  assert.equal(firstChildUpdates[0].content[0].text, 'Delegated  task')
  assert.deepEqual(firstChildUpdates[2].locations, [{ path: join(fixture.workCwd, 'src/a.ts') }])
  assert.equal(firstChildUpdates[3].content[0].content.text, 'file contents')
  assert.equal(firstChildUpdates[3].rawOutput, undefined)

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
    args: { agent: 'worker', label: 'Late' }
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
        (update as any).content?.[0]?.content?.text === 'late contents'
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
    [NEUTRAL_DELEGATION_TEXT, NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(finalParentMessages[0]!.messageId, initialParentMessages[0]!.messageId)
  assert.equal(finalChildMessages[0]!.messageId, initialChildMessages[0]!.messageId)
  assert.notEqual(finalParentMessages[1]!.messageId, finalParentMessages[0]!.messageId)
  assert.notEqual(finalChildMessages[1]!.messageId, finalChildMessages[0]!.messageId)
  assert.equal(finalChildMessages[1]!.messageId.startsWith(`${RESERVED_DELEGATION_ID_PREFIX}${childId}:child:1`), true)
  assert.equal(
    finalParentMessages[1]!.messageId.startsWith(`${RESERVED_DELEGATION_ID_PREFIX}${childId}:parent:1`),
    true
  )
  assert.equal(finalChildMessages[1]!.senderMessageId, finalParentMessages[1]!.messageId)
  assert.equal(finalParentMessages[1]!.recipientMessageId, finalChildMessages[1]!.messageId)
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
  assert.equal(completedParentMessages.length, 2)
  assert.equal(
    completedParentMessages.every(message => message.text === NEUTRAL_DELEGATION_TEXT),
    true
  )
  const parentWire = JSON.stringify(
    conn.updates.filter(({ sessionId }) => sessionId === 'parent-late').map(({ update }) => update)
  )
  assert.equal(parentWire.includes('Late visible task'), false)
  assert.equal(parentWire.includes('Second visible task'), false)
  assert.equal(parentWire.includes('late contents'), false)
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
    args: { agent: 'worker', label: 'Hide' }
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
      message: { role: 'user', content: 'VISIBLE_TASK' }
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
  assert.equal(shownChildMessages[0]!.messageId, reservedChildMessageId)

  const hideProgress = {
    content: [{ type: 'text', text: 'running' }],
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'worker', status: 'running', task: '[prompt redacted]', sessionFile: childFile }]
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
        update.sessionUpdate === 'tool_call_update' && update.content?.[0]?.content?.text === 'Shown tool result'
    ),
    true
  )
  const parentAfterHide = finalSessionMessages(conn.updates, 'parent-hide').filter(
    message => message.recipientSessionId === childId
  )
  assert.equal(parentAfterHide.length, 1)
  const parentWireAfterHide = JSON.stringify(
    conn.updates.filter(({ sessionId }) => sessionId === 'parent-hide').map(({ update }) => update)
  )
  assert.equal(parentWireAfterHide.includes('VISIBLE_TASK'), false)
  assert.equal(parentWireAfterHide.includes('prompt redacted'), false)
  assert.equal(JSON.stringify(conn.updates).includes('prompt redacted'), false)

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
  assert.equal(finalChildMessages[1]!.senderMessageId, finalParentMessages[1]!.messageId)
  assert.equal(finalParentMessages[1]!.recipientMessageId, finalChildMessages[1]!.messageId)
  assert.deepEqual(
    finalParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT, NEUTRAL_DELEGATION_TEXT]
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
    [NEUTRAL_DELEGATION_TEXT, NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(childMessages[1]!.senderMessageId, parentMessages[1]!.messageId)
  assert.equal(parentMessages[1]!.recipientMessageId, childMessages[1]!.messageId)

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
        { agent: 'worker', task: 'same' },
        { agent: 'worker', task: 'same' }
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
          (update as any).content?.[0]?.content?.text === expectedOutput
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
    childMessages.some(u => u.sessionUpdate === 'session_message' && u.content[0].text === 'New session child task'),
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
    ['Child delegated task']
  )
  assert.deepEqual(
    replayedParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(replayedChildMessages[0]!.senderMessageId, replayedParentMessages[0]!.messageId)
  assert.equal(replayedParentMessages[0]!.recipientMessageId, replayedChildMessages[0]!.messageId)

  const child = updates.filter(({ sessionId }) => sessionId === childId).map(({ update }) => update)
  assert.equal(child.filter(update => update.sessionUpdate === 'session_message').length, 1)
  assert.equal(child.find(update => update.sessionUpdate === 'session_message').content[0].text, 'Child delegated task')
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
      update => update.sessionUpdate === 'session_message' && update.content[0].text === 'Fork child task'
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
      update => update.sessionUpdate === 'session_message' && update.content[0].text === 'Manager child task'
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
      update => update.sessionUpdate === 'session_message' && update.content[0].text === 'Manager child task'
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

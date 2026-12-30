import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { client as createClientApp, methods, ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { connectPiAcpAgent } from '../../src/acp/connection.js'
import { PiAcpSession } from '../../src/acp/session.js'
import { SUBAGENT_FOOTER_CONTEXT_CONFIG_ID, SUBAGENT_FOOTER_MODEL_CONFIG_ID } from '../../src/acp/subagent-metadata.js'
import { SessionStore } from '../../src/acp/session-store.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

const CONTEXT_VALUE_ID = 'context'
const MODEL_VALUE_ID = 'model'

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise<void>(resolve => setImmediate(resolve))
}

type Fixture = { root: string; parentSessionFile: string; sessionRoot: string; workCwd: string }

function makeFixture(t: TestContext, id: string): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-footer-verify-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sessions = join(root, 'sessions')
  mkdirSync(sessions, { recursive: true })
  const parentSessionFile = join(sessions, `2026_${id}.jsonl`)
  writeFileSync(
    parentSessionFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id,
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: root
    }) + '\n'
  )
  const sessionRoot = join(sessions, `2026_${id}`)
  mkdirSync(sessionRoot, { recursive: true })
  const workCwd = join(root, 'work')
  mkdirSync(workCwd)
  mkdirSync(join(root, '.pi'), { recursive: true })
  writeFileSync(join(root, '.pi', 'settings.json'), JSON.stringify({ quietStartup: true }))
  return { root, parentSessionFile, sessionRoot, workCwd }
}

function writeChildFile(fixture: Fixture, name: string, entries: unknown[] = []): string {
  const dir = join(fixture.sessionRoot, 'run-0')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  const lines = [
    {
      type: 'session',
      version: 3,
      id: `child-${name}`,
      timestamp: '2026-01-01T00:00:10.000Z',
      cwd: fixture.workCwd,
      parentSession: fixture.parentSessionFile
    },
    ...entries
  ]
  writeFileSync(file, lines.map(entry => JSON.stringify(entry) + '\n').join(''))
  return file
}

function makeAsyncFixture(t: TestContext, runId: string, status: Record<string, unknown>): string {
  const base = mkdtempSync(join(tmpdir(), 'pi-acp-footer-verify-async-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dir = join(base, runId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'status.json'), JSON.stringify({ runId, ...status }))
  return dir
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

class ScriptedProc extends FakePiRpcProcess {
  state: Record<string, unknown> = {}
  messages: unknown[] = []

  override async getState(): Promise<any> {
    return this.state
  }

  override async getMessages(): Promise<any> {
    return { messages: this.messages }
  }
}

function expectedOptions(contextLabel: string, modelLabel: string, agent: string): unknown[] {
  return [
    {
      type: 'select',
      id: SUBAGENT_FOOTER_CONTEXT_CONFIG_ID,
      name: 'Context',
      currentValue: CONTEXT_VALUE_ID,
      options: [{ value: CONTEXT_VALUE_ID, name: contextLabel }]
    },
    {
      type: 'select',
      id: SUBAGENT_FOOTER_MODEL_CONFIG_ID,
      name: 'Model',
      currentValue: MODEL_VALUE_ID,
      options: [{ value: MODEL_VALUE_ID, name: modelLabel }]
    },
    {
      type: 'select',
      id: 'subagent_type',
      name: 'Agent',
      currentValue: 'agent',
      options: [{ value: 'agent', name: `Agent: ${agent}` }]
    }
  ]
}

test('verify footer: visible-only dedup updates full arrays per child and leaves parent config untouched', async t => {
  const parentSessionId = 'verify-footer-live'
  const fixture = makeFixture(t, parentSessionId)
  const childA = writeChildFile(fixture, 'verify-a.jsonl', [
    {
      type: 'message',
      id: 'ua',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Task A' }
    }
  ])
  const childB = writeChildFile(fixture, 'verify-b.jsonl', [
    {
      type: 'message',
      id: 'ub',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Task B' }
    }
  ])
  const runId = 'verify-footer-run'
  const runDir = makeAsyncFixture(t, runId, {
    sessionId: parentSessionId,
    toolCallId: 'tc-verify-footer',
    state: 'running',
    steps: [
      {
        agent: 'worker-a',
        status: 'running',
        sessionFile: childA,
        resolvedModel: { provider: 'anthropic', model: 'opus' },
        tokens: { input: 1, output: 1, total: 2, window: 1_249 },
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
    sessionId: parentSessionId,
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

  const toolCallId = 'tc-verify-footer'
  proc.emit({
    type: 'tool_execution_start',
    toolCallId,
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
    toolCallId,
    toolName: 'subagent',
    result: {
      content: [{ type: 'text', text: 'started' }],
      details: { mode: 'single', runId, asyncId: runId, asyncDir: runDir, results: [] }
    }
  })
  await flush()

  const childAId = `subagent:${parentSessionId}:${toolCallId}:0`
  const childBId = `subagent:${parentSessionId}:${toolCallId}:1`
  const updatesFor = (sessionId: string) =>
    conn.updates.filter(({ sessionId: target }) => target === sessionId).map(({ update }) => update as any)
  const footersFor = (sessionId: string) =>
    updatesFor(sessionId).filter(update => update.sessionUpdate === 'config_option_update')
  const registerAt = (childId: string) =>
    conn.updates.findIndex(
      ({ sessionId, update }) =>
        sessionId === parentSessionId &&
        update.sessionUpdate === 'subagent_update' &&
        (update as any).sessionId === childId
    )
  const footerAt = (childId: string) =>
    conn.updates.findIndex(
      ({ sessionId, update }) => sessionId === childId && update.sessionUpdate === 'config_option_update'
    )

  assert.equal(footersFor(childAId).length, 1)
  assert.equal(footersFor(childBId).length, 1)
  assert.deepEqual(
    footersFor(childAId)[0]!.configOptions,
    expectedOptions('Context: 1.2k / 200k tokens', 'Model: anthropic/opus', 'worker-a')
  )
  assert.deepEqual(
    footersFor(childBId)[0]!.configOptions,
    expectedOptions('Context: 200 / 1m tokens', 'Model: google/gemini', 'worker-b')
  )
  assert.ok(registerAt(childAId) >= 0 && registerAt(childAId) < footerAt(childAId))
  assert.ok(registerAt(childBId) >= 0 && registerAt(childBId) < footerAt(childBId))
  assert.equal(
    updatesFor(childAId).some(update => update.sessionUpdate === 'usage_update'),
    false
  )
  assert.equal(
    updatesFor(childBId).some(update => update.sessionUpdate === 'usage_update'),
    false
  )
  assert.equal(
    updatesFor(parentSessionId).some(update => update.sessionUpdate === 'config_option_update'),
    false
  )
  assert.equal(JSON.stringify(updatesFor(childAId)).includes('gemini'), false)
  assert.equal(JSON.stringify(updatesFor(childBId)).includes('opus'), false)

  // 未变化的轮询不重复发送底栏。
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(footersFor(childAId).length, 1)
  assert.equal(footersFor(childBId).length, 1)

  const writeStatus = (windowA: number, activity: number) =>
    writeFileSync(
      join(runDir, 'status.json'),
      JSON.stringify({
        runId,
        sessionId: parentSessionId,
        toolCallId,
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

  // 内部数值变化但最终显示仍为 1.2k：不重发底栏。
  writeStatus(1_200, 2_000)
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(footersFor(childAId).length, 1)
  assert.equal(footersFor(childBId).length, 1)
  assert.equal(
    updatesFor(childAId).filter(
      update => update.sessionUpdate === 'tool_call_update' && update.toolCallId === `subagent-metadata:${childAId}`
    ).length,
    0
  )

  // 显示值从 1.2k 变为 1.3k：仅该子会话发送新的完整数组。
  writeStatus(1_250, 3_000)
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(footersFor(childAId).length, 2)
  assert.equal(footersFor(childBId).length, 1)
  assert.deepEqual(
    footersFor(childAId)[1]!.configOptions,
    expectedOptions('Context: 1.3k / 200k tokens', 'Model: anthropic/opus', 'worker-a')
  )
  assert.equal(
    updatesFor(parentSessionId).some(update => update.sessionUpdate === 'config_option_update'),
    false
  )
})

test('verify footer: wire load response precedes latest full arrays for completed and running children', async t => {
  const sessionId = 'verify-footer-wire'
  const fixture = makeFixture(t, sessionId)
  withEnv(t, { PI_SKIP_VERSION_CHECK: '1' })
  const completedChildFile = writeChildFile(fixture, 'verify-done.jsonl', [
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
  const runId = 'verify-wire-run'
  const runDir = makeAsyncFixture(t, runId, {
    sessionId: fixture.parentSessionFile,
    toolCallId: 'tc-verify-running',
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
        { type: 'toolCall', id: 'tc-verify-done', name: 'subagent', arguments: { agent: 'scout', task: 'Done task' } },
        {
          type: 'toolCall',
          id: 'tc-verify-running',
          name: 'subagent',
          arguments: { agent: 'worker', task: 'Running task', async: true }
        }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-verify-done',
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
      toolCallId: 'tc-verify-running',
      toolName: 'subagent',
      isError: false,
      content: [{ type: 'text', text: 'started' }],
      details: { mode: 'single', runId, asyncId: runId, asyncDir: runDir, results: [] }
    }
  ]
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })

  const frames: any[] = []
  const requests: any[] = []
  let pendingLine = ''
  let pendingRequestLine = ''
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
  const requestTap = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pendingRequestLine += new TextDecoder().decode(chunk)
      for (;;) {
        const index = pendingRequestLine.indexOf('\n')
        if (index < 0) break
        const line = pendingRequestLine.slice(0, index).trim()
        pendingRequestLine = pendingRequestLine.slice(index + 1)
        if (line) requests.push(JSON.parse(line))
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
  const tappedRequests = toAgent.readable.pipeThrough(requestTap)
  const { agent } = connectPiAcpAgent(ndJsonStream(toClient.writable, tappedRequests), client => {
    const created = new PiAcpAgent(client)
    Object.defineProperty(created, 'store', {
      value: new SessionStore(join(fixture.root, 'map-verify-footer.json'))
    })
    ;(created as any).store.upsert({
      sessionId,
      cwd: fixture.root,
      sessionFile: fixture.parentSessionFile
    })
    return created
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
    sessionId,
    cwd: fixture.root,
    mcpServers: []
  })

  const isResponse = (frame: any) => !('method' in frame) && 'id' in frame
  const isConfigUpdate = (frame: any) =>
    frame.method === methods.client.session.update && frame.params?.update?.sessionUpdate === 'config_option_update'
  const isChildConfigUpdate = (frame: any, childId: string) =>
    isConfigUpdate(frame) && frame.params?.sessionId === childId
  const isSubagentUpdate = (frame: any, childId: string) =>
    frame.method === methods.client.session.update &&
    frame.params?.sessionId === sessionId &&
    frame.params?.update?.sessionUpdate === 'subagent_update' &&
    frame.params?.update?.sessionId === childId
  const loadRequest = requests.find(frame => frame.method === methods.agent.session.load)
  assert.ok(loadRequest && 'id' in loadRequest)
  const loadResponseAt = frames.findIndex(frame => isResponse(frame) && frame.id === loadRequest.id)
  assert.ok(loadResponseAt >= 0)

  const doneId = `subagent:${sessionId}:tc-verify-done:0`
  const runningId = `subagent:${sessionId}:tc-verify-running:0`
  const registerAt = (childId: string) => frames.findIndex(frame => isSubagentUpdate(frame, childId))
  const footerFrames = (childId: string) =>
    frames.map((frame, index) => ({ frame, index })).filter(({ frame }) => isChildConfigUpdate(frame, childId))

  // 回放历史和 load 响应写出之前都不得出现子配置。
  assert.equal(frames.filter(isConfigUpdate).length, 0)
  assert.ok(registerAt(doneId) >= 0 && registerAt(doneId) < loadResponseAt)
  assert.ok(registerAt(runningId) >= 0 && registerAt(runningId) < loadResponseAt)

  t.mock.timers.tick(0)
  for (let i = 0; i < 100; i++) {
    await flush()
    if (footerFrames(doneId).length > 0 && footerFrames(runningId).length > 0) break
  }

  const doneFooters = footerFrames(doneId)
  const runningFooters = footerFrames(runningId)
  assert.equal(doneFooters.length, 1)
  assert.equal(runningFooters.length, 1)
  assert.equal(frames.filter(isConfigUpdate).length, 2)
  assert.ok(doneFooters[0]!.index > loadResponseAt)
  assert.ok(runningFooters[0]!.index > loadResponseAt)
  assert.ok(registerAt(doneId) < doneFooters[0]!.index)
  assert.ok(registerAt(runningId) < runningFooters[0]!.index)
  assert.deepEqual(
    doneFooters[0]!.frame.params.update.configOptions,
    expectedOptions('Context: 1.2k / 200k tokens', 'Model: anthropic/claude-sonnet', 'scout')
  )
  assert.deepEqual(
    runningFooters[0]!.frame.params.update.configOptions,
    expectedOptions('Context: 3.2k / 1m tokens', 'Model: openai/gpt-5', 'worker')
  )
  assert.equal(
    frames.some(
      frame =>
        frame.method === methods.client.session.update &&
        frame.params?.sessionId === sessionId &&
        frame.params?.update?.sessionUpdate === 'config_option_update'
    ),
    false
  )
})

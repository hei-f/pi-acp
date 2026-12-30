import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { RULE_INJECTION_CUSTOM_TYPE, RULE_INJECTION_TEXT, RULE_NUDGE_CUSTOM_TYPE } from '../helpers/rule-injections.js'
import { backgroundLaunchResult, backgroundNotificationMessage } from '../helpers/background-bash.js'

class FakeStore {
  get(_sessionId: string) {
    return { sessionId: 's1', cwd: '/tmp/project', sessionFile: '/tmp/s.jsonl', updatedAt: new Date().toISOString() }
  }
  upsert() {}
}

test('PiAcpAgent: loadSession replays toolResult as tool_call + tool_call_update', async () => {
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as any).spawn = async () => {
    return {
      onEvent: () => () => {},
      getMessages: async () => ({
        messages: [
          {
            role: 'toolResult',
            toolCallId: 'call_1',
            toolName: 'bash',
            args: { command: 'echo hello' },
            content: [{ type: 'text', text: 'hello from bash' }],
            isError: false
          }
        ]
      }),
      getAvailableThinkingLevels: async () => ['medium'],
      getAvailableModels: async () => ({ models: [] }),
      getState: async () => ({ thinkingLevel: 'medium' })
    } as any
  }

  try {
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    ;(agent as any).store = new FakeStore()

    await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] } as any)

    const updates = conn.updates.map(u => (u as any).update)

    const toolCall = updates.find(u => u?.sessionUpdate === 'tool_call')
    assert.ok(toolCall)
    assert.equal(toolCall.toolCallId, 'call_1')
    assert.equal(toolCall.title, 'echo hello')
    assert.equal(toolCall.kind, 'execute')
    assert.deepEqual(toolCall.content, [{ type: 'terminal', terminalId: 'call_1' }])
    assert.deepEqual(toolCall._meta, { terminal_info: { terminal_id: 'call_1', cwd: '/tmp/project' } })
    assert.equal(toolCall.rawOutput, undefined)

    const toolCallUpdate = updates.find(u => u?.sessionUpdate === 'tool_call_update')
    assert.ok(toolCallUpdate)
    assert.equal(toolCallUpdate.toolCallId, 'call_1')
    assert.equal(toolCallUpdate.status, 'completed')
    assert.deepEqual(toolCallUpdate._meta, {
      terminal_output: { terminal_id: 'call_1', data: 'hello from bash' },
      terminal_exit: { terminal_id: 'call_1', exit_code: 0, signal: null }
    })
    assert.equal(toolCallUpdate.rawOutput, undefined)
  } finally {
    PiRpcProcess.spawn = originalSpawn
  }
})

test('PiAcpAgent: loadSession takes replayed tool arguments from the assistant toolCall with the same id', async () => {
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as any).spawn = async () => {
    return {
      onEvent: () => () => {},
      getMessages: async () => ({
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'call_bash', name: 'bash', arguments: { command: 'ls -la' } },
              { type: 'toolCall', id: 'call_read', name: 'read', arguments: { path: 'README.md' } },
              { type: 'toolCall', id: 'call_slice', name: 'read', arguments: { path: 'README.md', offset: 40 } }
            ]
          },
          {
            role: 'toolResult',
            toolCallId: 'call_bash',
            toolName: 'bash',
            content: [{ type: 'text', text: 'x' }],
            isError: true
          },
          {
            role: 'toolResult',
            toolCallId: 'call_read',
            toolName: 'read',
            content: [{ type: 'text', text: 'y' }],
            isError: false
          },
          {
            role: 'toolResult',
            toolCallId: 'call_slice',
            toolName: 'read',
            content: [{ type: 'text', text: 'z' }],
            isError: false
          }
        ]
      }),
      getAvailableThinkingLevels: async () => ['medium'],
      getAvailableModels: async () => ({ models: [] }),
      getState: async () => ({ thinkingLevel: 'medium' })
    } as any
  }

  try {
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    ;(agent as any).store = new FakeStore()

    await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] } as any)

    const calls = conn.updates.map(u => (u as any).update).filter(u => u?.sessionUpdate === 'tool_call')
    const bash = calls.find(u => u.toolCallId === 'call_bash')
    assert.equal(bash.title, 'ls -la')
    assert.deepEqual(bash.rawInput, { command: 'ls -la' })
    assert.equal(bash.status, 'failed')
    const read = calls.find(u => u.toolCallId === 'call_read')
    assert.equal(read.title, 'read /tmp/project/README.md')
    assert.deepEqual(read.rawInput, { path: 'README.md' })
    assert.deepEqual(read.locations, [{ path: resolve('/tmp/project', 'README.md') }])
    assert.equal(read.status, 'completed')
    const slice = calls.find(u => u.toolCallId === 'call_slice')
    assert.deepEqual(slice.locations, [{ path: resolve('/tmp/project', 'README.md'), line: 40 }])
  } finally {
    PiRpcProcess.spawn = originalSpawn
  }
})

test('PiAcpAgent: loadSession labels only SKILL.md reads with their parent directory', async t => {
  const calls = ['dir/SKILL.md', 'custom.md'].map(path => ({
    type: 'toolCall',
    name: 'read',
    id: path,
    arguments: { path }
  }))
  t.mock.method(PiRpcProcess, 'spawn', async () => ({
    onEvent: () => () => {},
    dispose() {},
    getCommands: async () => ({ commands: [] }),
    getMessages: async () => ({
      messages: [
        { role: 'assistant', content: calls },
        { role: 'toolResult', toolCallId: 'dir/SKILL.md', toolName: 'read', content: [] }
      ]
    }),
    getAvailableThinkingLevels: async () => ['medium'],
    getAvailableModels: async () => ({ models: [] }),
    getState: async () => ({ thinkingLevel: 'medium' })
  }))
  const load = async () => {
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    Object.defineProperty(agent, 'store', { value: new FakeStore() })
    await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] })
    return conn.updates.flatMap(({ update }) => (update.sessionUpdate === 'tool_call' ? [update.title] : [])).sort()
  }
  assert.deepEqual(await load(), ['read /tmp/project/custom.md', 'read skill dir · /tmp/project/dir/SKILL.md'])
})

test('PiAcpAgent: loadSession replays custom messages an extension displayed, in order', async t => {
  t.mock.method(PiRpcProcess, 'spawn', async () => ({
    onEvent: () => () => {},
    getMessages: async () => ({
      messages: [
        { role: 'user', content: '/ping abc' },
        { role: 'custom', customType: 'ping', content: 'pong abc', display: true },
        { role: 'custom', customType: 'state', content: 'hidden', display: false },
        { role: 'assistant', content: [{ type: 'text', text: 'done' }] }
      ]
    }),
    getAvailableThinkingLevels: async () => ['medium'],
    getAvailableModels: async () => ({ models: [] }),
    getState: async () => ({ thinkingLevel: 'medium' })
  }))
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] })

  const chunks = conn.updates
    .map(u => u.update)
    .flatMap(u =>
      (u.sessionUpdate === 'user_message_chunk' || u.sessionUpdate === 'agent_message_chunk') &&
      u.content.type === 'text'
        ? [`${u.sessionUpdate}:${u.content.text}`]
        : []
    )
  assert.deepEqual(chunks, [
    'user_message_chunk:/ping abc',
    'agent_message_chunk:\n\npong abc\n\n',
    'agent_message_chunk:done'
  ])
})

test('PiAcpAgent: loadSession hides automatic rule injections by customType while keeping same-text replies', async t => {
  t.mock.method(PiRpcProcess, 'spawn', async () => ({
    onEvent: () => () => {},
    getMessages: async () => ({
      messages: [
        { role: 'custom', customType: RULE_INJECTION_CUSTOM_TYPE, content: RULE_INJECTION_TEXT, display: true },
        { role: 'custom', customType: RULE_NUDGE_CUSTOM_TYPE, content: RULE_INJECTION_TEXT, display: true },
        { role: 'custom', customType: 'ping', content: RULE_INJECTION_TEXT, display: true },
        { role: 'assistant', content: [{ type: 'text', text: RULE_INJECTION_TEXT }] },
        {
          role: 'toolResult',
          toolCallId: 'call_quiet',
          toolName: 'read',
          content: [{ type: 'text', text: 'ordinary tool output' }],
          isError: false
        }
      ]
    }),
    getAvailableThinkingLevels: async () => ['medium'],
    getAvailableModels: async () => ({ models: [] }),
    getState: async () => ({ thinkingLevel: 'medium' })
  }))
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] })

  const updates = conn.updates.map(u => (u as any).update)
  assert.deepEqual(
    updates.filter(update => update?.sessionUpdate === 'agent_message_chunk').map(update => update.content.text),
    [`\n\n${RULE_INJECTION_TEXT}\n\n`, RULE_INJECTION_TEXT]
  )
  assert.equal(
    updates.some(update => update?.sessionUpdate === 'tool_call' && update.toolCallId === 'call_quiet'),
    true
  )
  assert.equal(
    updates.some(
      update =>
        update?.sessionUpdate === 'tool_call_update' &&
        update.toolCallId === 'call_quiet' &&
        update.status === 'completed'
    ),
    true
  )
})

test('PiAcpAgent: a failed history replay closes the session rather than leaving it silent', async t => {
  t.mock.method(PiRpcProcess, 'spawn', async () => ({
    onEvent: () => () => {},
    dispose() {},
    getMessages: async () => {
      throw new Error('get_messages failed')
    },
    getAvailableThinkingLevels: async () => ['medium'],
    getAvailableModels: async () => ({ models: [] }),
    getState: async () => ({ thinkingLevel: 'medium' })
  }))
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await assert.rejects(
    agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] }),
    /get_messages failed/
  )
  const sessions = Reflect.get(agent, 'sessions') as { maybeGet(id: string): unknown }
  assert.equal(sessions.maybeGet('s1'), undefined)
})

test('PiAcpAgent: loadSession replays thinking from an aborted assistant message', async () => {
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as any).spawn = async () => {
    return {
      onEvent: () => () => {},
      getMessages: async () => ({
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          {
            role: 'assistant',
            stopReason: 'aborted',
            content: [{ type: 'thinking', thinking: 'Considering the', thinkingSignature: '' }]
          }
        ]
      }),
      getAvailableThinkingLevels: async () => ['medium'],
      getAvailableModels: async () => ({ models: [] }),
      getState: async () => ({ thinkingLevel: 'medium' })
    } as any
  }

  try {
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    ;(agent as any).store = new FakeStore()

    await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] } as any)

    const updates = conn.updates.map(u => (u as any).update)
    assert.deepEqual(
      updates.filter(u => u?.sessionUpdate === 'user_message_chunk' || u?.sessionUpdate === 'agent_thought_chunk'),
      [
        { sessionUpdate: 'user_message_chunk', messageId: 'user-message-1', content: { type: 'text', text: 'hi' } },
        { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Considering the' } }
      ]
    )
  } finally {
    PiRpcProcess.spawn = originalSpawn
  }
})

test('PiAcpAgent: loadSession rebuilds a background bash card from launch and terminal notification', async t => {
  t.mock.method(PiRpcProcess, 'spawn', async () => ({
    onEvent: () => () => {},
    getMessages: async () => ({
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'bg-1', name: 'bash', arguments: { command: 'sleep 1', run_in_background: true } }
          ]
        },
        {
          role: 'toolResult',
          toolCallId: 'bg-1',
          toolName: 'bash',
          isError: false,
          content: backgroundLaunchResult('b2aee364b', 'slow').content,
          details: backgroundLaunchResult('b2aee364b', 'slow').details
        },
        backgroundNotificationMessage([
          { taskId: 'b2aee364b', taskName: 'slow', status: 'completed', exitCode: 0, summaryTail: 'done tail' }
        ])
      ]
    }),
    getAvailableThinkingLevels: async () => ['medium'],
    getAvailableModels: async () => ({ models: [] }),
    getState: async () => ({ thinkingLevel: 'medium' })
  }))
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] })

  const updates = conn.updates.map(u => (u as any).update)
  const call = updates.find(u => u.sessionUpdate === 'tool_call' && u.toolCallId === 'bg-1')
  assert.equal(call.status, 'in_progress')
  assert.equal(call.title, 'sleep 1')
  assert.deepEqual(call.content, [{ type: 'terminal', terminalId: 'bg-1' }])
  const final = updates.find(
    u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'bg-1' && u.status === 'completed'
  )
  assert.ok(final)
  assert.deepEqual(final._meta.terminal_exit, { terminal_id: 'bg-1', exit_code: 0, signal: null })
  assert.match(JSON.stringify(final.content), /Background task slow \(b2aee364b\): completed, exit code 0/)
  assert.match(JSON.stringify(final._meta.terminal_output), /done tail/)
  assert.equal(
    updates.some(
      u =>
        u.sessionUpdate === 'agent_message_chunk' && JSON.stringify(u.content).includes('background-task-notification')
    ),
    false
  )
})

test('PiAcpAgent: loadSession closes a background bash launch with no recorded result as failed', async t => {
  t.mock.method(PiRpcProcess, 'spawn', async () => ({
    onEvent: () => () => {},
    getMessages: async () => ({
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'bg-2', name: 'bash', arguments: { command: 'sleep 9', run_in_background: true } }
          ]
        },
        {
          role: 'toolResult',
          toolCallId: 'bg-2',
          toolName: 'bash',
          isError: false,
          content: backgroundLaunchResult('b77778888', 'lost').content,
          details: backgroundLaunchResult('b77778888', 'lost').details
        }
      ]
    }),
    getAvailableThinkingLevels: async () => ['medium'],
    getAvailableModels: async () => ({ models: [] }),
    getState: async () => ({ thinkingLevel: 'medium' })
  }))
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] })

  const updates = conn.updates.map(u => (u as any).update)
  const card = updates.filter(u => u.toolCallId === 'bg-2')
  assert.equal(card[0].sessionUpdate, 'tool_call')
  assert.equal(card[0].status, 'in_progress')
  const last = card.at(-1)
  assert.equal(last.sessionUpdate, 'tool_call_update')
  assert.equal(last.status, 'failed')
  assert.match(JSON.stringify(last.content), /未记录任务结果/)
  assert.equal(Object.hasOwn(last._meta.terminal_exit, 'exit_code'), false)
})

test('PiAcpAgent: loadSession replays mixed and pure user images with per-message IDs in order', async t => {
  t.mock.method(PiRpcProcess, 'spawn', async () => ({
    onEvent: () => () => {},
    getMessages: async () => ({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'before ' },
            { type: 'image', data: 'aW1n', mimeType: 'image/png' },
            { type: 'text', text: ' after' }
          ]
        },
        { role: 'user', content: [{ type: 'image', data: 'cHVyZQ==', mimeType: 'image/jpeg' }] },
        { role: 'user', content: 'plain' }
      ]
    }),
    getAvailableThinkingLevels: async () => ['medium'],
    getAvailableModels: async () => ({ models: [] }),
    getState: async () => ({ thinkingLevel: 'medium' })
  }))
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] })

  const chunks = conn.updates.map(u => (u as any).update).filter(u => u.sessionUpdate === 'user_message_chunk')
  assert.deepEqual(
    chunks.map(c => c.content),
    [
      { type: 'text', text: 'before ' },
      { type: 'image', data: 'aW1n', mimeType: 'image/png' },
      { type: 'text', text: ' after' },
      { type: 'image', data: 'cHVyZQ==', mimeType: 'image/jpeg' },
      { type: 'text', text: 'plain' }
    ]
  )
  const ids = chunks.map(c => c.messageId)
  assert.ok(ids.every(id => typeof id === 'string' && id.length > 0))
  assert.equal(ids[0], ids[1])
  assert.equal(ids[1], ids[2])
  assert.notEqual(ids[2], ids[3])
  assert.notEqual(ids[3], ids[4])
})

test('PiAcpAgent: loadSession replays orphan tool calls as failed cards without fabricating results', async t => {
  t.mock.method(PiRpcProcess, 'spawn', async () => ({
    onEvent: () => () => {},
    getMessages: async () => ({
      messages: [
        { role: 'user', content: 'run tools' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'working' },
            { type: 'toolCall', id: 'orphan-bash', name: 'bash', arguments: { command: 'sleep 99' } },
            { type: 'toolCall', id: 'orphan-read', name: 'read', arguments: { path: 'README.md' } },
            { type: 'toolCall', id: 'with-result', name: 'read', arguments: { path: 'README.md' } }
          ]
        },
        {
          role: 'toolResult',
          toolCallId: 'with-result',
          toolName: 'read',
          isError: false,
          content: [{ type: 'text', text: 'normal output' }]
        }
      ]
    }),
    getAvailableThinkingLevels: async () => ['medium'],
    getAvailableModels: async () => ({ models: [] }),
    getState: async () => ({ thinkingLevel: 'medium' })
  }))
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] })

  const updates = conn.updates.map(u => (u as any).update)
  const calls = updates.filter(u => u.sessionUpdate === 'tool_call')

  const orphanBash = calls.filter(u => u.toolCallId === 'orphan-bash')
  assert.equal(orphanBash.length, 1)
  assert.equal(orphanBash[0].title, 'sleep 99')
  assert.equal(orphanBash[0].kind, 'execute')
  assert.equal(orphanBash[0].status, 'failed')
  assert.deepEqual(orphanBash[0].rawInput, { command: 'sleep 99' })
  assert.equal(orphanBash[0].content, undefined)
  assert.equal(orphanBash[0]._meta, undefined)
  assert.equal(orphanBash[0].rawOutput, undefined)

  const orphanRead = calls.filter(u => u.toolCallId === 'orphan-read')
  assert.equal(orphanRead.length, 1)
  assert.equal(orphanRead[0].title, 'read /tmp/project/README.md')
  assert.equal(orphanRead[0].kind, 'read')
  assert.equal(orphanRead[0].status, 'failed')
  assert.deepEqual(orphanRead[0].locations, [{ path: resolve('/tmp/project', 'README.md') }])
  assert.deepEqual(orphanRead[0].rawInput, { path: 'README.md' })
  assert.equal(orphanRead[0].content, undefined)

  assert.equal(
    updates.some(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'orphan-bash'),
    false,
    'orphan bash card has no output or terminal exit update'
  )

  const resultCalls = calls.filter(u => u.toolCallId === 'with-result')
  assert.equal(resultCalls.length, 1)
  assert.equal(resultCalls[0].status, 'completed')
  const resultUpdate = updates.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'with-result')
  assert.match(JSON.stringify(resultUpdate.content), /normal output/)
})

test('PiAcpAgent: loadSession does not double-append a background notification emitted live during load', async t => {
  const tasks = [{ taskId: 'b2aee364b', taskName: 'slow', status: 'completed' as const, exitCode: 0 }]
  const saved = backgroundNotificationMessage(tasks, { timestamp: 101 })
  const live = backgroundNotificationMessage(tasks, { timestamp: 100 })
  const proc = new FakePiRpcProcess()
  proc.getState = async () => ({ thinkingLevel: 'medium' })
  proc.getMessages = async () => {
    proc.emit({ type: 'message_end', message: live })
    return {
      messages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'bg-load',
              name: 'bash',
              arguments: { command: 'sleep 1', run_in_background: true }
            }
          ]
        },
        {
          role: 'toolResult',
          toolCallId: 'bg-load',
          toolName: 'bash',
          isError: false,
          content: backgroundLaunchResult('b2aee364b', 'slow').content,
          details: backgroundLaunchResult('b2aee364b', 'slow').details
        },
        saved
      ]
    }
  }
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] })

  const updates = conn.updates.map(u => (u as any).update)
  const completed = updates.filter(
    u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'bg-load' && u.status === 'completed'
  )
  assert.equal(completed.length, 1)
  assert.deepEqual(completed[0]._meta.terminal_exit, { terminal_id: 'bg-load', exit_code: 0, signal: null })
  assert.equal(
    updates.some(
      u => u.sessionUpdate === 'agent_message_chunk' && JSON.stringify(u.content).includes('Background task slow')
    ),
    false,
    'held live fallback text is dropped once replay attached the same notification to the card'
  )

  proc.emit({ type: 'message_end', message: { ...live, timestamp: 200 } })
  await new Promise(resolve => setImmediate(resolve))
  const after = conn.updates
    .map(u => (u as any).update)
    .filter(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'bg-load' && u.status === 'completed')
  assert.equal(after.length, 1)
})

test('PiAcpAgent: loadSession clears an orphan background launch so idle notifications are shown', async t => {
  const proc = new FakePiRpcProcess()
  proc.getState = async () => ({ thinkingLevel: 'medium' })
  proc.getMessages = async () => ({
    messages: [
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'orphan-bg',
            name: 'bash',
            arguments: { command: 'sleep 99', run_in_background: true }
          }
        ]
      }
    ]
  })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] })

  proc.emit({
    type: 'message_end',
    message: backgroundNotificationMessage([
      { taskId: 'b2aee364b', taskName: 'idle', status: 'completed', exitCode: 0 }
    ])
  })
  await new Promise(resolve => setImmediate(resolve))

  const updates = conn.updates.map(u => (u as any).update)
  const orphan = updates.find(
    u => u.sessionUpdate === 'tool_call' && u.toolCallId === 'orphan-bg' && u.status === 'failed'
  )
  assert.ok(orphan)
  const texts = updates
    .filter(u => u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text')
    .map(u => u.content.text)
    .join('')
  assert.match(texts, /Background task idle \(b2aee364b\): completed, exit code 0/)
  assert.equal(texts.includes('<background-task-notification>'), false)
})

test('PiAcpAgent: loadSession drops every held text of a multi-task notification once replayed', async t => {
  const tasks = [
    { taskId: 'b2aee364b', taskName: 'one', status: 'completed' as const, exitCode: 0 },
    { taskId: 'b33334444', taskName: 'two', status: 'failed' as const, exitCode: 2, error: 'second failed' }
  ]
  const saved = backgroundNotificationMessage(tasks, { timestamp: 101 })
  const live = backgroundNotificationMessage(tasks, { timestamp: 100 })
  const proc = new FakePiRpcProcess()
  proc.getState = async () => ({ thinkingLevel: 'medium' })
  proc.getMessages = async () => {
    proc.emit({ type: 'message_end', message: live })
    return {
      messages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'bg-multi',
              name: 'bash',
              arguments: { command: 'cmd', run_in_background: true }
            }
          ]
        },
        {
          role: 'toolResult',
          toolCallId: 'bg-multi',
          toolName: 'bash',
          isError: false,
          content: backgroundLaunchResult('b2aee364b', 'one').content,
          details: backgroundLaunchResult('b2aee364b', 'one').details
        },
        saved
      ]
    }
  }
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] })

  const updates = conn.updates.map(u => (u as any).update)
  assert.equal(
    updates.filter(
      u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'bg-multi' && u.status === 'completed'
    ).length,
    1
  )
  const texts = updates
    .filter(u => u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text')
    .map(u => u.content.text)
    .join('')
  assert.equal((texts.match(/Background task two \(b33334444\): failed, exit code 2/g) ?? []).length, 1)
  assert.equal(texts.includes('Background task one'), false)
  assert.equal(texts.includes('<background-task-notification>'), false)
})

test('PiAcpAgent: loadSession keeps the source message of a stashed notification for dedupe', async t => {
  const tasks = [{ taskId: 'b2aee364b', taskName: 'stashed', status: 'completed' as const, exitCode: 0 }]
  const saved = backgroundNotificationMessage(tasks, { timestamp: 101 })
  const live = backgroundNotificationMessage(tasks, { timestamp: 100 })
  const proc = new FakePiRpcProcess()
  proc.getState = async () => ({ thinkingLevel: 'medium' })
  proc.getMessages = async () => {
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'live-bg',
      toolName: 'bash',
      args: { command: 'sleep 1', run_in_background: true }
    })
    proc.emit({ type: 'message_end', message: live })
    proc.emit({ type: 'agent_settled' })
    return { messages: [saved] }
  }
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] })

  const texts = conn.updates
    .map(u => (u as any).update)
    .filter(u => u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text')
    .map(u => u.content.text)
    .join('')
  assert.equal((texts.match(/Background task stashed \(b2aee364b\): completed, exit code 0/g) ?? []).length, 1)
  assert.equal(texts.includes('<background-task-notification>'), false)
})

test('PiAcpAgent: loadSession emits an unmatched notification in place after an orphan background launch', async t => {
  const proc = new FakePiRpcProcess()
  proc.getState = async () => ({ thinkingLevel: 'medium' })
  proc.getMessages = async () => ({
    messages: [
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'orphan-bg',
            name: 'bash',
            arguments: { command: 'sleep 99', run_in_background: true }
          }
        ]
      },
      backgroundNotificationMessage([{ taskId: 'b2aee364b', taskName: 'in-place', status: 'completed', exitCode: 0 }], {
        timestamp: 10
      }),
      { role: 'assistant', content: [{ type: 'text', text: 'after notification' }] }
    ]
  })
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] })

  const updates = conn.updates.map(u => (u as any).update)
  const summaryIndex = updates.findIndex(
    u =>
      u.sessionUpdate === 'agent_message_chunk' &&
      typeof u.content?.text === 'string' &&
      u.content.text.includes('Background task in-place (b2aee364b): completed, exit code 0')
  )
  const afterIndex = updates.findIndex(
    u => u.sessionUpdate === 'agent_message_chunk' && u.content?.text === 'after notification'
  )
  assert.ok(summaryIndex >= 0)
  assert.ok(afterIndex > summaryIndex, 'notification summary stays in history order')
  assert.equal(
    updates.filter(u => u.sessionUpdate === 'agent_message_chunk' && JSON.stringify(u).includes('b2aee364b')).length,
    1
  )
})

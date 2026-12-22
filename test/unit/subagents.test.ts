import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SubagentTracker,
  clientSupportsSubagents,
  extractSubagentRun,
  isSubagentLaunchArgs,
  isSubagentTool,
  readAsyncSubagentStatus,
  type SubagentNotificationUpdate
} from '../../src/acp/subagents.js'
import {
  NEUTRAL_DELEGATION_TEXT,
  RESERVED_DELEGATION_ID_PREFIX,
  finalSessionMessages
} from '../helpers/subagent-messages.js'

const jsonl = (...entries: unknown[]) => entries.map(entry => JSON.stringify(entry) + '\n').join('')

type Published = [string, SubagentNotificationUpdate]
type Fixture = { root: string; parentSessionFile: string; sessionRoot: string; workCwd: string }

function tempRoot(t: TestContext, prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function makeParent(t: TestContext, id = 'parent-1'): Fixture {
  const root = tempRoot(t, 'pi-acp-subagents-')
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
  return { root, parentSessionFile, sessionRoot, workCwd }
}

function writeChild(fixture: Fixture, name: string, entries: unknown[] = [], header: Record<string, unknown> = {}) {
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

function createTracker(
  fixture: Fixture,
  options: {
    id?: string
    published: Published[]
    pollIntervalMs?: number
    now?: () => number
    maxStatusReadFailures?: number
    parentSessionFile?: string | null
  }
): SubagentTracker {
  return new SubagentTracker({
    parentSessionId: options.id ?? 'parent-1',
    parentCwd: fixture.workCwd,
    parentSessionFile: options.parentSessionFile === undefined ? fixture.parentSessionFile : options.parentSessionFile,
    publish: (sessionId, update) => options.published.push([sessionId, update]),
    pollIntervalMs: options.pollIntervalMs ?? 60_000,
    now: options.now ?? (() => 1_000),
    maxStatusReadFailures: options.maxStatusReadFailures
  })
}

function childAnnouncements(published: Published[], childId: string): any[] {
  return published
    .filter(
      ([sessionId, update]) =>
        sessionId !== childId && update.sessionUpdate === 'subagent_update' && (update as any).sessionId === childId
    )
    .map(([, update]) => update)
}

function childUpdates(published: Published[], childId: string): any[] {
  return published.filter(([sessionId]) => sessionId === childId).map(([, update]) => update)
}

function allChildIds(published: Published[]): string[] {
  return [
    ...new Set(
      published
        .filter(([, update]) => update.sessionUpdate === 'subagent_update')
        .map(([, update]) => (update as any).sessionId as string)
    )
  ]
}

function summaryUpdates(published: Published[]): any[] {
  return published
    .filter(
      ([, update]) =>
        (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
        String((update as any).toolCallId ?? '').startsWith('subagent-summary:')
    )
    .map(([, update]) => update)
}

function writeStatus(dir: string, status: Record<string, unknown>): void {
  writeFileSync(join(dir, 'status.json'), JSON.stringify(status))
}

function makeAsyncDir(t: TestContext, runId: string, base?: string): string {
  const parent = base ?? tempRoot(t, 'pi-acp-async-')
  const dir = join(parent, runId)
  mkdirSync(dir, { recursive: true })
  return dir
}

const drain = () => new Promise<void>(resolve => setImmediate(resolve))

test('subagents: capability, tool name and launch argument predicates', () => {
  assert.equal(clientSupportsSubagents(undefined), false)
  assert.equal(clientSupportsSubagents(null), false)
  assert.equal(clientSupportsSubagents('x'), false)
  assert.equal(clientSupportsSubagents({}), false)
  assert.equal(clientSupportsSubagents({ subagents: null }), false)
  assert.equal(clientSupportsSubagents({ subagents: true }), false)
  assert.equal(clientSupportsSubagents({ subagents: [] }), false)
  assert.equal(clientSupportsSubagents({ subagents: {} }), true)

  assert.equal(isSubagentTool('subagent'), true)
  assert.equal(isSubagentTool('Subagent'), false)
  assert.equal(isSubagentTool('read'), false)
  assert.equal(isSubagentTool(''), false)

  assert.equal(isSubagentLaunchArgs(undefined), true)
  assert.equal(isSubagentLaunchArgs({}), true)
  assert.equal(isSubagentLaunchArgs({ action: '' }), true)
  assert.equal(isSubagentLaunchArgs({ action: 'resume' }), true)
  assert.equal(isSubagentLaunchArgs({ action: ' RESUME ' }), true)
  assert.equal(isSubagentLaunchArgs({ action: 5 }), true)
  for (const action of ['status', 'steer', 'stop', 'cancel', 'list', 'inspect']) {
    assert.equal(isSubagentLaunchArgs({ action }), false, action)
  }
})

test('subagents: extractSubagentRun validates details shape and skips containers and queued rows', () => {
  assert.equal(extractSubagentRun(null), null)
  assert.equal(extractSubagentRun({}), null)
  assert.equal(extractSubagentRun({ details: {} }), null)
  assert.equal(extractSubagentRun({ details: { mode: 'management', results: [] } }), null)
  assert.deepEqual(extractSubagentRun({ details: { mode: 'single', progress: 'nope', results: 'nope' } }), {
    asyncDir: undefined,
    children: []
  })

  const run = extractSubagentRun({
    details: {
      mode: 'parallel',
      asyncDir: '/tmp/async-run',
      asyncId: 'async-1',
      progress: [
        { container: true, status: 'running' },
        { isContainer: true, status: 'running' },
        { kind: 'workflow', status: 'running' },
        { mode: 'workflow', status: 'running' },
        { mode: 'workflow', runId: 'wf-run', status: 'running' },
        { index: 0, agent: 'worker', status: 'queued' },
        { index: 0, agent: 'worker', status: 'pending' },
        { index: 1, agent: 'worker', status: 'running' },
        { index: 2, agent: 'worker', status: 'complete' },
        { index: 3, agent: 'worker', status: 'mystery' }
      ]
    }
  })
  assert.equal(run?.asyncDir, '/tmp/async-run')
  assert.deepEqual(
    run?.children.map(child => [child.key, child.status]),
    [
      ['run:wf-run', 'running'],
      ['1', 'running'],
      ['2', 'end_turn'],
      ['3', 'unknown']
    ]
  )
})

test('subagents: extractSubagentRun maps result outcomes, identities and child fields', () => {
  const parsed = extractSubagentRun({
    details: {
      mode: 'parallel',
      runId: 'fallback-id',
      asyncDir: 'relative/ignored',
      results: [
        {
          index: 0,
          agent: 'worker',
          task: 'queued result',
          status: 'running',
          progress: { status: 'queued' },
          sessionFile: 'relative/file.jsonl',
          worktreePath: '/worktree/a',
          cwd: '/ignored',
          startedAt: 100,
          endedAt: 200,
          durationMs: 100,
          currentTool: 'read',
          currentPath: 'src/a.ts',
          detached: true,
          messages: [{ role: 'user', content: 'task' }]
        },
        { index: 1, agent: 'worker', stopped: true, exitCode: 0 },
        { index: 2, agent: 'worker', interrupted: true },
        { index: 3, agent: 'worker', detached: true },
        { index: 4, agent: 'worker', status: 'failed', error: 'boom' },
        { index: 5, agent: 'worker', progress: { status: 'pending' } },
        { index: 6, agent: 'worker', progress: { status: 'complete' } },
        { index: 7, agent: 'worker', exitCode: 2, finalOutput: 'bad' },
        { index: 8, agent: 'worker', output: 'good', exitCode: 0 },
        { index: 9, agent: 'worker', error: 'failed via error' },
        { index: 10, workflowKey: 'wf', childId: 'child-wf', runId: 'run-wf', status: 'complete' },
        { index: 11, runId: 'run-only', status: 'running' },
        { agent: 'worker', childId: 'child-only', status: 'running' },
        { index: 12, agent: 'worker', status: 'complete', label: '  label\nname  ', sessionName: '[redacted]' },
        { index: 13, agent: 'worker', status: 'queued' }
      ]
    }
  })
  assert.equal(parsed?.asyncDir, undefined)
  const byKey = new Map(parsed?.children.map(child => [child.key, child]))
  assert.ok(parsed)
  assert.equal(byKey.size, 14)
  const first = byKey.get('0')!
  assert.equal(first.status, 'unknown')
  assert.equal(first.sessionFile, undefined)
  assert.equal(first.cwd, '/worktree/a')
  assert.equal(first.currentObject, 'src/a.ts')
  assert.equal(first.detached, true)
  assert.equal(first.messages?.length, 1)
  assert.equal(first.endedAt, 200)
  assert.equal(first.durationMs, 100)
  assert.equal(byKey.get('1')?.status, 'cancelled')
  assert.equal(byKey.get('2')?.status, 'cancelled')
  assert.equal(byKey.get('3')?.status, 'unknown')
  assert.equal(byKey.get('4')?.status, 'error')
  assert.equal(byKey.get('5')?.status, 'unknown')
  assert.equal(byKey.get('6')?.status, 'end_turn')
  assert.equal(byKey.get('7')?.status, 'error')
  assert.equal(byKey.get('8')?.status, 'end_turn')
  assert.equal(byKey.get('8')?.finalOutput, 'good')
  assert.equal(byKey.get('9')?.status, 'error')
  assert.equal(byKey.get('wf:10')?.workflowKey, 'wf')
  assert.equal(byKey.get('wf:10')?.childId, 'child-wf')
  assert.equal(byKey.get('run:run-only')?.runId, 'run-only')
  assert.equal(byKey.get('child-only')?.key, 'child-only')
  assert.equal(byKey.get('12')?.label, 'label name')
  assert.equal(byKey.get('12')?.sessionName, undefined)
})

test('subagents: extractSubagentRun merges partial and final snapshots by stable identity', () => {
  const parsed = extractSubagentRun({
    details: {
      mode: 'parallel',
      progress: [
        { index: 0, agent: 'worker', task: 'first', status: 'running' },
        { index: 0, workflowKey: 'dup', agent: 'worker', status: 'running', currentTool: 'read' }
      ],
      results: [
        {
          index: 0,
          workflowKey: 'dup',
          agent: 'worker',
          status: 'complete',
          finalOutput: 'final',
          currentTool: undefined
        }
      ]
    }
  })
  assert.equal(parsed?.children.length, 2)
  const workflow = parsed?.children.find(child => child.key === 'dup')
  assert.equal(workflow?.status, 'end_turn')
  assert.equal(workflow?.finalOutput, 'final')
  assert.equal(workflow?.currentTool, 'read')
})

test('subagents: extractSubagentRun maps workflow children inventory and truncation', () => {
  const pendingInventory = extractSubagentRun({
    details: {
      mode: 'workflow',
      workflowChildren: {
        inventoryComplete: false,
        children: [
          { childId: 'a', agent: 'worker', state: 'running' },
          { childId: 'b', agent: 'worker', state: 'complete' },
          { childId: 'c', agent: 'worker', state: 'pending' },
          { childId: 'd', agent: 'worker', state: 'unknown-state' }
        ]
      }
    }
  })
  assert.deepEqual(
    pendingInventory?.children.map(child => [child.childId, child.status]),
    [
      ['a', 'running'],
      ['b', 'end_turn'],
      ['d', 'running']
    ]
  )

  const completeInventory = extractSubagentRun({
    details: {
      mode: 'workflow',
      truncation: { truncated: true },
      workflowChildren: {
        inventoryComplete: true,
        children: [
          { childId: 'a', agent: 'worker', state: 'running' },
          { childId: 'b', agent: 'worker', state: 'complete' }
        ]
      }
    }
  })
  assert.deepEqual(
    completeInventory?.children.map(child => [child.childId, child.status]),
    [
      ['a', 'unknown'],
      ['b', 'end_turn']
    ]
  )

  assert.deepEqual(extractSubagentRun({ details: { mode: 'workflow', workflowChildren: null } })?.children, [])
  assert.deepEqual(
    extractSubagentRun({ details: { mode: 'workflow', workflowChildren: { children: 'x' } } })?.children,
    []
  )
})

test('subagents: readAsyncSubagentStatus parses valid status and rejects unsafe or unreadable files', t => {
  const fixture = makeParent(t)
  const dir = makeAsyncDir(t, 'run-1')
  writeStatus(dir, {
    runId: 'run-1',
    state: 'running',
    steps: [
      { childId: 'c1', agent: 'worker', status: 'running', currentTool: 'read', currentPath: 'src/a.ts' },
      { agent: 'worker', status: 'complete' },
      { agent: 'worker', status: 'pending' }
    ],
    workflowChildren: { inventoryComplete: true, children: [{ childId: 'w1', state: 'running' }] }
  })
  const status = readAsyncSubagentStatus(dir)
  assert.equal(status?.status, 'running')
  assert.deepEqual(
    status?.children.map(child => [child.key, child.status]),
    [
      ['c1', 'running'],
      ['1', 'end_turn'],
      ['w1', 'unknown']
    ]
  )

  assert.equal(readAsyncSubagentStatus(null as unknown as string), null)
  assert.equal(readAsyncSubagentStatus('relative/path'), null)
  assert.equal(readAsyncSubagentStatus(join(fixture.root, 'missing')), null)
  assert.equal(readAsyncSubagentStatus(fixture.parentSessionFile), null)

  const emptyDir = makeAsyncDir(t, 'run-empty')
  assert.equal(readAsyncSubagentStatus(emptyDir), null)

  const dirStatus = makeAsyncDir(t, 'run-dir-status')
  mkdirSync(join(dirStatus, 'status.json'))
  assert.equal(readAsyncSubagentStatus(dirStatus), null)

  const badJson = makeAsyncDir(t, 'run-bad-json')
  writeFileSync(join(badJson, 'status.json'), '{bad')
  assert.equal(readAsyncSubagentStatus(badJson), null)

  const arrayJson = makeAsyncDir(t, 'run-array-json')
  writeFileSync(join(arrayJson, 'status.json'), '[]')
  assert.equal(readAsyncSubagentStatus(arrayJson), null)

  const big = makeAsyncDir(t, 'run-big')
  writeFileSync(join(big, 'status.json'), '')
  truncateSync(join(big, 'status.json'), 4 * 1024 * 1024 + 1)
  assert.equal(readAsyncSubagentStatus(big), null)

  const escaped = makeAsyncDir(t, 'run-escape')
  const outsideStatus = join(tempRoot(t, 'pi-acp-status-out-'), 'status.json')
  writeFileSync(outsideStatus, JSON.stringify({ state: 'running', steps: [] }))
  symlinkSync(outsideStatus, join(escaped, 'status.json'))
  assert.equal(readAsyncSubagentStatus(escaped), null)

  for (const state of ['queued', 'pending']) {
    const queued = makeAsyncDir(t, `run-${state}`)
    writeStatus(queued, { state, steps: [] })
    assert.equal(readAsyncSubagentStatus(queued)?.status, 'running')
  }
  const unknown = makeAsyncDir(t, 'run-unknown')
  writeStatus(unknown, { state: 'mystery', steps: [] })
  assert.equal(readAsyncSubagentStatus(unknown)?.status, 'unknown')
  const noState = makeAsyncDir(t, 'run-no-state')
  writeStatus(noState, { steps: [{ agent: 'worker', status: 'running' }] })
  assert.equal(readAsyncSubagentStatus(noState)?.status, 'running')
})

test('subagents: SubagentTracker announces parent first, tails child transcript and finalizes state', t => {
  const fixture = makeParent(t)
  const childFile = writeChild(fixture, 'child.jsonl', [
    { type: 'session_info', id: 'si', timestamp: '2026-01-01T00:00:11.000Z', name: 'Child title' },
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
          { type: 'thinking', thinking: 'HIDDEN' },
          { type: 'text', text: 'Working' },
          { type: 'toolCall', id: 't1', name: 'read', arguments: { path: 'src/a.ts', offset: 2 } }
        ]
      }
    },
    {
      type: 'message',
      id: 'tr1',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: { role: 'toolResult', toolCallId: 't1', toolName: 'read', content: [{ type: 'text', text: 'contents' }] }
    }
  ])
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())

  tracker.onToolStart('tc-1', 'subagent', { agent: 'scout', task: 'Task', label: 'Audit', async: false })
  // 管理动作与非 subagent 工具不创建跟踪。
  tracker.onToolStart('tc-management', 'subagent', { action: 'status' })
  tracker.onToolUpdate('tc-unknown', { details: { mode: 'single', results: [] } })
  tracker.onToolUpdate('tc-1', { details: { mode: 'single', progress: null } })
  tracker.onToolEnd('tc-unknown', {}, false)
  assert.equal(summaryUpdates(published).length, 0)

  tracker.onToolUpdate('tc-1', {
    details: {
      mode: 'single',
      progress: [
        {
          index: 0,
          agent: 'scout',
          sessionName: 'Scout session',
          sessionFile: childFile,
          status: 'running',
          currentTool: 'read',
          currentPath: 'src/a.ts',
          startedAt: 500
        }
      ]
    }
  })

  const childId = 'subagent:parent-1:tc-1:0'
  const announcements = childAnnouncements(published, childId)
  assert.equal(announcements[0]?.title, 'Audit')
  assert.equal(announcements[0]?.description, 'scout')
  assert.deepEqual(announcements[0]?.state, { state: 'running' })
  const announceAt = published.findIndex(
    ([sessionId, update]) =>
      sessionId === 'parent-1' && update.sessionUpdate === 'subagent_update' && (update as any).sessionId === childId
  )
  const childEntryAt = published.findIndex(
    ([sessionId, update]) => sessionId === childId && update.sessionUpdate === 'session_message'
  )
  const parentEntryAt = published.findIndex(
    ([sessionId, update]) =>
      sessionId === 'parent-1' &&
      update.sessionUpdate === 'session_message' &&
      (update as any).recipientSessionId === childId
  )
  assert.ok(announceAt >= 0 && childEntryAt > announceAt && parentEntryAt > childEntryAt)
  assert.deepEqual(
    childUpdates(published, childId).map(update => update.sessionUpdate),
    ['session_message', 'agent_message_chunk', 'tool_call', 'tool_call_update']
  )
  const childMessages = finalSessionMessages(published, childId)
  const parentMessages = finalSessionMessages(published, 'parent-1').filter(
    message => message.recipientSessionId === childId
  )
  assert.deepEqual(
    childMessages.map(message => message.text),
    ['Delegated  task']
  )
  assert.deepEqual(
    parentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(childMessages[0]!.senderSessionId, 'parent-1')
  assert.equal(childMessages[0]!.recipientSessionId, childId)
  assert.equal(parentMessages[0]!.senderSessionId, 'parent-1')
  assert.equal(parentMessages[0]!.recipientSessionId, childId)
  assert.equal(childMessages[0]!.messageId.startsWith(`${RESERVED_DELEGATION_ID_PREFIX}${childId}:child:0`), true)
  assert.equal(parentMessages[0]!.messageId.startsWith(`${RESERVED_DELEGATION_ID_PREFIX}${childId}:parent:0`), true)
  assert.equal(childMessages[0]!.senderMessageId, parentMessages[0]!.messageId)
  assert.equal(parentMessages[0]!.recipientMessageId, childMessages[0]!.messageId)
  assert.equal(JSON.stringify(published).includes('HIDDEN'), false)
  assert.equal(JSON.stringify(published).includes('prompt redacted'), false)

  const summary = summaryUpdates(published).at(-1)!
  assert.equal(summary.toolCallId, 'subagent-summary:parent-1:tc-1')
  assert.equal(summary.sessionUpdate, 'tool_call')
  assert.equal(summary.status, 'in_progress')
  assert.match(summary.content[0].content.text, /1 running/)
  assert.match(summary.content[0].content.text, /Audit — running · read src\/a\.ts · 0s/)

  tracker.onToolEnd(
    'tc-1',
    {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'scout', sessionFile: childFile, exitCode: 0, finalOutput: 'unused' }]
      }
    },
    false
  )
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })
  const finalSummary = summaryUpdates(published).at(-1)!
  assert.equal(finalSummary.sessionUpdate, 'tool_call_update')
  assert.equal(finalSummary.status, 'completed')
  assert.match(finalSummary.title, /0 running, 1 completed/)
})

test('subagents: running delegation links parent and child, updates late task by reserved ID and pairs later delegations', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const childFile = join(fixture.sessionRoot, 'run-0', 'late.jsonl')
  const published: Published[] = []
  const clock = 1_000
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000, now: () => clock })
  t.after(() => tracker.dispose())

  const progress = {
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'worker', status: 'running', sessionFile: childFile }]
    }
  }
  tracker.onToolStart('tc-late', 'subagent', { agent: 'worker', label: 'Late child' })
  tracker.onToolUpdate('tc-late', progress)
  const childId = 'subagent:parent-1:tc-late:0'
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })
  const initialChildMessages = finalSessionMessages(published, childId)
  const initialParentMessages = finalSessionMessages(published, 'parent-1').filter(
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
  const announceAt = published.findIndex(
    ([sessionId, update]) =>
      sessionId === 'parent-1' && update.sessionUpdate === 'subagent_update' && (update as any).sessionId === childId
  )
  const childEntryAt = published.findIndex(
    ([sessionId, update]) => sessionId === childId && update.sessionUpdate === 'session_message'
  )
  const parentEntryAt = published.findIndex(
    ([sessionId, update]) =>
      sessionId === 'parent-1' &&
      update.sessionUpdate === 'session_message' &&
      (update as any).recipientSessionId === childId
  )
  assert.ok(announceAt >= 0 && childEntryAt > announceAt && parentEntryAt > childEntryAt)

  writeChild(fixture, 'late.jsonl', [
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
  tracker.onToolUpdate('tc-late', progress)
  const rawChildMessages = childUpdates(published, childId).filter(update => update.sessionUpdate === 'session_message')
  assert.equal(rawChildMessages.length, 2)
  assert.equal(rawChildMessages[0]!.messageId, initialChildMessages[0]!.messageId)
  assert.equal(rawChildMessages[1]!.messageId, initialChildMessages[0]!.messageId)
  const updatedChildMessages = finalSessionMessages(published, childId)
  const updatedParentMessages = finalSessionMessages(published, 'parent-1').filter(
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
    childUpdates(published, childId).some(
      update => update.sessionUpdate === 'tool_call' && (update as any).toolCallId === 'local-read'
    ),
    true
  )
  assert.equal(
    childUpdates(published, childId).some(
      update =>
        update.sessionUpdate === 'tool_call_update' &&
        (update as any).toolCallId === 'local-read' &&
        (update as any).content?.[0]?.content?.text === 'late contents'
    ),
    true
  )

  const beforeDuplicateTick = published.length
  t.mock.timers.tick(1_000)
  assert.equal(published.length, beforeDuplicateTick)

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
      },
      {
        type: 'message',
        id: 'u1',
        timestamp: '2026-01-01T00:00:17.000Z',
        message: { role: 'user', content: 'Duplicate original ID' }
      }
    )
  )
  t.mock.timers.tick(1_000)
  const finalChildMessages = finalSessionMessages(published, childId)
  const finalParentMessages = finalSessionMessages(published, 'parent-1').filter(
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
    childUpdates(published, childId).some(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'Second reply'
    ),
    true
  )
  assert.equal(JSON.stringify(finalParentMessages).includes('Second visible task'), false)
  assert.equal(JSON.stringify(finalParentMessages).includes('late contents'), false)
})

test('subagents: SubagentTracker settles foreground failures, cancellation and unknown children', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  let clock = 1_000
  const tracker = createTracker(fixture, { published, now: () => clock })
  t.after(() => tracker.dispose())

  // 派发参数中的子任务在无快照终态时生成占位结果。
  tracker.onToolStart('tc-fail', 'subagent', { agent: 'worker', task: 'Fail', label: 'Failing' })
  tracker.onToolEnd('tc-fail', { details: { mode: 'single', results: [] } }, true)
  const failId = 'subagent:parent-1:tc-fail:0'
  assert.deepEqual(childAnnouncements(published, failId).at(-1)?.state, { state: 'idle', stopReason: 'error' })
  const failChildMessages = finalSessionMessages(published, failId)
  const failParentMessages = finalSessionMessages(published, 'parent-1').filter(
    message => message.recipientSessionId === failId
  )
  assert.deepEqual(
    failChildMessages.map(message => message.text),
    ['Fail']
  )
  assert.deepEqual(
    failParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(failChildMessages[0]!.senderMessageId, failParentMessages[0]!.messageId)
  assert.equal(failParentMessages[0]!.recipientMessageId, failChildMessages[0]!.messageId)

  tracker.onToolStart('tc-cancel', 'subagent', {
    tasks: [
      { agent: 'worker', task: 'A' },
      { agent: 'worker', task: 'B' }
    ]
  })
  tracker.onParentCancelled()
  tracker.onToolEnd('tc-cancel', { details: { mode: 'parallel', results: [] } }, false)
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-cancel:0').at(-1)?.state, {
    state: 'idle',
    stopReason: 'cancelled'
  })
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-cancel:1').at(-1)?.state, {
    state: 'idle',
    stopReason: 'cancelled'
  })

  clock += 5_000
  tracker.onToolStart('tc-end', 'subagent', { agent: 'worker', task: 'Done' })
  tracker.onToolEnd('tc-end', { details: { mode: 'single', results: [] } }, false)
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-end:0').at(-1)?.state, {
    state: 'idle',
    stopReason: 'end_turn'
  })

  // 结果仍为 running 但工具已结束时，子任务失去跟踪，标为 unknown 而不是完成。
  tracker.onToolStart('tc-lost', 'subagent', { task: 'No agent' })
  tracker.onToolEnd('tc-lost', { details: { mode: 'single', results: [{ index: 0, status: 'running' }] } }, false)
  const lostId = 'subagent:parent-1:tc-lost:0'
  assert.deepEqual(childAnnouncements(published, lostId).at(-1)?.state, { state: 'unknown' })
  assert.equal(summaryUpdates(published).at(-1)?.status, 'failed')
  assert.match(JSON.stringify(published), /subagent #1/)
  assert.match(JSON.stringify(summaryUpdates(published).at(-1)), /1 unknown/)

  // 失败快照保留失败原因和耗时。
  tracker.onToolStart('tc-error', 'subagent', { task: 'Broken' })
  tracker.onToolEnd(
    'tc-error',
    { details: { mode: 'single', results: [{ index: 0, status: 'failed', error: 'boom' }] } },
    false
  )
  assert.equal(childAnnouncements(published, 'subagent:parent-1:tc-error:0').at(-1)?.state?.stopReason, 'error')
  assert.match(JSON.stringify(summaryUpdates(published).at(-1)), /failed: boom/)

  // 取消时已失败快照被视为取消；失去跟踪的快照保持 unknown。
  tracker.onToolStart('tc-cancel-error', 'subagent', { task: 'C' })
  tracker.onParentCancelled()
  tracker.onToolEnd(
    'tc-cancel-error',
    { details: { mode: 'single', results: [{ index: 0, status: 'failed', error: 'x' }] } },
    false
  )
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-cancel-error:0').at(-1)?.state, {
    state: 'idle',
    stopReason: 'cancelled'
  })
})

test('subagents: SubagentTracker merges placeholder launches and aliases while keeping same names distinct', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())

  tracker.onToolStart('tc-alias', 'subagent', {
    tasks: [
      { agent: 'worker', label: 'One', task: 'same' },
      { agent: 'worker', task: 'same' }
    ]
  })
  tracker.onToolUpdate('tc-alias', {
    details: {
      mode: 'parallel',
      progress: [
        { index: 0, workflowKey: 'w1', agent: 'worker', status: 'running' },
        { index: 1, workflowKey: 'w2', agent: 'worker', status: 'running' }
      ]
    }
  })
  const firstId = 'subagent:parent-1:tc-alias:w1'
  const secondId = 'subagent:parent-1:tc-alias:w2:1'
  assert.equal(childAnnouncements(published, firstId)[0]?.title, 'One')
  assert.notEqual(firstId, secondId)
  assert.equal(childAnnouncements(published, secondId)[0]?.title, 'worker #2')

  // 同一 run 的后续快照通过别名复用同一子会话，不新增子 ID。
  tracker.onToolUpdate('tc-alias', {
    details: {
      mode: 'parallel',
      results: [
        { index: 0, workflowKey: 'w1', agent: 'worker', status: 'complete', finalOutput: 'A' },
        { index: 1, workflowKey: 'w2', agent: 'worker', status: 'failed', error: 'B failed' }
      ]
    }
  })
  const ids = published
    .filter(([, update]) => update.sessionUpdate === 'subagent_update')
    .map(([, update]) => (update as any).sessionId)
  assert.deepEqual([...new Set(ids)].sort(), [firstId, secondId].sort())
  tracker.onToolEnd(
    'tc-alias',
    {
      details: {
        mode: 'parallel',
        results: [
          { index: 0, workflowKey: 'w1', agent: 'worker', status: 'complete' },
          { index: 1, workflowKey: 'w2', agent: 'worker', status: 'failed' }
        ]
      }
    },
    false
  )
  assert.deepEqual(childAnnouncements(published, firstId).at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })
  assert.deepEqual(childAnnouncements(published, secondId).at(-1)?.state, { state: 'idle', stopReason: 'error' })
  assert.equal(
    childUpdates(published, firstId).some(update => update.content?.text === 'A'),
    true
  )
  assert.match(JSON.stringify(summaryUpdates(published).at(-1)), /1 completed, 1 failed/)
})

test('subagents: SubagentTracker title, cwd and announcement change suppression', t => {
  const fixture = makeParent(t)
  const childFile = writeChild(fixture, 'titled.jsonl', [
    { type: 'session_info', id: 'si', timestamp: '2026-01-01T00:00:11.000Z', name: 'Session Title' }
  ])
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())

  // 标题优先使用 label，其次子会话标题，其次会话名，最后角色+序号。
  tracker.onToolStart('tc-a', 'subagent', { agent: 'Scout', task: 'A' })
  tracker.onToolUpdate('tc-a', {
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'Scout', status: 'running', sessionName: 'Given Name', sessionFile: childFile }]
    }
  })
  const aId = 'subagent:parent-1:tc-a:0'
  assert.equal(childAnnouncements(published, aId)[0]?.title, 'Session Title')
  assert.equal(childAnnouncements(published, aId)[0]?.description, 'Scout')
  assert.equal(childAnnouncements(published, aId)[0]?.cwd, undefined)
  tracker.onToolUpdate('tc-a', {
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'Scout', status: 'running', sessionName: 'Given Name', sessionFile: childFile }]
    }
  })
  assert.equal(childAnnouncements(published, aId).length, 1)

  const bChild = writeChild(fixture, 'b.jsonl', [], { cwd: '/elsewhere' })
  tracker.onToolStart('tc-b', 'subagent', { agent: 'scout', task: 'B', label: 'scout' })
  tracker.onToolUpdate('tc-b', {
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'scout', status: 'running', sessionFile: bChild, cwd: '/elsewhere' }]
    }
  })
  const bId = 'subagent:parent-1:tc-b:0'
  assert.equal(childAnnouncements(published, bId)[0]?.title, 'scout')
  assert.equal(childAnnouncements(published, bId)[0]?.description, undefined)
  assert.equal(childAnnouncements(published, bId)[0]?.cwd, '/elsewhere')

  tracker.onToolStart('tc-c', 'subagent', { task: 'C' })
  tracker.onToolUpdate('tc-c', {
    details: { mode: 'single', progress: [{ index: 0, status: 'running', sessionFile: childFile }] }
  })
  const cId = 'subagent:parent-1:tc-c:0'
  assert.equal(childAnnouncements(published, cId)[0]?.title, 'Session Title')

  tracker.onToolStart('tc-d', 'subagent', { task: 'D' })
  tracker.onToolUpdate('tc-d', {
    details: {
      mode: 'single',
      progress: [
        { index: 0, status: 'running', sessionFile: join(fixture.sessionRoot, 'missing.jsonl'), cwd: '/worktree/d' }
      ]
    }
  })
  const dId = 'subagent:parent-1:tc-d:0'
  assert.equal(childAnnouncements(published, dId)[0]?.title, 'subagent #2')
  assert.equal(childAnnouncements(published, dId)[0]?.cwd, '/worktree/d')

  // 没有子会话文件时回退到显式 sessionName。
  tracker.onToolStart('tc-e', 'subagent', { agent: 'worker', task: 'E' })
  tracker.onToolUpdate('tc-e', {
    details: { mode: 'single', progress: [{ index: 0, agent: 'worker', status: 'running', sessionName: 'Named' }] }
  })
  assert.equal(childAnnouncements(published, 'subagent:parent-1:tc-e:0')[0]?.title, 'Named')
})

test('subagents: SubagentTracker fallback transcripts respect cwd precedence and partial results', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  let clock = 1_000
  const tracker = createTracker(fixture, { published, now: () => clock })
  t.after(() => tracker.dispose())

  const bashMessages = [
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tool-bash', name: 'bash', arguments: { command: 'pwd' } }]
    }
  ]
  // 部分快照保留中性委派占位；最终输出与工具在结算时补齐。
  tracker.onToolStart('tc-partial', 'subagent', { agent: 'worker', task: 'Partial' })
  tracker.onToolUpdate('tc-partial', {
    details: {
      mode: 'single',
      results: [
        { index: 0, agent: 'worker', status: 'complete', cwd: '/child', messages: bashMessages },
        { index: 0, agent: 'worker', status: 'complete', cwd: '/child', messages: bashMessages }
      ]
    }
  })
  const partialId = 'subagent:parent-1:tc-partial:0'
  assert.equal(
    childUpdates(published, partialId).some(update => update.sessionUpdate === 'tool_call'),
    false
  )
  assert.deepEqual(
    finalSessionMessages(published, partialId).map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  clock += 1_000
  tracker.onToolEnd(
    'tc-partial',
    {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', cwd: '/child', messages: bashMessages }]
      }
    },
    false
  )
  const updates = childUpdates(published, partialId)
  assert.equal(updates.filter(update => update.sessionUpdate === 'tool_call').length, 1)
  assert.deepEqual(updates.find(update => update.sessionUpdate === 'tool_call')._meta, {
    terminal_info: { terminal_id: 'tool-bash', cwd: '/child' }
  })

  // 没有可信子文件时，header 的 cwd 优先于父 cwd；最终返回作为公开回复。
  const headerOnly = writeChild(fixture, 'header-only.jsonl')
  tracker.onToolStart('tc-tailer-cwd', 'subagent', { agent: 'worker', task: 'T' })
  tracker.onToolEnd(
    'tc-tailer-cwd',
    {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', sessionFile: headerOnly, finalOutput: 'Done' }]
      }
    },
    false
  )
  const headerId = 'subagent:parent-1:tc-tailer-cwd:0'
  assert.equal(childAnnouncements(published, headerId).at(-1)?.cwd, undefined)
  assert.equal(
    childUpdates(published, headerId).some(update => update.content?.text === 'Done'),
    true
  )

  // 快照提供 cwd 时用于定位；无 cwd 时用父会话 cwd。
  tracker.onToolStart('tc-parent-cwd', 'subagent', { agent: 'worker', task: 'P' })
  tracker.onToolEnd(
    'tc-parent-cwd',
    {
      details: { mode: 'single', results: [{ index: 0, agent: 'worker', status: 'complete', messages: bashMessages }] }
    },
    false
  )
  const parentId = 'subagent:parent-1:tc-parent-cwd:0'
  assert.equal(
    childUpdates(published, parentId).find(update => update.sessionUpdate === 'tool_call')._meta.terminal_info.cwd,
    fixture.workCwd
  )

  // 没有可信父会话文件时不读取子会话文件，退回工具结果摘要。
  const noTrustPublished: Published[] = []
  const noTrust = createTracker(fixture, { published: noTrustPublished, parentSessionFile: null })
  noTrust.onToolStart('tc-notrust', 'subagent', { agent: 'worker', task: 'T' })
  noTrust.onToolEnd(
    'tc-notrust',
    {
      details: {
        mode: 'single',
        results: [
          { index: 0, agent: 'worker', status: 'complete', sessionFile: headerOnly, finalOutput: 'Fallback text' }
        ]
      }
    },
    false
  )
  assert.equal(JSON.stringify(noTrustPublished).includes('Fallback text'), true)
  noTrust.dispose()
})

test('subagents: SubagentTracker background runs track status.json after the parent turn and survive cancel', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const childFile = writeChild(fixture, 'bg.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'Run background' }
    }
  ])
  const dir = makeAsyncDir(t, 'run-bg')
  let clock = 1_000
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000, now: () => clock })
  t.after(() => tracker.dispose())

  writeStatus(dir, {
    runId: 'run-bg',
    sessionId: 'parent-1',
    toolCallId: 'tc-bg',
    sessionRoot: fixture.sessionRoot,
    state: 'running',
    steps: [
      {
        agent: 'worker',
        sessionName: 'Background job',
        sessionFile: childFile,
        status: 'running',
        currentTool: 'read',
        currentPath: 'src/a.ts',
        startedAt: 500
      }
    ]
  })
  tracker.onToolStart('tc-bg', 'subagent', { agent: 'worker', task: 'Run background', async: true })
  tracker.onToolEnd('tc-bg', { details: { mode: 'single', asyncId: 'run-bg', asyncDir: dir, results: [] } }, false)
  const childId = 'subagent:parent-1:tc-bg:0'
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })

  clock += 10_000
  tracker.onParentCancelled()
  t.mock.timers.tick(1_000)
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })
  assert.match(JSON.stringify(summaryUpdates(published).at(-1)), /10s/)

  appendFileSync(
    childFile,
    jsonl({
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'assistant', content: 'Finished background' }
    })
  )
  writeStatus(dir, {
    runId: 'run-bg',
    sessionId: 'parent-1',
    toolCallId: 'tc-bg',
    sessionRoot: fixture.sessionRoot,
    state: 'complete',
    steps: [{ agent: 'worker', sessionFile: childFile, status: 'complete', startedAt: 500 }]
  })
  clock += 5_000
  t.mock.timers.tick(1_000)
  assert.equal(
    childUpdates(published, childId).some(update => update.content?.text === 'Finished background'),
    true
  )
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })
  const finalSummary = summaryUpdates(published).at(-1)!
  assert.equal(finalSummary.status, 'completed')
  assert.match(finalSummary.content[0].content.text, /1 completed/)
  assert.match(finalSummary.content[0].content.text, /15s/)

  // 计时器在任务结束后清理，不再产生更新。
  const before = published.length
  t.mock.timers.tick(10_000)
  assert.equal(published.length, before)
})

test('subagents: running status defers fallback for a late trusted child file without duplicate or lost results', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  const dir = makeAsyncDir(t, 'run-late-file')
  const childFile = join(fixture.sessionRoot, 'run-0', 'late-running.jsonl')
  const runningStatus = {
    runId: 'run-late-file',
    sessionId: 'parent-1',
    toolCallId: 'tc-late-file',
    state: 'running',
    steps: [
      {
        index: 0,
        agent: 'worker',
        status: 'complete',
        sessionFile: childFile,
        task: 'STATUS_TASK',
        finalOutput: 'STATUS_RESULT'
      }
    ]
  }
  writeStatus(dir, runningStatus)
  tracker.onToolStart('tc-late-file', 'subagent', { agent: 'worker', task: 'LAUNCH_TASK', async: true })
  tracker.onToolEnd(
    'tc-late-file',
    { details: { mode: 'single', asyncId: 'run-late-file', asyncDir: dir, results: [] } },
    false
  )
  const childId = 'subagent:parent-1:tc-late-file:0'
  assert.deepEqual(
    finalSessionMessages(published, childId).map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(JSON.stringify(published).includes('STATUS_RESULT'), false)
  assert.equal(JSON.stringify(published).includes('STATUS_TASK'), false)

  writeChild(fixture, 'late-running.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'REAL_TASK' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Real reply' },
          { type: 'toolCall', id: 'local-result', name: 'read', arguments: { path: 'src/late.ts' } }
        ]
      }
    },
    {
      type: 'message',
      id: 'tr1',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'local-result',
        toolName: 'read',
        content: [{ type: 'text', text: 'Real tool result' }]
      }
    },
    {
      type: 'message',
      id: 'u2',
      timestamp: '2026-01-01T00:00:15.000Z',
      message: { role: 'user', content: 'SECOND_REAL_TASK' }
    }
  ])
  t.mock.timers.tick(1_000)
  const child = childUpdates(published, childId)
  assert.deepEqual(
    finalSessionMessages(published, childId).map(message => message.text),
    ['REAL_TASK', 'SECOND_REAL_TASK']
  )
  assert.equal(
    child.some(update => update.sessionUpdate === 'session_message' && update.messageId === 'msg-1'),
    false
  )
  assert.equal(
    child.filter(update => update.sessionUpdate === 'tool_call' && update.toolCallId === 'local-result').length,
    1
  )
  assert.equal(
    child.filter(update => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'local-result').length,
    1
  )
  assert.equal(
    child.some(
      update =>
        update.sessionUpdate === 'tool_call_update' &&
        update.toolCallId === 'local-result' &&
        update.content?.[0]?.content?.text === 'Real tool result'
    ),
    true
  )
  assert.equal(
    child.filter(update => update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'Real reply')
      .length,
    1
  )
  const wire = JSON.stringify(published)
  assert.equal(wire.includes('STATUS_TASK'), false)
  assert.equal(wire.includes('STATUS_RESULT'), false)
  assert.equal(wire.includes('LAUNCH_TASK'), false)

  writeStatus(dir, { ...runningStatus, state: 'complete' })
  t.mock.timers.tick(1_000)
  const finalizedChild = childUpdates(published, childId)
  assert.deepEqual(
    finalSessionMessages(published, childId).map(message => message.text),
    ['REAL_TASK', 'SECOND_REAL_TASK']
  )
  assert.equal(
    finalizedChild.filter(update => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'local-result')
      .length,
    1
  )
  assert.equal(
    finalizedChild.filter(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'Real reply'
    ).length,
    1
  )
})

test('subagents: fileless child fallback settles once with task and tool results', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  const dir = makeAsyncDir(t, 'run-no-file')
  const runningStatus = {
    runId: 'run-no-file',
    sessionId: 'parent-1',
    toolCallId: 'tc-no-file',
    state: 'running',
    steps: [
      {
        index: 0,
        agent: 'worker',
        status: 'complete',
        task: 'NO_FILE_TASK',
        finalOutput: 'NO_FILE_RESULT'
      },
      {
        index: 1,
        agent: 'worker',
        status: 'complete',
        task: 'NO_FILE_TOOL_TASK',
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'no-file-tool', name: 'read', arguments: { path: 'src/no-file.ts' } }]
          },
          {
            role: 'toolResult',
            toolCallId: 'no-file-tool',
            toolName: 'read',
            content: [{ type: 'text', text: 'NO_FILE_TOOL_RESULT' }]
          },
          { role: 'assistant', content: 'NO_FILE_FINAL' }
        ]
      }
    ]
  }
  writeStatus(dir, runningStatus)
  tracker.onToolStart('tc-no-file', 'subagent', { agent: 'worker', task: 'NO_FILE_LAUNCH', async: true })
  tracker.onToolEnd(
    'tc-no-file',
    { details: { mode: 'single', asyncId: 'run-no-file', asyncDir: dir, results: [] } },
    false
  )
  const textChildId = 'subagent:parent-1:tc-no-file:0'
  const toolChildId = 'subagent:parent-1:tc-no-file:1'
  assert.equal(JSON.stringify(published).includes('NO_FILE_RESULT'), false)
  assert.equal(JSON.stringify(published).includes('NO_FILE_TOOL_RESULT'), false)

  writeStatus(dir, { ...runningStatus, state: 'complete' })
  t.mock.timers.tick(1_000)
  const textMessages = finalSessionMessages(published, textChildId)
  assert.deepEqual(
    textMessages.map(message => message.text),
    ['NO_FILE_TASK']
  )
  assert.equal(
    childUpdates(published, textChildId).filter(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'NO_FILE_RESULT'
    ).length,
    1
  )
  const textRawMessages = childUpdates(published, textChildId).filter(
    update => update.sessionUpdate === 'session_message'
  )
  assert.equal(textRawMessages.length, 2)
  assert.equal(textRawMessages[0]!.messageId, textRawMessages[1]!.messageId)
  assert.equal(childAnnouncements(published, textChildId).at(-1)?.state?.stopReason, 'end_turn')

  const toolChild = childUpdates(published, toolChildId)
  assert.deepEqual(
    finalSessionMessages(published, toolChildId).map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(
    toolChild.filter(update => update.sessionUpdate === 'tool_call' && update.toolCallId === 'no-file-tool').length,
    1
  )
  assert.equal(
    toolChild.filter(update => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'no-file-tool')
      .length,
    1
  )
  assert.equal(
    toolChild.some(
      update =>
        update.sessionUpdate === 'tool_call_update' &&
        update.toolCallId === 'no-file-tool' &&
        update.content?.[0]?.content?.text === 'NO_FILE_TOOL_RESULT'
    ),
    true
  )
  assert.equal(
    toolChild.filter(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'NO_FILE_FINAL'
    ).length,
    1
  )
  assert.equal(childAnnouncements(published, toolChildId).at(-1)?.state?.stopReason, 'end_turn')
})

test('subagents: async tool end with terminal results defers fallback until the late child file arrives', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  const dir = makeAsyncDir(t, 'run-result-late')
  const childFile = join(fixture.sessionRoot, 'run-0', 'late-result.jsonl')
  const runningStatus = {
    runId: 'run-result-late',
    sessionId: 'parent-1',
    toolCallId: 'tc-result-late',
    state: 'running',
    steps: [
      {
        index: 0,
        agent: 'worker',
        status: 'complete',
        sessionFile: childFile,
        task: 'STATUS_TASK',
        finalOutput: 'STATUS_RESULT'
      }
    ]
  }
  writeStatus(dir, runningStatus)
  tracker.onToolStart('tc-result-late', 'subagent', { agent: 'worker', task: 'LAUNCH_TASK', async: true })
  tracker.onToolEnd(
    'tc-result-late',
    {
      details: {
        mode: 'single',
        asyncId: 'run-result-late',
        asyncDir: dir,
        results: [
          {
            index: 0,
            agent: 'worker',
            status: 'complete',
            sessionFile: childFile,
            task: 'RESULT_TASK',
            finalOutput: 'RESULT_TEXT'
          }
        ]
      }
    },
    false
  )
  const childId = 'subagent:parent-1:tc-result-late:0'
  assert.deepEqual(
    finalSessionMessages(published, childId).map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  const wireBeforeFile = JSON.stringify(published)
  for (const text of ['RESULT_TASK', 'RESULT_TEXT', 'STATUS_TASK', 'STATUS_RESULT']) {
    assert.equal(wireBeforeFile.includes(text), false, text)
  }

  writeChild(fixture, 'late-result.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'REAL_TASK' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'assistant', content: 'REAL_REPLY' }
    }
  ])
  t.mock.timers.tick(1_000)
  assert.deepEqual(
    finalSessionMessages(published, childId).map(message => message.text),
    ['REAL_TASK']
  )
  assert.deepEqual(
    finalSessionMessages(published, 'parent-1')
      .filter(message => message.recipientSessionId === childId)
      .map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(
    childUpdates(published, childId).some(
      update => update.sessionUpdate === 'session_message' && update.messageId === 'msg-1'
    ),
    false
  )
  assert.equal(
    childUpdates(published, childId).filter(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'REAL_REPLY'
    ).length,
    1
  )

  writeStatus(dir, {
    ...runningStatus,
    state: 'complete',
    steps: [{ index: 0, agent: 'worker', status: 'complete', sessionFile: childFile }]
  })
  t.mock.timers.tick(1_000)
  assert.deepEqual(
    finalSessionMessages(published, childId).map(message => message.text),
    ['REAL_TASK']
  )
  assert.equal(
    childUpdates(published, childId).filter(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'REAL_REPLY'
    ).length,
    1
  )
  assert.equal(
    childAnnouncements(published, childId).filter(update => update.state?.stopReason === 'end_turn').length,
    1
  )
  assert.equal(JSON.stringify(published).includes('RESULT_TEXT'), false)
})

test('subagents: fileless async terminal results keep fallback until settlement', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  const dir = makeAsyncDir(t, 'run-result-fileless')
  const runningStatus = {
    runId: 'run-result-fileless',
    sessionId: 'parent-1',
    toolCallId: 'tc-result-fileless',
    state: 'running',
    steps: [{ index: 0, agent: 'worker', status: 'complete' }]
  }
  writeStatus(dir, runningStatus)
  tracker.onToolStart('tc-result-fileless', 'subagent', { agent: 'worker', task: 'LAUNCH_TASK', async: true })
  tracker.onToolEnd(
    'tc-result-fileless',
    {
      details: {
        mode: 'single',
        asyncId: 'run-result-fileless',
        asyncDir: dir,
        results: [{ index: 0, agent: 'worker', status: 'complete', task: 'RESULT_TASK', finalOutput: 'RESULT_TEXT' }]
      }
    },
    false
  )
  const childId = 'subagent:parent-1:tc-result-fileless:0'
  assert.deepEqual(
    finalSessionMessages(published, childId).map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  const wireBeforeSettlement = JSON.stringify(published)
  assert.equal(wireBeforeSettlement.includes('RESULT_TASK'), false)
  assert.equal(wireBeforeSettlement.includes('RESULT_TEXT'), false)

  writeStatus(dir, { ...runningStatus, state: 'complete' })
  t.mock.timers.tick(1_000)
  assert.deepEqual(
    finalSessionMessages(published, childId).map(message => message.text),
    ['RESULT_TASK']
  )
  assert.equal(
    childUpdates(published, childId).filter(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'RESULT_TEXT'
    ).length,
    1
  )
  assert.equal(
    childAnnouncements(published, childId).filter(update => update.state?.stopReason === 'end_turn').length,
    1
  )
})

test('subagents: SubagentTracker truncated terminal status marks running children unknown', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  const dir = makeAsyncDir(t, 'run-trunc')
  writeStatus(dir, {
    runId: 'run-trunc',
    sessionId: 'parent-1',
    toolCallId: 'tc-trunc',
    state: 'running',
    steps: [{ agent: 'worker', status: 'running' }]
  })
  tracker.onToolStart('tc-trunc', 'subagent', { agent: 'worker', task: 'T', async: true })
  tracker.onToolEnd(
    'tc-trunc',
    { details: { mode: 'single', asyncId: 'run-trunc', asyncDir: dir, results: [] } },
    false
  )
  const childId = 'subagent:parent-1:tc-trunc:0'
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })

  writeStatus(dir, { runId: 'run-trunc', sessionId: 'parent-1', toolCallId: 'tc-trunc', state: 'complete', steps: [] })
  t.mock.timers.tick(1_000)
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'unknown' })
  assert.equal(
    childAnnouncements(published, childId).some(update => update.state?.stopReason === 'end_turn'),
    false
  )
  assert.match(JSON.stringify(summaryUpdates(published).at(-1)), /1 unknown/)
  assert.equal(summaryUpdates(published).at(-1)?.status, 'failed')
})

test('subagents: SubagentTracker transient status failures retry, reset and eventually expire', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, {
    published,
    pollIntervalMs: 1_000,
    maxStatusReadFailures: 3
  })
  t.after(() => tracker.dispose())
  const dir = makeAsyncDir(t, 'run-retry')
  tracker.onToolStart('tc-retry', 'subagent', { agent: 'worker', task: 'T', async: true })
  tracker.onToolEnd(
    'tc-retry',
    { details: { mode: 'single', asyncId: 'run-retry', asyncDir: dir, results: [] } },
    false
  )
  const childId = 'subagent:parent-1:tc-retry:0'

  // 缺失 status.json 记一次瞬时失败，未达上限前继续。
  t.mock.timers.tick(1_000)
  assert.equal(
    childAnnouncements(published, childId).some(update => update.state?.state === 'unknown'),
    false
  )

  // 文件恢复后清理失败计数。
  writeStatus(dir, {
    runId: 'run-retry',
    sessionId: 'parent-1',
    toolCallId: 'tc-retry',
    state: 'running',
    steps: [{ agent: 'worker', status: 'running' }]
  })
  t.mock.timers.tick(1_000)
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })

  // 坏 JSON 是瞬时错误；连续达到上限后结束为 unknown。
  writeFileSync(join(dir, 'status.json'), '{bad')
  t.mock.timers.tick(1_000)
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })
  t.mock.timers.tick(1_000)
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })
  t.mock.timers.tick(1_000)
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'unknown' })
})

test('subagents: SubagentTracker status ownership checks reject mismatched parent, tool, run and root', t => {
  const fixture = makeParent(t)
  const dir = makeAsyncDir(t, 'run-check')
  const cases: Array<{ name: string; status: Record<string, unknown>; asyncId?: string }> = [
    {
      name: 'sessionId',
      status: { runId: 'run-check', sessionId: 'other', toolCallId: 'tc-check', state: 'running', steps: [] }
    },
    {
      name: 'toolCallId',
      status: { runId: 'run-check', sessionId: 'parent-1', toolCallId: 'tc-other', state: 'running', steps: [] }
    },
    {
      name: 'runId basename',
      status: { runId: 'other-run', sessionId: 'parent-1', toolCallId: 'tc-check', state: 'running', steps: [] }
    },
    {
      name: 'asyncId mismatch',
      asyncId: 'details-run',
      status: { runId: 'run-check', sessionId: 'parent-1', toolCallId: 'tc-check', state: 'running', steps: [] }
    },
    {
      name: 'sessionRoot mismatch',
      status: {
        runId: 'run-check',
        sessionId: 'parent-1',
        toolCallId: 'tc-check',
        sessionRoot: fixture.root,
        state: 'running',
        steps: []
      }
    },
    {
      name: 'missing sessionId',
      status: { runId: 'run-check', toolCallId: 'tc-check', state: 'running', steps: [] }
    },
    {
      name: 'relative sessionId',
      status: { runId: 'run-check', sessionId: 'relative-id', toolCallId: 'tc-check', state: 'running', steps: [] }
    },
    {
      name: 'wrong session file',
      status: {
        runId: 'run-check',
        sessionId: join(fixture.root, 'other-session.jsonl'),
        toolCallId: 'tc-check',
        state: 'running',
        steps: []
      }
    }
  ]
  for (const entry of cases) {
    t.mock.timers.enable({ apis: ['setInterval'] })
    writeStatus(dir, entry.status)
    const published: Published[] = []
    const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000, maxStatusReadFailures: 1 })
    tracker.onToolStart('tc-check', 'subagent', { agent: 'worker', task: 'T', async: true })
    tracker.onToolEnd(
      'tc-check',
      { details: { mode: 'single', asyncId: entry.asyncId ?? 'run-check', asyncDir: dir, results: [] } },
      false
    )
    const childId = 'subagent:parent-1:tc-check:0'
    assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'unknown' }, entry.name)
    tracker.dispose()
    t.mock.timers.reset()
  }
})

test('subagents: status ownership accepts the trusted parent session file path', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const dir = makeAsyncDir(t, 'run-file-session')
  writeStatus(dir, {
    runId: 'run-file-session',
    sessionId: fixture.parentSessionFile,
    toolCallId: 'tc-file-session',
    state: 'running',
    steps: [{ agent: 'worker', status: 'running' }]
  })
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-file-session', 'subagent', { agent: 'worker', task: 'T', async: true })
  tracker.onToolEnd(
    'tc-file-session',
    { details: { mode: 'single', asyncId: 'run-file-session', asyncDir: dir, results: [] } },
    false
  )
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-file-session:0').at(-1)?.state, {
    state: 'running'
  })
})

test('subagents: SubagentTracker rejects outside temp roots, symlinked status files and missing dirs', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000, maxStatusReadFailures: 1 })
  t.after(() => tracker.dispose())

  // asyncDir 指向文件或带 NUL 路径时立即拒绝。
  const fileDir = join(fixture.root, 'not-a-dir')
  writeFileSync(fileDir, 'x')
  tracker.onToolStart('tc-file', 'subagent', { agent: 'worker', task: 'T', async: true })
  tracker.onToolEnd('tc-file', { details: { mode: 'single', asyncId: 'x', asyncDir: fileDir, results: [] } }, false)
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-file:0').at(-1)?.state, { state: 'unknown' })

  // status.json 指向临时根之外的文件（符号链接逃逸）。
  const inside = makeAsyncDir(t, 'run-link')
  const outsideBase = tempRoot(t, 'pi-acp-link-out-')
  const outsideStatus = join(outsideBase, 'status.json')
  writeStatus(outsideBase, {
    runId: 'run-link',
    sessionId: 'parent-1',
    toolCallId: 'tc-link',
    state: 'running',
    steps: []
  })
  symlinkSync(outsideStatus, join(inside, 'status.json'))
  tracker.onToolStart('tc-link', 'subagent', { agent: 'worker', task: 'T', async: true })
  tracker.onToolEnd(
    'tc-link',
    { details: { mode: 'single', asyncId: 'run-link', asyncDir: inside, results: [] } },
    false
  )
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-link:0').at(-1)?.state, { state: 'unknown' })

  // PI_SUBAGENTS_TEMP_ROOT 配置的根目录可用于 async 状态读取。
  const altBase = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : '/tmp', 'pi-acp-alt-'))
  t.after(() => rmSync(altBase, { recursive: true, force: true }))
  const altDir = makeAsyncDir(t, 'run-alt', altBase)
  writeStatus(altDir, {
    runId: 'run-alt',
    sessionId: 'parent-1',
    toolCallId: 'tc-alt',
    state: 'running',
    steps: [{ agent: 'worker', status: 'running' }]
  })
  const previous = process.env.PI_SUBAGENTS_TEMP_ROOT
  process.env.PI_SUBAGENTS_TEMP_ROOT = altBase
  t.after(() => {
    if (previous === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT
    else process.env.PI_SUBAGENTS_TEMP_ROOT = previous
  })
  const altPublished: Published[] = []
  const altTracker = createTracker(fixture, {
    published: altPublished,
    pollIntervalMs: 1_000,
    maxStatusReadFailures: 1
  })
  altTracker.onToolStart('tc-alt', 'subagent', { agent: 'worker', task: 'T', async: true })
  altTracker.onToolEnd(
    'tc-alt',
    { details: { mode: 'single', asyncId: 'run-alt', asyncDir: altDir, results: [] } },
    false
  )
  assert.deepEqual(childAnnouncements(altPublished, 'subagent:parent-1:tc-alt:0').at(-1)?.state, { state: 'running' })
  altTracker.dispose()
})

test('subagents: SubagentTracker replays history once and resumes background work without duplicating status', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const childFile = writeChild(fixture, 'replay.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'Replayed task' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'assistant', content: 'Replayed reply' }
    }
  ])
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())

  const result = {
    details: {
      mode: 'single',
      results: [{ index: 0, agent: 'worker', sessionFile: childFile, exitCode: 0, finalOutput: 'Replayed reply' }]
    }
  }
  tracker.replay('tc-replay', { agent: 'worker', task: 'Replayed task', label: 'Replay' }, result)
  tracker.replay('tc-replay', { agent: 'worker', task: 'Replayed task', label: 'Replay' }, result)
  const childId = 'subagent:parent-1:tc-replay:0'
  assert.equal(childAnnouncements(published, childId).length, 1)
  assert.equal(childAnnouncements(published, childId)[0]?.state, undefined)
  assert.equal(
    childUpdates(published, childId).filter(update => update.sessionUpdate === 'agent_message_chunk').length,
    1
  )
  assert.equal(childUpdates(published, childId).filter(update => update.sessionUpdate === 'tool_call_update').length, 0)
  const replayedChildMessages = finalSessionMessages(published, childId)
  const replayedParentMessages = finalSessionMessages(published, 'parent-1').filter(
    message => message.recipientSessionId === childId
  )
  assert.deepEqual(
    replayedChildMessages.map(message => message.text),
    ['Replayed task']
  )
  assert.deepEqual(
    replayedParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(replayedChildMessages[0]!.senderMessageId, replayedParentMessages[0]!.messageId)
  assert.equal(replayedParentMessages[0]!.recipientMessageId, replayedChildMessages[0]!.messageId)

  // 重放阶段不报告工作状态；resume 不再重复子会话内容。
  const updatesAtReplay = published.length
  tracker.resume()
  assert.equal(published.length, updatesAtReplay)
  tracker.resume()
  assert.equal(published.length, updatesAtReplay)

  // 重放异步运行：历史中已完成的孩子在 resume 后不重复状态；运行中的孩子报告 running 并继续轮询。
  const dir = makeAsyncDir(t, 'run-replay-async')
  writeStatus(dir, {
    runId: 'run-replay-async',
    sessionId: 'parent-1',
    toolCallId: 'tc-replay-async',
    state: 'running',
    steps: [
      { agent: 'worker', childId: 'done', status: 'complete' },
      { agent: 'worker', childId: 'live', status: 'running' }
    ]
  })
  const replayAsyncPublished: Published[] = []
  const replayTracker = createTracker(fixture, { published: replayAsyncPublished, pollIntervalMs: 1_000 })
  replayTracker.replay(
    'tc-replay-async',
    { agent: 'worker', task: 'T', async: true },
    { details: { mode: 'single', asyncId: 'run-replay-async', asyncDir: dir, results: [] } }
  )
  const doneId = 'subagent:parent-1:tc-replay-async:done'
  const liveId = 'subagent:parent-1:tc-replay-async:live'
  assert.equal(childAnnouncements(replayAsyncPublished, doneId)[0]?.state, undefined)
  assert.equal(childAnnouncements(replayAsyncPublished, liveId)[0]?.state, undefined)
  const doneAnnouncementsAtReplay = childAnnouncements(replayAsyncPublished, doneId).length
  assert.equal(doneAnnouncementsAtReplay, 1)
  replayTracker.resume()
  assert.equal(childAnnouncements(replayAsyncPublished, liveId).at(-1)?.state?.state, 'running')
  // 历史重放不报告状态；resume 后可信实时终态确认一次，后续轮询不重复。
  assert.deepEqual(childAnnouncements(replayAsyncPublished, doneId).at(-1)?.state, {
    state: 'idle',
    stopReason: 'end_turn'
  })
  const doneAnnouncementsAfterResume = childAnnouncements(replayAsyncPublished, doneId).length
  assert.equal(doneAnnouncementsAfterResume, doneAnnouncementsAtReplay + 1)
  t.mock.timers.tick(1_000)
  assert.equal(childAnnouncements(replayAsyncPublished, doneId).length, doneAnnouncementsAfterResume)
  replayTracker.dispose()
})

test('subagents: replayed running async status stays unconfirmed until a trusted live poll restores it', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  const dir = makeAsyncDir(t, 'run-hist-running')
  const runningStatus = {
    runId: 'run-hist-running',
    sessionId: 'parent-1',
    toolCallId: 'tc-hist-running',
    state: 'running',
    steps: [{ index: 0, agent: 'worker', status: 'running' }]
  }
  writeStatus(dir, runningStatus)
  tracker.replay(
    'tc-hist-running',
    { agent: 'worker', task: 'REPLAY_TASK', async: true },
    { details: { mode: 'single', asyncId: 'run-hist-running', asyncDir: dir, results: [] } }
  )
  const childId = 'subagent:parent-1:tc-hist-running:0'
  const states = () =>
    childAnnouncements(published, childId)
      .map(update => update.state)
      .filter(Boolean)
  assert.deepEqual(states(), [])

  rmSync(join(dir, 'status.json'))
  const beforeResume = published.length
  tracker.resume()
  assert.equal(published.length, beforeResume)
  assert.deepEqual(states(), [])
  t.mock.timers.tick(1_000)
  assert.deepEqual(states(), [])

  writeStatus(dir, runningStatus)
  t.mock.timers.tick(1_000)
  assert.deepEqual(states(), [{ state: 'running' }])
  t.mock.timers.tick(1_000)
  assert.deepEqual(states(), [{ state: 'running' }])

  writeStatus(dir, {
    ...runningStatus,
    state: 'complete',
    steps: [{ index: 0, agent: 'worker', status: 'complete' }]
  })
  t.mock.timers.tick(1_000)
  assert.deepEqual(states(), [{ state: 'running' }, { state: 'idle', stopReason: 'end_turn' }])
})

test('subagents: historical pending final line never reports its terminal state on resume or retry expiry', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const childFile = writeChild(fixture, 'pending-historical.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'REPLAY_TASK' }
    }
  ])
  appendFileSync(childFile, '{"type":"message","id":"broken"')
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  tracker.replay(
    'tc-pending-historical',
    { agent: 'worker', task: 'REPLAY_TASK' },
    {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', sessionFile: childFile }]
      }
    }
  )
  const childId = 'subagent:parent-1:tc-pending-historical:0'
  const terminalStates = () =>
    childAnnouncements(published, childId).filter(update => update.state?.stopReason === 'end_turn')
  assert.equal(terminalStates().length, 0)

  tracker.resume()
  for (let attempt = 0; attempt < 21; attempt++) {
    t.mock.timers.tick(1_000)
    await drain()
  }
  assert.equal(terminalStates().length, 0)
  assert.equal(
    childAnnouncements(published, childId).some(update => update.state !== undefined),
    false
  )
  assert.deepEqual(
    finalSessionMessages(published, childId).map(message => message.text),
    ['REPLAY_TASK']
  )
  const afterExpiry = published.length
  t.mock.timers.tick(5_000)
  await drain()
  assert.equal(published.length, afterExpiry)
})

test('subagents: unconfirmed historical settle stays silent for transient, rejected and unlisted children', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const runId = 'run-hist-settle'
  const toolCallId = 'tc-hist-settle'
  const makeReplay = (published: Published[], dir: string, maxStatusReadFailures?: number) => {
    const tracker = createTracker(fixture, {
      published,
      pollIntervalMs: 1_000,
      maxStatusReadFailures
    })
    t.after(() => tracker.dispose())
    tracker.replay(
      toolCallId,
      { agent: 'worker', task: 'HIST_TASK', async: true },
      {
        details: {
          mode: 'single',
          asyncId: runId,
          asyncDir: dir,
          results: [{ index: 0, agent: 'worker', status: 'complete' }]
        }
      }
    )
    return tracker
  }
  const childId = `subagent:parent-1:${toolCallId}:0`

  // transient: 历史状态文件在 resume 前消失，重试耗尽后不把历史终态当当前状态上报。
  const transientDir = makeAsyncDir(t, runId)
  writeStatus(transientDir, {
    runId,
    sessionId: 'parent-1',
    toolCallId,
    state: 'running',
    steps: [{ index: 0, agent: 'worker', status: 'complete' }]
  })
  const transientPublished: Published[] = []
  const transientTracker = makeReplay(transientPublished, transientDir, 1)
  rmSync(join(transientDir, 'status.json'))
  transientTracker.resume()
  assert.equal(
    childAnnouncements(transientPublished, childId).some(update => update.state !== undefined),
    false
  )

  // rejected: 状态文件归属其他父会话，结算也不回报历史状态。
  const rejectedDir = makeAsyncDir(t, runId)
  writeStatus(rejectedDir, {
    runId,
    sessionId: 'parent-1',
    toolCallId,
    state: 'running',
    steps: [{ index: 0, agent: 'worker', status: 'complete' }]
  })
  const rejectedPublished: Published[] = []
  const rejectedTracker = makeReplay(rejectedPublished, rejectedDir)
  writeStatus(rejectedDir, {
    runId,
    sessionId: 'other-parent',
    toolCallId,
    state: 'running',
    steps: [{ index: 0, agent: 'worker', status: 'complete' }]
  })
  rejectedTracker.resume()
  assert.equal(
    childAnnouncements(rejectedPublished, childId).some(update => update.state !== undefined),
    false
  )

  // unlisted: 可信实时状态只列出 live 子项，未列出的历史子项保持静默。
  const unlistedDir = makeAsyncDir(t, runId)
  writeStatus(unlistedDir, {
    runId,
    sessionId: 'parent-1',
    toolCallId,
    state: 'running',
    steps: [{ childId: 'live', agent: 'worker', status: 'running' }]
  })
  const unlistedPublished: Published[] = []
  const unlistedTracker = makeReplay(unlistedPublished, unlistedDir)
  unlistedTracker.resume()
  const liveChildId = `subagent:parent-1:${toolCallId}:live`
  assert.equal(
    childAnnouncements(unlistedPublished, childId).some(update => update.state !== undefined),
    false
  )
  assert.deepEqual(childAnnouncements(unlistedPublished, liveChildId).at(-1)?.state, { state: 'running' })
  writeStatus(unlistedDir, {
    runId,
    sessionId: 'parent-1',
    toolCallId,
    state: 'complete',
    steps: [{ childId: 'live', agent: 'worker', status: 'complete' }]
  })
  t.mock.timers.tick(1_000)
  assert.equal(
    childAnnouncements(unlistedPublished, childId).some(update => update.state !== undefined),
    false
  )
  assert.deepEqual(childAnnouncements(unlistedPublished, liveChildId).at(-1)?.state, {
    state: 'idle',
    stopReason: 'end_turn'
  })
})

test('subagents: replayed terminal async status stays unconfirmed until one trusted live poll confirms it', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  const dir = makeAsyncDir(t, 'run-replay-done')
  writeStatus(dir, {
    runId: 'run-replay-done',
    sessionId: 'parent-1',
    toolCallId: 'tc-replay-done',
    state: 'complete',
    steps: [{ childId: 'done', agent: 'worker', status: 'complete' }]
  })
  tracker.replay(
    'tc-replay-done',
    { agent: 'worker', task: 'REPLAY_TASK', async: true },
    { details: { mode: 'single', asyncId: 'run-replay-done', asyncDir: dir, results: [] } }
  )
  const childId = 'subagent:parent-1:tc-replay-done:done'
  const confirmed = () => childAnnouncements(published, childId).filter(update => update.state !== undefined)
  assert.equal(confirmed().length, 0)
  tracker.resume()
  assert.equal(confirmed().length, 1)
  assert.deepEqual(confirmed()[0]?.state, { state: 'idle', stopReason: 'end_turn' })
  t.mock.timers.tick(1_000)
  assert.equal(confirmed().length, 1)
})

test('subagents: SubagentTracker summary batches the controlled clock and does not accumulate old tasks', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  let clock = 1_000
  const tracker = createTracker(fixture, { published, pollIntervalMs: 60_000, now: () => clock })
  t.after(() => tracker.dispose())

  const makeRun = (runId: string, toolCallId: string, rows: unknown[]) => {
    const dir = makeAsyncDir(t, runId)
    writeStatus(dir, { runId, sessionId: 'parent-1', toolCallId, state: 'running', steps: rows })
    return dir
  }
  const args5 = { tasks: Array.from({ length: 5 }, () => ({ agent: 'worker', task: 'same' })), async: true }
  const dir1 = makeRun(
    'run-batch-1',
    'batch-1',
    Array.from({ length: 5 }, () => ({ agent: 'worker', status: 'running' }))
  )
  const dir2 = makeRun(
    'run-batch-2',
    'batch-2',
    Array.from({ length: 5 }, () => ({ agent: 'worker', status: 'running' }))
  )

  tracker.onToolStart('batch-1', 'subagent', args5)
  tracker.onToolEnd(
    'batch-1',
    { details: { mode: 'parallel', asyncId: 'run-batch-1', asyncDir: dir1, results: [] } },
    false
  )
  assert.match(summaryUpdates(published).at(-1)?.title, /5 running/)

  tracker.onToolStart('batch-2', 'subagent', args5)
  tracker.onToolEnd(
    'batch-2',
    { details: { mode: 'parallel', asyncId: 'run-batch-2', asyncDir: dir2, results: [] } },
    false
  )
  const cardId = summaryUpdates(published)[0].toolCallId
  assert.equal(
    summaryUpdates(published).every(update => update.toolCallId === cardId),
    true
  )
  assert.equal(summaryUpdates(published)[0].sessionUpdate, 'tool_call')
  assert.match(summaryUpdates(published).at(-1)?.title, /10 running/)
  assert.match(
    summaryUpdates(published).at(-1)?.content[0].content.text,
    /10 running, 0 completed, 0 failed, 0 cancelled, 0 unknown/
  )

  // 相同快照与时钟合并；推进时钟后刷新耗时和当前工具。
  clock += 10_000
  tracker.onToolUpdate('batch-1', {
    details: {
      mode: 'parallel',
      progress: Array.from({ length: 5 }, (_, i) => ({
        agent: 'worker',
        status: 'running',
        ...(i === 0 ? { currentTool: 'read', currentPath: 'src/a.ts' } : {})
      }))
    }
  })
  const afterClock = summaryUpdates(published).at(-1)!
  assert.match(afterClock.content[0].content.text, /read src\/a\.ts/)
  assert.match(afterClock.content[0].content.text, /10s/)
  const count = summaryUpdates(published).length
  tracker.onToolUpdate('batch-1', {
    details: {
      mode: 'parallel',
      progress: Array.from({ length: 5 }, (_, i) => ({
        agent: 'worker',
        status: 'running',
        ...(i === 0 ? { currentTool: 'read', currentPath: 'src/a.ts' } : {})
      }))
    }
  })
  assert.equal(summaryUpdates(published).length, count)

  // 乱序终态：成功、失败、取消、失联。第二批终态省略部分子任务时标 unknown。
  clock += 5_000
  writeStatus(dir1, {
    runId: 'run-batch-1',
    sessionId: 'parent-1',
    toolCallId: 'batch-1',
    state: 'complete',
    steps: [
      { agent: 'worker', status: 'complete' },
      { agent: 'worker', status: 'failed', error: 'boom' },
      { agent: 'worker', status: 'stopped' },
      { agent: 'worker', status: 'detached' },
      { agent: 'worker', status: 'complete' }
    ]
  })
  t.mock.timers.tick(60_000)
  const afterBatch1 = summaryUpdates(published).at(-1)!
  assert.match(afterBatch1.content[0].content.text, /5 running, 2 completed, 1 failed, 1 cancelled, 1 unknown/)
  assert.match(afterBatch1.content[0].content.text, /completed/)
  assert.match(afterBatch1.content[0].content.text, /cancelled/)
  assert.match(afterBatch1.content[0].content.text, /unknown/)

  writeStatus(dir2, {
    runId: 'run-batch-2',
    sessionId: 'parent-1',
    toolCallId: 'batch-2',
    state: 'complete',
    steps: [
      { agent: 'worker', status: 'complete' },
      { agent: 'worker', status: 'failed', error: 'cap' },
      { agent: 'worker', status: 'complete' }
    ]
  })
  t.mock.timers.tick(60_000)
  const finalSummary = summaryUpdates(published).at(-1)!
  assert.equal(finalSummary.toolCallId, cardId)
  assert.equal(finalSummary.status, 'failed')
  assert.match(finalSummary.title, /0 running, 4 completed, 2 failed, 1 cancelled, 3 unknown/)
  assert.match(finalSummary.content[0].content.text, /failed: boom/)
  assert.match(finalSummary.content[0].content.text, /failed: cap/)
  assert.match(finalSummary.content[0].content.text, /15s/)
  assert.equal(
    published.some(([sessionId, update]) => sessionId === 'parent-1' && update.sessionUpdate === 'agent_message_chunk'),
    false
  )
  for (const key of ['3', '4']) {
    const states = childAnnouncements(published, `subagent:parent-1:batch-2:${key}`)
      .map(update => update.state)
      .filter(Boolean)
    assert.equal(
      states.some(state => state.state === 'unknown'),
      true
    )
    assert.equal(
      states.some(state => state.stopReason === 'end_turn'),
      false
    )
  }

  // 新批次创建新卡片，不累计旧任务。
  const dir3 = makeAsyncDir(t, 'run-batch-3')
  writeStatus(dir3, {
    runId: 'run-batch-3',
    sessionId: 'parent-1',
    toolCallId: 'batch-3',
    state: 'running',
    steps: [
      { agent: 'worker', status: 'running' },
      { agent: 'worker', status: 'running' }
    ]
  })
  tracker.onToolStart('batch-3', 'subagent', {
    tasks: [
      { agent: 'worker', task: 'new' },
      { agent: 'worker', task: 'new' }
    ],
    async: true
  })
  tracker.onToolEnd(
    'batch-3',
    { details: { mode: 'parallel', asyncId: 'run-batch-3', asyncDir: dir3, results: [] } },
    false
  )
  const nextSummary = summaryUpdates(published).at(-1)!
  assert.notEqual(nextSummary.toolCallId, cardId)
  assert.match(nextSummary.title, /2 running/)
  assert.equal(
    summaryUpdates(published)
      .filter(update => update.toolCallId === cardId)
      .at(-1),
    finalSummary
  )
})

test('subagents: SubagentTracker dispose releases everything and marks live children unknown', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  const dir = makeAsyncDir(t, 'run-dispose')
  writeStatus(dir, {
    runId: 'run-dispose',
    sessionId: 'parent-1',
    toolCallId: 'tc-dispose',
    state: 'running',
    steps: [
      { agent: 'worker', childId: 'live', status: 'running' },
      { agent: 'worker', childId: 'done', status: 'complete' }
    ]
  })
  tracker.onToolStart('tc-dispose', 'subagent', { agent: 'worker', task: 'T', async: true })
  tracker.onToolEnd(
    'tc-dispose',
    { details: { mode: 'single', asyncId: 'run-dispose', asyncDir: dir, results: [] } },
    false
  )
  const liveId = 'subagent:parent-1:tc-dispose:live'
  const doneId = 'subagent:parent-1:tc-dispose:done'
  assert.deepEqual(childAnnouncements(published, liveId).at(-1)?.state, { state: 'running' })
  assert.deepEqual(childAnnouncements(published, doneId).at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })

  tracker.dispose()
  assert.deepEqual(childAnnouncements(published, liveId).at(-1)?.state, { state: 'unknown' })
  assert.deepEqual(childAnnouncements(published, doneId).at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })
  const disposeSummary = summaryUpdates(published).at(-1)!
  assert.equal(disposeSummary.sessionUpdate, 'tool_call_update')
  assert.equal(disposeSummary.status, 'failed')
  assert.match(disposeSummary.title, /0 running, 1 completed, 0 failed, 0 cancelled, 1 unknown/)
  assert.equal((tracker as any).timer, null)
  const afterDispose = published.length
  tracker.dispose()
  tracker.onToolStart('tc-after', 'subagent', { agent: 'worker', task: 'late' })
  tracker.onToolUpdate('tc-dispose', { details: { mode: 'single', results: [] } })
  tracker.onToolEnd('tc-dispose', { details: { mode: 'single', results: [] } }, false)
  tracker.onParentCancelled()
  tracker.resume()
  tracker.replay('tc-replay', { agent: 'worker', task: 'late' }, {})
  t.mock.timers.tick(10_000)
  assert.equal(published.length, afterDispose)
})

test('subagents: SubagentTracker ignores empty batches and respects no-op updates', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-empty', 'subagent', { agent: 'worker', task: 'Empty' })
  t.mock.timers.tick(1_000)
  assert.equal(summaryUpdates(published).length, 0)
  tracker.onToolEnd('tc-empty', { details: { mode: 'single', results: [] } }, false)
  assert.equal(summaryUpdates(published).length, 1)
})

test('subagents: launch argument variants and invalid updates stay safe', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())

  // 非对象、空列表、无效条目和仅含部分字段的启动参数都生成有效的占位子任务。
  const starts: Array<{ id: string; args: unknown; expectedTitle?: string }> = [
    { id: 'tc-null', args: null },
    {
      id: 'tc-tasks',
      args: { tasks: [null, 'x', {}, { agent: 'worker' }, { label: 'Labelled' }] },
      expectedTitle: 'worker #1'
    },
    { id: 'tc-chain', args: { chain: [{ task: 'Chain task' }] }, expectedTitle: 'subagent #1' },
    { id: 'tc-task-only', args: { task: 'Only task' }, expectedTitle: 'subagent #1' },
    { id: 'tc-label-only', args: { label: 'Only label' }, expectedTitle: 'Only label' },
    { id: 'tc-empty', args: { action: 'resume' } }
  ]
  for (const entry of starts) {
    tracker.onToolStart(entry.id, 'subagent', entry.args)
    tracker.onToolUpdate(entry.id, null)
    tracker.onToolUpdate(entry.id, { details: { mode: 'management', results: [] } })
    tracker.onToolEnd(entry.id, null, false)
    const id = `subagent:parent-1:${entry.id}:0`
    if (entry.expectedTitle) assert.equal(childAnnouncements(published, id)[0]?.title, entry.expectedTitle, entry.id)
    else assert.equal(childAnnouncements(published, id).length, 0, entry.id)
  }
  // tasks 中的空条目和无字段条目被跳过，仅保留两个有效子任务。
  const tasksIds = childAnnouncements(published, 'subagent:parent-1:tc-tasks:0')
  assert.equal(tasksIds.length >= 1, true)
  const allIds = new Set(
    published
      .filter(([, update]) => update.sessionUpdate === 'subagent_update')
      .map(([, update]) => (update as any).sessionId)
  )
  assert.equal(allIds.has('subagent:parent-1:tc-tasks:1'), true)
  assert.equal(allIds.has('subagent:parent-1:tc-tasks:2'), false)
})

test('subagents: truncation, background error handling and malformed results', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 60_000 })
  t.after(() => tracker.dispose())

  tracker.onToolStart('tc-trunc-flag', 'subagent', { agent: 'worker', task: 'T' })
  tracker.onToolEnd(
    'tc-trunc-flag',
    {
      details: {
        mode: 'single',
        truncation: { truncated: true },
        results: [{ index: 0, agent: 'worker', status: 'complete', startedAt: 100, endedAt: 200, durationMs: 100 }]
      }
    },
    false
  )
  assert.equal(childAnnouncements(published, 'subagent:parent-1:tc-trunc-flag:0').at(-1)?.state?.stopReason, 'end_turn')
  assert.match(JSON.stringify(summaryUpdates(published).at(-1)), /0s/)

  // 截断快照只返回部分子项：已匹配项保持真实终态，缺失的启动项按 unknown 计入摘要。
  tracker.onToolStart('tc-trunc-partial', 'subagent', {
    tasks: Array.from({ length: 5 }, (_, index) => ({ agent: 'worker', task: `Task ${index}` }))
  })
  tracker.onToolEnd(
    'tc-trunc-partial',
    {
      details: {
        mode: 'parallel',
        truncation: { truncated: true },
        results: [
          { index: 0, agent: 'worker', status: 'complete' },
          { index: 1, agent: 'worker', status: 'complete' },
          { index: 2, agent: 'worker', status: 'complete' }
        ]
      }
    },
    false
  )
  const partialSummary = summaryUpdates(published).at(-1)!
  assert.equal(partialSummary.status, 'failed')
  assert.match(partialSummary.title, /3 completed, 0 failed, 0 cancelled, 2 unknown/)
  for (const key of ['3', '4']) {
    assert.deepEqual(childAnnouncements(published, `subagent:parent-1:tc-trunc-partial:${key}`).at(-1)?.state, {
      state: 'unknown'
    })
  }

  // 后台运行即使结束事件标记失败，也继续跟踪 asyncDir。
  const dir = makeAsyncDir(t, 'run-bg-error')
  writeStatus(dir, {
    runId: 'run-bg-error',
    sessionId: 'parent-1',
    toolCallId: 'tc-bg-error',
    state: 'running',
    steps: [{ agent: 'worker', status: 'running' }]
  })
  tracker.onToolStart('tc-bg-error', 'subagent', { agent: 'worker', task: 'T', async: true })
  tracker.onToolEnd(
    'tc-bg-error',
    { details: { mode: 'single', asyncId: 'run-bg-error', asyncDir: dir, results: [] } },
    true
  )
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-bg-error:0').at(-1)?.state, {
    state: 'running'
  })

  // 非后台运行带 asyncDir 且 isError 时按错误结束，不读取状态文件。
  const errorDir = makeAsyncDir(t, 'run-error-async')
  writeStatus(errorDir, {
    runId: 'run-error-async',
    sessionId: 'parent-1',
    toolCallId: 'tc-error-async',
    state: 'running',
    steps: [{ agent: 'worker', status: 'running' }]
  })
  tracker.onToolStart('tc-error-async', 'subagent', { agent: 'worker', task: 'T' })
  tracker.onToolEnd(
    'tc-error-async',
    { details: { mode: 'single', asyncId: 'run-error-async', asyncDir: errorDir, results: [] } },
    true
  )
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-error-async:0').at(-1)?.state, {
    state: 'idle',
    stopReason: 'error'
  })
})

test('subagents: settle handles cancelled and failed detached or running children', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())

  const cases: Array<{ id: string; detached: boolean; cancel: boolean; error?: boolean; expected: string }> = [
    { id: 'tc-cancel-plain', detached: false, cancel: true, expected: 'cancelled' },
    { id: 'tc-cancel-detached', detached: true, cancel: true, expected: 'unknown' },
    { id: 'tc-error-plain', detached: false, cancel: false, error: true, expected: 'error' },
    { id: 'tc-error-detached', detached: true, cancel: false, error: true, expected: 'unknown' }
  ]
  for (const entry of cases) {
    tracker.onToolStart(entry.id, 'subagent', { agent: 'worker', task: 'T' })
    tracker.onToolUpdate(entry.id, {
      details: {
        mode: 'single',
        progress: [{ index: 0, agent: 'worker', status: 'running', ...(entry.detached ? { detached: true } : {}) }]
      }
    })
    if (entry.cancel) tracker.onParentCancelled()
    tracker.onToolEnd(entry.id, { details: { mode: 'single', results: [] } }, entry.error === true)
    const state = childAnnouncements(published, `subagent:parent-1:${entry.id}:0`).at(-1)?.state
    if (entry.expected === 'unknown') assert.deepEqual(state, { state: 'unknown' }, entry.id)
    else {
      assert.equal(state?.state, 'idle', entry.id)
      assert.equal(state?.stopReason, entry.expected, entry.id)
    }
  }

  // 最终快照仍报告 running 时，按取消/错误结果和是否脱离运行决定终态。
  const snapshotCases: Array<{ id: string; detached: boolean; cancel: boolean; error?: boolean; expected: string }> = [
    { id: 'tc-sync-cancel-plain', detached: false, cancel: true, expected: 'cancelled' },
    { id: 'tc-sync-cancel-detached', detached: true, cancel: true, expected: 'unknown' },
    { id: 'tc-sync-error-plain', detached: false, cancel: false, error: true, expected: 'error' },
    { id: 'tc-sync-error-detached', detached: true, cancel: false, error: true, expected: 'unknown' }
  ]
  for (const entry of snapshotCases) {
    tracker.onToolStart(entry.id, 'subagent', { agent: 'worker', task: 'T' })
    tracker.onToolUpdate(entry.id, {
      details: {
        mode: 'single',
        progress: [{ index: 0, agent: 'worker', status: 'running', ...(entry.detached ? { detached: true } : {}) }]
      }
    })
    if (entry.cancel) tracker.onParentCancelled()
    tracker.onToolEnd(
      entry.id,
      { details: { mode: 'single', results: [{ index: 0, agent: 'worker', status: 'running' }] } },
      entry.error === true
    )
    const state = childAnnouncements(published, `subagent:parent-1:${entry.id}:0`).at(-1)?.state
    if (entry.expected === 'unknown') assert.deepEqual(state, { state: 'unknown' }, entry.id)
    else {
      assert.equal(state?.state, 'idle', entry.id)
      assert.equal(state?.stopReason, entry.expected, entry.id)
    }
  }
})

test('subagents: terminal status without children materializes unknown launches', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  const dir = makeAsyncDir(t, 'run-empty-terminal')
  writeStatus(dir, {
    runId: 'run-empty-terminal',
    sessionId: 'parent-1',
    toolCallId: 'tc-empty-terminal',
    state: 'complete',
    steps: []
  })
  tracker.onToolStart('tc-empty-terminal', 'subagent', { agent: 'worker', task: 'T', async: true })
  tracker.onToolEnd(
    'tc-empty-terminal',
    { details: { mode: 'single', asyncId: 'run-empty-terminal', asyncDir: dir, results: [] } },
    false
  )
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-empty-terminal:0').at(-1)?.state, {
    state: 'unknown'
  })
  assert.match(JSON.stringify(summaryUpdates(published).at(-1)), /1 unknown/)
})

test('subagents: async status read errors and untrusted roots map to unknown', t => {
  const fixture = makeParent(t)
  const cases: Array<{ name: string; setup: (t: TestContext) => string }> = [
    {
      name: 'missing async dir',
      setup: t => join(tempRoot(t, 'pi-acp-missing-dir-'), 'not-there')
    },
    {
      name: 'nul async dir',
      setup: t => `${makeAsyncDir(t, 'run-nul')}\u0000tail`
    },
    {
      name: 'status directory',
      setup: t => {
        const dir = makeAsyncDir(t, 'run-status-dir')
        mkdirSync(join(dir, 'status.json'))
        return dir
      }
    },
    {
      name: 'oversized status',
      setup: t => {
        const dir = makeAsyncDir(t, 'run-oversized')
        writeStatus(dir, {
          runId: 'run-oversized',
          sessionId: 'parent-1',
          toolCallId: 'tc-status',
          state: 'running',
          steps: []
        })
        truncateSync(join(dir, 'status.json'), 4 * 1024 * 1024 + 1)
        return dir
      }
    },
    {
      name: 'array json status',
      setup: t => {
        const dir = makeAsyncDir(t, 'run-array-status')
        writeStatus(dir, [] as unknown as Record<string, unknown>)
        return dir
      }
    },
    {
      name: 'outside temp root',
      setup: t => {
        const base = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : '/tmp', 'pi-acp-outside-'))
        t.after(() => rmSync(base, { recursive: true, force: true }))
        const dir = makeAsyncDir(t, 'run-outside', base)
        writeStatus(dir, {
          runId: 'run-outside',
          sessionId: 'parent-1',
          toolCallId: 'tc-status',
          state: 'running',
          steps: [{ agent: 'worker', status: 'running' }]
        })
        return dir
      }
    }
  ]
  const previousRoot = process.env.PI_SUBAGENTS_TEMP_ROOT
  delete process.env.PI_SUBAGENTS_TEMP_ROOT
  t.after(() => {
    if (previousRoot === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT
    else process.env.PI_SUBAGENTS_TEMP_ROOT = previousRoot
  })

  for (const entry of cases) {
    const published: Published[] = []
    const tracker = createTracker(fixture, { published, pollIntervalMs: 60_000, maxStatusReadFailures: 1 })
    tracker.onToolStart('tc-status', 'subagent', { agent: 'worker', task: 'T', async: true })
    const dir = entry.setup(t)
    tracker.onToolEnd(
      'tc-status',
      { details: { mode: 'single', asyncId: 'run-status', asyncDir: dir, results: [] } },
      false
    )
    assert.deepEqual(
      childAnnouncements(published, 'subagent:parent-1:tc-status:0').at(-1)?.state,
      { state: 'unknown' },
      entry.name
    )
    tracker.dispose()
  }
})

test('subagents: resume and tick follow live foreground runs and disposed tick is silent', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const clock = 10_000
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000, now: () => clock })
  tracker.onToolStart('tc-live', 'subagent', {
    tasks: [
      { agent: 'worker', task: 'A' },
      { agent: 'worker', task: 'B' }
    ]
  })
  tracker.onToolUpdate('tc-live', {
    details: {
      mode: 'parallel',
      progress: [
        { index: 0, agent: 'worker', status: 'running', currentTool: 'bash', durationMs: 5_000 },
        { index: 1, agent: 'worker', status: 'complete', startedAt: 1_000, endedAt: 2_000, durationMs: 1_000 }
      ]
    }
  })
  const firstId = 'subagent:parent-1:tc-live:0'
  assert.deepEqual(childAnnouncements(published, firstId).at(-1)?.state, { state: 'running' })
  const summary = summaryUpdates(published).at(-1)!
  assert.match(summary.content[0].content.text, /running · bash · 5s/)
  // 负数 durationMs 按 0 处理，不能产生负耗时。
  assert.match(summary.content[0].content.text, /completed · 1s/)

  tracker.resume()
  t.mock.timers.tick(1_000)
  assert.equal(childAnnouncements(published, firstId).at(-1)?.state?.state, 'running')

  tracker.dispose()
  const afterDispose = published.length
  ;(tracker as unknown as { tick: () => void }).tick()
  assert.equal(published.length, afterDispose)
})

test('subagents: negative duration and defaults are handled', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = new SubagentTracker({
    parentSessionId: 'parent-1',
    parentCwd: fixture.workCwd,
    publish: (sessionId, update) => published.push([sessionId, update])
  })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-neg', 'subagent', { agent: 'worker', task: 'T' })
  tracker.onToolUpdate('tc-neg', {
    details: { mode: 'single', progress: [{ index: 0, agent: 'worker', status: 'running', durationMs: -500 }] }
  })
  assert.match(JSON.stringify(summaryUpdates(published).at(-1)), /0s/)
  tracker.dispose()
  // 没有任何批次时 dispose 不发送摘要。
  const freshPublished: Published[] = []
  const fresh = new SubagentTracker({
    parentSessionId: 'parent-1',
    parentCwd: fixture.workCwd,
    publish: (sessionId, update) => freshPublished.push([sessionId, update])
  })
  fresh.dispose()
  assert.equal(freshPublished.length, 0)
})

test('subagents: tracker identity uses runId and hash keys when indexing snapshots', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-runid', 'subagent', { agent: 'worker', task: 'T' })
  tracker.onToolUpdate('tc-runid', {
    details: { mode: 'single', progress: [{ index: 0, agent: 'worker', status: 'running', runId: 'run-1' }] }
  })
  const id = 'subagent:parent-1:tc-runid:run:run-1'
  assert.equal(childAnnouncements(published, id).length, 1)
  tracker.onToolEnd(
    'tc-runid',
    { details: { mode: 'single', results: [{ index: 0, agent: 'worker', status: 'complete', runId: 'run-1' }] } },
    false
  )
  assert.deepEqual(childAnnouncements(published, id).at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })
})

test('subagents: settle marks known running children when final snapshot omits them', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())
  // 取消时仍在运行且未在最终快照中的子任务标为 unknown/cancelled。
  tracker.onToolStart('tc-omit-cancel', 'subagent', { agent: 'worker', task: 'T' })
  tracker.onToolUpdate('tc-omit-cancel', {
    details: { mode: 'single', progress: [{ index: 0, agent: 'worker', status: 'running' }] }
  })
  tracker.onParentCancelled()
  tracker.onToolEnd('tc-omit-cancel', { details: { mode: 'single', results: [] } }, false)
  assert.equal(
    childAnnouncements(published, 'subagent:parent-1:tc-omit-cancel:0').at(-1)?.state?.stopReason,
    'cancelled'
  )

  // 错误结束时同样处理遗漏的子任务。
  tracker.onToolStart('tc-omit-error', 'subagent', { agent: 'worker', task: 'T' })
  tracker.onToolUpdate('tc-omit-error', {
    details: { mode: 'single', progress: [{ index: 0, agent: 'worker', status: 'running' }] }
  })
  tracker.onToolEnd('tc-omit-error', { details: { mode: 'single', results: [] } }, true)
  assert.equal(childAnnouncements(published, 'subagent:parent-1:tc-omit-error:0').at(-1)?.state?.stopReason, 'error')
})

test('subagents: launch task fallback distinguishes explicit hiding from missing fields', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())

  // 启动参数显式隐藏的多种形状都不应生成委派任务提示。
  const hiddenLaunchArgs: Array<{ id: string; args: Record<string, unknown> }> = [
    { id: 'hidden-marker', args: { agent: 'worker', task: '[prompt redacted]' } },
    { id: 'hidden-redacted-marker', args: { agent: 'worker', task: '[redacted]' } },
    { id: 'hidden-multi-marker', args: { agent: 'worker', task: '[redacted][redacted]' } },
    { id: 'hidden-null', args: { agent: 'worker', task: null } },
    { id: 'hidden-number', args: { agent: 'worker', task: 42 } },
    { id: 'hidden-empty', args: { agent: 'worker', task: '' } },
    { id: 'hidden-flag', args: { agent: 'worker', task: 'visible task', redacted: true } },
    { id: 'hidden-field', args: { agent: 'worker', task: 'visible task', hidden: true } },
    { id: 'hidden-display', args: { agent: 'worker', task: 'visible task', display: false } }
  ]
  for (const entry of hiddenLaunchArgs) {
    tracker.onToolStart(entry.id, 'subagent', entry.args)
    tracker.onToolEnd(entry.id, { details: { mode: 'single', results: [] } }, false)
    const childId = `subagent:parent-1:${entry.id}:0`
    const childMessages = finalSessionMessages(published, childId)
    assert.deepEqual(
      childMessages.map(message => message.text),
      [NEUTRAL_DELEGATION_TEXT],
      entry.id
    )
    const parentMessages = finalSessionMessages(published, 'parent-1').filter(
      message => message.recipientSessionId === childId
    )
    assert.deepEqual(
      parentMessages.map(message => message.text),
      [NEUTRAL_DELEGATION_TEXT],
      entry.id
    )
    assert.equal(childMessages[0]!.senderMessageId, parentMessages[0]!.messageId, entry.id)
    assert.equal(parentMessages[0]!.recipientMessageId, childMessages[0]!.messageId, entry.id)
    assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })
  }
  const wire = JSON.stringify(published)
  assert.equal(wire.includes('visible task'), false)
  assert.equal(wire.includes('prompt redacted'), false)

  // 快照显式隐藏任务时，即使启动 task 可见也不得补入。
  const snapshotHiddenCases: Array<Record<string, unknown>> = [
    { index: 0, status: 'complete', task: '[prompt redacted]' },
    { index: 0, status: 'complete', task: '[redacted]' },
    { index: 0, status: 'complete', task: null },
    { index: 0, status: 'complete', description: '[prompt redacted]' },
    { index: 0, status: 'complete', task: 'visible snapshot', redacted: true },
    { index: 0, status: 'complete', task: 'visible snapshot', hidden: true },
    { index: 0, status: 'complete', task: 'visible snapshot', display: false }
  ]
  for (const row of snapshotHiddenCases) {
    const id = `snapshot-hidden-${snapshotHiddenCases.indexOf(row)}`
    tracker.onToolStart(id, 'subagent', { agent: 'worker', task: 'launch fallback task' })
    tracker.onToolEnd(id, { details: { mode: 'single', results: [row] } }, false)
    const childId = `subagent:parent-1:${id}:0`
    const childMessages = finalSessionMessages(published, childId)
    assert.deepEqual(
      childMessages.map(message => message.text),
      [NEUTRAL_DELEGATION_TEXT],
      id
    )
    const parentMessages = finalSessionMessages(published, 'parent-1').filter(
      message => message.recipientSessionId === childId
    )
    assert.equal(parentMessages.length, 1, id)
    assert.equal(parentMessages[0]!.text, NEUTRAL_DELEGATION_TEXT, id)
    assert.equal(childMessages[0]!.senderMessageId, parentMessages[0]!.messageId, id)
    assert.equal(parentMessages[0]!.recipientMessageId, childMessages[0]!.messageId, id)
  }
  const hiddenWire = JSON.stringify(published)
  assert.equal(hiddenWire.includes('visible snapshot'), false)
  assert.equal(hiddenWire.includes('launch fallback task'), false)

  // 显式隐藏状态在后续字段缺失的快照后仍保留，不因重新计算候选而补入启动任务。
  tracker.onToolStart('tc-hidden-then-missing', 'subagent', { agent: 'worker', task: 'launch fallback task' })
  tracker.onToolUpdate('tc-hidden-then-missing', {
    details: { mode: 'single', progress: [{ index: 0, status: 'running', task: '[prompt redacted]' }] }
  })
  tracker.onToolEnd(
    'tc-hidden-then-missing',
    { details: { mode: 'single', results: [{ index: 0, status: 'complete', finalOutput: 'after hidden' }] } },
    false
  )
  const hiddenThenMissingChildId = 'subagent:parent-1:tc-hidden-then-missing:0'
  const hiddenThenMissing = childUpdates(published, hiddenThenMissingChildId)
  const hiddenThenMissingMessages = finalSessionMessages(published, hiddenThenMissingChildId)
  assert.deepEqual(
    hiddenThenMissingMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  const hiddenThenMissingParentMessages = finalSessionMessages(published, 'parent-1').filter(
    message => message.recipientSessionId === hiddenThenMissingChildId
  )
  assert.equal(hiddenThenMissingParentMessages.length, 1)
  assert.equal(hiddenThenMissingParentMessages[0]!.text, NEUTRAL_DELEGATION_TEXT)
  assert.equal(
    hiddenThenMissing.some(update => update.content?.text === 'after hidden'),
    true
  )
  assert.equal(JSON.stringify(hiddenThenMissing).includes('launch fallback task'), false)

  // 字段缺失时允许使用唯一启动 task，并与显式隐藏区分。
  tracker.onToolStart('missing-snapshot-task', 'subagent', { agent: 'worker', task: 'launch fallback task' })
  tracker.onToolEnd(
    'missing-snapshot-task',
    { details: { mode: 'single', results: [{ index: 0, status: 'complete', finalOutput: 'done' }] } },
    false
  )
  const missingChild = childUpdates(published, 'subagent:parent-1:missing-snapshot-task:0')
  const missingChildMessages = finalSessionMessages(published, 'subagent:parent-1:missing-snapshot-task:0')
  assert.deepEqual(
    missingChildMessages.map(message => message.text),
    ['launch fallback task']
  )
  const missingRawMessages = missingChild.filter(update => update.sessionUpdate === 'session_message')
  assert.equal(missingRawMessages.length, 2)
  assert.equal(new Set(missingRawMessages.map(update => (update as any).messageId)).size, 1)

  // 启动 task 显式隐藏但快照缺少任务时，同样不补入。
  tracker.onToolStart('hidden-launch-missing-snapshot', 'subagent', { agent: 'worker', task: '[redacted]' })
  tracker.onToolEnd(
    'hidden-launch-missing-snapshot',
    { details: { mode: 'single', results: [{ index: 0, status: 'complete', finalOutput: 'hidden done' }] } },
    false
  )
  const hiddenLaunchChildId = 'subagent:parent-1:hidden-launch-missing-snapshot:0'
  const hiddenLaunchChild = childUpdates(published, hiddenLaunchChildId)
  const hiddenLaunchMessages = finalSessionMessages(published, hiddenLaunchChildId)
  assert.deepEqual(
    hiddenLaunchMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  const hiddenLaunchParentMessages = finalSessionMessages(published, 'parent-1').filter(
    message => message.recipientSessionId === hiddenLaunchChildId
  )
  assert.equal(hiddenLaunchParentMessages.length, 1)
  assert.equal(hiddenLaunchParentMessages[0]!.text, NEUTRAL_DELEGATION_TEXT)
  assert.equal(
    hiddenLaunchChild.some(update => update.content?.text === 'hidden done'),
    true
  )
})

test('subagents: explicit hiding never adds hidden task text after visible progress', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())

  // 运行期元数据任务只产生中性占位，不把任务正文写入事件流；显式隐藏后保持中性。
  tracker.onToolStart('tc-visible-then-hidden', 'subagent', { agent: 'worker', task: 'LAUNCH_SECRET' })
  tracker.onToolUpdate('tc-visible-then-hidden', {
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'worker', status: 'running', task: 'PROGRESS_SECRET' }]
    }
  })
  const progressChildId = 'subagent:parent-1:tc-visible-then-hidden:0'
  const visibleProgressRawMessages = childUpdates(published, progressChildId).filter(
    update => update.sessionUpdate === 'session_message'
  )
  assert.deepEqual(
    visibleProgressRawMessages.map(update => (update as any).content[0].text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  tracker.onToolEnd(
    'tc-visible-then-hidden',
    {
      details: {
        mode: 'single',
        results: [
          { index: 0, agent: 'worker', status: 'complete', redacted: true, finalOutput: 'Visible final output' }
        ]
      }
    },
    false
  )
  const hiddenChild = childUpdates(published, progressChildId)
  assert.deepEqual(
    finalSessionMessages(published, progressChildId).map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(
    hiddenChild.filter(update => update.sessionUpdate === 'session_message').length,
    visibleProgressRawMessages.length
  )
  const hiddenParentMessages = finalSessionMessages(published, 'parent-1').filter(
    message => message.recipientSessionId === progressChildId
  )
  assert.deepEqual(
    hiddenParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(
    hiddenChild.some(update => update.content?.text === 'Visible final output'),
    true
  )
  const hiddenWire = JSON.stringify(hiddenChild)
  assert.equal(hiddenWire.includes('LAUNCH_SECRET'), false)
  assert.equal(hiddenWire.includes('PROGRESS_SECRET'), false)
  assert.equal(hiddenWire.includes('prompt redacted'), false)
  assert.deepEqual(childAnnouncements(published, progressChildId).at(-1)?.state, {
    state: 'idle',
    stopReason: 'end_turn'
  })

  // 仅启动参数可见且进度无任务时，也不把启动任务写入事件流；显式隐藏保持中性。
  tracker.onToolStart('tc-launch-visible-then-hidden', 'subagent', { agent: 'worker', task: 'LAUNCH_ONLY_SECRET' })
  tracker.onToolUpdate('tc-launch-visible-then-hidden', {
    details: { mode: 'single', progress: [{ index: 0, agent: 'worker', status: 'running' }] }
  })
  const launchHiddenChildId = 'subagent:parent-1:tc-launch-visible-then-hidden:0'
  const launchVisibleRawMessages = childUpdates(published, launchHiddenChildId).filter(
    update => update.sessionUpdate === 'session_message'
  )
  assert.deepEqual(
    launchVisibleRawMessages.map(update => (update as any).content[0].text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  tracker.onToolEnd(
    'tc-launch-visible-then-hidden',
    {
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            agent: 'worker',
            status: 'complete',
            task: '[prompt redacted]',
            finalOutput: 'Done after hide'
          }
        ]
      }
    },
    false
  )
  const launchHiddenChild = childUpdates(published, launchHiddenChildId)
  assert.deepEqual(
    finalSessionMessages(published, launchHiddenChildId).map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(
    launchHiddenChild.filter(update => update.sessionUpdate === 'session_message').length,
    launchVisibleRawMessages.length
  )
  assert.equal(
    launchHiddenChild.some(update => update.content?.text === 'Done after hide'),
    true
  )
  const launchHiddenWire = JSON.stringify(launchHiddenChild)
  assert.equal(launchHiddenWire.includes('LAUNCH_ONLY_SECRET'), false)
  assert.equal(launchHiddenWire.includes('prompt redacted'), false)
  const launchHiddenParentMessages = finalSessionMessages(published, 'parent-1').filter(
    message => message.recipientSessionId === launchHiddenChildId
  )
  assert.deepEqual(
    launchHiddenParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )

  // 正常可见任务与最终输出仍照常发布。
  tracker.onToolStart('tc-still-visible', 'subagent', { agent: 'worker', task: 'Visible launch task' })
  tracker.onToolEnd(
    'tc-still-visible',
    {
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            agent: 'worker',
            status: 'complete',
            task: 'Visible snapshot task',
            finalOutput: 'Visible done'
          }
        ]
      }
    },
    false
  )
  const visibleChildId = 'subagent:parent-1:tc-still-visible:0'
  const visibleChild = childUpdates(published, visibleChildId)
  assert.deepEqual(
    finalSessionMessages(published, visibleChildId).map(message => message.text),
    ['Visible snapshot task']
  )
  const visibleParentMessages = finalSessionMessages(published, 'parent-1').filter(
    message => message.recipientSessionId === visibleChildId
  )
  assert.deepEqual(
    visibleParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(
    visibleChild.some(update => update.content?.text === 'Visible done'),
    true
  )
})

test('subagents: explicit late hiding retracts a shown delegation on the same reserved ID and keeps later public delegations', t => {
  const fixture = makeParent(t)
  const childFile = join(fixture.sessionRoot, 'run-0', 'hide-after-shown.jsonl')
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())

  const progress = {
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'worker', status: 'running', sessionFile: childFile }]
    }
  }
  tracker.onToolStart('tc-hide-after-shown', 'subagent', { agent: 'worker', task: 'LAUNCH_SECRET' })
  tracker.onToolUpdate('tc-hide-after-shown', progress)
  const childId = 'subagent:parent-1:tc-hide-after-shown:0'
  const initialChildMessages = finalSessionMessages(published, childId)
  const initialParentMessages = finalSessionMessages(published, 'parent-1').filter(
    message => message.recipientSessionId === childId
  )
  assert.deepEqual(
    initialChildMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(initialParentMessages.length, 1)
  const reservedChildMessageId = initialChildMessages[0]!.messageId

  writeChild(fixture, 'hide-after-shown.jsonl', [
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
  tracker.onToolUpdate('tc-hide-after-shown', progress)
  const shownChildMessages = finalSessionMessages(published, childId)
  assert.deepEqual(
    shownChildMessages.map(message => message.text),
    ['VISIBLE_TASK']
  )
  assert.equal(shownChildMessages[0]!.messageId, reservedChildMessageId)
  assert.equal(shownChildMessages[0]!.senderMessageId, initialParentMessages[0]!.messageId)
  assert.equal(
    childUpdates(published, childId).some(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'Shown reply'
    ),
    true
  )
  assert.equal(
    childUpdates(published, childId).some(
      update =>
        update.sessionUpdate === 'tool_call_update' && update.content?.[0]?.content?.text === 'Shown tool result'
    ),
    true
  )

  const hideUpdate = {
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'worker', status: 'running', task: '[prompt redacted]', sessionFile: childFile }]
    }
  }
  const messagesBeforeHide = childUpdates(published, childId).filter(
    update => update.sessionUpdate === 'session_message'
  ).length
  tracker.onToolUpdate('tc-hide-after-shown', hideUpdate)
  const hiddenChildMessages = finalSessionMessages(published, childId)
  assert.deepEqual(
    hiddenChildMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(hiddenChildMessages[0]!.messageId, reservedChildMessageId)
  assert.equal(hiddenChildMessages[0]!.senderMessageId, initialParentMessages[0]!.messageId)
  const rawMessagesAfterHide = childUpdates(published, childId).filter(
    update => update.sessionUpdate === 'session_message'
  )
  assert.equal(rawMessagesAfterHide.length, messagesBeforeHide + 1)
  assert.equal(rawMessagesAfterHide.at(-1)!.messageId, reservedChildMessageId)
  assert.deepEqual(rawMessagesAfterHide.at(-1)!.content, [{ type: 'text', text: NEUTRAL_DELEGATION_TEXT }])
  const parentMessagesAfterHide = finalSessionMessages(published, 'parent-1').filter(
    message => message.recipientSessionId === childId
  )
  assert.deepEqual(
    parentMessagesAfterHide.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(
    childUpdates(published, childId).some(update => update.content?.text === 'Shown reply'),
    true
  )
  assert.equal(
    childUpdates(published, childId).some(update => update.content?.[0]?.content?.text === 'Shown tool result'),
    true
  )
  const wireAfterHide = JSON.stringify(published)
  assert.equal(wireAfterHide.includes('LAUNCH_SECRET'), false)
  assert.equal(wireAfterHide.includes('prompt redacted'), false)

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
  tracker.onToolUpdate('tc-hide-after-shown', hideUpdate)
  const finalChildMessages = finalSessionMessages(published, childId)
  const finalParentMessages = finalSessionMessages(published, 'parent-1').filter(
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
    childUpdates(published, childId).some(update => update.content?.text === 'Second reply'),
    true
  )

  tracker.onToolEnd(
    'tc-hide-after-shown',
    {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', redacted: true, sessionFile: childFile }]
      }
    },
    false
  )
  assert.deepEqual(
    finalSessionMessages(published, childId).map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT, 'SECOND_PUBLIC_TASK']
  )
  assert.equal(JSON.stringify(published).includes('prompt redacted'), false)
})

test('subagents: hidden task late transcript is not backfilled and does not swallow later public delegations', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())

  const cases = [
    {
      key: 'tc-hidden-late-visible',
      launchTask: 'LAUNCH_HIDDEN',
      progressTask: '[redacted]',
      firstContent: 'HIDDEN_LATE_TASK',
      forbidden: 'HIDDEN_LATE_TASK'
    },
    {
      key: 'tc-hidden-late-redacted',
      launchTask: '[redacted]',
      progressTask: undefined,
      firstContent: '[prompt redacted]',
      forbidden: 'prompt redacted'
    }
  ]
  for (const entry of cases) {
    const childFile = join(fixture.sessionRoot, 'run-0', `${entry.key}.jsonl`)
    const progress = {
      details: {
        mode: 'single',
        progress: [
          {
            index: 0,
            agent: 'worker',
            status: 'running',
            sessionFile: childFile,
            ...(entry.progressTask ? { task: entry.progressTask } : {})
          }
        ]
      }
    }
    tracker.onToolStart(entry.key, 'subagent', { agent: 'worker', task: entry.launchTask })
    tracker.onToolUpdate(entry.key, progress)
    const childId = `subagent:parent-1:${entry.key}:0`
    assert.deepEqual(
      finalSessionMessages(published, childId).map(message => message.text),
      [NEUTRAL_DELEGATION_TEXT],
      entry.key
    )

    writeChild(fixture, `${entry.key}.jsonl`, [
      {
        type: 'message',
        id: 'u1',
        timestamp: '2026-01-01T00:00:12.000Z',
        message: { role: 'user', content: entry.firstContent }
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
    tracker.onToolUpdate(entry.key, progress)
    const childWire = JSON.stringify(childUpdates(published, childId))
    assert.equal(childWire.includes(entry.forbidden), false, `${entry.key} hidden task not backfilled`)
    assert.equal(childWire.includes(entry.launchTask), false, `${entry.key} launch task not leaked`)
    assert.equal(childWire.includes('Public output'), true, `${entry.key} public output kept`)
    const childMessages = finalSessionMessages(published, childId)
    const parentMessages = finalSessionMessages(published, 'parent-1').filter(
      message => message.recipientSessionId === childId
    )
    assert.deepEqual(
      childMessages.map(message => message.text),
      [NEUTRAL_DELEGATION_TEXT, 'FOLLOWUP_PUBLIC_TASK'],
      entry.key
    )
    assert.deepEqual(
      parentMessages.map(message => message.text),
      [NEUTRAL_DELEGATION_TEXT, NEUTRAL_DELEGATION_TEXT],
      entry.key
    )
    assert.equal(childMessages[1]!.senderMessageId, parentMessages[1]!.messageId, entry.key)
    assert.equal(parentMessages[1]!.recipientMessageId, childMessages[1]!.messageId, entry.key)
    tracker.onToolEnd(
      entry.key,
      {
        details: {
          mode: 'single',
          results: [{ index: 0, status: 'complete', sessionFile: childFile }]
        }
      },
      false
    )
    assert.deepEqual(
      finalSessionMessages(published, childId).map(message => message.text),
      [NEUTRAL_DELEGATION_TEXT, 'FOLLOWUP_PUBLIC_TASK'],
      entry.key
    )
  }
})

test('subagents: launch task fallback maps same-name launches out of order and rejects ambiguous rows', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())

  const tasks = Object.freeze([
    Object.freeze({ agent: 'worker', task: 'Task zero' }),
    Object.freeze({ agent: 'worker', task: 'Task one' })
  ])
  const args = Object.freeze({ tasks })
  const argsBefore = JSON.stringify(args)
  tracker.onToolStart('tc-out-of-order', 'subagent', args)
  // 结果按相反顺序到达；同名不同 index 仍按 index 对应各自启动任务。
  tracker.onToolEnd(
    'tc-out-of-order',
    Object.freeze({
      details: {
        mode: 'parallel',
        results: [
          { index: 1, agent: 'worker', status: 'complete', finalOutput: 'Result one' },
          { index: 0, agent: 'worker', status: 'complete', finalOutput: 'Result zero' }
        ]
      }
    }),
    false
  )
  assert.equal(JSON.stringify(args), argsBefore)
  const childOne = childUpdates(published, 'subagent:parent-1:tc-out-of-order:1')
  const childZero = childUpdates(published, 'subagent:parent-1:tc-out-of-order:0')
  // 首次发布中性占位，启动任务兜底以同一预留 ID 更新最终条目。
  const childOneRawMessages = childOne.filter(update => update.sessionUpdate === 'session_message')
  const childZeroRawMessages = childZero.filter(update => update.sessionUpdate === 'session_message')
  assert.deepEqual(
    childOneRawMessages.map(update => update.content[0].text),
    [NEUTRAL_DELEGATION_TEXT, 'Task one']
  )
  assert.deepEqual(
    childZeroRawMessages.map(update => update.content[0].text),
    [NEUTRAL_DELEGATION_TEXT, 'Task zero']
  )
  assert.equal(childOneRawMessages[0].messageId, childOneRawMessages[1].messageId)
  assert.equal(childZeroRawMessages[0].messageId, childZeroRawMessages[1].messageId)
  assert.deepEqual(
    finalSessionMessages(published, 'subagent:parent-1:tc-out-of-order:1').map(message => message.text),
    ['Task one']
  )
  assert.deepEqual(
    finalSessionMessages(published, 'subagent:parent-1:tc-out-of-order:0').map(message => message.text),
    ['Task zero']
  )
  assert.equal(
    childOne.some(update => update.content?.text === 'Result one'),
    true
  )
  assert.equal(
    childZero.some(update => update.content?.text === 'Result zero'),
    true
  )

  // 多启动项遇到 workflowKey/childId/runId、缺失或非法 index 时无法唯一关联，不补入启动任务。
  const ambiguousRows: Array<{ key: string; row: Record<string, unknown> }> = [
    { key: 'wf-a', row: { index: 0, workflowKey: 'wf-a', status: 'complete' } },
    { key: 'wf-b:1', row: { index: 1, workflowKey: 'wf-b', status: 'complete' } },
    { key: 'run:run-a', row: { index: 0, runId: 'run-a', status: 'complete' } },
    { key: 'child-a', row: { index: 0, childId: 'child-a', status: 'complete' } },
    { key: '4', row: { agent: 'worker', status: 'complete' } },
    { key: '-1', row: { index: -1, status: 'complete' } },
    { key: '1.5', row: { index: 1.5, status: 'complete' } },
    { key: '5', row: { index: 5, status: 'complete' } }
  ]
  tracker.onToolStart('tc-ambiguous', 'subagent', {
    tasks: [
      { agent: 'worker', task: 'A' },
      { agent: 'worker', task: 'B' }
    ]
  })
  tracker.onToolEnd(
    'tc-ambiguous',
    { details: { mode: 'parallel', results: ambiguousRows.map(entry => entry.row) } },
    false
  )
  for (const entry of ambiguousRows) {
    const childId = `subagent:parent-1:tc-ambiguous:${entry.key}`
    const messages = finalSessionMessages(published, childId)
    assert.deepEqual(
      messages.map(message => message.text),
      [NEUTRAL_DELEGATION_TEXT],
      entry.key
    )
    const parentMessages = finalSessionMessages(published, 'parent-1').filter(
      message => message.recipientSessionId === childId
    )
    assert.deepEqual(
      parentMessages.map(message => message.text),
      [NEUTRAL_DELEGATION_TEXT],
      entry.key
    )
    assert.equal(messages[0]!.senderMessageId, parentMessages[0]!.messageId, entry.key)
    assert.equal(parentMessages[0]!.recipientMessageId, messages[0]!.messageId, entry.key)
  }

  // 只有一个启动项时允许唯一关联，即使结果带 workflowKey。
  tracker.onToolStart('tc-single', 'subagent', { agent: 'worker', task: 'Single launch task' })
  tracker.onToolEnd(
    'tc-single',
    { details: { mode: 'workflow', results: [{ index: 5, workflowKey: 'w', status: 'complete' }] } },
    false
  )
  assert.deepEqual(
    finalSessionMessages(published, 'subagent:parent-1:tc-single:w:5').map(message => message.text),
    ['Single launch task']
  )

  // 单启动项隐藏任务或缺少任务时仍不补入。
  tracker.onToolStart('tc-single-hidden', 'subagent', { agent: 'worker', task: '[redacted]' })
  tracker.onToolEnd(
    'tc-single-hidden',
    { details: { mode: 'single', results: [{ index: 0, status: 'complete' }] } },
    false
  )
  assert.deepEqual(
    finalSessionMessages(published, 'subagent:parent-1:tc-single-hidden:0').map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  tracker.onToolStart('tc-single-missing', 'subagent', { agent: 'worker' })
  tracker.onToolEnd(
    'tc-single-missing',
    { details: { mode: 'single', results: [{ index: 0, status: 'complete' }] } },
    false
  )
  assert.deepEqual(
    finalSessionMessages(published, 'subagent:parent-1:tc-single-missing:0').map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
})

test('subagents: fallback prefers snapshot, description, messages and transcript content over launch task', t => {
  const fixture = makeParent(t)
  const childFile = writeChild(fixture, 'existing-task.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'File task' }
    }
  ])
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())

  // 快照显式 task 优先于启动 task。
  const snapshotArgs = Object.freeze({ agent: 'worker', task: 'Launch task' })
  const snapshotArgsBefore = JSON.stringify(snapshotArgs)
  tracker.onToolStart('tc-snapshot-task', 'subagent', snapshotArgs)
  tracker.onToolEnd(
    'tc-snapshot-task',
    {
      details: {
        mode: 'single',
        results: [{ index: 0, status: 'complete', task: 'Snapshot task', finalOutput: 'Out' }]
      }
    },
    false
  )
  assert.equal(JSON.stringify(snapshotArgs), snapshotArgsBefore)
  assert.deepEqual(
    finalSessionMessages(published, 'subagent:parent-1:tc-snapshot-task:0').map(message => message.text),
    ['Snapshot task']
  )

  // 快照缺少 task 但提供 description 时使用 description。
  tracker.onToolStart('tc-description', 'subagent', { agent: 'worker', task: 'Launch task' })
  tracker.onToolEnd(
    'tc-description',
    { details: { mode: 'single', results: [{ index: 0, status: 'complete', description: 'Description task' }] } },
    false
  )
  assert.deepEqual(
    finalSessionMessages(published, 'subagent:parent-1:tc-description:0').map(message => message.text),
    ['Description task']
  )

  // 快照 messages 优先于 task 与启动 task。
  tracker.onToolStart('tc-messages', 'subagent', { agent: 'worker', task: 'Launch task' })
  tracker.onToolEnd(
    'tc-messages',
    {
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            status: 'complete',
            task: 'Snapshot task',
            messages: [{ role: 'user', content: 'Messages task' }],
            finalOutput: 'Out'
          }
        ]
      }
    },
    false
  )
  assert.deepEqual(
    finalSessionMessages(published, 'subagent:parent-1:tc-messages:0').map(message => message.text),
    ['Messages task']
  )

  // 已有可读子会话文件时，文件里的委派内容优先且不发送兜底任务/输出。
  tracker.onToolStart('tc-file', 'subagent', { agent: 'worker', task: 'Launch task' })
  tracker.onToolEnd(
    'tc-file',
    {
      details: {
        mode: 'single',
        results: [
          {
            index: 0,
            status: 'complete',
            sessionFile: childFile,
            task: 'Snapshot task',
            finalOutput: 'Fallback output'
          }
        ]
      }
    },
    false
  )
  const fileChild = childUpdates(published, 'subagent:parent-1:tc-file:0')
  assert.deepEqual(
    finalSessionMessages(published, 'subagent:parent-1:tc-file:0').map(message => message.text),
    ['File task']
  )
  assert.equal(JSON.stringify(fileChild).includes('Launch task'), false)
  assert.equal(JSON.stringify(fileChild).includes('Snapshot task'), false)
  assert.equal(JSON.stringify(fileChild).includes('Fallback output'), false)
})

test('subagents: fallback and replay do not duplicate delegated content', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())

  // 重复的局部快照和最终快照只发送一次兜底内容。
  tracker.onToolStart('tc-duplicate', 'subagent', { agent: 'worker', task: 'Dup task' })
  const partialResult = {
    details: {
      mode: 'single',
      results: [{ index: 0, status: 'complete', task: 'Dup task', finalOutput: 'Dup result' }]
    }
  }
  tracker.onToolUpdate('tc-duplicate', partialResult)
  tracker.onToolUpdate('tc-duplicate', partialResult)
  tracker.onToolEnd('tc-duplicate', partialResult, false)
  const duplicateChildId = 'subagent:parent-1:tc-duplicate:0'
  const duplicateChild = childUpdates(published, duplicateChildId)
  assert.deepEqual(
    finalSessionMessages(published, duplicateChildId).map(message => message.text),
    ['Dup task']
  )
  const duplicateRawMessages = duplicateChild.filter(update => update.sessionUpdate === 'session_message')
  assert.equal(duplicateRawMessages.length, 2)
  assert.equal(new Set(duplicateRawMessages.map(update => (update as any).messageId)).size, 1)
  assert.equal(
    duplicateChild.filter(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content.text === 'Dup result'
    ).length,
    1
  )

  // 同一工具调用回放两次，以及 resume 后，都不重复发送子会话内容。
  const replayArgs = Object.freeze({ agent: 'worker', task: 'Replay task' })
  const replayArgsBefore = JSON.stringify(replayArgs)
  const replayResult = Object.freeze({
    details: {
      mode: 'single',
      results: [{ index: 0, status: 'complete', task: 'Replay task', finalOutput: 'Replay result' }]
    }
  })
  tracker.replay('tc-replay-fallback', replayArgs, replayResult)
  tracker.replay('tc-replay-fallback', replayArgs, replayResult)
  tracker.resume()
  assert.equal(JSON.stringify(replayArgs), replayArgsBefore)
  const replayChildId = 'subagent:parent-1:tc-replay-fallback:0'
  const replayChild = childUpdates(published, replayChildId)
  const replayChildMessages = finalSessionMessages(published, replayChildId)
  const replayParentMessages = finalSessionMessages(published, 'parent-1').filter(
    message => message.recipientSessionId === replayChildId
  )
  assert.deepEqual(
    replayChildMessages.map(message => message.text),
    ['Replay task']
  )
  assert.deepEqual(
    replayParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.equal(replayChildMessages[0]!.senderMessageId, replayParentMessages[0]!.messageId)
  assert.equal(replayParentMessages[0]!.recipientMessageId, replayChildMessages[0]!.messageId)
  assert.equal(
    replayChild.filter(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content.text === 'Replay result'
    ).length,
    1
  )
})

test('subagents: production workflow args map labels and nested progress or activity fields', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())

  const args = {
    workflow: 'parallel',
    args: {
      tasks: [
        { agent: 'alpha', task: 'Alpha task', label: 'A label' },
        { agent: 'beta', task: 'Beta task', label: 'B label' }
      ]
    }
  }
  tracker.onToolStart('tc-wf', 'subagent', args)
  tracker.onToolUpdate('tc-wf', {
    details: {
      mode: 'workflow',
      workflowChildren: {
        inventoryComplete: false,
        children: [
          { childId: 'task-1', state: 'running', activity: { currentTool: 'read', durationMs: 5_000 } },
          { childId: 'task-2', state: 'running', activity: { currentTool: 'edit', durationMs: 2_000 } }
        ]
      }
    }
  })
  const firstId = 'subagent:parent-1:tc-wf:task-1'
  const secondId = 'subagent:parent-1:tc-wf:task-2'
  assert.equal(childAnnouncements(published, firstId)[0]?.title, 'A label')
  assert.equal(childAnnouncements(published, firstId)[0]?.description, 'alpha')
  assert.equal(childAnnouncements(published, secondId)[0]?.title, 'B label')
  assert.equal(childAnnouncements(published, secondId)[0]?.description, 'beta')
  const runningSummary = summaryUpdates(published).at(-1)!
  assert.match(runningSummary.content[0].content.text, /read/)
  assert.match(runningSummary.content[0].content.text, /5s/)

  tracker.onToolEnd(
    'tc-wf',
    {
      details: {
        mode: 'workflow',
        workflowChildren: {
          inventoryComplete: true,
          children: [
            { childId: 'task-1', state: 'completed' },
            { childId: 'task-2', state: 'completed' }
          ]
        },
        results: []
      }
    },
    false
  )
  assert.deepEqual(
    finalSessionMessages(published, firstId).map(message => message.text),
    ['Alpha task']
  )
  assert.deepEqual(
    finalSessionMessages(published, secondId).map(message => message.text),
    ['Beta task']
  )
  const workflowParentMessages = finalSessionMessages(published, 'parent-1')
  assert.equal(
    workflowParentMessages.filter(
      message => message.recipientSessionId === firstId && message.text === NEUTRAL_DELEGATION_TEXT
    ).length,
    1
  )
  assert.equal(
    workflowParentMessages.filter(
      message => message.recipientSessionId === secondId && message.text === NEUTRAL_DELEGATION_TEXT
    ).length,
    1
  )
  assert.equal(JSON.stringify(workflowParentMessages).includes('Alpha task'), false)
  assert.equal(JSON.stringify(workflowParentMessages).includes('Beta task'), false)
  assert.deepEqual(childAnnouncements(published, firstId).at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })
  assert.deepEqual(childAnnouncements(published, secondId).at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })

  const parsed = extractSubagentRun({
    details: {
      mode: 'parallel',
      results: [
        {
          index: 0,
          progress: {
            status: 'complete',
            task: '[prompt redacted]',
            agent: 'nested-worker',
            sessionName: 'Nested name',
            sessionFile: '/tmp/nested-child.jsonl',
            currentTool: 'edit',
            currentPath: 'src/x.ts',
            startedAt: 10,
            endedAt: 20,
            durationMs: 4_200,
            error: 'nested error',
            runId: 'nested-run'
          },
          progressSummary: { durationMs: 4_300 }
        }
      ]
    }
  })
  const nestedChild = parsed?.children[0]
  assert.ok(nestedChild)
  assert.equal(nestedChild.status, 'end_turn')
  assert.equal(nestedChild.task, undefined)
  assert.equal(nestedChild.taskHidden, true)
  assert.equal(nestedChild.agent, 'nested-worker')
  assert.equal(nestedChild.sessionName, 'Nested name')
  assert.equal(nestedChild.sessionFile, '/tmp/nested-child.jsonl')
  assert.equal(nestedChild.currentTool, 'edit')
  assert.equal(nestedChild.currentObject, 'src/x.ts')
  assert.equal(nestedChild.startedAt, 10)
  assert.equal(nestedChild.endedAt, 20)
  assert.equal(nestedChild.durationMs, 4_200)
  assert.equal(nestedChild.error, 'nested error')
  assert.equal(nestedChild.runId, 'nested-run')

  // 空 workflowChildren 仍按 args.tasks 物化占位，不误报完成。
  const emptyPublished: Published[] = []
  const emptyTracker = createTracker(fixture, { published: emptyPublished })
  t.after(() => emptyTracker.dispose())
  emptyTracker.onToolStart('tc-wf-empty', 'subagent', args)
  emptyTracker.onToolEnd(
    'tc-wf-empty',
    {
      details: {
        mode: 'workflow',
        truncation: { truncated: true },
        workflowChildren: { inventoryComplete: true, children: [] },
        results: []
      }
    },
    false
  )
  for (const [key, title] of [
    ['0', 'A label'],
    ['1', 'B label']
  ]) {
    const announcements = childAnnouncements(emptyPublished, `subagent:parent-1:tc-wf-empty:${key}`)
    assert.equal(announcements[0]?.title, title)
    assert.deepEqual(announcements.at(-1)?.state, { state: 'unknown' })
  }
})

test('subagents: relative PI_SUBAGENTS_TEMP_ROOT resolves against the parent cwd', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const relativeRoot = join(fixture.workCwd, 'async-root')
  const dir = join(relativeRoot, 'run-rel')
  mkdirSync(dir, { recursive: true })
  writeStatus(dir, {
    runId: 'run-rel',
    sessionId: 'parent-1',
    toolCallId: 'tc-rel',
    state: 'running',
    steps: [{ agent: 'worker', status: 'running' }]
  })
  const previous = process.env.PI_SUBAGENTS_TEMP_ROOT
  process.env.PI_SUBAGENTS_TEMP_ROOT = 'async-root'
  t.after(() => {
    if (previous === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT
    else process.env.PI_SUBAGENTS_TEMP_ROOT = previous
  })
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-rel', 'subagent', { agent: 'worker', task: 'T', async: true })
  tracker.onToolEnd('tc-rel', { details: { mode: 'single', asyncId: 'run-rel', asyncDir: dir, results: [] } }, false)
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-rel:0').at(-1)?.state, { state: 'running' })
})

test('subagents: abandon closes foreground runs and keeps adopted background runs', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())

  tracker.onToolStart('tc-abandon', 'subagent', { agent: 'worker', task: 'Abandoned' })
  tracker.onToolUpdate('tc-abandon', {
    details: { mode: 'single', progress: [{ index: 0, agent: 'worker', status: 'running' }] }
  })
  tracker.abandon('tc-abandon')
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-abandon:0').at(-1)?.state, {
    state: 'unknown'
  })
  assert.equal(summaryUpdates(published).at(-1)?.status, 'failed')
  const afterAbandon = published.length
  tracker.onToolEnd('tc-abandon', { details: { mode: 'single', results: [] } }, false)
  tracker.abandon('missing-run')
  assert.equal(published.length, afterAbandon)

  tracker.onToolStart('tc-bg-nodir', 'subagent', { agent: 'worker', task: 'Background', async: true })
  tracker.abandon('tc-bg-nodir')
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-bg-nodir:0').at(-1)?.state, {
    state: 'unknown'
  })

  const dir = makeAsyncDir(t, 'run-bg-adopt')
  writeStatus(dir, {
    runId: 'run-bg-adopt',
    sessionId: 'parent-1',
    toolCallId: 'tc-bg-adopt',
    state: 'running',
    steps: [{ agent: 'worker', status: 'running' }]
  })
  tracker.onToolStart('tc-bg-adopt', 'subagent', { agent: 'worker', task: 'Adopted', async: true })
  tracker.onToolEnd(
    'tc-bg-adopt',
    { details: { mode: 'single', asyncId: 'run-bg-adopt', asyncDir: dir, results: [] } },
    false
  )
  const adoptedId = 'subagent:parent-1:tc-bg-adopt:0'
  assert.deepEqual(childAnnouncements(published, adoptedId).at(-1)?.state, { state: 'running' })
  tracker.abandon('tc-bg-adopt')
  assert.deepEqual(childAnnouncements(published, adoptedId).at(-1)?.state, { state: 'running' })
  writeStatus(dir, {
    runId: 'run-bg-adopt',
    sessionId: 'parent-1',
    toolCallId: 'tc-bg-adopt',
    state: 'complete',
    steps: [{ agent: 'worker', status: 'complete' }]
  })
  t.mock.timers.tick(1_000)
  await drain()
  assert.deepEqual(childAnnouncements(published, adoptedId).at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })
  assert.equal((tracker as any).timer, null)
})

test('subagents: pending final line retries then publishes the completed line', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const childFile = writeChild(fixture, 'pending-recover.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'Task' }
    }
  ])
  const completeLine = JSON.stringify({
    type: 'message',
    id: 'a1',
    timestamp: '2026-01-01T00:00:12.000Z',
    message: { role: 'assistant', content: 'Late reply' }
  })
  appendFileSync(childFile, completeLine.slice(0, 30))
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  const childId = 'subagent:parent-1:tc-pending:0'

  tracker.onToolStart('tc-pending', 'subagent', { agent: 'worker', task: 'Pending' })
  tracker.onToolUpdate('tc-pending', {
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'worker', status: 'running', sessionFile: childFile }]
    }
  })
  tracker.onToolEnd(
    'tc-pending',
    {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', sessionFile: childFile }]
      }
    },
    false
  )
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })
  assert.equal(
    childUpdates(published, childId).some(update => update.content?.text === 'Late reply'),
    false
  )

  t.mock.timers.tick(1_000)
  await drain()
  appendFileSync(childFile, `${completeLine.slice(30)}\n`)
  t.mock.timers.tick(1_000)
  await drain()

  assert.equal(childUpdates(published, childId).filter(update => update.content?.text === 'Late reply').length, 1)
  const terminalStates = childAnnouncements(published, childId)
    .map(update => update.state)
    .filter(state => state?.stopReason === 'end_turn')
  assert.equal(terminalStates.length, 1)
  const finalSummary = summaryUpdates(published).at(-1)!
  assert.equal(finalSummary.status, 'completed')
  assert.match(finalSummary.title, /1 completed/)
  assert.equal((tracker as any).timer, null)
})

test('subagents: pending final line retries expire and clear the timer', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const childFile = writeChild(fixture, 'pending-expire.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'Task' }
    }
  ])
  appendFileSync(childFile, '{"type":"message","id":"broken"')
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  const childId = 'subagent:parent-1:tc-pending-expire:0'

  tracker.onToolStart('tc-pending-expire', 'subagent', { agent: 'worker', task: 'Pending' })
  tracker.onToolUpdate('tc-pending-expire', {
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'worker', status: 'running', sessionFile: childFile }]
    }
  })
  tracker.onToolEnd(
    'tc-pending-expire',
    {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', sessionFile: childFile }]
      }
    },
    false
  )
  for (let attempt = 0; attempt < 19; attempt++) {
    t.mock.timers.tick(1_000)
    await drain()
    assert.equal(
      childAnnouncements(published, childId).some(update => update.state?.stopReason === 'end_turn'),
      false,
      `attempt ${attempt}`
    )
  }
  t.mock.timers.tick(1_000)
  await drain()
  assert.equal(
    childAnnouncements(published, childId).filter(update => update.state?.stopReason === 'end_turn').length,
    1
  )
  assert.equal((tracker as any).timer, null)
  const afterExpiry = published.length
  t.mock.timers.tick(5_000)
  await drain()
  assert.equal(published.length, afterExpiry)
})

test('subagents: overlapping historical replay calls share one summary card', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())
  const result = (name: string) => ({
    details: {
      mode: 'single',
      results: [{ index: 0, agent: 'worker', status: 'complete', finalOutput: name }]
    }
  })
  tracker.replay('tc-hist-a', { agent: 'worker', task: 'A' }, result('Done A'))
  tracker.replay('tc-hist-b', { agent: 'worker', task: 'B' }, result('Done B'))
  const cards = summaryUpdates(published)
  assert.equal(cards.length > 0, true)
  const cardId = cards[0].toolCallId
  assert.equal(cardId, 'subagent-summary:parent-1:tc-hist-a')
  assert.equal(
    cards.every(card => card.toolCallId === cardId),
    true
  )
  assert.match(cards.at(-1)!.title, /2 completed/)
  const beforeResume = published.length
  tracker.resume()
  assert.equal(published.length, beforeResume)
})

test('subagents: dispose settles pending final tails and clears the timer', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const childFile = writeChild(fixture, 'pending-dispose.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'Task' }
    }
  ])
  appendFileSync(childFile, '{"type":"message","id":"broken"')
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })

  tracker.onToolStart('tc-pending-dispose', 'subagent', { agent: 'worker', task: 'Pending' })
  tracker.onToolUpdate('tc-pending-dispose', {
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'worker', status: 'running', sessionFile: childFile }]
    }
  })
  tracker.onToolEnd(
    'tc-pending-dispose',
    {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', sessionFile: childFile }]
      }
    },
    false
  )
  assert.equal((tracker as any).pendingFinalTails.size, 1)
  assert.notEqual((tracker as any).timer, null)

  tracker.dispose()
  assert.equal((tracker as any).pendingFinalTails.size, 0)
  assert.equal((tracker as any).timer, null)
  const lastState = childAnnouncements(published, 'subagent:parent-1:tc-pending-dispose:0')
    .map(update => update.state)
    .filter(Boolean)
    .at(-1)
  assert.ok(lastState)
  assert.notEqual(lastState?.state, 'running')
  const afterDispose = published.length
  t.mock.timers.tick(5_000)
  assert.equal(published.length, afterDispose)
})

test('subagents: disposing a historical pending final tail does not report its state', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  const childFile = writeChild(fixture, 'pending-historical-dispose.jsonl', [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:11.000Z',
      message: { role: 'user', content: 'REPLAY_TASK' }
    }
  ])
  appendFileSync(childFile, '{"type":"message","id":"broken"')
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  tracker.replay(
    'tc-pending-historical-dispose',
    { agent: 'worker', task: 'REPLAY_TASK' },
    {
      details: {
        mode: 'single',
        results: [{ index: 0, agent: 'worker', status: 'complete', sessionFile: childFile }]
      }
    }
  )
  const childId = 'subagent:parent-1:tc-pending-historical-dispose:0'
  tracker.dispose()
  assert.equal(
    childAnnouncements(published, childId).some(update => update.state !== undefined),
    false
  )
  assert.deepEqual(
    finalSessionMessages(published, childId).map(message => message.text),
    ['REPLAY_TASK']
  )
  const afterDispose = published.length
  t.mock.timers.tick(5_000)
  assert.equal(published.length, afterDispose)
})

test('subagents: first background workflow follows status before session root exists and tails once ready', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  rmSync(fixture.sessionRoot, { recursive: true, force: true })
  const dir = makeAsyncDir(t, 'run-first-bg')
  writeStatus(dir, {
    runId: 'run-first-bg',
    sessionId: fixture.parentSessionFile,
    toolCallId: 'tc-first-bg',
    sessionRoot: fixture.sessionRoot,
    state: 'running',
    steps: [{ agent: 'worker', workflowKey: 'task-1', label: 'task-1', status: 'running' }]
  })
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-first-bg', 'subagent', {
    workflow: 'parallel',
    args: { tasks: [{ agent: 'worker', task: 'Background task' }] },
    async: true
  })
  tracker.onToolEnd(
    'tc-first-bg',
    { details: { mode: 'workflow', asyncId: 'run-first-bg', asyncDir: dir, results: [] } },
    false
  )
  const childId = 'subagent:parent-1:tc-first-bg:task-1'
  assert.equal(existsSync(fixture.sessionRoot), false)
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })
  assert.notEqual((tracker as any).timer, null)

  // 目录出现前持续轮询保持运行，不创建目录。
  for (let attempt = 0; attempt < 3; attempt++) {
    t.mock.timers.tick(1_000)
    await drain()
  }
  assert.equal(existsSync(fixture.sessionRoot), false)
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })

  // 同名子目录出现后开始读取子会话文件。
  const childDir = join(fixture.sessionRoot, 'run-0')
  mkdirSync(childDir, { recursive: true })
  const childFile = join(childDir, 'child.jsonl')
  writeFileSync(
    childFile,
    jsonl(
      {
        type: 'session',
        version: 3,
        id: 'child-first-bg',
        timestamp: '2026-01-01T00:00:10.000Z',
        cwd: fixture.workCwd,
        parentSession: fixture.parentSessionFile
      },
      {
        type: 'message',
        id: 'u1',
        timestamp: '2026-01-01T00:00:11.000Z',
        message: { role: 'user', content: 'Delegated background task' }
      },
      {
        type: 'message',
        id: 'a1',
        timestamp: '2026-01-01T00:00:12.000Z',
        message: { role: 'assistant', content: 'Background reply' }
      }
    )
  )
  writeStatus(dir, {
    runId: 'run-first-bg',
    sessionId: fixture.parentSessionFile,
    toolCallId: 'tc-first-bg',
    sessionRoot: fixture.sessionRoot,
    state: 'running',
    steps: [
      {
        agent: 'worker',
        workflowKey: 'task-1',
        label: 'task-1',
        sessionFile: childFile,
        status: 'running'
      }
    ]
  })
  t.mock.timers.tick(1_000)
  await drain()
  const runningUpdates = childUpdates(published, childId)
  assert.equal(
    runningUpdates.some(
      update => update.sessionUpdate === 'session_message' && update.content[0].text === 'Delegated background task'
    ),
    true
  )
  assert.equal(
    runningUpdates.some(
      update => update.sessionUpdate === 'agent_message_chunk' && update.content.text === 'Background reply'
    ),
    true
  )

  writeStatus(dir, {
    runId: 'run-first-bg',
    sessionId: fixture.parentSessionFile,
    toolCallId: 'tc-first-bg',
    sessionRoot: fixture.sessionRoot,
    state: 'complete',
    steps: [
      {
        agent: 'worker',
        workflowKey: 'task-1',
        label: 'task-1',
        sessionFile: childFile,
        status: 'complete'
      }
    ]
  })
  t.mock.timers.tick(1_000)
  await drain()
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })
  assert.match(
    summaryUpdates(published).at(-1)!.content[0].content.text,
    /0 running, 1 completed, 0 failed, 0 cancelled, 0 unknown/
  )
  assert.equal((tracker as any).timer, null)

  // 终态后不再轮询。
  const finalCount = published.length
  t.mock.timers.tick(5_000)
  await drain()
  assert.equal(published.length, finalCount)
})

test('subagents: pending session root rejects wrong status owner, root and parent file without retry', async t => {
  const fixture = makeParent(t)
  rmSync(fixture.sessionRoot, { recursive: true, force: true })
  const dir = makeAsyncDir(t, 'run-reject-root')
  const otherRoot = tempRoot(t, 'pi-acp-other-root-')
  const wrongStatuses: Array<{ name: string; status: Record<string, unknown> }> = [
    {
      name: 'wrong session owner',
      status: {
        runId: 'run-reject-root',
        sessionId: 'other-session',
        toolCallId: 'tc-reject-root',
        sessionRoot: fixture.sessionRoot,
        state: 'running',
        steps: [{ agent: 'worker', workflowKey: 'task-1', status: 'running' }]
      }
    },
    {
      name: 'wrong existing root',
      status: {
        runId: 'run-reject-root',
        sessionId: fixture.parentSessionFile,
        toolCallId: 'tc-reject-root',
        sessionRoot: otherRoot,
        state: 'running',
        steps: [{ agent: 'worker', workflowKey: 'task-1', status: 'running' }]
      }
    },
    {
      name: 'wrong missing root',
      status: {
        runId: 'run-reject-root',
        sessionId: fixture.parentSessionFile,
        toolCallId: 'tc-reject-root',
        sessionRoot: join(otherRoot, 'missing-root'),
        state: 'running',
        steps: [{ agent: 'worker', workflowKey: 'task-1', status: 'running' }]
      }
    },
    {
      name: 'wrong absolute session file',
      status: {
        runId: 'run-reject-root',
        sessionId: join(fixture.root, 'other-session.jsonl'),
        toolCallId: 'tc-reject-root',
        sessionRoot: fixture.sessionRoot,
        state: 'running',
        steps: [{ agent: 'worker', workflowKey: 'task-1', status: 'running' }]
      }
    }
  ]
  for (const entry of wrongStatuses) {
    t.mock.timers.enable({ apis: ['setInterval'] })
    writeStatus(dir, entry.status)
    const published: Published[] = []
    const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000, maxStatusReadFailures: 1 })
    tracker.onToolStart('tc-reject-root', 'subagent', {
      workflow: 'parallel',
      args: { tasks: [{ agent: 'worker', task: 'Rejected' }] },
      async: true
    })
    tracker.onToolEnd(
      'tc-reject-root',
      { details: { mode: 'workflow', asyncId: 'run-reject-root', asyncDir: dir, results: [] } },
      false
    )
    assert.deepEqual(
      childAnnouncements(published, 'subagent:parent-1:tc-reject-root:0').at(-1)?.state,
      { state: 'unknown' },
      entry.name
    )
    assert.equal((tracker as any).timer, null, entry.name)
    assert.match(summaryUpdates(published).at(-1)!.content[0].content.text, /1 unknown/, entry.name)
    const before = published.length
    t.mock.timers.tick(5_000)
    await drain()
    assert.equal(published.length, before, entry.name)
    tracker.dispose()
    t.mock.timers.reset()
  }

  // 父会话文件头身份不匹配时，绝对会话路径和 sessionRoot 都被拒绝。
  const badParentFile = join(fixture.root, 'bad-parent.jsonl')
  writeFileSync(
    badParentFile,
    jsonl({
      type: 'session',
      version: 3,
      id: 'other-parent',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: fixture.root
    })
  )
  const identityCases: Array<{ name: string; status: Record<string, unknown> }> = [
    {
      name: 'absolute session file with unverifiable parent',
      status: {
        runId: 'run-reject-root',
        sessionId: fixture.parentSessionFile,
        toolCallId: 'tc-reject-identity',
        state: 'running',
        steps: [{ agent: 'worker', workflowKey: 'task-1', status: 'running' }]
      }
    },
    {
      name: 'session root with unverifiable parent',
      status: {
        runId: 'run-reject-root',
        sessionId: 'parent-1',
        toolCallId: 'tc-reject-identity',
        sessionRoot: fixture.sessionRoot,
        state: 'running',
        steps: [{ agent: 'worker', workflowKey: 'task-1', status: 'running' }]
      }
    }
  ]
  for (const entry of identityCases) {
    t.mock.timers.enable({ apis: ['setInterval'] })
    writeStatus(dir, entry.status)
    const published: Published[] = []
    const tracker = createTracker(fixture, {
      published,
      pollIntervalMs: 1_000,
      maxStatusReadFailures: 1,
      parentSessionFile: badParentFile
    })
    tracker.onToolStart('tc-reject-identity', 'subagent', {
      workflow: 'parallel',
      args: { tasks: [{ agent: 'worker', task: 'Rejected' }] },
      async: true
    })
    tracker.onToolEnd(
      'tc-reject-identity',
      { details: { mode: 'workflow', asyncId: 'run-reject-root', asyncDir: dir, results: [] } },
      false
    )
    assert.deepEqual(
      childAnnouncements(published, 'subagent:parent-1:tc-reject-identity:0').at(-1)?.state,
      { state: 'unknown' },
      entry.name
    )
    assert.equal((tracker as any).timer, null, entry.name)
    tracker.dispose()
    t.mock.timers.reset()
  }
})

test('subagents: pending session root bounds transient status read failures without creating the root', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  rmSync(fixture.sessionRoot, { recursive: true, force: true })
  const dir = makeAsyncDir(t, 'run-pending-retry')
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000, maxStatusReadFailures: 3 })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-pending-retry', 'subagent', {
    workflow: 'parallel',
    args: { tasks: [{ agent: 'worker', task: 'Retry task' }] },
    async: true
  })
  tracker.onToolEnd(
    'tc-pending-retry',
    { details: { mode: 'workflow', asyncId: 'run-pending-retry', asyncDir: dir, results: [] } },
    false
  )
  const childId = 'subagent:parent-1:tc-pending-retry:0'
  assert.notEqual((tracker as any).timer, null)
  // 缺失 status.json 首次记为瞬时失败，未达上限前继续轮询。
  t.mock.timers.tick(1_000)
  await drain()
  assert.equal(
    childAnnouncements(published, childId).some(update => update.state?.state === 'unknown'),
    false
  )
  assert.equal(existsSync(fixture.sessionRoot), false)
  // 第三次瞬时失败后结束为 unknown 并释放计时器，不创建目录。
  t.mock.timers.tick(1_000)
  await drain()
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'unknown' })
  assert.match(summaryUpdates(published).at(-1)!.content[0].content.text, /1 unknown/)
  assert.equal((tracker as any).timer, null)
  assert.equal(existsSync(fixture.sessionRoot), false)
  const before = published.length
  t.mock.timers.tick(5_000)
  await drain()
  assert.equal(published.length, before)
})

test('subagents: pending session root keeps symlinked and wrong-owner child files untrusted', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  rmSync(fixture.sessionRoot, { recursive: true, force: true })
  const dir = makeAsyncDir(t, 'run-untrusted-child')
  const baseStatus = {
    runId: 'run-untrusted-child',
    sessionId: fixture.parentSessionFile,
    toolCallId: 'tc-untrusted-child',
    sessionRoot: fixture.sessionRoot,
    state: 'running',
    steps: [{ agent: 'worker', workflowKey: 'task-1', label: 'task-1', status: 'running' }]
  }
  writeStatus(dir, baseStatus)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-untrusted-child', 'subagent', {
    workflow: 'parallel',
    args: { tasks: [{ agent: 'worker', task: 'Trusted task' }] },
    async: true
  })
  tracker.onToolEnd(
    'tc-untrusted-child',
    { details: { mode: 'workflow', asyncId: 'run-untrusted-child', asyncDir: dir, results: [] } },
    false
  )
  const childId = 'subagent:parent-1:tc-untrusted-child:task-1'
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })

  // 目录出现后，符号链接逃逸到根目录之外的文件仍不受信任。
  const childDir = join(fixture.sessionRoot, 'run-0')
  mkdirSync(childDir, { recursive: true })
  const outsideRoot = tempRoot(t, 'pi-acp-outside-child-')
  const outsideFile = join(outsideRoot, 'outside.jsonl')
  writeFileSync(
    outsideFile,
    jsonl(
      {
        type: 'session',
        version: 3,
        id: 'outside-child',
        timestamp: '2026-01-01T00:00:10.000Z',
        cwd: fixture.workCwd,
        parentSession: fixture.parentSessionFile
      },
      {
        type: 'message',
        id: 'u1',
        timestamp: '2026-01-01T00:00:11.000Z',
        message: { role: 'user', content: 'OUTSIDE_SECRET' }
      }
    )
  )
  const link = join(childDir, 'link.jsonl')
  symlinkSync(outsideFile, link)
  writeStatus(dir, {
    ...baseStatus,
    steps: [{ agent: 'worker', workflowKey: 'task-1', label: 'task-1', sessionFile: link, status: 'running' }]
  })
  t.mock.timers.tick(1_000)
  await drain()
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })
  assert.equal(JSON.stringify(published).includes('OUTSIDE_SECRET'), false)

  // 根目录内但父会话归属错误的子文件同样不受信任。
  const wrongOwnerFile = join(childDir, 'wrong-owner.jsonl')
  writeFileSync(
    wrongOwnerFile,
    jsonl(
      {
        type: 'session',
        version: 3,
        id: 'wrong-owner-child',
        timestamp: '2026-01-01T00:00:10.000Z',
        cwd: fixture.workCwd,
        parentSession: join(fixture.root, 'other-parent.jsonl')
      },
      {
        type: 'message',
        id: 'u1',
        timestamp: '2026-01-01T00:00:11.000Z',
        message: { role: 'user', content: 'WRONG_OWNER_SECRET' }
      }
    )
  )
  writeStatus(dir, {
    ...baseStatus,
    steps: [
      {
        agent: 'worker',
        workflowKey: 'task-1',
        label: 'task-1',
        sessionFile: wrongOwnerFile,
        status: 'running'
      }
    ]
  })
  t.mock.timers.tick(1_000)
  await drain()
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })
  assert.equal(JSON.stringify(published).includes('WRONG_OWNER_SECRET'), false)

  // 完成终态正常收敛并清理计时器，期间未泄漏不可信内容。
  writeStatus(dir, {
    ...baseStatus,
    state: 'complete',
    steps: [{ agent: 'worker', workflowKey: 'task-1', label: 'task-1', status: 'complete' }]
  })
  t.mock.timers.tick(1_000)
  await drain()
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })
  const wire = JSON.stringify(published)
  assert.equal(wire.includes('OUTSIDE_SECRET'), false)
  assert.equal(wire.includes('WRONG_OWNER_SECRET'), false)
  assert.equal((tracker as any).timer, null)
})

test('subagents: cached parent identity keeps replaced session root untrusted', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  for (const mode of ['symlink', 'file'] as const) {
    const fixture = makeParent(t)
    rmSync(fixture.sessionRoot, { recursive: true, force: true })
    const published: Published[] = []
    const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
    tracker.onToolStart('tc-root-replace', 'subagent', { agent: 'worker', task: 'Replace root' })
    tracker.onToolUpdate('tc-root-replace', {
      details: { mode: 'single', progress: [{ index: 0, agent: 'worker', status: 'running' }] }
    })
    const childId = 'subagent:parent-1:tc-root-replace:0'
    assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' }, mode)
    let sessionFile: string
    if (mode === 'symlink') {
      const outsideRoot = tempRoot(t, 'pi-acp-outside-root-')
      const childDir = join(outsideRoot, 'run-0')
      mkdirSync(childDir, { recursive: true })
      const outsideFile = join(childDir, 'child.jsonl')
      writeFileSync(
        outsideFile,
        jsonl(
          {
            type: 'session',
            version: 3,
            id: 'outside-root-child',
            timestamp: '2026-01-01T00:00:10.000Z',
            cwd: fixture.workCwd,
            parentSession: fixture.parentSessionFile
          },
          {
            type: 'message',
            id: 'u1',
            timestamp: '2026-01-01T00:00:11.000Z',
            message: { role: 'user', content: 'OUTSIDE_ROOT_SECRET' }
          }
        )
      )
      symlinkSync(outsideRoot, fixture.sessionRoot)
      sessionFile = join(fixture.sessionRoot, 'run-0', 'child.jsonl')
    } else {
      writeFileSync(fixture.sessionRoot, 'not a directory')
      sessionFile = join(fixture.sessionRoot, 'run-0', 'child.jsonl')
    }
    tracker.onToolUpdate('tc-root-replace', {
      details: { mode: 'single', progress: [{ index: 0, agent: 'worker', status: 'running', sessionFile }] }
    })
    assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' }, mode)
    assert.equal(JSON.stringify(published).includes('OUTSIDE_ROOT_SECRET'), false, mode)
    tracker.dispose()
  }

  // 身份缓存后目录位置被普通文件替换时，异步状态轮询拒绝并收敛。
  const asyncFixture = makeParent(t)
  rmSync(asyncFixture.sessionRoot, { recursive: true, force: true })
  const dir = makeAsyncDir(t, 'run-root-file')
  writeStatus(dir, {
    runId: 'run-root-file',
    sessionId: asyncFixture.parentSessionFile,
    toolCallId: 'tc-root-file',
    sessionRoot: asyncFixture.sessionRoot,
    state: 'running',
    steps: [{ agent: 'worker', workflowKey: 'task-1', status: 'running' }]
  })
  const asyncPublished: Published[] = []
  const asyncTracker = createTracker(asyncFixture, { published: asyncPublished, pollIntervalMs: 1_000 })
  t.after(() => asyncTracker.dispose())
  asyncTracker.onToolStart('tc-root-file', 'subagent', {
    workflow: 'parallel',
    args: { tasks: [{ agent: 'worker', task: 'Root file task' }] },
    async: true
  })
  asyncTracker.onToolEnd(
    'tc-root-file',
    { details: { mode: 'workflow', asyncId: 'run-root-file', asyncDir: dir, results: [] } },
    false
  )
  assert.deepEqual(childAnnouncements(asyncPublished, 'subagent:parent-1:tc-root-file:task-1').at(-1)?.state, {
    state: 'running'
  })
  writeFileSync(asyncFixture.sessionRoot, 'not a directory')
  writeStatus(dir, {
    runId: 'run-root-file',
    sessionId: asyncFixture.parentSessionFile,
    toolCallId: 'tc-root-file',
    sessionRoot: asyncFixture.sessionRoot,
    state: 'running',
    steps: [{ agent: 'worker', workflowKey: 'task-1', status: 'running' }]
  })
  t.mock.timers.tick(1_000)
  await drain()
  assert.deepEqual(childAnnouncements(asyncPublished, 'subagent:parent-1:tc-root-file:task-1').at(-1)?.state, {
    state: 'unknown'
  })
  assert.equal((asyncTracker as any).timer, null)
})

test('subagents: cached missing session root replaced by dangling symlink rejects status on tick', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const pollIntervalMs = 1_000
  const quietTicks = 5
  const fixture = makeParent(t)
  const lateTarget = join(fixture.root, 'late-session-root')
  rmSync(fixture.sessionRoot, { recursive: true, force: true })
  const dir = makeAsyncDir(t, 'run-cached-dangling')
  const status = {
    runId: 'run-cached-dangling',
    sessionId: fixture.parentSessionFile,
    toolCallId: 'tc-cached-dangling',
    sessionRoot: fixture.sessionRoot,
    state: 'running',
    steps: [{ agent: 'worker', workflowKey: 'task-1', label: 'task-1', status: 'running' }]
  }
  writeStatus(dir, status)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-cached-dangling', 'subagent', {
    workflow: 'parallel',
    args: { tasks: [{ agent: 'worker', task: 'Cached dangling task' }] },
    async: true
  })
  tracker.onToolEnd(
    'tc-cached-dangling',
    { details: { mode: 'workflow', asyncId: 'run-cached-dangling', asyncDir: dir, results: [] } },
    false
  )
  const childId = 'subagent:parent-1:tc-cached-dangling:task-1'
  // 根目录真实缺失（ENOENT）时允许状态读取并缓存父身份。
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'running' })

  // 身份缓存后，缺失目录位置被悬空符号链接占用；下一 tick 读取状态必须拒绝并收敛为 unknown。
  symlinkSync(lateTarget, fixture.sessionRoot)
  writeStatus(dir, status)
  t.mock.timers.tick(pollIntervalMs)
  await drain()
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'unknown' })
  assert.equal((tracker as any).timer, null)
  assert.match(summaryUpdates(published).at(-1)!.content[0].content.text, /1 unknown/)
  const before = published.length
  t.mock.timers.tick(pollIntervalMs * quietTicks)
  await drain()
  assert.equal(published.length, before)
})

test('subagents: preset session root symlink rejects status and redirected child files', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  rmSync(fixture.sessionRoot, { recursive: true, force: true })
  const outsideRoot = tempRoot(t, 'pi-acp-preset-root-')
  const childDir = join(outsideRoot, 'run-0')
  mkdirSync(childDir, { recursive: true })
  const redirectedFile = join(childDir, 'child.jsonl')
  writeFileSync(
    redirectedFile,
    jsonl(
      {
        type: 'session',
        version: 3,
        id: 'preset-root-child',
        timestamp: '2026-01-01T00:00:10.000Z',
        cwd: fixture.workCwd,
        parentSession: fixture.parentSessionFile
      },
      {
        type: 'message',
        id: 'u1',
        timestamp: '2026-01-01T00:00:11.000Z',
        message: { role: 'user', content: 'PRESET_ROOT_SECRET' }
      }
    )
  )
  symlinkSync(outsideRoot, fixture.sessionRoot)
  const redirectedPath = join(fixture.sessionRoot, 'run-0', 'child.jsonl')

  // 前台：根链接重定向到的子文件不得被读取。
  const foregroundPublished: Published[] = []
  const foreground = createTracker(fixture, { published: foregroundPublished })
  foreground.onToolStart('tc-preset-fg', 'subagent', { agent: 'worker', task: 'Preset root foreground' })
  foreground.onToolUpdate('tc-preset-fg', {
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'worker', status: 'running', sessionFile: redirectedPath }]
    }
  })
  const foregroundId = 'subagent:parent-1:tc-preset-fg:0'
  assert.deepEqual(childAnnouncements(foregroundPublished, foregroundId).at(-1)?.state, { state: 'running' })
  foreground.onToolUpdate('tc-preset-fg', {
    details: {
      mode: 'single',
      progress: [{ index: 0, agent: 'worker', status: 'complete', sessionFile: redirectedPath }]
    }
  })
  assert.deepEqual(childAnnouncements(foregroundPublished, foregroundId).at(-1)?.state, {
    state: 'idle',
    stopReason: 'end_turn'
  })
  assert.equal(JSON.stringify(foregroundPublished).includes('PRESET_ROOT_SECRET'), false)
  foreground.dispose()

  // 异步：即使 status.json 归属正确，预置根链接也立即拒绝并收敛为 unknown。
  const dir = makeAsyncDir(t, 'run-preset-root')
  writeStatus(dir, {
    runId: 'run-preset-root',
    sessionId: fixture.parentSessionFile,
    toolCallId: 'tc-preset-async',
    sessionRoot: fixture.sessionRoot,
    state: 'running',
    steps: [{ agent: 'worker', workflowKey: 'task-1', label: 'task-1', sessionFile: redirectedPath, status: 'running' }]
  })
  const asyncPublished: Published[] = []
  const asyncTracker = createTracker(fixture, { published: asyncPublished, pollIntervalMs: 1_000 })
  t.after(() => asyncTracker.dispose())
  asyncTracker.onToolStart('tc-preset-async', 'subagent', {
    workflow: 'parallel',
    args: { tasks: [{ agent: 'worker', task: 'Preset root async' }] },
    async: true
  })
  asyncTracker.onToolEnd(
    'tc-preset-async',
    { details: { mode: 'workflow', asyncId: 'run-preset-root', asyncDir: dir, results: [] } },
    false
  )
  const asyncId = 'subagent:parent-1:tc-preset-async:0'
  assert.deepEqual(childAnnouncements(asyncPublished, asyncId).at(-1)?.state, { state: 'unknown' })
  assert.equal((asyncTracker as any).timer, null)
  assert.match(summaryUpdates(asyncPublished).at(-1)!.content[0].content.text, /1 unknown/)
  const before = asyncPublished.length
  t.mock.timers.tick(5_000)
  await drain()
  assert.equal(asyncPublished.length, before)
  assert.equal(JSON.stringify(asyncPublished).includes('PRESET_ROOT_SECRET'), false)
})

test('subagents: dangling session root symlink is rejected instead of delayed and stays untrusted', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const fixture = makeParent(t)
  rmSync(fixture.sessionRoot, { recursive: true, force: true })
  const targetRoot = join(fixture.root, 'late-session-root')
  symlinkSync(targetRoot, fixture.sessionRoot)

  // 悬空根链接在 status 读取时立即拒绝，不进入缺失目录的延迟重试。
  const dir = makeAsyncDir(t, 'run-dangling-root')
  writeStatus(dir, {
    runId: 'run-dangling-root',
    sessionId: fixture.parentSessionFile,
    toolCallId: 'tc-dangling-root',
    sessionRoot: fixture.sessionRoot,
    state: 'running',
    steps: [{ agent: 'worker', workflowKey: 'task-1', label: 'task-1', status: 'running' }]
  })
  const published: Published[] = []
  const tracker = createTracker(fixture, { published, pollIntervalMs: 1_000 })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-dangling-root', 'subagent', {
    workflow: 'parallel',
    args: { tasks: [{ agent: 'worker', task: 'Dangling root task' }] },
    async: true
  })
  tracker.onToolEnd(
    'tc-dangling-root',
    { details: { mode: 'workflow', asyncId: 'run-dangling-root', asyncDir: dir, results: [] } },
    false
  )
  const childId = 'subagent:parent-1:tc-dangling-root:0'
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'unknown' })
  assert.equal((tracker as any).timer, null)
  assert.match(summaryUpdates(published).at(-1)!.content[0].content.text, /1 unknown/)
  const before = published.length
  t.mock.timers.tick(5_000)
  await drain()
  assert.equal(published.length, before)

  // 目标目录稍后出现并包含归属正确的子文件，链接根仍不被信任且不读取其内容。
  const childDir = join(targetRoot, 'run-0')
  mkdirSync(childDir, { recursive: true })
  const redirectedFile = join(childDir, 'child.jsonl')
  writeFileSync(
    redirectedFile,
    jsonl(
      {
        type: 'session',
        version: 3,
        id: 'dangling-root-child',
        timestamp: '2026-01-01T00:00:10.000Z',
        cwd: fixture.workCwd,
        parentSession: fixture.parentSessionFile
      },
      {
        type: 'message',
        id: 'u1',
        timestamp: '2026-01-01T00:00:11.000Z',
        message: { role: 'user', content: 'DANGLING_ROOT_SECRET' }
      }
    )
  )
  t.mock.timers.tick(1_000)
  await drain()
  assert.deepEqual(childAnnouncements(published, childId).at(-1)?.state, { state: 'unknown' })
  assert.equal(JSON.stringify(published).includes('DANGLING_ROOT_SECRET'), false)

  const laterPublished: Published[] = []
  const later = createTracker(fixture, { published: laterPublished })
  later.onToolStart('tc-dangling-later', 'subagent', { agent: 'worker', task: 'Dangling later' })
  later.onToolUpdate('tc-dangling-later', {
    details: {
      mode: 'single',
      progress: [
        {
          index: 0,
          agent: 'worker',
          status: 'running',
          sessionFile: join(fixture.sessionRoot, 'run-0', 'child.jsonl')
        }
      ]
    }
  })
  assert.deepEqual(childAnnouncements(laterPublished, 'subagent:parent-1:tc-dangling-later:0').at(-1)?.state, {
    state: 'running'
  })
  assert.equal(JSON.stringify(laterPublished).includes('DANGLING_ROOT_SECRET'), false)
  later.dispose()
})

test('subagents: chain step-N keys map out-of-order same-name launches to their tasks', t => {
  const fixture = makeParent(t)
  const dir = makeAsyncDir(t, 'run-chain-seq')
  writeStatus(dir, {
    runId: 'run-chain-seq',
    sessionId: 'parent-1',
    toolCallId: 'tc-chain-seq',
    sessionRoot: fixture.sessionRoot,
    state: 'complete',
    steps: [
      { agent: 'worker', label: 'same-name', workflowKey: 'step-2', status: 'complete' },
      { agent: 'worker', label: 'same-name', workflowKey: 'step-1', status: 'complete' }
    ]
  })
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-chain-seq', 'subagent', {
    chain: [
      { agent: 'worker', label: 'same-name', task: 'Chain one' },
      { agent: 'worker', label: 'same-name', task: 'Chain two' }
    ],
    async: true
  })
  tracker.onToolEnd(
    'tc-chain-seq',
    { details: { mode: 'workflow', asyncId: 'run-chain-seq', asyncDir: dir, results: [] } },
    false
  )
  assert.deepEqual(allChildIds(published).sort(), [
    'subagent:parent-1:tc-chain-seq:step-1',
    'subagent:parent-1:tc-chain-seq:step-2'
  ])
  assert.match(
    summaryUpdates(published).at(-1)!.content[0].content.text,
    /0 running, 2 completed, 0 failed, 0 cancelled, 0 unknown/
  )
  const messages = (key: string) =>
    finalSessionMessages(published, `subagent:parent-1:tc-chain-seq:${key}`).map(message => message.text)
  assert.deepEqual(messages('step-1'), ['Chain one'])
  assert.deepEqual(messages('step-2'), ['Chain two'])
})

test('subagents: chain parallel step-N-M keys map out-of-order same-name launches to their tasks', t => {
  const fixture = makeParent(t)
  const dir = makeAsyncDir(t, 'run-chain-parallel')
  writeStatus(dir, {
    runId: 'run-chain-parallel',
    sessionId: 'parent-1',
    toolCallId: 'tc-chain-parallel',
    sessionRoot: fixture.sessionRoot,
    state: 'complete',
    steps: [
      { agent: 'worker', label: 'same-name', workflowKey: 'step-1-2', status: 'complete' },
      { agent: 'worker', label: 'same-name', workflowKey: 'step-1-1', status: 'complete' }
    ]
  })
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-chain-parallel', 'subagent', {
    chain: [
      {
        parallel: [
          { agent: 'worker', label: 'same-name', task: 'Parallel one' },
          { agent: 'worker', label: 'same-name', task: 'Parallel two' }
        ]
      }
    ],
    async: true
  })
  tracker.onToolEnd(
    'tc-chain-parallel',
    { details: { mode: 'workflow', asyncId: 'run-chain-parallel', asyncDir: dir, results: [] } },
    false
  )
  assert.deepEqual(allChildIds(published).sort(), [
    'subagent:parent-1:tc-chain-parallel:step-1-1',
    'subagent:parent-1:tc-chain-parallel:step-1-2'
  ])
  assert.match(
    summaryUpdates(published).at(-1)!.content[0].content.text,
    /0 running, 2 completed, 0 failed, 0 cancelled, 0 unknown/
  )
  const messages = (key: string) =>
    finalSessionMessages(published, `subagent:parent-1:tc-chain-parallel:${key}`).map(message => message.text)
  assert.deepEqual(messages('step-1-1'), ['Parallel one'])
  assert.deepEqual(messages('step-1-2'), ['Parallel two'])
})

test('subagents: chain parsing skips malformed entries and keeps valid step keys', t => {
  const fixture = makeParent(t)
  const dir = makeAsyncDir(t, 'run-chain-malformed')
  writeStatus(dir, {
    runId: 'run-chain-malformed',
    sessionId: 'parent-1',
    toolCallId: 'tc-chain-malformed',
    sessionRoot: fixture.sessionRoot,
    state: 'complete',
    steps: [
      { agent: 'worker', workflowKey: 'step-4', status: 'complete' },
      { agent: 'worker', workflowKey: 'step-3-1', status: 'complete' }
    ]
  })
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-chain-malformed', 'subagent', {
    chain: [
      null,
      {},
      {
        parallel: [{ agent: 'worker', task: 'Valid parallel' }, null, {}]
      },
      { agent: 'worker', task: 'Valid step' }
    ],
    async: true
  })
  tracker.onToolEnd(
    'tc-chain-malformed',
    { details: { mode: 'workflow', asyncId: 'run-chain-malformed', asyncDir: dir, results: [] } },
    false
  )
  assert.deepEqual(allChildIds(published).sort(), [
    'subagent:parent-1:tc-chain-malformed:step-3-1',
    'subagent:parent-1:tc-chain-malformed:step-4'
  ])
  assert.match(
    summaryUpdates(published).at(-1)!.content[0].content.text,
    /0 running, 2 completed, 0 failed, 0 cancelled, 0 unknown/
  )
  const messages = (key: string) =>
    finalSessionMessages(published, `subagent:parent-1:tc-chain-malformed:${key}`).map(message => message.text)
  assert.deepEqual(messages('step-3-1'), ['Valid parallel'])
  assert.deepEqual(messages('step-4'), ['Valid step'])
})

test('subagents: chain truncation materializes only missing steps with launch metadata', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-chain-trunc', 'subagent', {
    chain: [
      { agent: 'worker', task: 'T1' },
      { agent: 'worker', task: 'T2' },
      { agent: 'worker', task: 'T3' }
    ]
  })
  tracker.onToolEnd(
    'tc-chain-trunc',
    {
      details: {
        mode: 'workflow',
        truncation: { truncated: true },
        results: [{ workflowKey: 'step-2', agent: 'worker', status: 'complete' }]
      }
    },
    false
  )
  assert.deepEqual(allChildIds(published).sort(), [
    'subagent:parent-1:tc-chain-trunc:0',
    'subagent:parent-1:tc-chain-trunc:2',
    'subagent:parent-1:tc-chain-trunc:step-2'
  ])
  assert.match(
    summaryUpdates(published).at(-1)!.content[0].content.text,
    /0 running, 1 completed, 0 failed, 0 cancelled, 2 unknown/
  )
  const messages = (key: string) =>
    finalSessionMessages(published, `subagent:parent-1:tc-chain-trunc:${key}`).map(message => message.text)
  assert.deepEqual(messages('0'), ['T1'])
  assert.deepEqual(messages('2'), ['T3'])
  assert.deepEqual(messages('step-2'), ['T2'])
})

test('subagents: chain failure does not duplicate placeholders', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-chain-fail', 'subagent', {
    chain: [
      { agent: 'worker', task: 'F1' },
      { agent: 'worker', task: 'F2' }
    ]
  })
  tracker.onToolEnd(
    'tc-chain-fail',
    {
      details: {
        mode: 'workflow',
        results: [{ workflowKey: 'step-2', agent: 'worker', status: 'failed', error: 'boom' }]
      }
    },
    true
  )
  assert.deepEqual(allChildIds(published).sort(), [
    'subagent:parent-1:tc-chain-fail:0',
    'subagent:parent-1:tc-chain-fail:step-2'
  ])
  assert.match(
    summaryUpdates(published).at(-1)!.content[0].content.text,
    /0 running, 0 completed, 2 failed, 0 cancelled, 0 unknown/
  )
  assert.deepEqual(childAnnouncements(published, 'subagent:parent-1:tc-chain-fail:0').at(-1)?.state, {
    state: 'idle',
    stopReason: 'error'
  })
})

test('subagents: chain terminal status fills a missing step as unknown once', t => {
  const fixture = makeParent(t)
  const dir = makeAsyncDir(t, 'run-chain-terminal')
  writeStatus(dir, {
    runId: 'run-chain-terminal',
    sessionId: 'parent-1',
    toolCallId: 'tc-chain-terminal',
    sessionRoot: fixture.sessionRoot,
    state: 'complete',
    steps: [{ agent: 'worker', workflowKey: 'step-2', status: 'complete' }]
  })
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-chain-terminal', 'subagent', {
    chain: [
      { agent: 'worker', task: 'S1' },
      { agent: 'worker', task: 'S2' }
    ],
    async: true
  })
  tracker.onToolEnd(
    'tc-chain-terminal',
    { details: { mode: 'workflow', asyncId: 'run-chain-terminal', asyncDir: dir, results: [] } },
    false
  )
  assert.deepEqual(allChildIds(published).sort(), [
    'subagent:parent-1:tc-chain-terminal:0',
    'subagent:parent-1:tc-chain-terminal:step-2'
  ])
  assert.match(
    summaryUpdates(published).at(-1)!.content[0].content.text,
    /0 running, 1 completed, 0 failed, 0 cancelled, 1 unknown/
  )
  const placeholderId = 'subagent:parent-1:tc-chain-terminal:0'
  assert.deepEqual(childAnnouncements(published, placeholderId).at(-1)?.state, { state: 'unknown' })
  assert.deepEqual(
    finalSessionMessages(published, placeholderId).map(message => message.text),
    ['S1']
  )
})

test('subagents: chain custom key and runId ambiguity never duplicates or infers tasks', t => {
  const cases = [
    {
      name: 'custom key',
      key: 'custom-key',
      placeholderKey: '0',
      output: 'Custom done',
      row: { workflowKey: 'custom-key', agent: 'worker', status: 'complete', finalOutput: 'Custom done' }
    },
    {
      name: 'runId only',
      key: 'run:run-only',
      placeholderKey: '0',
      output: 'Run done',
      row: { runId: 'run-only', agent: 'worker', status: 'complete', finalOutput: 'Run done' }
    }
  ]
  for (const entry of cases) {
    const fixture = makeParent(t)
    const published: Published[] = []
    const tracker = createTracker(fixture, { published })
    tracker.onToolStart('tc-chain-ambiguous', 'subagent', {
      chain: [
        { agent: 'worker', task: 'SECRET_TASK_ONE' },
        { agent: 'worker', task: 'SECRET_TASK_TWO' }
      ]
    })
    tracker.onToolEnd(
      'tc-chain-ambiguous',
      {
        details: {
          mode: 'workflow',
          truncation: { truncated: true },
          results: [entry.row]
        }
      },
      false
    )
    assert.equal(allChildIds(published).length, 2, entry.name)
    assert.match(
      summaryUpdates(published).at(-1)!.content[0].content.text,
      /0 running, 1 completed, 0 failed, 0 cancelled, 1 unknown/,
      entry.name
    )
    const wire = JSON.stringify(published)
    assert.equal(wire.includes('SECRET_TASK_ONE'), false, entry.name)
    assert.equal(wire.includes('SECRET_TASK_TWO'), false, entry.name)
    assert.equal(wire.includes(entry.output), true, entry.name)
    const placeholderId = `subagent:parent-1:tc-chain-ambiguous:${entry.placeholderKey}`
    const ambiguousId = `subagent:parent-1:tc-chain-ambiguous:${entry.key}`
    for (const childId of [placeholderId, ambiguousId]) {
      const childMessages = finalSessionMessages(published, childId)
      assert.deepEqual(
        childMessages.map(message => message.text),
        [NEUTRAL_DELEGATION_TEXT],
        `${entry.name}: ${childId}`
      )
      const parentMessages = finalSessionMessages(published, 'parent-1').filter(
        message => message.recipientSessionId === childId
      )
      assert.deepEqual(
        parentMessages.map(message => message.text),
        [NEUTRAL_DELEGATION_TEXT],
        `${entry.name}: ${childId}`
      )
      assert.equal(childMessages[0]!.senderMessageId, parentMessages[0]!.messageId, `${entry.name}: ${childId}`)
      assert.equal(parentMessages[0]!.recipientMessageId, childMessages[0]!.messageId, `${entry.name}: ${childId}`)
    }
    assert.deepEqual(childAnnouncements(published, placeholderId).at(-1)?.state, { state: 'unknown' })
    tracker.dispose()
  }
})

test('subagents: chain numeric custom key still keeps the remaining missing launch', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-chain-numeric-key', 'subagent', {
    chain: [
      { agent: 'worker', task: 'SECRET_TASK_ONE' },
      { agent: 'worker', task: 'SECRET_TASK_TWO' }
    ]
  })
  tracker.onToolEnd(
    'tc-chain-numeric-key',
    {
      details: {
        mode: 'workflow',
        truncation: { truncated: true },
        results: [{ workflowKey: '0', agent: 'worker', status: 'complete', finalOutput: 'Numeric key done' }]
      }
    },
    false
  )
  assert.deepEqual(allChildIds(published).sort(), [
    'subagent:parent-1:tc-chain-numeric-key:0',
    'subagent:parent-1:tc-chain-numeric-key:1'
  ])
  assert.match(
    summaryUpdates(published).at(-1)!.content[0].content.text,
    /0 running, 1 completed, 0 failed, 0 cancelled, 1 unknown/
  )
  const wire = JSON.stringify(published)
  assert.equal(wire.includes('SECRET_TASK_ONE'), false)
  assert.equal(wire.includes('SECRET_TASK_TWO'), false)
  const numericKeyPlaceholderId = 'subagent:parent-1:tc-chain-numeric-key:1'
  assert.deepEqual(
    finalSessionMessages(published, numericKeyPlaceholderId).map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  const numericKeyParentMessages = finalSessionMessages(published, 'parent-1').filter(
    message => message.recipientSessionId === numericKeyPlaceholderId
  )
  assert.deepEqual(
    numericKeyParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
})

test('subagents: chain missing launch task stays unknown without inferred task text', t => {
  const fixture = makeParent(t)
  const published: Published[] = []
  const tracker = createTracker(fixture, { published })
  t.after(() => tracker.dispose())
  tracker.onToolStart('tc-chain-missing-task', 'subagent', {
    chain: [{ agent: 'worker', task: 'Visible one' }, { agent: 'worker' }]
  })
  tracker.onToolEnd(
    'tc-chain-missing-task',
    {
      details: {
        mode: 'workflow',
        truncation: { truncated: true },
        results: [{ workflowKey: 'step-1', agent: 'worker', status: 'complete' }]
      }
    },
    false
  )
  assert.deepEqual(allChildIds(published).sort(), [
    'subagent:parent-1:tc-chain-missing-task:1',
    'subagent:parent-1:tc-chain-missing-task:step-1'
  ])
  assert.match(
    summaryUpdates(published).at(-1)!.content[0].content.text,
    /0 running, 1 completed, 0 failed, 0 cancelled, 1 unknown/
  )
  const placeholderId = 'subagent:parent-1:tc-chain-missing-task:1'
  assert.deepEqual(childAnnouncements(published, placeholderId).at(-1)?.state, { state: 'unknown' })
  assert.deepEqual(
    finalSessionMessages(published, placeholderId).map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  const missingTaskParentMessages = finalSessionMessages(published, 'parent-1').filter(
    message => message.recipientSessionId === placeholderId
  )
  assert.deepEqual(
    missingTaskParentMessages.map(message => message.text),
    [NEUTRAL_DELEGATION_TEXT]
  )
  assert.deepEqual(
    finalSessionMessages(published, 'subagent:parent-1:tc-chain-missing-task:step-1').map(message => message.text),
    ['Visible one']
  )
})

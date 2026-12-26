import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BACKGROUND_TASK_NOTIFICATION_TYPE,
  BACKGROUND_TASK_RESULT_NOT_RECORDED,
  MAX_BACKGROUND_OUTPUT_CHARS,
  BackgroundBashTracker,
  boundBackgroundOutput,
  formatBackgroundTaskSummary,
  parseBackgroundBashLaunch,
  parseBackgroundTaskNotifications
} from '../../src/acp/translate/background-bash.js'

const notificationBlock = (fields: Record<string, string | undefined>) => {
  const lines = ['<background-task-notification>']
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined) continue
    lines.push(`  <${name}>${value}</${name}>`)
  }
  lines.push('</background-task-notification>')
  return lines.join('\n')
}

const receipt = (taskId = 'b2aee364b', name = 'demo', extra: Record<string, unknown> = {}) => ({
  content: [{ type: 'text', text: `Started background task ${name} (${taskId})\nStatus: running` }],
  details: { fullOutputPath: `/tmp/tasks/${taskId}.output`, ...extra }
})

test('parseBackgroundBashLaunch: associates only valid non-error background receipts', () => {
  const args = { command: 'sleep 5', run_in_background: true }
  const parsed = parseBackgroundBashLaunch(args, receipt(), false)
  assert.equal(parsed?.taskId, 'b2aee364b')
  assert.match(parsed?.receiptText ?? '', /^Started background task demo \(b2aee364b\)/)

  assert.equal(parseBackgroundBashLaunch({ command: 'sleep 5' }, receipt(), false), null, 'foreground args')
  assert.equal(parseBackgroundBashLaunch(args, receipt(), true), null, 'launch error')
  assert.equal(
    parseBackgroundBashLaunch(args, { content: [{ type: 'text', text: 'background task done' }] }, false),
    null,
    'receipt format'
  )
  assert.equal(
    parseBackgroundBashLaunch(
      args,
      { content: [{ type: 'text', text: 'Started background task demo (not-a-task)\n' }] },
      false
    ),
    null,
    'task id'
  )
  assert.equal(
    parseBackgroundBashLaunch(args, receipt('b2aee364b', 'demo', { fullOutputPath: '/tmp/other.output' }), false),
    null,
    'fullOutputPath mismatch'
  )
  assert.equal(
    parseBackgroundBashLaunch(
      args,
      { content: [{ type: 'text', text: 'Started background task demo (b2aee364b)' }] },
      false
    )?.taskId,
    'b2aee364b',
    'missing fullOutputPath is allowed'
  )
})

test('parseBackgroundTaskNotifications: reads every batched task and decodes escaped fields', () => {
  const content = [
    notificationBlock({
      'task-id': 'b2aee364b',
      'task-name': 'build &amp; test',
      status: 'completed',
      'exit-code': '0',
      error: 'warn &lt;tag&gt;',
      'output-file': '/tmp/b2aee364b.output',
      'summary-tail': 'line 1\nline &quot;2&quot;',
      summary: 'Background task &quot;build &amp; test&quot; completed'
    }),
    notificationBlock({
      'task-id': 'b33334444',
      'task-name': 'second',
      status: 'failed',
      'exit-code': '7',
      error: 'tail &amp; boom',
      'output-file': '/tmp/b33334444.output',
      summary: 'failed'
    })
  ].join('\n\n')
  const entries = parseBackgroundTaskNotifications(content, {
    id: 'b2aee364b',
    status: 'completed',
    exitCode: 0,
    outputPath: '/tmp/b2aee364b.output'
  })
  assert.equal(entries.length, 2)
  assert.deepEqual(entries[0], {
    taskId: 'b2aee364b',
    taskName: 'build & test',
    status: 'completed',
    exitCode: 0,
    error: 'warn <tag>',
    outputFile: '/tmp/b2aee364b.output',
    summaryTail: 'line 1\nline "2"',
    summary: 'Background task "build & test" completed'
  })
  assert.equal(entries[1]?.taskId, 'b33334444')
  assert.equal(entries[1]?.status, 'failed')
  assert.equal(entries[1]?.exitCode, 7)
  assert.equal(entries[1]?.error, 'tail & boom')
})

test('parseBackgroundTaskNotifications: rejects invalid fields and never returns raw XML', () => {
  const content = [
    notificationBlock({ 'task-id': 'bad-id', status: 'completed' }),
    notificationBlock({ 'task-id': 'b2aee364b', status: 'completed', 'exit-code': 'not-a-number' }),
    notificationBlock({ 'task-id': 'b33334444', status: 'running' }),
    notificationBlock({ 'task-id': 'b44445555', status: 'completed', 'summary-tail': 'ok' })
  ].join('\n')
  const entries = parseBackgroundTaskNotifications(content)
  assert.deepEqual(
    entries.map(entry => entry.taskId),
    ['b44445555']
  )
  assert.deepEqual(parseBackgroundTaskNotifications('<broken'), [])
  assert.deepEqual(parseBackgroundTaskNotifications('<broken', { id: 'x', status: 'completed' }), [])
})

test('parseBackgroundTaskNotifications: falls back to structured snapshot when content is unreadable', () => {
  const entries = parseBackgroundTaskNotifications('<broken', {
    id: 'b2aee364b',
    name: 'snapshot task',
    status: 'failed',
    exitCode: 2,
    error: 'snapshot error',
    outputPath: '/tmp/b2aee364b.output'
  })
  assert.deepEqual(entries, [
    {
      taskId: 'b2aee364b',
      taskName: 'snapshot task',
      status: 'failed',
      exitCode: 2,
      error: 'snapshot error',
      outputFile: '/tmp/b2aee364b.output'
    }
  ])
})

test('formatBackgroundTaskSummary: keeps readable fields and bounds long output', () => {
  const longTail = 'x'.repeat(MAX_BACKGROUND_OUTPUT_CHARS * 2)
  const summary = formatBackgroundTaskSummary({
    taskId: 'b2aee364b',
    taskName: 'long',
    status: 'failed',
    exitCode: 1,
    error: 'boom',
    summaryTail: longTail
  })
  assert.match(summary, /Background task long \(b2aee364b\): failed, exit code 1/)
  assert.match(summary, /boom/)
  assert.equal(summary.includes('<background-task-notification>'), false)
  const tail = summary.split('\n').at(-1) ?? ''
  assert.ok(tail.length <= MAX_BACKGROUND_OUTPUT_CHARS)
  assert.ok(tail.startsWith('…'))
})

test('BackgroundBashTracker: translates batched terminal notifications for matched cards', () => {
  const tracker = new BackgroundBashTracker()
  const args = { command: 'long', run_in_background: true }
  tracker.onToolStart('t1', 'bash', args)
  tracker.onToolStart('t2', 'bash', { ...args, command: 'short' })
  const launch1 = tracker.onLaunchEnd('t1', 'bash', receipt('b2aee364b', 'one'), false)
  const launch2 = tracker.onLaunchEnd('t2', 'bash', receipt('b33334444', 'two'), false)
  assert.equal(launch1.kind, 'background')
  assert.equal(launch2.kind, 'background')

  const content = [
    notificationBlock({ 'task-id': 'b2aee364b', 'task-name': 'one', status: 'completed', 'exit-code': '0' }),
    notificationBlock({ 'task-id': 'b33334444', 'task-name': 'two', status: 'failed', 'exit-code': '9', error: 'bad' })
  ].join('\n')
  const routed = tracker.onNotification(content, { id: 'b2aee364b', status: 'completed' })
  assert.equal(routed.texts.length, 0)
  assert.equal(routed.updates.length, 2)
  assert.equal(routed.updates[0]?.toolCallId, 't1')
  assert.equal(routed.updates[0]?.status, 'completed')
  assert.deepEqual((routed.updates[0]?._meta as any)?.terminal_exit, {
    terminal_id: 't1',
    exit_code: 0,
    signal: null
  })
  assert.equal(routed.updates[1]?.toolCallId, 't2')
  assert.equal(routed.updates[1]?.status, 'failed')
  assert.match(JSON.stringify(routed.updates[1]?.content), /bad/)

  const duplicate = tracker.onNotification(content)
  assert.deepEqual(duplicate, { updates: [], texts: [] })
})

test('BackgroundBashTracker: stashes early notifications, flushes unmatched ones, and closes missing results', () => {
  const tracker = new BackgroundBashTracker()
  const content = notificationBlock({
    'task-id': 'b2aee364b',
    'task-name': 'fast',
    status: 'completed',
    'exit-code': '0'
  })

  // No pending launch: show an immediate readable summary, never an unknown toolCallId update.
  const unmatched = tracker.onNotification(notificationBlock({ 'task-id': 'b99999999', status: 'cancelled' }))
  assert.equal(unmatched.updates.length, 0)
  assert.match(unmatched.texts[0] ?? '', /Background task b99999999: cancelled/)

  tracker.onToolStart('t1', 'bash', { command: 'fast', run_in_background: true })
  const stashed = tracker.onNotification(content)
  assert.deepEqual(stashed, { updates: [], texts: [] })

  const launch = tracker.onLaunchEnd('t1', 'bash', receipt('b2aee364b', 'fast'), false)
  assert.equal(launch.kind, 'background')
  if (launch.kind !== 'background') return
  assert.equal(launch.updates.length, 2)
  assert.equal(launch.updates[1]?.status, 'completed')

  const unresolvedTracker = new BackgroundBashTracker()
  unresolvedTracker.onToolStart('t2', 'bash', { command: 'never reports', run_in_background: true })
  unresolvedTracker.onLaunchEnd('t2', 'bash', receipt('b55556666', 'lost'), false)
  const closed = unresolvedTracker.closeUnresolvedLaunches()
  assert.equal(closed.updates.length, 1)
  assert.equal(closed.updates[0]?.status, 'failed')
  assert.match(JSON.stringify(closed.updates[0]?.content), new RegExp(BACKGROUND_TASK_RESULT_NOT_RECORDED))
  assert.equal(Object.hasOwn((closed.updates[0]?._meta as any).terminal_exit, 'exit_code'), false)

  const notification = {
    role: 'custom',
    customType: BACKGROUND_TASK_NOTIFICATION_TYPE,
    content,
    display: true
  }
  const messageTracker = new BackgroundBashTracker()
  const routed = messageTracker.onNotificationMessage(notification)
  assert.equal(routed.texts.length, 1)
})

test('parseBackgroundTaskNotifications: keeps invalid numeric XML references literal without throwing', () => {
  const content = notificationBlock({
    'task-id': 'b2aee364b',
    'task-name': 'safe',
    status: 'completed',
    'summary-tail': 'dec &#99999999; hex &#x110000; huge &#999999999999999999999; surrogate &#xD800; ok &#65;'
  })
  const entries = parseBackgroundTaskNotifications(content)
  assert.equal(entries.length, 1)
  assert.equal(
    entries[0]?.summaryTail,
    'dec &#99999999; hex &#x110000; huge &#999999999999999999999; surrogate &#xD800; ok A'
  )
  const summary = formatBackgroundTaskSummary(entries[0]!)
  assert.match(summary, /&#99999999;/)
  assert.equal(summary.includes('<background-task-notification>'), false)
})

test('BackgroundBashTracker: discarded pending launches no longer stash idle notifications', () => {
  const block = notificationBlock({ 'task-id': 'b2aee364b', 'task-name': 'idle', status: 'completed' })

  const timestamped = new BackgroundBashTracker()
  timestamped.onToolStart('orphan-1', 'bash', { command: 'sleep 1', run_in_background: true })
  timestamped.discardPendingLaunches()
  assert.equal(timestamped.onNotification(block).texts.length, 1)

  const single = new BackgroundBashTracker()
  single.onToolStart('orphan-2', 'bash', { command: 'sleep 1', run_in_background: true })
  single.discardPendingLaunch('orphan-2')
  assert.equal(single.onNotification(block).texts.length, 1)
})

test('boundBackgroundOutput: honors one-character limits and never splits surrogate pairs', () => {
  assert.equal(boundBackgroundOutput('abcdef', 1), '…')
  assert.equal(boundBackgroundOutput('abcdef', 2), '…f')
  assert.equal(boundBackgroundOutput('abcdef😀', 2), '…')
  assert.equal(boundBackgroundOutput('abcdef😀', 3), '…😀')
  assert.equal(boundBackgroundOutput('a😀', 2), '…')
  const bounded = boundBackgroundOutput('x'.repeat(20) + '😀', 5)
  assert.ok(bounded.length <= 5)
  assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(bounded), false)
})

test('parseBackgroundTaskNotifications: rejects unsafe structured exit codes', () => {
  assert.deepEqual(
    parseBackgroundTaskNotifications('<broken', {
      id: 'b2aee364b',
      status: 'completed',
      exitCode: Number.MAX_SAFE_INTEGER + 1
    }),
    []
  )
})

test('BackgroundBashTracker: settled and closed launches release active mappings while keeping dedupe', () => {
  const tracker = new BackgroundBashTracker()
  tracker.onToolStart('t1', 'bash', { command: 'long', run_in_background: true })
  tracker.onLaunchEnd('t1', 'bash', receipt('b2aee364b', 'one'), false)
  const block = notificationBlock({
    'task-id': 'b2aee364b',
    'task-name': 'one',
    status: 'completed',
    'exit-code': '0'
  })
  assert.equal(tracker.onNotification(block).updates.length, 1)
  assert.equal((tracker as any).activeByCall.size, 0)
  assert.equal((tracker as any).callByTask.size, 0)
  assert.deepEqual(tracker.onNotification(block), { updates: [], texts: [] })

  const unresolved = new BackgroundBashTracker()
  unresolved.onToolStart('t2', 'bash', { command: 'lost', run_in_background: true })
  unresolved.onLaunchEnd('t2', 'bash', receipt('b55556666', 'lost'), false)
  assert.equal(unresolved.closeUnresolvedLaunches().updates.length, 1)
  assert.equal((unresolved as any).activeByCall.size, 0)
  assert.equal((unresolved as any).callByTask.size, 0)
  assert.deepEqual(unresolved.onNotification(notificationBlock({ 'task-id': 'b55556666', status: 'completed' })), {
    updates: [],
    texts: []
  })
})

test('formatBackgroundTaskSummary: bounds long task names without truncating id, status, or exit code', () => {
  const longName = 'x'.repeat(400)
  const summary = formatBackgroundTaskSummary({
    taskId: 'b2aee364b',
    taskName: longName,
    status: 'failed',
    exitCode: 23,
    error: 'boom'
  })
  const firstLine = summary.split('\n')[0] ?? ''
  const suffix = ' (b2aee364b): failed, exit code 23'
  assert.ok(firstLine.startsWith('Background task '))
  assert.ok(firstLine.endsWith(suffix))
  assert.equal(firstLine.includes(longName), false)
  const displayedName = firstLine.slice('Background task '.length, -suffix.length)
  assert.equal(displayedName.length, 160)
  assert.ok(displayedName.startsWith('…'))

  const emojiSummary = formatBackgroundTaskSummary({
    taskId: 'b2aee364b',
    taskName: 'x'.repeat(159) + '😀',
    status: 'completed',
    exitCode: 0
  })
  const emojiLine = emojiSummary.split('\n')[0] ?? ''
  const emojiName = emojiLine.slice('Background task '.length, -' (b2aee364b): completed, exit code 0'.length)
  assert.ok(emojiName.length <= 160)
  assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(emojiName), false)
  assert.ok(emojiLine.endsWith(' (b2aee364b): completed, exit code 0'))
})

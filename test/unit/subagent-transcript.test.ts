import test from 'node:test'
import assert from 'node:assert/strict'
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  absolutePathString,
  asRecord,
  canonicalPath,
  ChildSessionTailer,
  ChildTranscript,
  DELEGATION_LABEL,
  delegationSessionMessage,
  fallbackTranscript,
  isPathInside,
  isRedactedMarkerText,
  nonEmptyString,
  resolveParentSessionTrust,
  resolveTrustedChildSessionFile,
  safeDisplayText,
  safeSingleLineLabel,
  stripRedactedText
} from '../../src/acp/subagent-transcript.js'

const jsonl = (...entries: unknown[]) => entries.map(entry => JSON.stringify(entry) + '\n').join('')
const FORK_TASK_PREAMBLE =
  'You are a delegated subagent running from a fork of the parent session. ' +
  'Treat the inherited conversation as reference-only context, not a live thread to continue. ' +
  'Do not continue or answer prior messages as if they are waiting for a reply. ' +
  'Your sole job is to execute the task below and return a focused result for that task using your tools.' +
  '\n\nTask:\n'

function tempRoot(t: { after: (fn: () => void) => void }, prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function makeParent(root: string, id = 'parent-1') {
  const sessions = join(root, 'sessions')
  mkdirSync(sessions, { recursive: true })
  const parentSessionFile = join(sessions, `2026_${id}.jsonl`)
  writeFileSync(
    parentSessionFile,
    jsonl({ type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: root })
  )
  const sessionRoot = join(sessions, `2026_${id}`)
  mkdirSync(sessionRoot, { recursive: true })
  return { parentSessionFile, sessionRoot }
}

function writeChild(path: string, parentFile: string, workCwd: string, extra: unknown[] = []): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(
    path,
    jsonl(
      {
        type: 'session',
        version: 3,
        id: 'child-1',
        timestamp: '2026-01-01T00:00:10.000Z',
        cwd: workCwd,
        parentSession: parentFile
      },
      ...extra
    )
  )
}

test('subagent-transcript: record, string and absolute path helpers', () => {
  assert.equal(asRecord(null), null)
  assert.equal(asRecord(undefined), null)
  assert.equal(asRecord('x'), null)
  assert.equal(asRecord([1]), null)
  assert.deepEqual(asRecord({ a: 1 }), { a: 1 })

  assert.equal(nonEmptyString('  text  '), 'text')
  assert.equal(nonEmptyString('   '), undefined)
  assert.equal(nonEmptyString(3), undefined)
  assert.equal(nonEmptyString(null), undefined)

  assert.equal(absolutePathString(' /tmp/a '), '/tmp/a')
  assert.equal(absolutePathString('relative/a'), undefined)
  assert.equal(absolutePathString(''), undefined)
})

test('subagent-transcript: redaction markers and safe display helpers', () => {
  assert.equal(stripRedactedText('a [redacted] b [prompt redacted] c'), 'a  b  c')
  assert.equal(isRedactedMarkerText('[redacted]'), true)
  assert.equal(isRedactedMarkerText(' [PROMPT REDACTED] '), true)
  assert.equal(isRedactedMarkerText('visible'), false)

  assert.equal(safeDisplayText('[redacted]'), undefined)
  assert.equal(safeDisplayText('[prompt redacted]'), undefined)
  assert.equal(safeDisplayText('secret [redacted] '), 'secret  ')
  assert.equal(safeDisplayText('keep [redacted] me'), 'keep  me')
  assert.equal(safeDisplayText('[redacted][redacted]'), undefined)
  assert.equal(safeDisplayText(12), undefined)
  assert.equal(safeDisplayText('   '), undefined)

  assert.equal(safeSingleLineLabel('a\nb\tc\u0001d'), 'a b c d')
  assert.equal(safeSingleLineLabel('   '), undefined)
  assert.equal(safeSingleLineLabel('\u0001\u0002'), undefined)
  assert.equal(safeSingleLineLabel('abcdefghij', 5), 'abcd…')
  assert.equal(safeSingleLineLabel('abcde', 5), 'abcde')
  assert.equal(safeSingleLineLabel('  ab  cd  ', 5), 'ab cd')
  assert.equal(safeSingleLineLabel('ab  ', 1), '…')
})

test('subagent-transcript: ChildTranscript translates user prompts as session messages with stable IDs', () => {
  const transcript = new ChildTranscript({ senderSessionId: 'parent-1', recipientSessionId: 'sub-1' })
  assert.deepEqual(transcript.translate({ role: 'user', content: 'Audit [redacted] login' }, '/work', 'u1'), [
    {
      sessionUpdate: 'session_message',
      messageId: 'u1',
      senderSessionId: 'parent-1',
      recipientSessionId: 'sub-1',
      content: [{ type: 'text', text: 'Audit  login' }]
    }
  ])
  // 相同 ID 复用一次，不同 ID 的同文消息保留。
  assert.deepEqual(transcript.translate({ role: 'user', content: 'Audit [redacted] login' }, '/work', 'u1'), [])
  assert.equal(transcript.translate({ role: 'user', content: 'Audit login' }, '/work', 'u2').length, 1)

  const auto = new ChildTranscript()
  const first = auto.translate(
    {
      role: 'user',
      content: [
        { type: 'text', text: 'first' },
        { type: 'image', data: 'x' }
      ]
    },
    '/work'
  )
  assert.equal((first[0] as any).messageId, 'msg-1')
  assert.equal((first[0] as any).content[0].text, 'first')
  assert.deepEqual(auto.translate({ role: 'user', content: '[redacted]' }, '/work'), [])
  assert.equal(auto.translate({ role: 'user', content: [] }, '/work').length, 0)
  assert.equal(auto.translate({ role: 'user', content: [{ type: 'text', text: 42 }] }, '/work').length, 0)
})

test('subagent-transcript: ChildTranscript ignores invalid, redacted and unsupported messages', () => {
  const transcript = new ChildTranscript()
  assert.deepEqual(transcript.translate(null, '/work'), [])
  assert.deepEqual(transcript.translate('text', '/work'), [])
  assert.deepEqual(transcript.translate({ role: 'user', content: 'secret', redacted: true }, '/work'), [])
  assert.deepEqual(transcript.translate({ role: 'system', content: 'hidden' }, '/work'), [])
  assert.deepEqual(transcript.translate({ role: 'assistant', content: 42 }, '/work'), [])
  assert.deepEqual(transcript.translate({ role: 'assistant', content: [null, { type: 'image' }] }, '/work'), [])
  assert.deepEqual(
    transcript.translate({ role: 'assistant', content: [{ type: 'text', text: ' [redacted] ' }] }, '/work'),
    []
  )
  assert.deepEqual(transcript.translate({ role: 'assistant', content: [{ type: 'text', text: 7 }] }, '/work'), [])
  assert.deepEqual(transcript.translate({ role: 'assistant', content: 'plain text' }, '/work'), [
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'plain text' } }
  ])
})

test('subagent-transcript: ChildTranscript keeps visible assistant text and filters hidden blocks', () => {
  const transcript = new ChildTranscript()
  const updates = transcript.translate(
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'SECRET_THINK' },
        { type: 'redacted_thinking', thinking: 'SECRET_REDACTED' },
        { type: 'text', text: 'SECRET_REDACTED_BLOCK', redacted: true },
        { type: 'text', text: 'Checking [redacted] files' },
        { type: 'text', text: '[prompt redacted]' },
        { type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: 'src/a.ts', offset: 4 } }
      ]
    },
    '/work'
  )

  assert.deepEqual(updates[0], {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Checking  files' }
  })
  const toolCall = updates[1] as any
  assert.equal(toolCall.sessionUpdate, 'tool_call')
  assert.equal(toolCall.toolCallId, 'tc-1')
  assert.equal(toolCall.title, 'read')
  assert.equal(toolCall.kind, 'read')
  assert.deepEqual(toolCall.locations, [{ path: '/work/src/a.ts', line: 4 }])
  assert.deepEqual(toolCall.rawInput, { path: 'src/a.ts', offset: 4 })
  assert.equal(JSON.stringify(updates).includes('SECRET'), false)
})

test('subagent-transcript: ChildTranscript deduplicates tool calls and ignores blocks without an id', () => {
  const transcript = new ChildTranscript()
  const message = {
    role: 'assistant',
    content: [
      { type: 'toolCall', id: 'tc-1', name: 'write', arguments: { file_path: '/tmp/out.txt' } },
      { type: 'toolCall', id: 'tc-1', name: 'write', arguments: { file_path: '/tmp/out.txt' } },
      { type: 'toolCall', name: 'read', arguments: { path: 'x' } }
    ]
  }
  const updates = transcript.translate(message, '/work') as any[]
  assert.equal(updates.length, 1)
  assert.equal(updates[0].kind, 'edit')
  assert.deepEqual(updates[0].locations, [{ path: '/tmp/out.txt' }])
  assert.equal(
    transcript.translate({ role: 'assistant', content: [{ type: 'toolCall', id: 'tc-1', name: 'read' }] }, '/work')
      .length,
    0
  )
  const unnamed = transcript.translate(
    { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-unnamed' }] },
    '/work'
  )[0] as any
  assert.equal(unnamed.title, 'tool')
})

test('subagent-transcript: ChildTranscript maps bash tool calls and results to terminal metadata', () => {
  const transcript = new ChildTranscript()
  const call = transcript.translate(
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'bash-1', name: 'bash', arguments: { command: 'echo [redacted] hi' } }]
    },
    '/work'
  )[0] as any
  const noCommand = transcript.translate(
    { role: 'assistant', content: [{ type: 'toolCall', id: 'bash-2', name: 'bash', arguments: {} }] },
    '/work'
  )[0] as any
  assert.equal(noCommand.title, 'bash')
  assert.equal(call.kind, 'execute')
  assert.equal(call.title, 'echo [redacted] hi')
  assert.deepEqual(call.content, [{ type: 'terminal', terminalId: 'bash-1' }])
  assert.deepEqual(call._meta, { terminal_info: { terminal_id: 'bash-1', cwd: '/work' } })
  assert.equal(call.rawInput.command, 'echo  hi')

  const result = transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'bash-1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'out\n' }],
      details: { exitCode: 2 },
      isError: true
    },
    '/work'
  ) as any[]
  assert.equal(result.length, 1)
  assert.equal(result[0].status, 'failed')
  assert.deepEqual(result[0]._meta.terminal_output, { terminal_id: 'bash-1', data: 'out\n' })
  assert.deepEqual(result[0]._meta.terminal_exit, { terminal_id: 'bash-1', exit_code: 2, signal: null })

  const emptyResult = transcript.translate(
    { role: 'toolResult', toolCallId: 'bash-2', toolName: 'bash', content: [] },
    '/work'
  )[0] as any
  assert.deepEqual(emptyResult._meta, {
    terminal_exit: { terminal_id: 'bash-2', exit_code: 0, signal: null }
  })

  // 重复结果与缺少 toolCallId 的结果都不会重复输出。
  assert.deepEqual(
    transcript.translate({ role: 'toolResult', toolCallId: 'bash-1', toolName: 'bash', content: 'x' }, '/work'),
    []
  )
  assert.deepEqual(transcript.translate({ role: 'toolResult', toolName: 'bash', content: 'x' }, '/work'), [])
})

test('subagent-transcript: ChildTranscript translates tool results, synthetic calls and sanitized inputs', () => {
  const transcript = new ChildTranscript()
  const synthetic = transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'tc-unknown',
      toolName: 'read',
      content: [{ type: 'text', text: 'file text' }],
      isError: true
    },
    '/work'
  ) as any[]
  assert.equal(synthetic.length, 2)
  assert.equal(synthetic[0].sessionUpdate, 'tool_call')
  assert.equal(synthetic[0].title, 'read')
  assert.equal(synthetic[0].status, 'in_progress')
  assert.equal(synthetic[1].status, 'failed')
  assert.equal(synthetic[1].content[0].content.text, 'file text')

  const noName = transcript.translate(
    { role: 'toolResult', toolCallId: 'tc-noname', content: [{ type: 'text', text: '[redacted]' }] },
    '/work'
  ) as any[]
  assert.equal(noName[0].title, 'tool')
  assert.equal(noName[0].kind, 'other')
  assert.equal(noName[1].content, undefined)

  const diff = transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'tc-diff',
      content: [{ type: 'text', text: 'fallback' }],
      details: { diff: '[redacted] --- a\n+++ b\n' }
    },
    '/work'
  ) as any[]
  assert.equal(diff[1].content[0].content.text, ' --- a\n+++ b\n')

  const stdout = transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'tc-stdout',
      details: { stdout: '[redacted]out', stderr: 'err', exitCode: 3 }
    },
    '/work'
  ) as any[]
  assert.equal(stdout[1].content[0].content.text, 'out\n\nstderr:\nerr\n\nexit code: 3')

  const topLevel = transcript.translate(
    { role: 'toolResult', toolCallId: 'tc-top', stdout: 'out', stderr: 'err', exitCode: 4 },
    '/work'
  ) as any[]
  assert.equal(topLevel[1].content[0].content.text, 'out\n\nstderr:\nerr\n\nexit code: 4')

  const output = transcript.translate(
    { role: 'toolResult', toolCallId: 'tc-output', output: 'only output', exitCode: 0 },
    '/work'
  ) as any[]
  assert.equal(output[1].content[0].content.text, 'only output')

  const detailsOutput = transcript.translate(
    { role: 'toolResult', toolCallId: 'tc-details-output', details: { output: 'details output' } },
    '/work'
  ) as any[]
  assert.equal(detailsOutput[1].content[0].content.text, 'details output')

  const empty = transcript.translate({ role: 'toolResult', toolCallId: 'tc-empty' }, '/work') as any[]
  assert.equal(empty[1].content, undefined)

  // 对象级隐藏整块丢弃，数组中的隐藏对象整项移除；深层对象限制递归深度。
  let nested: Record<string, unknown> = { leaf: 'DEEP_SECRET', redacted: true, ok: true }
  for (let i = 0; i < 10; i++) nested = { child: nested }
  const sanitized = transcript.translate(
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tc-deep',
          name: 'read',
          arguments: {
            nested,
            hidden: { redacted: true, ok: true },
            items: [
              'keep [redacted]',
              { redacted: true, ok: true },
              { hidden: true, ok: true },
              { display: false, ok: true }
            ]
          }
        }
      ]
    },
    '/work'
  )[0] as any
  assert.equal(sanitized.rawInput.nested.child !== undefined, true)
  assert.equal(sanitized.rawInput.hidden, undefined)
  assert.deepEqual(sanitized.rawInput.items, ['keep '])
  const serialized = JSON.stringify(sanitized)
  for (const secret of ['"redacted"', '"hidden"', '"display"', '"ok"', 'DEEP_SECRET']) {
    assert.equal(serialized.includes(secret), false, secret)
  }
})

test('subagent-transcript: ChildTranscript strips the default fork task preamble', () => {
  const transcript = new ChildTranscript({ senderSessionId: 'parent-1', recipientSessionId: 'sub-1' })
  const direct = transcript.translate(
    { role: 'user', content: `${FORK_TASK_PREAMBLE}Real fork task` },
    '/work',
    'u-fork'
  ) as any[]
  assert.equal(direct.length, 1)
  assert.equal(direct[0].content[0].text, 'Real fork task')

  const block = new ChildTranscript().translate(
    { role: 'user', content: [{ type: 'text', text: `${FORK_TASK_PREAMBLE}Block fork task` }] },
    '/work',
    'u-block'
  ) as any[]
  assert.equal(block[0].content[0].text, 'Block fork task')

  const fallback = fallbackTranscript(
    {
      messages: [
        { role: 'user', content: `${FORK_TASK_PREAMBLE}Fallback fork task` },
        { role: 'assistant', content: 'Fork reply' }
      ]
    },
    '/work',
    { senderSessionId: 'parent-1', recipientSessionId: 'sub-1' }
  ) as any[]
  assert.equal(fallback[0].content[0].text, 'Fallback fork task')
  assert.equal(JSON.stringify(fallback).includes('delegated subagent'), false)

  const onlyPreamble = new ChildTranscript().translate({ role: 'user', content: FORK_TASK_PREAMBLE }, '/work')
  assert.deepEqual(onlyPreamble, [])
})

test('subagent-transcript: ChildTranscript hides top-level hidden bash arguments and redacted result fields', () => {
  for (const args of [
    { redacted: true, command: 'SECRET_CMD', path: '/secret/path' },
    { hidden: true, command: 'SECRET_CMD', path: '/secret/path' },
    { display: false, command: 'SECRET_CMD', path: '/secret/path' }
  ]) {
    const [call] = new ChildTranscript().translate(
      { role: 'assistant', content: [{ type: 'toolCall', id: 'bash-hidden', name: 'bash', arguments: args }] },
      '/work'
    ) as any[]
    assert.equal(call.title, 'bash')
    assert.equal(call.rawInput, undefined)
    assert.equal(call.locations, undefined)
    const serialized = JSON.stringify(call)
    assert.equal(serialized.includes('SECRET_CMD'), false)
    assert.equal(serialized.includes('/secret/path'), false)
  }

  const transcript = new ChildTranscript()
  assert.deepEqual(
    transcript.translate(
      {
        role: 'toolResult',
        toolCallId: 'bash-top-hidden',
        toolName: 'bash',
        redacted: true,
        content: [{ type: 'text', text: 'TOP_SECRET' }],
        details: { stdout: 'TOP_SECRET_DETAIL' }
      },
      '/work'
    ),
    []
  )

  const result = transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'bash-redacted',
      toolName: 'bash',
      isError: true,
      content: [
        { type: 'text', text: 'BLOCK_SECRET', redacted: true },
        { type: 'text', text: 'visible output' }
      ],
      details: { stdout: 'DETAIL_SECRET', stderr: 'ERR_SECRET', exitCode: 9, redacted: true }
    },
    '/work'
  ) as any[]
  assert.equal(result.length, 2)
  assert.equal(result[1].status, 'failed')
  assert.deepEqual(result[1]._meta.terminal_output, { terminal_id: 'bash-redacted', data: 'visible output' })
  assert.deepEqual(result[1]._meta.terminal_exit, { terminal_id: 'bash-redacted', exit_code: 1, signal: null })
  const serialized = JSON.stringify(result)
  for (const secret of ['BLOCK_SECRET', 'DETAIL_SECRET', 'ERR_SECRET']) {
    assert.equal(serialized.includes(secret), false, secret)
  }
})

test('subagent-transcript: ChildTranscript does not read hidden nested bash command into the title', () => {
  const hiddenShapes: Array<Record<string, unknown>> = [
    { args: { command: 'NESTED_SECRET', redacted: true } },
    { args: { cmd: 'NESTED_SECRET', hidden: true } },
    { input: { command: 'NESTED_SECRET', display: false } },
    { details: { command: 'NESTED_SECRET', redacted: true } }
  ]
  hiddenShapes.forEach((args, index) => {
    const [call] = new ChildTranscript().translate(
      { role: 'assistant', content: [{ type: 'toolCall', id: `bash-nested-${index}`, name: 'bash', arguments: args }] },
      '/work'
    ) as any[]
    assert.equal(call.title, 'bash', `shape ${index}`)
    assert.deepEqual(call.rawInput, {}, `shape ${index}`)
    assert.equal(JSON.stringify(call).includes('NESTED_SECRET'), false, `shape ${index}`)
  })
})

test('subagent-transcript: delegationSessionMessage links parent and child sides with cross references', () => {
  const participants = { senderSessionId: 'parent-1', recipientSessionId: 'child-1' }
  const ids = {
    parentMessageId: 'subagent-delegation:child-1:parent:0',
    childMessageId: 'subagent-delegation:child-1:child:0'
  }
  const childMessage = delegationSessionMessage('child', participants, ids, 'Visible task')
  assert.deepEqual(childMessage, {
    sessionUpdate: 'session_message',
    messageId: ids.childMessageId,
    senderSessionId: 'parent-1',
    recipientSessionId: 'child-1',
    senderMessageId: ids.parentMessageId,
    content: [{ type: 'text', text: 'Visible task' }]
  })
  const parentMessage = delegationSessionMessage('parent', participants, ids, DELEGATION_LABEL)
  assert.deepEqual(parentMessage, {
    sessionUpdate: 'session_message',
    messageId: ids.parentMessageId,
    senderSessionId: 'parent-1',
    recipientSessionId: 'child-1',
    recipientMessageId: ids.childMessageId,
    content: [{ type: 'text', text: 'Delegated task' }]
  })
  assert.equal(DELEGATION_LABEL, 'Delegated task')
})

test('subagent-transcript: fallbackTranscript uses reported messages or task and final output', () => {
  const participants = { senderSessionId: 'p', recipientSessionId: 'c' }
  const fromMessages = fallbackTranscript(
    {
      task: 'ignored',
      messages: [
        { role: 'user', content: 'Task' },
        { role: 'assistant', content: [{ type: 'text', text: 'Reply' }] }
      ]
    },
    '/work',
    participants
  )
  assert.equal(fromMessages.length, 2)
  assert.equal((fromMessages[0] as any).sessionUpdate, 'session_message')
  assert.equal((fromMessages[1] as any).content.text, 'Reply')

  const fromTask = fallbackTranscript({ task: 'Task', finalOutput: 'Done' }, '/work', participants)
  assert.equal((fromTask[0] as any).messageId, 'msg-1')
  assert.equal((fromTask[0] as any).content[0].text, 'Task')
  assert.equal((fromTask[1] as any).content.text, 'Done')

  const fromError = fallbackTranscript({ task: 'Task', error: 'boom' }, '/work')
  assert.equal((fromError[1] as any).content.text, 'boom')
  assert.deepEqual(fallbackTranscript({}, '/work'), [])
})

test('subagent-transcript: path containment and canonical path helpers', () => {
  assert.equal(isPathInside('/a/b', '/a/b'), false)
  assert.equal(isPathInside('/a/b', '/a/b/c'), true)
  assert.equal(isPathInside('/a/b', '/a/bc'), false)
  assert.equal(isPathInside('/a/b', '/a/c'), false)
  assert.equal(isPathInside('/a/b', '/a/b/../c'), false)
  assert.equal(canonicalPath('/path/that/does/not/exist'), '/path/that/does/not/exist')
})

test('subagent-transcript: resolveParentSessionTrust validates the parent file header and session root', t => {
  const root = tempRoot(t, 'pi-acp-trust-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const trust = resolveParentSessionTrust(parentSessionFile, 'parent-1')
  assert.deepEqual(trust, {
    parentSessionId: 'parent-1',
    parentSessionFile: canonicalPath(parentSessionFile),
    sessionRoot: canonicalPath(sessionRoot)
  })

  assert.equal(resolveParentSessionTrust(null, 'parent-1'), null)
  assert.equal(resolveParentSessionTrust('relative.jsonl', 'parent-1'), null)
  assert.equal(resolveParentSessionTrust(parentSessionFile, ''), null)
  assert.equal(resolveParentSessionTrust(join(root, 'missing.jsonl'), 'parent-1'), null)
  // Fork 或恢复后 ACP sessionId 可不同于文件 header id，信任仍取自文件 header。
  assert.deepEqual(resolveParentSessionTrust(parentSessionFile, 'other-id'), trust)

  const notSession = join(root, 'not-session.jsonl')
  writeFileSync(notSession, jsonl({ type: 'message', id: 'x' }))
  assert.equal(resolveParentSessionTrust(notSession, 'parent-1'), null)

  const badJson = join(root, 'bad.jsonl')
  writeFileSync(badJson, '{bad\n')
  assert.equal(resolveParentSessionTrust(badJson, 'parent-1'), null)

  const empty = join(root, 'empty.jsonl')
  writeFileSync(empty, '')
  assert.equal(resolveParentSessionTrust(empty, 'parent-1'), null)

  const blank = join(root, 'blank.jsonl')
  writeFileSync(blank, '  \n')
  assert.equal(resolveParentSessionTrust(blank, 'parent-1'), null)

  // session 根目录缺失或是普通文件时不可信。
  const noRootParent = join(root, 'no-root.jsonl')
  writeFileSync(
    noRootParent,
    jsonl({ type: 'session', version: 3, id: 'no-root', timestamp: '2026-01-01T00:00:00.000Z', cwd: root })
  )
  assert.equal(resolveParentSessionTrust(noRootParent, 'no-root'), null)

  const fileRootParent = join(root, 'file-root.jsonl')
  writeFileSync(
    fileRootParent,
    jsonl({ type: 'session', version: 3, id: 'file-root', timestamp: '2026-01-01T00:00:00.000Z', cwd: root })
  )
  writeFileSync(join(root, 'file-root'), 'not a dir')
  assert.equal(resolveParentSessionTrust(fileRootParent, 'file-root'), null)
})

test('subagent-transcript: resolveTrustedChildSessionFile checks ownership and containment', t => {
  const root = tempRoot(t, 'pi-acp-childtrust-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const trust = resolveParentSessionTrust(parentSessionFile, 'parent-1')!
  const workCwd = join(root, 'work')
  mkdirSync(workCwd)

  const valid = join(sessionRoot, 'run-0', 'child.jsonl')
  writeChild(valid, parentSessionFile, workCwd)
  assert.equal(resolveTrustedChildSessionFile(valid, trust), canonicalPath(valid))

  assert.equal(resolveTrustedChildSessionFile(undefined, trust), undefined)
  assert.equal(resolveTrustedChildSessionFile('relative.jsonl', trust), undefined)
  assert.equal(resolveTrustedChildSessionFile(`${valid}\u0000`, trust), undefined)
  assert.equal(resolveTrustedChildSessionFile(join(sessionRoot, 'missing.jsonl'), trust), undefined)
  assert.equal(resolveTrustedChildSessionFile(sessionRoot, trust), undefined)

  // 符号链接逃出可信目录。
  const outside = tempRoot(t, 'pi-acp-childtrust-out-')
  const outsideFile = join(outside, 'outside.jsonl')
  writeChild(outsideFile, parentSessionFile, workCwd)
  const link = join(sessionRoot, 'run-0', 'link.jsonl')
  symlinkSync(outsideFile, link)
  assert.equal(resolveTrustedChildSessionFile(link, trust), undefined)

  // 位于可信目录但没有 parentSession、parentSession 错属或无 header 的文件都不可信。
  const noParent = join(sessionRoot, 'run-0', 'no-parent.jsonl')
  writeFileSync(
    noParent,
    jsonl({ type: 'session', version: 3, id: 'child-2', timestamp: '2026-01-01T00:00:00.000Z', cwd: workCwd })
  )
  assert.equal(resolveTrustedChildSessionFile(noParent, trust), undefined)

  const other = makeParent(tempRoot(t, 'pi-acp-childtrust-other-'), 'other')
  const wrongParent = join(sessionRoot, 'run-0', 'wrong-parent.jsonl')
  writeChild(wrongParent, other.parentSessionFile, workCwd)
  assert.equal(resolveTrustedChildSessionFile(wrongParent, trust), undefined)

  const noHeader = join(sessionRoot, 'run-0', 'no-header.jsonl')
  writeFileSync(noHeader, jsonl({ type: 'message', id: 'm1', message: { role: 'user', content: 'x' } }))
  assert.equal(resolveTrustedChildSessionFile(noHeader, trust), undefined)
})

test('subagent-transcript: ChildSessionTailer reads headers, titles and visible messages incrementally', t => {
  const root = tempRoot(t, 'pi-acp-tailer-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const trust = resolveParentSessionTrust(parentSessionFile, 'parent-1')!
  const workCwd = join(root, 'work')
  mkdirSync(workCwd)
  const childFile = join(sessionRoot, 'run-0', 'child.jsonl')
  mkdirSync(join(sessionRoot, 'run-0'), { recursive: true })
  writeFileSync(
    childFile,
    jsonl(
      {
        type: 'session',
        version: 3,
        id: 'child-1',
        timestamp: '2026-01-01T00:00:10.000Z',
        cwd: workCwd,
        parentSession: parentSessionFile
      },
      // fork 继承的旧历史不展示。
      {
        type: 'message',
        id: 'old',
        timestamp: '2026-01-01T00:00:05.000Z',
        message: { role: 'user', content: 'INHERITED' }
      },
      { type: 'session_info', id: 'si-none', timestamp: '2026-01-01T00:00:11.000Z', name: '[redacted]' },
      { type: 'session_info', id: 'si-1', timestamp: '2026-01-01T00:00:11.000Z', name: 'Deep\nAudit' },
      { type: 'message', id: 'u1', timestamp: '2026-01-01T00:00:12.000Z', message: { role: 'user', content: 'Task' } },
      { type: 'message', id: 'u1', timestamp: '2026-01-01T00:00:12.000Z', message: { role: 'user', content: 'Task' } },
      {
        type: 'message',
        id: 'hidden',
        timestamp: '2026-01-01T00:00:12.500Z',
        redacted: true,
        message: { role: 'user', content: 'SECRET' }
      },
      { type: 'other', id: 'x1', timestamp: '2026-01-01T00:00:12.600Z' },
      { type: 'message', timestamp: '2026-01-01T00:00:13.000Z', message: { role: 'assistant', content: 'No entry id' } }
    )
  )
  appendFileSync(childFile, '\n{bad json\n[]\n')

  const tailer = new ChildSessionTailer(canonicalPath(childFile), {
    cwd: workCwd,
    participants: { senderSessionId: 'parent-1', recipientSessionId: 'sub-1' },
    trust
  })
  const updates = tailer.read() as any[]
  assert.equal(tailer.cwd, workCwd)
  assert.equal(tailer.title, 'Deep Audit')
  assert.equal(tailer.hasMessages, true)
  assert.deepEqual(
    updates.map(u => u.sessionUpdate),
    ['session_message', 'agent_message_chunk']
  )
  assert.equal(updates[0].messageId, 'u1')
  assert.equal(updates[0].content[0].text, 'Task')
  assert.equal(updates[1].content.text, 'No entry id')
  assert.equal(JSON.stringify(updates).includes('INHERITED'), false)
  assert.equal(JSON.stringify(updates).includes('SECRET'), false)

  // 第二次读取只返回追加内容。
  appendFileSync(
    childFile,
    jsonl({
      type: 'message',
      id: 'a2',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: { role: 'assistant', content: 'Next' }
    })
  )
  const next = tailer.read() as any[]
  assert.equal(next.length, 1)
  assert.equal(next[0].content.text, 'Next')
})

test('subagent-transcript: ChildSessionTailer waits for partial lines and flushes them on final read', t => {
  const root = tempRoot(t, 'pi-acp-tailer-partial-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const trust = resolveParentSessionTrust(parentSessionFile, 'parent-1')!
  const workCwd = join(root, 'work')
  mkdirSync(workCwd)
  const childFile = join(sessionRoot, 'run-0', 'partial.jsonl')
  writeChild(childFile, parentSessionFile, workCwd)
  const tailer = new ChildSessionTailer(canonicalPath(childFile), { cwd: workCwd, trust })

  const line = JSON.stringify({
    type: 'message',
    id: 'a1',
    timestamp: '2026-01-01T00:00:13.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] }
  })
  appendFileSync(childFile, line.slice(0, 20))
  assert.deepEqual(tailer.read(), [])
  appendFileSync(childFile, line.slice(20))
  assert.deepEqual(tailer.read(), [])
  const final = tailer.read(true) as any[]
  assert.equal(final.length, 1)
  assert.equal(final[0].content.text, 'hello')
})

test('subagent-transcript: ChildSessionTailer drops overlong lines and recovers on valid lines', t => {
  const root = tempRoot(t, 'pi-acp-tailer-long-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const trust = resolveParentSessionTrust(parentSessionFile, 'parent-1')!
  const workCwd = join(root, 'work')
  mkdirSync(workCwd)
  const childFile = join(sessionRoot, 'run-0', 'long.jsonl')
  writeChild(childFile, parentSessionFile, workCwd)
  // 覆盖超过读取块大小的超长行与后续正常行。
  appendFileSync(childFile, `${'x'.repeat(70_000)}\n`)
  appendFileSync(
    childFile,
    jsonl({
      type: 'message',
      id: 'ok',
      timestamp: '2026-01-01T00:00:14.000Z',
      message: { role: 'assistant', content: 'after' }
    })
  )
  const tailer = new ChildSessionTailer(canonicalPath(childFile), { cwd: workCwd, trust, maxLineBytes: 1024 })
  const updates = tailer.read(true) as any[]
  assert.equal(updates.length, 1)
  assert.equal(updates[0].content.text, 'after')
})

test('subagent-transcript: ChildSessionTailer handles truncation, replacement and invalid paths', t => {
  const root = tempRoot(t, 'pi-acp-tailer-replace-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const trust = resolveParentSessionTrust(parentSessionFile, 'parent-1')!
  const workCwd = join(root, 'work')
  mkdirSync(workCwd)
  const childFile = join(sessionRoot, 'run-0', 'replace.jsonl')
  mkdirSync(join(sessionRoot, 'run-0'), { recursive: true })
  writeFileSync(
    childFile,
    jsonl(
      {
        type: 'session',
        version: 3,
        id: 'child-1',
        timestamp: '2026-01-01T00:00:10.000Z',
        cwd: workCwd,
        parentSession: parentSessionFile
      },
      {
        type: 'message',
        id: 'a1',
        timestamp: '2026-01-01T00:00:11.000Z',
        message: { role: 'assistant', content: 'first' }
      }
    )
  )
  const tailer = new ChildSessionTailer(canonicalPath(childFile), { cwd: workCwd, trust })
  assert.equal((tailer.read() as any[]).length, 1)
  // 文件被截断到更短长度时从头读取。
  writeFileSync(
    childFile,
    jsonl({
      type: 'message',
      id: 'a2',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'assistant', content: 'new' }
    })
  )
  const truncated = tailer.read() as any[]
  assert.equal(truncated.length, 1)
  assert.equal(truncated[0].content.text, 'new')

  // 文件被替换（inode 变化）后不再读取新内容。
  const replaced = join(sessionRoot, 'run-0', 'replaced.jsonl')
  writeChild(replaced, parentSessionFile, workCwd)
  const replacedTailer = new ChildSessionTailer(canonicalPath(replaced), { cwd: workCwd, trust })
  assert.deepEqual(replacedTailer.read(), [])
  unlinkSync(replaced)
  writeChild(replaced, parentSessionFile, workCwd)
  assert.deepEqual(replacedTailer.read(), [])

  // 不存在的文件、目录、符号链接路径与不可信目录都不输出更新。
  assert.deepEqual(new ChildSessionTailer(join(root, 'missing.jsonl'), { cwd: workCwd, trust }).read(), [])
  const nestedDir = join(sessionRoot, 'run-0', 'nested-dir')
  mkdirSync(nestedDir, { recursive: true })
  assert.deepEqual(new ChildSessionTailer(canonicalPath(nestedDir), { cwd: workCwd, trust }).read(), [])
  const link = join(sessionRoot, 'run-0', 'link.jsonl')
  symlinkSync(childFile, link)
  assert.deepEqual(new ChildSessionTailer(link, { cwd: workCwd, trust }).read(), [])
  const outside = tempRoot(t, 'pi-acp-tailer-out-')
  const outsideFile = join(outside, 'outside.jsonl')
  writeChild(outsideFile, parentSessionFile, workCwd)
  assert.deepEqual(new ChildSessionTailer(canonicalPath(outsideFile), { cwd: workCwd, trust }).read(), [])
})

test('subagent-transcript: ChildSessionTailer keeps fallback cwd when the header has no cwd', t => {
  const root = tempRoot(t, 'pi-acp-tailer-nocwd-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const trust = resolveParentSessionTrust(parentSessionFile, 'parent-1')!
  const fallbackCwd = join(root, 'fallback')
  mkdirSync(fallbackCwd)
  const childFile = join(sessionRoot, 'run-0', 'nocwd.jsonl')
  mkdirSync(join(sessionRoot, 'run-0'), { recursive: true })
  writeFileSync(
    childFile,
    jsonl(
      {
        type: 'session',
        version: 3,
        id: 'child-nocwd',
        timestamp: '2026-01-01T00:00:10.000Z',
        parentSession: parentSessionFile
      },
      {
        type: 'message',
        id: 'a1',
        timestamp: '2026-01-01T00:00:11.000Z',
        message: { role: 'assistant', content: 'visible' }
      }
    )
  )
  const tailer = new ChildSessionTailer(canonicalPath(childFile), { cwd: fallbackCwd, trust })
  assert.equal((tailer.read() as any[]).length, 1)
  assert.equal(tailer.cwd, undefined)
})

test('subagent-transcript: ChildSessionTailer treats unreadable files as no updates', t => {
  const root = tempRoot(t, 'pi-acp-tailer-perm-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const trust = resolveParentSessionTrust(parentSessionFile, 'parent-1')!
  const workCwd = join(root, 'work')
  mkdirSync(workCwd)
  const childFile = join(sessionRoot, 'run-0', 'locked.jsonl')
  writeChild(childFile, parentSessionFile, workCwd)
  const realChild = canonicalPath(childFile)
  chmodSync(realChild, 0o000)
  try {
    const tailer = new ChildSessionTailer(realChild, { cwd: workCwd, trust })
    assert.deepEqual(tailer.read(), [])
  } finally {
    chmodSync(realChild, 0o600)
  }
})

test('pi-tools: path, location and kind helpers cover read and write tool inputs', async () => {
  const { getToolPath, toToolCallLocations, toToolKind } = await import('../../src/acp/translate/pi-tools.js')
  assert.equal(getToolPath({ path: 'a.ts' }), 'a.ts')
  assert.equal(getToolPath({ file_path: 'b.ts' }), 'b.ts')
  assert.equal(getToolPath({}), undefined)
  assert.equal(getToolPath(null), undefined)

  assert.equal(toToolCallLocations('read', {}, '/work'), undefined)
  assert.deepEqual(toToolCallLocations('read', { path: 'a.ts', offset: 3 }, '/work'), [{ path: '/work/a.ts', line: 3 }])
  assert.deepEqual(toToolCallLocations('read', { path: '/abs/a.ts', offset: 0 }, '/work'), [{ path: '/abs/a.ts' }])
  assert.deepEqual(toToolCallLocations('write', { file_path: 'b.ts' }, '/work', 9), [{ path: '/work/b.ts', line: 9 }])
  assert.deepEqual(toToolCallLocations('edit', { path: 'c.ts' }, '/work'), [{ path: '/work/c.ts' }])

  assert.equal(toToolKind('read'), 'read')
  assert.equal(toToolKind('write'), 'edit')
  assert.equal(toToolKind('edit'), 'edit')
  assert.equal(toToolKind('bash'), 'execute')
  assert.equal(toToolKind('subagent'), 'other')
})

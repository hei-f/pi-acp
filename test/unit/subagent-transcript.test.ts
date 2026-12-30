import { linkedFile } from '../helpers/links.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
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
import { looksLikeRevivalPrompt, parseRevivalPrompt, revivalFollowUpMatches } from '../../src/acp/subagent-revival.js'
import { buildRevivalPrompt } from '../helpers/subagent-messages.js'
import {
  MAX_EDIT_DIFF_BYTES,
  MAX_EDIT_PATCH_BYTES,
  MAX_EDIT_PATCH_HUNKS,
  MAX_EDIT_PATCH_LINES,
  MAX_WRITE_PREVIEW_CHARS
} from '../../src/acp/subagent-tool-presentation.js'
import { MAX_WRITE_EVIDENCE_BYTES, WRITE_EVIDENCE_ENTRY_TYPE } from '../../src/acp/subagent-write-evidence.js'

const jsonl = (...entries: unknown[]) => entries.map(entry => JSON.stringify(entry) + '\n').join('')

const editCallMessage = (id: string, path: unknown, args: Record<string, unknown> = {}) => ({
  role: 'assistant',
  content: [
    {
      type: 'toolCall',
      id,
      name: 'edit',
      arguments: {
        path,
        edits: [{ oldText: 'request old', newText: 'request new' }],
        ...args
      }
    }
  ]
})

const editResultMessage = (id: string, details?: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: 'edit',
  isError: false,
  content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in src/a.ts.' }],
  ...(details !== undefined ? { details } : {}),
  ...extra
})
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
  assert.equal(toolCall.title, 'read src/a.ts')
  assert.equal(toolCall.kind, 'read')
  assert.deepEqual(toolCall.locations, [{ path: resolve('/work', 'src/a.ts'), line: 4 }])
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

test('subagent-transcript: read results use safe language fences for code paths and keep plain text otherwise', () => {
  const transcript = new ChildTranscript()
  const call = transcript.translate(
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'read-code', name: 'read', arguments: { path: 'src/a.ts', offset: 5 } },
        { type: 'toolCall', id: 'read-txt', name: 'read', arguments: { path: 'notes.txt' } },
        { type: 'toolCall', id: 'read-fail', name: 'read', arguments: { path: 'src/b.ts' } },
        { type: 'toolCall', id: 'read-fence', name: 'read', arguments: { path: 'docs/readme.md' } }
      ]
    },
    '/work'
  ) as any[]
  assert.deepEqual(call[0].locations, [{ path: resolve('/work', 'src/a.ts'), line: 5 }])
  assert.deepEqual(call[0].rawInput, { path: 'src/a.ts', offset: 5 })

  const codeResult = transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'read-code',
      toolName: 'read',
      content: [
        {
          type: 'text',
          text: '  const a = 1\n\tif (a) {\n    return a\n  }\n\n[Showing lines 5-8 of 20. Use offset=9 to continue.]'
        }
      ]
    },
    '/work'
  )[0] as any
  assert.equal(codeResult.sessionUpdate, 'tool_call_update')
  assert.equal(codeResult.status, 'completed')
  assert.equal(
    codeResult.content[0].content.text,
    '```typescript\n  const a = 1\n\tif (a) {\n    return a\n  }\n\n[Showing lines 5-8 of 20. Use offset=9 to continue.]\n```'
  )

  const textResult = transcript.translate(
    { role: 'toolResult', toolCallId: 'read-txt', toolName: 'read', content: [{ type: 'text', text: 'plain notes' }] },
    '/work'
  )[0] as any
  assert.equal(textResult.content[0].content.text, 'plain notes')

  const failedResult = transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'read-fail',
      toolName: 'read',
      isError: true,
      content: [{ type: 'text', text: 'ENOENT: missing' }]
    },
    '/work'
  )[0] as any
  assert.equal(failedResult.status, 'failed')
  assert.equal(failedResult.content[0].content.text, 'ENOENT: missing')

  const conflictResult = transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'read-fence',
      toolName: 'read',
      content: [{ type: 'text', text: '```js\nconst x = 1\n```' }]
    },
    '/work'
  )[0] as any
  assert.equal(conflictResult.content[0].content.text, '````markdown\n```js\nconst x = 1\n```\n````')
})

test('subagent-transcript: successful write results preview redacted written content, not a diff', () => {
  const transcript = new ChildTranscript()
  const [call] = transcript.translate(
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'write-1',
          name: 'write',
          arguments: { path: 'src/out.ts', content: 'export const x = "keep [redacted] tail"\n' }
        }
      ]
    },
    '/work'
  ) as any[]
  assert.equal(call.kind, 'edit')
  assert.equal(call.rawInput.content, 'export const x = "keep  tail"\n')

  const result = transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'write-1',
      toolName: 'write',
      content: [{ type: 'text', text: 'Successfully wrote to src/out.ts' }]
    },
    '/work'
  )[0] as any
  assert.equal(result.sessionUpdate, 'tool_call_update')
  assert.equal(result.status, 'completed')
  assert.equal(
    result.content[0].content.text,
    'Successfully wrote to src/out.ts\n\nWritten content (not a diff): src/out.ts\n\n```typescript\nexport const x = "keep  tail"\n```'
  )
  assert.equal(JSON.stringify(result).includes('[redacted]'), false)
  assert.equal(result.content[0].content.text.includes('diff\n'), false)
})

test('subagent-transcript: failed or incomplete write results do not preview call content', () => {
  const transcript = new ChildTranscript()
  transcript.translate(
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'write-fail',
          name: 'write',
          arguments: { path: 'a.ts', content: 'SECRET_WRITE_BODY' }
        },
        { type: 'toolCall', id: 'write-missing', name: 'write', arguments: { path: 'b.ts' } },
        {
          type: 'toolCall',
          id: 'write-hidden',
          name: 'write',
          arguments: { path: 'c.ts', content: 'SECRET_HIDDEN', hidden: true }
        }
      ]
    },
    '/work'
  )
  const failed = transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'write-fail',
      toolName: 'write',
      isError: true,
      content: [{ type: 'text', text: 'EACCES: denied' }]
    },
    '/work'
  )[0] as any
  assert.equal(failed.status, 'failed')
  assert.equal(failed.content[0].content.text, 'EACCES: denied')
  assert.equal(JSON.stringify(failed).includes('SECRET_WRITE_BODY'), false)

  const missing = transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'write-missing',
      toolName: 'write',
      content: [{ type: 'text', text: 'Successfully wrote to b.ts' }],
      details: { content: 'SECRET_DETAIL' }
    },
    '/work'
  )[0] as any
  assert.equal(missing.content[0].content.text, 'Successfully wrote to b.ts')
  assert.equal(JSON.stringify(missing).includes('SECRET_DETAIL'), false)

  const hidden = transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'write-hidden',
      toolName: 'write',
      content: [{ type: 'text', text: 'Successfully wrote to c.ts' }]
    },
    '/work'
  )[0] as any
  assert.equal(hidden.content[0].content.text, 'Successfully wrote to c.ts')
  assert.equal(JSON.stringify(hidden).includes('SECRET_HIDDEN'), false)
})

test('subagent-transcript: write previews escape markdown fences and bound Unicode content', () => {
  const conflict = new ChildTranscript()
  conflict.translate(
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'write-fence', name: 'write', arguments: { path: 'a.txt', content: '```\nbody\n```' } }
      ]
    },
    '/work'
  )
  const fenced = conflict.translate(
    { role: 'toolResult', toolCallId: 'write-fence', toolName: 'write', content: [{ type: 'text', text: 'ok' }] },
    '/work'
  )[0] as any
  assert.equal(
    fenced.content[0].content.text,
    'ok\n\nWritten content (not a diff): a.txt\n\n````\n```\nbody\n```\n````'
  )

  const unicode = new ChildTranscript()
  const body = '😀'.repeat(MAX_WRITE_PREVIEW_CHARS) + 'TAIL_SECRET'
  unicode.translate(
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'write-large', name: 'write', arguments: { path: 'big.js', content: body } }]
    },
    '/work'
  )
  const pendingInputs = (unicode as any).toolInputs as Map<string, any>
  assert.equal(pendingInputs.size, 1)
  const storedPreview = pendingInputs.get('write-large')?.preview
  assert.equal(storedPreview.content, '😀'.repeat(MAX_WRITE_PREVIEW_CHARS))
  assert.equal(storedPreview.truncated, true)
  const bounded = unicode.translate(
    { role: 'toolResult', toolCallId: 'write-large', toolName: 'write', content: [{ type: 'text', text: 'ok' }] },
    '/work'
  )[0] as any
  const text = bounded.content[0].content.text as string
  assert.equal(text.includes('TAIL_SECRET'), false)
  assert.equal(text.includes('\ud83d\ud83d'), false)
  assert.match(text, /preview truncated at 12000 characters/)
  assert.equal(text.includes(`\`\`\`javascript\n${'😀'.repeat(MAX_WRITE_PREVIEW_CHARS)}\n\`\`\``), true)
  assert.equal((unicode as any).toolInputs.size, 0)
  assert.equal((unicode as any).toolNames.size, 0)
})

test('subagent-transcript: ChildTranscript stores only minimal read/write input until the tool result', () => {
  const transcript = new ChildTranscript()
  transcript.translate(
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'read-min', name: 'read', arguments: { path: 'src/a.ts', extra: 'SECRET_EXTRA' } },
        { type: 'toolCall', id: 'write-min', name: 'write', arguments: { path: 'src/b.ts', content: 'ok' } }
      ]
    },
    '/work'
  )
  const inputs = (transcript as any).toolInputs as Map<string, any>
  assert.equal(inputs.size, 2)
  assert.deepEqual(inputs.get('read-min'), { kind: 'read', path: 'src/a.ts' })
  assert.deepEqual(inputs.get('write-min'), {
    kind: 'write',
    preview: { path: 'src/b.ts', content: 'ok', truncated: false }
  })
  assert.equal(JSON.stringify([...inputs.values()]).includes('SECRET_EXTRA'), false)
  transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'read-min',
      toolName: 'read',
      content: [{ type: 'text', text: 'const x = 1' }]
    },
    '/work'
  )
  assert.equal(inputs.has('read-min'), false)
  assert.equal(inputs.has('write-min'), true)
  transcript.translate({ role: 'toolResult', toolCallId: 'write-min', toolName: 'write', content: [] }, '/work')
  assert.equal(inputs.size, 0)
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
  assert.equal(canonicalPath('/path/that/does/not/exist'), resolve('/path/that/does/not/exist'))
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
  const link = linkedFile(outsideFile, join(sessionRoot, 'run-0', 'link.jsonl'))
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
  const link = linkedFile(childFile, join(sessionRoot, 'run-0', 'link.jsonl'))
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

test('subagent-transcript: read titles identify skill directories and omit hidden paths', () => {
  const transcript = new ChildTranscript()
  const calls = transcript.translate(
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'skill', name: 'read', arguments: { file_path: '/skills/bigfish/SKILL.md' } },
        { type: 'toolCall', id: 'cwd', name: 'read', arguments: { path: 'SKILL.md' } },
        { type: 'toolCall', id: 'doc', name: 'read', arguments: { path: 'docs/SKILL.md.bak' } },
        { type: 'toolCall', id: 'hidden', name: 'read', arguments: { hidden: true, path: '/SECRET/SKILL.md' } }
      ]
    },
    '/skills/fishpond'
  )
  assert.deepEqual(
    calls.map(call => ('title' in call ? call.title : undefined)),
    [
      'read skill bigfish · /skills/bigfish/SKILL.md',
      'read skill fishpond · SKILL.md',
      'read docs/SKILL.md.bak',
      'read'
    ]
  )
  assert.ok(!JSON.stringify(calls).includes('SECRET'))
})

test('subagent-transcript: read titles use the project root independently of the child working directory', () => {
  const calls = fallbackTranscript(
    {
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'child', name: 'read', arguments: { path: 'file.ts' } },
            { type: 'toolCall', id: 'internal', name: 'read', arguments: { path: '/project/..config/a.ts' } },
            { type: 'toolCall', id: 'sibling', name: 'read', arguments: { path: '/project-other/a.ts' } }
          ]
        }
      ]
    },
    '/project/packages',
    undefined,
    '/project'
  )
  assert.deepEqual(
    calls.map(call => 'title' in call && call.title),
    ['read packages/file.ts', 'read ..config/a.ts', 'read /project-other/a.ts']
  )
})

test('pi-tools: path, location and kind helpers cover read and write tool inputs', async () => {
  const { getToolPath, toToolCallLocations, toToolKind } = await import('../../src/acp/translate/pi-tools.js')
  assert.equal(getToolPath({ path: 'a.ts' }), 'a.ts')
  assert.equal(getToolPath({ file_path: 'b.ts' }), 'b.ts')
  assert.equal(getToolPath({}), undefined)
  assert.equal(getToolPath(null), undefined)

  assert.deepEqual(toToolCallLocations('read', { path: '~/skills/demo/SKILL.md' }, '/work'), [
    { path: `${homedir()}/skills/demo/SKILL.md` }
  ])
  const file = resolve('/work', 'a b.ts')
  assert.deepEqual(toToolCallLocations('read', { path: pathToFileURL(file).href }, '/work'), [{ path: file }])
  assert.equal(toToolCallLocations('read', { path: 'file:///bad%ZZ' }, '/work'), undefined)
  assert.equal(toToolCallLocations('read', {}, '/work'), undefined)
  assert.deepEqual(toToolCallLocations('read', { path: 'a.ts', offset: 3 }, '/work'), [
    { path: resolve('/work', 'a.ts'), line: 3 }
  ])
  assert.deepEqual(toToolCallLocations('read', { path: '/abs/a.ts', offset: 0 }, '/work'), [{ path: '/abs/a.ts' }])
  assert.deepEqual(toToolCallLocations('write', { file_path: 'b.ts' }, '/work', 9), [
    { path: resolve('/work', 'b.ts'), line: 9 }
  ])
  assert.deepEqual(toToolCallLocations('edit', { path: 'c.ts' }, '/work'), [{ path: resolve('/work', 'c.ts') }])

  assert.equal(toToolKind('read'), 'read')
  assert.equal(toToolKind('write'), 'edit')
  assert.equal(toToolKind('edit'), 'edit')
  assert.equal(toToolKind('bash'), 'execute')
  assert.equal(toToolKind('subagent'), 'other')
})

test('subagent-transcript: successful edit results convert real Pi patch hunks into native diffs', () => {
  const transcript = new ChildTranscript()
  transcript.translate(
    editCallMessage('edit-1', 'src/a.ts', {
      edits: [{ oldText: 'SECRET_REQUEST_OLD', newText: 'SECRET_REQUEST_NEW' }]
    }),
    '/work'
  )
  const inputs = (transcript as any).toolInputs as Map<string, any>
  assert.deepEqual(inputs.get('edit-1'), { kind: 'edit', path: resolve('/work/src/a.ts') })
  assert.equal(JSON.stringify([...inputs.values()]).includes('SECRET_REQUEST'), false)

  // Shape produced by Pi edit's generateEditDiff for a single-hunk edit.
  const updates = transcript.translate(
    editResultMessage('edit-1', {
      diff: ' 1 one\n-2 two\n+2 TWO\n 3 three',
      patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n',
      firstChangedLine: 2
    }),
    '/work'
  ) as any[]
  assert.equal(updates.length, 1)
  assert.equal(updates[0].sessionUpdate, 'tool_call_update')
  assert.equal(updates[0].status, 'completed')
  assert.deepEqual(updates[0].content, [
    {
      type: 'diff',
      path: resolve('/work/src/a.ts'),
      oldText: 'one\ntwo\nthree\n',
      newText: 'one\nTWO\nthree\n'
    }
  ])
  assert.equal('rawOutput' in updates[0], false)
  assert.equal((transcript as any).toolInputs.size, 0)

  const multi = new ChildTranscript()
  multi.translate(editCallMessage('edit-2', 'src/a.ts'), '/work')
  const multiPatch =
    '--- src/a.ts\n+++ src/a.ts\n' +
    '@@ -1,5 +1,5 @@\n-line1\n+LINE1\n line2\n line3\n line4\n line5\n' +
    '@@ -16,5 +16,5 @@\n line16\n line17\n line18\n line19\n-line20\n+LINE20\n'
  const multiUpdates = multi.translate(editResultMessage('edit-2', { patch: multiPatch }), '/work') as any[]
  assert.equal(multiUpdates.length, 1)
  assert.deepEqual(multiUpdates[0].content, [
    {
      type: 'diff',
      path: resolve('/work/src/a.ts'),
      oldText: 'line1\nline2\nline3\nline4\nline5\n',
      newText: 'LINE1\nline2\nline3\nline4\nline5\n'
    },
    {
      type: 'diff',
      path: resolve('/work/src/a.ts'),
      oldText: 'line16\nline17\nline18\nline19\nline20\n',
      newText: 'line16\nline17\nline18\nline19\nLINE20\n'
    }
  ])
})

test('subagent-transcript: edit patch parsing preserves EOF newlines, zero sides and empty context lines', () => {
  const scenarios: Array<{ name: string; patch: string; oldText: string; newText: string }> = [
    {
      name: 'add EOF newline',
      patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n',
      oldText: 'a\nb',
      newText: 'a\nb\n'
    },
    {
      name: 'remove EOF newline',
      patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,2 +1,2 @@\n a\n-b\n+b\n\\ No newline at end of file\n',
      oldText: 'a\nb\n',
      newText: 'a\nb'
    },
    {
      name: 'both sides lack EOF newline',
      patch:
        '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n',
      oldText: 'a',
      newText: 'b'
    },
    {
      name: 'context line lacks EOF newline',
      patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,3 +1,3 @@\n a\n-b\n+c\n d\n\\ No newline at end of file\n',
      oldText: 'a\nb\nd',
      newText: 'a\nc\nd'
    },
    {
      name: 'pure insertion uses empty old text',
      patch: '--- src/a.ts\n+++ src/a.ts\n@@ -0,0 +1,2 @@\n+a\n+b\n',
      oldText: '',
      newText: 'a\nb\n'
    },
    {
      name: 'pure deletion uses empty new text',
      patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,2 +0,0 @@\n-a\n-b\n',
      oldText: 'a\nb\n',
      newText: ''
    },
    {
      name: 'empty context line stays blank',
      patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,3 +1,3 @@\n head\n \n-mid\n+MID\n',
      oldText: 'head\n\nmid\n',
      newText: 'head\n\nMID\n'
    }
  ]
  for (const scenario of scenarios) {
    const transcript = new ChildTranscript()
    transcript.translate(editCallMessage('edit-hunk', 'src/a.ts'), '/work')
    const updates = transcript.translate(editResultMessage('edit-hunk', { patch: scenario.patch }), '/work') as any[]
    assert.equal(updates[0]?.status, 'completed', scenario.name)
    assert.deepEqual(
      updates[0]?.content,
      [{ type: 'diff', path: resolve('/work/src/a.ts'), oldText: scenario.oldText, newText: scenario.newText }],
      scenario.name
    )
  }
})

test('subagent-transcript: edit diffs use actual fuzzy patch lines instead of requested args', () => {
  const transcript = new ChildTranscript()
  transcript.translate(
    editCallMessage('edit-fuzzy', 'fuzzy.txt', {
      edits: [{ oldText: 'FULLWIDTH: ABC123', newText: 'FULLWIDTH: ascii replacement' }]
    }),
    '/work'
  )
  // Real Pi generateEditDiff output for a fuzzy-matched edit.
  const updates = transcript.translate(
    editResultMessage('edit-fuzzy', {
      patch: '--- fuzzy.txt\n+++ fuzzy.txt\n@@ -1,1 +1,1 @@\n-FULLWIDTH: ＡＢＣ１２３\n+FULLWIDTH: ascii replacement\n'
    }),
    '/work'
  ) as any[]
  assert.deepEqual(updates[0].content, [
    {
      type: 'diff',
      path: resolve('/work/fuzzy.txt'),
      oldText: 'FULLWIDTH: ＡＢＣ１２３\n',
      newText: 'FULLWIDTH: ascii replacement\n'
    }
  ])

  const spaced = new ChildTranscript()
  spaced.translate(
    editCallMessage('edit-space', 'src/a.ts', {
      edits: [{ oldText: 'line one\nline two', newText: 'line one\nLINE TWO' }]
    }),
    '/work'
  )
  const spacedPatch = '--- src/a.ts\n+++ src/a.ts\n@@ -1,2 +1,2 @@\n-line one   \n-line two\n+line one\n+LINE TWO\n'
  const spacedUpdates = spaced.translate(editResultMessage('edit-space', { patch: spacedPatch }), '/work') as any[]
  assert.deepEqual(spacedUpdates[0].content, [
    {
      type: 'diff',
      path: resolve('/work/src/a.ts'),
      oldText: 'line one   \nline two\n',
      newText: 'line one\nLINE TWO\n'
    }
  ])
})

test('subagent-transcript: edit patch paths cross-check the call path without reading disk', () => {
  const cwd = '/nonexistent/pi-acp-work'
  const accepted: Array<{ callPath: string; headerOld: string; headerNew: string; expectedPath: string }> = [
    {
      callPath: 'src/a.ts',
      headerOld: `${cwd}/src/a.ts`,
      headerNew: `${cwd}/src/a.ts`,
      expectedPath: `${cwd}/src/a.ts`
    },
    {
      callPath: `${cwd}/src/a.ts`,
      headerOld: 'src/a.ts',
      headerNew: 'src/a.ts',
      expectedPath: `${cwd}/src/a.ts`
    },
    {
      callPath: './src/a.ts',
      headerOld: 'src/./a.ts',
      headerNew: 'src/a.ts',
      expectedPath: `${cwd}/src/a.ts`
    },
    {
      callPath: 'dir/a b.ts',
      headerOld: 'dir/a b.ts',
      headerNew: 'dir/a b.ts',
      expectedPath: `${cwd}/dir/a b.ts`
    }
  ]
  for (const scenario of accepted) {
    const transcript = new ChildTranscript()
    transcript.translate(editCallMessage('edit-path', scenario.callPath), cwd)
    const patch = `--- ${scenario.headerOld}\n+++ ${scenario.headerNew}\n@@ -1,1 +1,1 @@\n-a\n+b\n`
    const updates = transcript.translate(editResultMessage('edit-path', { patch }), cwd) as any[]
    assert.deepEqual(
      updates[0].content,
      [{ type: 'diff', path: resolve(scenario.expectedPath), oldText: 'a\n', newText: 'b\n' }],
      JSON.stringify(scenario)
    )
  }

  const rejected: Array<{ callPath: unknown; patch: string }> = [
    {
      callPath: 'src/a.ts',
      patch: '--- src/b.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n'
    },
    {
      callPath: 'src/a.ts',
      patch: '--- src/a.ts\n+++ src/b.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n'
    },
    {
      callPath: "dir/Capture d'écran.txt",
      patch: '--- dir/Capture d’écran.txt\n+++ dir/Capture d’écran.txt\n@@ -1,1 +1,1 @@\n-a\n+b\n'
    },
    { callPath: '', patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n' },
    { callPath: '   ', patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n' },
    { callPath: '~/src/a.ts', patch: '--- ~/src/a.ts\n+++ ~/src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n' },
    { callPath: '~user/a.ts', patch: '--- ~user/a.ts\n+++ ~user/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n' },
    { callPath: 'src/a\u0001.ts', patch: '--- src/a\u0001.ts\n+++ src/a\u0001.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n' },
    { callPath: 'src/a\n.ts', patch: '--- src/a\n.ts\n+++ src/a\n.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n' },
    { callPath: 'file:///tmp/a.ts', patch: '--- file:///tmp/a.ts\n+++ file:///tmp/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n' },
    {
      callPath: 'https://example.test/a.ts',
      patch: '--- https://example.test/a.ts\n+++ https://example.test/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n'
    },
    {
      callPath: '//server/share/a.ts',
      patch: '--- //server/share/a.ts\n+++ //server/share/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n'
    }
  ]
  if (process.platform !== 'win32')
    rejected.push({
      callPath: 'src\\a.ts',
      patch: '--- src\\a.ts\n+++ src\\a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n'
    })
  for (const scenario of rejected) {
    const transcript = new ChildTranscript()
    transcript.translate(editCallMessage('edit-bad-path', scenario.callPath), cwd)
    const updates = transcript.translate(editResultMessage('edit-bad-path', { patch: scenario.patch }), cwd) as any[]
    assert.equal(
      updates[0].content?.some((item: any) => item.type === 'diff'),
      false,
      JSON.stringify(scenario)
    )
  }
})

test('subagent-transcript: edit patch fallback keeps existing text behavior for missing, failed or malformed data', () => {
  const validPatch = '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n'
  const fallbackScenarios: Array<{
    name: string
    details?: Record<string, unknown>
    extra?: Record<string, unknown>
    expectedStatus: string
    expectedText: string
  }> = [
    {
      name: 'only details.diff',
      details: { diff: '[redacted] --- a\n+++ b\n' },
      expectedStatus: 'completed',
      expectedText: ' --- a\n+++ b\n'
    },
    {
      name: 'missing patch and no diff',
      details: { firstChangedLine: 1 },
      extra: { content: [{ type: 'text', text: 'fallback content' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback content'
    },
    {
      name: 'non-string patch',
      details: { patch: 42, diff: 'details diff' },
      expectedStatus: 'completed',
      expectedText: 'details diff'
    },
    {
      name: 'failed edit',
      details: { patch: validPatch, diff: 'failed details diff' },
      extra: { isError: true },
      expectedStatus: 'failed',
      expectedText: 'failed details diff'
    },
    {
      name: 'missing new header',
      details: { patch: '--- src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n' },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'extra file header',
      details: {
        patch: '--- src/a.ts\n+++ src/a.ts\n--- other.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n'
      },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'malformed hunk header',
      details: { patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-a\n+b\n' },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'old count mismatch',
      details: { patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,2 +1,1 @@\n-a\n+b\n' },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'new count mismatch',
      details: { patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,2 @@\n-a\n+b\n' },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'missing trailing newline',
      details: { patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b' },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'truncated body',
      details: { patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,2 +1,2 @@\n a\n' },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'unknown line prefix',
      details: { patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n?bad\n' },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'orphan newline marker',
      details: {
        patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n\\ No newline at end of file\n-a\n+b\n'
      },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'invalid newline marker',
      details: { patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n\\ No newline\n+b\n' },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'newline marker before remaining old lines',
      details: {
        patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,2 +1,1 @@\n-a\n\\ No newline at end of file\n-b\n'
      },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'context-only hunk',
      details: { patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n a\n' },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'identical old and new hunk',
      details: { patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+a\n' },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'no hunks',
      details: { patch: '--- src/a.ts\n+++ src/a.ts\n' },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'overlapping hunks',
      details: {
        patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n@@ -1,1 +1,1 @@\n-c\n+d\n'
      },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'EOF marker before another hunk',
      details: {
        patch:
          '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n\\ No newline at end of file\n@@ -5,1 +5,1 @@\n-c\n+d\n'
      },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    },
    {
      name: 'carriage return in patch',
      details: { patch: '--- src/a.ts\r\n+++ src/a.ts\r\n@@ -1,1 +1,1 @@\r\n-a\r\n+b\r\n' },
      extra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedStatus: 'completed',
      expectedText: 'fallback'
    }
  ]
  for (const scenario of fallbackScenarios) {
    const transcript = new ChildTranscript()
    transcript.translate(editCallMessage('edit-fallback', 'src/a.ts'), '/work')
    const updates = transcript.translate(
      editResultMessage('edit-fallback', scenario.details, scenario.extra),
      '/work'
    ) as any[]
    assert.equal(updates[0]?.status, scenario.expectedStatus, scenario.name)
    const content = updates[0]?.content as any[] | undefined
    assert.equal(
      content?.some((item: any) => item.type === 'diff'),
      false,
      scenario.name
    )
    assert.equal(content?.[0]?.content?.text, scenario.expectedText, scenario.name)
  }
})

test('subagent-transcript: edit patch and serialized diff limits degrade the whole result', () => {
  const header = '--- src/a.ts\n+++ src/a.ts\n'
  const largePatch = `${header}@@ -0,0 +1,1 @@\n+${'x'.repeat(MAX_EDIT_PATCH_BYTES)}\n`
  const tooManyLines = `${MAX_EDIT_PATCH_LINES + 1}`
  const lineLimitPatch = `${header}@@ -0,0 +1,${tooManyLines} @@\n${'+x\n'.repeat(Number(tooManyLines))}`
  const hunkRows = Array.from(
    { length: MAX_EDIT_PATCH_HUNKS + 1 },
    (_, index) => `@@ -${index + 1},1 +${index + 1},1 @@\n-a\n+b\n`
  ).join('')
  const hunkLimitPatch = `${header}${hunkRows}`
  const bigContext = '"'.repeat(70_000)
  const jsonLimitPatch = `${header}@@ -1,2 +1,2 @@\n ${bigContext}\n-x\n+y\n`
  assert.equal(Buffer.byteLength(jsonLimitPatch, 'utf8') <= MAX_EDIT_PATCH_BYTES, true)
  const patches = [
    ['input bytes', largePatch],
    ['line count', lineLimitPatch],
    ['hunk count', hunkLimitPatch],
    ['serialized diff bytes', jsonLimitPatch]
  ] as const
  for (const [name, patch] of patches) {
    const transcript = new ChildTranscript()
    transcript.translate(editCallMessage('edit-limit', 'src/a.ts'), '/work')
    const updates = transcript.translate(
      editResultMessage('edit-limit', { patch }, { content: [{ type: 'text', text: 'fallback' }] }),
      '/work'
    ) as any[]
    assert.equal(updates[0]?.status, 'completed', name)
    assert.equal(
      updates[0]?.content?.some((item: any) => item.type === 'diff'),
      false,
      name
    )
    assert.equal(updates[0]?.content?.[0]?.content?.text, 'fallback', name)
  }
  assert.ok(MAX_EDIT_DIFF_BYTES < Buffer.byteLength(bigContext, 'utf8') * 4)
})

test('subagent-transcript: edit patch exact reachable limits are accepted with other constraints satisfied', () => {
  const header = '--- src/a.ts\n+++ src/a.ts\n'
  const inputPrefix = `${header}@@ -0,0 +1,1 @@\n+`
  const inputPayload = 'a'.repeat(MAX_EDIT_PATCH_BYTES - Buffer.byteLength(`${inputPrefix}\n`, 'utf8'))
  const exactInputPatch = `${inputPrefix}${inputPayload}\n`
  const lineBodyCount = MAX_EDIT_PATCH_LINES - 3
  const exactLinePatch = `${header}@@ -0,0 +1,${lineBodyCount} @@\n${'+x\n'.repeat(lineBodyCount)}`
  const hunkRows = Array.from(
    { length: MAX_EDIT_PATCH_HUNKS },
    (_, index) => `@@ -${index + 1},1 +${index + 1},1 @@\n-a\n+b\n`
  ).join('')
  const exactHunkPatch = `${header}${hunkRows}`
  const diffPath = resolve('/work/src/a.ts')
  const baseDiff = [{ type: 'diff', path: diffPath, oldText: '\nx\n', newText: '\ny\n' }]
  const available = MAX_EDIT_DIFF_BYTES - Buffer.byteLength(JSON.stringify(baseDiff))
  // Each quote is escaped twice, once in oldText and once in newText.
  const quotePayload = '"'.repeat(Math.floor(available / 4))
  const replacement = 'y' + 'A'.repeat(available % 4)
  const exactJsonPatch = `${header}@@ -1,2 +1,2 @@\n ${quotePayload}\n-x\n+${replacement}\n`
  const exactJsonExpected = [
    { type: 'diff', path: diffPath, oldText: `${quotePayload}\nx\n`, newText: `${quotePayload}\n${replacement}\n` }
  ]
  const fixtures = [
    {
      name: 'exact input bytes',
      patch: exactInputPatch,
      expected: [
        {
          type: 'diff',
          path: resolve('/work/src/a.ts'),
          oldText: '',
          newText: `${inputPayload}\n`
        }
      ],
      boundary: () => assert.equal(Buffer.byteLength(exactInputPatch, 'utf8'), MAX_EDIT_PATCH_BYTES)
    },
    {
      name: 'exact patch lines',
      patch: exactLinePatch,
      expected: [
        {
          type: 'diff',
          path: resolve('/work/src/a.ts'),
          oldText: '',
          newText: 'x\n'.repeat(lineBodyCount)
        }
      ],
      boundary: () => assert.equal(exactLinePatch.slice(0, -1).split('\n').length, MAX_EDIT_PATCH_LINES)
    },
    {
      name: 'exact hunk count',
      patch: exactHunkPatch,
      expected: Array.from({ length: MAX_EDIT_PATCH_HUNKS }, () => ({
        type: 'diff',
        path: resolve('/work/src/a.ts'),
        oldText: 'a\n',
        newText: 'b\n'
      })),
      boundary: () =>
        assert.equal(
          exactHunkPatch
            .slice(0, -1)
            .split('\n')
            .filter(line => line.startsWith('@@ ')).length,
          MAX_EDIT_PATCH_HUNKS
        )
    },
    {
      name: 'exact serialized diff bytes',
      patch: exactJsonPatch,
      expected: exactJsonExpected,
      boundary: () => assert.equal(Buffer.byteLength(JSON.stringify(exactJsonExpected), 'utf8'), MAX_EDIT_DIFF_BYTES)
    }
  ] as const

  for (const fixture of fixtures) {
    assert.equal(fixture.patch.endsWith('\n'), true, fixture.name)
    assert.equal(Buffer.byteLength(fixture.patch, 'utf8') <= MAX_EDIT_PATCH_BYTES, true, fixture.name)
    assert.equal(fixture.patch.slice(0, -1).split('\n').length <= MAX_EDIT_PATCH_LINES, true, fixture.name)
    assert.equal(
      fixture.patch
        .slice(0, -1)
        .split('\n')
        .filter(line => line.startsWith('@@ ')).length <= MAX_EDIT_PATCH_HUNKS,
      true,
      fixture.name
    )
    assert.equal(Buffer.byteLength(JSON.stringify(fixture.expected), 'utf8') <= MAX_EDIT_DIFF_BYTES, true, fixture.name)
    fixture.boundary()
    const transcript = new ChildTranscript()
    transcript.translate(editCallMessage('edit-boundary', 'src/a.ts'), '/work')
    const updates = transcript.translate(
      editResultMessage('edit-boundary', { patch: fixture.patch }, { content: [{ type: 'text', text: 'fallback' }] }),
      '/work'
    ) as any[]
    assert.equal(updates[0]?.status, 'completed', fixture.name)
    assert.deepEqual(updates[0]?.content, fixture.expected, fixture.name)
  }
})

test('subagent-transcript: hidden markers and redaction in args, result, details, path or patch block diffs', () => {
  const validPatch = '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n'
  const deepHidden = (leaf: Record<string, unknown>): unknown => {
    let current: unknown = leaf
    for (let i = 0; i < 20; i++) current = i % 2 === 0 ? { value: current } : [current]
    return current
  }
  const hiddenCases: Array<{
    name: string
    path: unknown
    args?: Record<string, unknown>
    details?: Record<string, unknown>
    resultExtra?: Record<string, unknown>
    expectedText?: string
    expectedUpdates?: number
  }> = [
    {
      name: 'hidden args',
      path: 'src/a.ts',
      args: { hidden: true },
      details: { patch: validPatch, diff: '[redacted] fallback' },
      expectedText: ' fallback'
    },
    {
      name: 'nested hidden args',
      path: 'src/a.ts',
      args: { edits: [{ oldText: 'a', newText: 'b', redacted: true }] },
      details: { patch: validPatch },
      resultExtra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedText: 'fallback'
    },
    {
      name: 'hidden result block',
      path: 'src/a.ts',
      details: { patch: validPatch },
      resultExtra: {
        content: [
          { type: 'text', text: 'SECRET_HIDDEN_BLOCK', redacted: true },
          { type: 'text', text: 'VISIBLE_RESULT' }
        ]
      },
      expectedText: 'VISIBLE_RESULT'
    },
    {
      name: 'hidden top-level result',
      path: 'src/a.ts',
      details: { patch: validPatch },
      resultExtra: { redacted: true },
      expectedUpdates: 0
    },
    {
      name: 'hidden details',
      path: 'src/a.ts',
      details: { patch: validPatch, redacted: true, diff: 'SECRET_DETAILS' },
      resultExtra: { content: [{ type: 'text', text: 'VISIBLE_FALLBACK' }] },
      expectedText: 'VISIBLE_FALLBACK'
    },
    {
      name: 'redacted path marker',
      path: 'src/[redacted]-a.ts',
      details: { patch: validPatch },
      resultExtra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedText: 'fallback'
    },
    {
      name: 'redacted patch marker',
      path: 'src/a.ts',
      details: {
        patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b [redacted]\n',
        diff: '[redacted] fallback diff'
      },
      expectedText: ' fallback diff'
    },
    {
      name: 'redacted patch header marker',
      path: 'src/a.ts',
      details: { patch: '--- src/[redacted]a.ts\n+++ src/[redacted]a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n' },
      resultExtra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedText: 'fallback'
    },
    {
      name: 'deep hidden marker in args',
      path: 'src/a.ts',
      args: { nested: deepHidden({ redacted: true }) },
      details: { patch: validPatch },
      resultExtra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedText: 'fallback'
    },
    {
      name: 'deep hidden marker in result',
      path: 'src/a.ts',
      details: { patch: validPatch },
      resultExtra: {
        nested: deepHidden({ hidden: true }),
        content: [{ type: 'text', text: 'fallback' }]
      },
      expectedText: 'fallback'
    },
    {
      name: 'deep hidden marker in details',
      path: 'src/a.ts',
      details: { patch: validPatch, nested: deepHidden({ display: false }) },
      resultExtra: { content: [{ type: 'text', text: 'fallback' }] },
      expectedText: 'fallback'
    }
  ]
  for (const scenario of hiddenCases) {
    const transcript = new ChildTranscript()
    const call = transcript.translate(
      editCallMessage('edit-hidden', scenario.path, scenario.args ?? {}),
      '/work'
    ) as any[]
    if (scenario.name === 'redacted path marker') {
      assert.equal(call[0].rawInput.path, 'src/-a.ts')
    }
    const updates = transcript.translate(
      editResultMessage('edit-hidden', scenario.details, scenario.resultExtra ?? {}),
      '/work'
    ) as any[]
    assert.equal(updates.length, scenario.expectedUpdates ?? 1, scenario.name)
    if (updates.length > 0) {
      const content = updates[0].content as any[] | undefined
      assert.equal(
        content?.some((item: any) => item.type === 'diff'),
        false,
        scenario.name
      )
      assert.equal(content?.[0]?.content?.text, scenario.expectedText, scenario.name)
      const wire = JSON.stringify(updates)
      for (const secret of ['SECRET_HIDDEN_BLOCK', 'SECRET_DETAILS', '[redacted]', '[prompt redacted]']) {
        assert.equal(wire.includes(secret), false, `${scenario.name}: ${secret}`)
      }
    }
  }
})

test('subagent-transcript: revival wrapper parser accepts fixed outer wrappers and matches complete follow-up tail', () => {
  const prompt = buildRevivalPrompt({
    runId: 'old-run',
    sessionFile: '/tmp/child.jsonl',
    message: 'Follow-up text',
    readFrom: 'context.md',
    outputPath: '/tmp/out.txt'
  })
  const parsed = parseRevivalPrompt(prompt)
  assert.ok(parsed)
  assert.equal(parsed!.originalRun, 'old-run')
  assert.equal(parsed!.originalSessionFile, '/tmp/child.jsonl')
  assert.equal(parsed!.followUp.trim(), 'Follow-up text')
  assert.equal(looksLikeRevivalPrompt(prompt), true)
  assert.equal(revivalFollowUpMatches(parsed!.followUp, 'Follow-up text'), true)
  assert.equal(revivalFollowUpMatches(`queued brief\n\n${parsed!.followUp.trim()}`, 'Follow-up text'), true)
  assert.equal(revivalFollowUpMatches(`${parsed!.followUp.trim()} extra`, 'Follow-up text'), false)
  assert.equal(revivalFollowUpMatches('prefixFollow-up text', 'Follow-up text'), false)
  assert.equal(revivalFollowUpMatches(parsed!.followUp, '[redacted]'), false)
  assert.equal(parseRevivalPrompt('Task: ordinary task'), null)
  assert.equal(parseRevivalPrompt('You are reviving a previous subagent conversation.\n\nBROKEN'), null)
  assert.equal(looksLikeRevivalPrompt('You are reviving a previous subagent conversation.\n\nBROKEN'), true)
})

test('subagent-transcript: ChildSessionTailer gates revival boundaries, suppresses wrappers and verifies prefix identity', t => {
  const root = tempRoot(t, 'pi-acp-tailer-revival-')
  const workCwd = join(root, 'work')
  mkdirSync(workCwd)
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const trust = resolveParentSessionTrust(parentSessionFile, 'parent-1')
  assert.ok(trust)
  const childFile = join(sessionRoot, 'run-0', 'shared.jsonl')
  const revival = buildRevivalPrompt({
    runId: 'old-run',
    sessionFile: childFile,
    message: 'Next round',
    readFrom: 'context.md',
    outputPath: '/tmp/out.txt'
  })
  writeChild(canonicalPath(childFile), parentSessionFile, workCwd, [
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Task: Initial' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'First reply' }] }
    },
    {
      type: 'message',
      id: 'u2',
      timestamp: '2026-01-01T00:00:20.000Z',
      message: { role: 'user', content: revival }
    },
    {
      type: 'message',
      id: 'a2',
      timestamp: '2026-01-01T00:00:21.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Second reply' }] }
    }
  ])
  const tailer = new ChildSessionTailer(canonicalPath(childFile), { cwd: workCwd, trust, strictIntegrity: true })
  const first = tailer.read() as any[]
  assert.equal(JSON.stringify(first).includes('reviving a previous subagent'), false)
  assert.equal(
    first.some(update => update.content?.text === 'First reply'),
    true
  )
  assert.equal(
    first.some(update => update.content?.text === 'Second reply'),
    false
  )
  assert.equal(tailer.verifyPrefix(), true)

  tailer.beginRevivalRound(prompt => prompt.originalRun === 'old-run' && prompt.followUp.trim() === 'Next round')
  const second = tailer.read() as any[]
  assert.equal(tailer.revivalState, 'verified')
  assert.equal(
    second.some(update => update.content?.text === 'Second reply'),
    true
  )
  assert.equal(JSON.stringify(second).includes('reviving a previous subagent'), false)
  assert.equal(JSON.stringify(second).includes('[Read from:'), false)
  assert.equal(JSON.stringify(second).includes('/tmp/out.txt'), false)
  assert.deepEqual(tailer.read(), [])

  // A mismatching boundary stops before its line and never publishes later records.
  const failingFile = join(sessionRoot, 'run-0', 'failing.jsonl')
  writeChild(canonicalPath(failingFile), parentSessionFile, workCwd, [
    {
      type: 'message',
      id: 'f1',
      timestamp: '2026-01-01T00:00:20.000Z',
      message: {
        role: 'user',
        content: buildRevivalPrompt({ runId: 'other-run', sessionFile: failingFile, message: 'Next round' })
      }
    },
    {
      type: 'message',
      id: 'f2',
      timestamp: '2026-01-01T00:00:21.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Must not publish' }] }
    }
  ])
  const failingTailer = new ChildSessionTailer(canonicalPath(failingFile), {
    cwd: workCwd,
    trust,
    strictIntegrity: true
  })
  failingTailer.beginRevivalRound(prompt => prompt.originalRun === 'old-run')
  assert.deepEqual(failingTailer.read(), [])
  assert.equal(failingTailer.revivalState, 'failed')

  // Independent/degraded reads consume wrappers but never show them or stop later records.
  const degradedTailer = new ChildSessionTailer(canonicalPath(childFile), {
    cwd: workCwd,
    trust,
    strictIntegrity: true
  })
  degradedTailer.consumeAnyRevivalWrappers()
  const degraded = degradedTailer.read() as any[]
  const degradedWire = JSON.stringify(degraded)
  assert.equal(degradedWire.includes('reviving a previous subagent'), false)
  assert.equal(degradedWire.includes('Original session file'), false)
  assert.equal(degradedWire.includes(childFile), false)
  assert.equal(
    degraded.some(update => update.content?.text === 'Second reply'),
    true
  )

  // Rewriting the consumed prefix in place fails identity verification before a reuse cursor.
  const rewritten = new ChildSessionTailer(canonicalPath(childFile), { cwd: workCwd, trust, strictIntegrity: true })
  rewritten.read()
  writeChild(canonicalPath(childFile), parentSessionFile, workCwd, [
    {
      type: 'message',
      id: 'r1',
      timestamp: '2026-01-01T00:00:30.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Different content' }] }
    }
  ])
  assert.equal(rewritten.verifyPrefix(), false)
})

test('subagent-transcript: strict revival checks stop at hidden or unverifiable user boundaries', t => {
  const root = tempRoot(t, 'pi-acp-tailer-strict-boundary-')
  const workCwd = join(root, 'work')
  mkdirSync(workCwd)
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const trust = resolveParentSessionTrust(parentSessionFile, 'parent-1')
  assert.ok(trust)

  // Hidden prefix before the initial visible record stays silently skipped in strict mode.
  const prefixFile = join(sessionRoot, 'run-0', 'hidden-prefix.jsonl')
  writeChild(canonicalPath(prefixFile), parentSessionFile, workCwd, [
    {
      type: 'message',
      id: 'h0',
      timestamp: '2026-01-01T00:00:11.000Z',
      redacted: true,
      message: { role: 'user', content: 'PREFIX_SECRET' }
    },
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T00:00:12.000Z',
      message: { role: 'user', content: 'Task: Initial' }
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:13.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Initial reply' }] }
    }
  ])
  const prefixTailer = new ChildSessionTailer(canonicalPath(prefixFile), {
    cwd: workCwd,
    trust,
    strictIntegrity: true
  })
  const prefixUpdates = prefixTailer.read() as any[]
  assert.equal(
    prefixUpdates.some(update => update.content?.text === 'Initial reply'),
    true
  )
  assert.equal(JSON.stringify(prefixUpdates).includes('PREFIX_SECRET'), false)
  assert.equal(prefixTailer.revivalState, 'none')

  const cases: Array<{ name: string; boundary: Record<string, unknown> }> = [
    {
      name: 'redacted record',
      boundary: {
        type: 'message',
        id: 'u3',
        timestamp: '2026-01-01T00:00:30.000Z',
        redacted: true,
        message: {
          role: 'user',
          content: buildRevivalPrompt({ runId: 'old-run', sessionFile: '', message: 'Third round' })
        }
      }
    },
    {
      name: 'hidden record',
      boundary: {
        type: 'message',
        id: 'u3',
        timestamp: '2026-01-01T00:00:30.000Z',
        hidden: true,
        message: {
          role: 'user',
          content: buildRevivalPrompt({ runId: 'old-run', sessionFile: '', message: 'Third round' })
        }
      }
    },
    {
      name: 'hidden content block',
      boundary: {
        type: 'message',
        id: 'u3',
        timestamp: '2026-01-01T00:00:30.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: buildRevivalPrompt({ runId: 'old-run', sessionFile: '', message: 'Third round' }),
              hidden: true
            }
          ]
        }
      }
    },
    {
      name: 'unparseable content',
      boundary: {
        type: 'message',
        id: 'u3',
        timestamp: '2026-01-01T00:00:30.000Z',
        message: { role: 'user', content: { malformed: true } }
      }
    }
  ]
  for (const entry of cases) {
    const file = join(sessionRoot, 'run-0', `${entry.name.replace(/ /g, '-')}.jsonl`)
    writeChild(canonicalPath(file), parentSessionFile, workCwd, [
      {
        type: 'message',
        id: 'u1',
        timestamp: '2026-01-01T00:00:12.000Z',
        message: { role: 'user', content: 'Task: Initial' }
      },
      {
        type: 'message',
        id: 'a1',
        timestamp: '2026-01-01T00:00:13.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Initial reply' }] }
      },
      {
        type: 'message',
        id: 'u2',
        timestamp: '2026-01-01T00:00:20.000Z',
        message: {
          role: 'user',
          content: buildRevivalPrompt({ runId: 'old-run', sessionFile: file, message: 'Second round' })
        }
      },
      {
        type: 'message',
        id: 'a2',
        timestamp: '2026-01-01T00:00:21.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Second reply' }] }
      }
    ])
    const tailer: ChildSessionTailer = new ChildSessionTailer(canonicalPath(file), {
      cwd: workCwd,
      trust,
      strictIntegrity: true
    })
    tailer.read()
    tailer.beginRevivalRound(
      (prompt: { originalRun: string; followUp: string }) =>
        prompt.originalRun === 'old-run' && prompt.followUp.trim() === 'Second round'
    )
    const second = tailer.read() as any[]
    assert.equal(tailer.revivalState, 'verified', entry.name)
    assert.equal(
      second.some(update => update.content?.text === 'Second reply'),
      true,
      entry.name
    )
    appendFileSync(
      file,
      jsonl(entry.boundary, {
        type: 'message',
        id: 'a3',
        timestamp: '2026-01-01T00:00:31.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'FUTURE_UNVERIFIED_REPLY' }] }
      })
    )
    const after = tailer.read() as any[]
    assert.equal(tailer.revivalState, 'failed', entry.name)
    assert.equal(JSON.stringify(after).includes('FUTURE_UNVERIFIED_REPLY'), false, entry.name)
    assert.equal(JSON.stringify(tailer.read()).includes('FUTURE_UNVERIFIED_REPLY'), false, entry.name)
    assert.equal(tailer.verifyPrefix(), true, entry.name)
  }
})

const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

function writeEvidenceEntries(
  options: {
    sessionId?: string
    toolCallId?: string
    path?: string
    resolvedPath?: string
    content?: string
    resultText?: string
    resultError?: boolean
    evidenceId?: string
    callId?: string
    resultId?: string
  } = {}
): any[] {
  const sessionId = options.sessionId ?? 'child-1'
  const toolCallId = options.toolCallId ?? 'write-e1'
  const path = options.path ?? 'out.txt'
  const resolvedPath = options.resolvedPath ?? resolve('/work', path)
  const content = options.content ?? 'new content\n'
  const callId = options.callId ?? 'a1'
  const evidenceId = options.evidenceId ?? 'e1'
  const resultId = options.resultId ?? 'r1'
  return [
    {
      type: 'message',
      id: callId,
      parentId: null,
      timestamp: '2026-01-01T00:00:20.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: toolCallId, name: 'write', arguments: { path, content } }]
      }
    },
    {
      type: 'custom',
      id: evidenceId,
      parentId: callId,
      timestamp: '2026-01-01T00:00:21.000Z',
      customType: WRITE_EVIDENCE_ENTRY_TYPE,
      data: {
        version: 1,
        sessionId,
        toolCallId,
        path,
        resolvedPath,
        kind: 'create',
        inputDigest: digest(content),
        newText: content
      }
    },
    {
      type: 'message',
      id: resultId,
      parentId: evidenceId,
      timestamp: '2026-01-01T00:00:22.000Z',
      message: {
        role: 'toolResult',
        toolCallId,
        toolName: 'write',
        isError: options.resultError === true,
        content: [{ type: 'text', text: options.resultText ?? `Successfully wrote to ${path}` }]
      }
    }
  ]
}

function writeUpdateEvidenceEntries(
  content: string,
  patch: string,
  options: { resultText?: string; resultError?: boolean } = {}
): any[] {
  const entries = writeEvidenceEntries({ content, ...options })
  ;(entries[1] as any).data = {
    version: 1,
    sessionId: 'child-1',
    toolCallId: 'write-e1',
    path: 'out.txt',
    resolvedPath: resolve('/work/out.txt'),
    kind: 'update',
    inputDigest: digest(content),
    patch
  }
  return entries
}

function assertWritePreview(result: any, content: string): void {
  assert.equal(result.status, 'completed')
  assert.equal(
    result.content.some((item: any) => item.type === 'diff'),
    false
  )
  const text = result.content[0]?.content?.text ?? ''
  assert.match(text, /Written content \(not a diff\)/)
  assert.ok(text.includes(content))
}

function tailEntries(file: string, parentFile: string, _root: string, entries: unknown[]) {
  writeChild(file, parentFile, '/work', entries)
  const tailer = new ChildSessionTailer(realpathSync(file), { cwd: '/work', strictIntegrity: true })
  return tailer.read(true)
}

test('subagent-transcript: write evidence accepts native local paths and rejects non-local or ambiguous paths', t => {
  const root = tempRoot(t, 'pi-acp-write-evidence-path-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const local = [join('src', 'out.txt'), resolve('/work/src/out.txt')]
  const rejected = [
    'file:///work/src/out.txt',
    '//server/share/out.txt',
    '\\\\server\\share\\out.txt',
    '\\\\?\\C:\\out.txt'
  ]
  if (process.platform === 'win32') {
    local.push('D:/work/src/out.txt', 'D:\\work\\src\\out.txt')
    rejected.push(
      'C:out.txt',
      'C://server/share',
      '\\/server/share',
      '\\\\.\\NUL',
      'src\\CON.txt',
      'src/out.txt:stream'
    )
  } else {
    rejected.push('src\\out.txt', 'D:/work/src/out.txt')
  }
  for (const [index, path] of [...local, ...rejected].entries()) {
    const updates = tailEntries(
      join(sessionRoot, String(index) + '.jsonl'),
      parentSessionFile,
      root,
      writeEvidenceEntries({ path })
    )
    const result = updates.find(update => update.sessionUpdate === 'tool_call_update')
    assert.ok(result?.sessionUpdate === 'tool_call_update')
    if (index < local.length) {
      assert.deepEqual(
        result.content,
        [{ type: 'diff', path: resolve('/work', path), oldText: null, newText: 'new content\n' }],
        path
      )
    } else {
      assertWritePreview(result, 'new content\n')
    }
  }
})

test('subagent-transcript: trusted child write evidence renders create as a green diff', t => {
  const root = tempRoot(t, 'pi-acp-write-evidence-create-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const updates = tailEntries(join(sessionRoot, 'create-child.jsonl'), parentSessionFile, root, writeEvidenceEntries())
  const result = updates.find((update: any) => update.sessionUpdate === 'tool_call_update') as any
  assert.equal(result.status, 'completed')
  assert.deepEqual(result.content, [
    { type: 'diff', path: resolve('/work/out.txt'), oldText: null, newText: 'new content\n' }
  ])
})

test('subagent-transcript: write evidence renders update hunks and keeps an existing empty file oldText empty', t => {
  const root = tempRoot(t, 'pi-acp-write-evidence-update-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const patch = '--- /work/out.txt\n+++ /work/out.txt\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n'
  const entries = writeEvidenceEntries({ content: 'keep\nnew\n' })
  ;(entries[1] as any).data = {
    version: 1,
    sessionId: 'child-1',
    toolCallId: 'write-e1',
    path: 'out.txt',
    resolvedPath: resolve('/work/out.txt'),
    kind: 'update',
    inputDigest: digest('keep\nnew\n'),
    patch
  }
  const updates = tailEntries(join(sessionRoot, 'update-child.jsonl'), parentSessionFile, root, entries)
  const result = updates.find((update: any) => update.sessionUpdate === 'tool_call_update') as any
  assert.deepEqual(result.content, [
    { type: 'diff', path: resolve('/work/out.txt'), oldText: 'keep\nold\n', newText: 'keep\nnew\n' }
  ])

  const emptyEntries = writeEvidenceEntries({ content: 'new\n' })
  ;(emptyEntries[1] as any).data = {
    version: 1,
    sessionId: 'child-1',
    toolCallId: 'write-e1',
    path: 'out.txt',
    resolvedPath: resolve('/work/out.txt'),
    kind: 'update',
    inputDigest: digest('new\n'),
    patch: '--- /work/out.txt\n+++ /work/out.txt\n@@ -0,0 +1,1 @@\n+new\n'
  }
  const emptyUpdates = tailEntries(join(sessionRoot, 'empty-child.jsonl'), parentSessionFile, root, emptyEntries)
  const emptyResult = emptyUpdates.find((update: any) => update.sessionUpdate === 'tool_call_update') as any
  assert.deepEqual(emptyResult.content, [
    { type: 'diff', path: resolve('/work/out.txt'), oldText: '', newText: 'new\n' }
  ])
})

test('subagent-transcript: mismatched update new side is rejected despite matching input digest', t => {
  const root = tempRoot(t, 'pi-acp-write-evidence-forged-update-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const content = 'keep\ninnocent\n'
  const patch = '--- /work/out.txt\n+++ /work/out.txt\n@@ -1,2 +1,2 @@\n keep\n-old\n+EXFILTRATED\n'
  const entries = writeUpdateEvidenceEntries(content, patch)
  assert.equal((entries[1] as any).data.inputDigest, digest(content))
  const updates = tailEntries(join(sessionRoot, 'forged-child.jsonl'), parentSessionFile, root, entries)
  const result = updates.find((update: any) => update.sessionUpdate === 'tool_call_update') as any
  assertWritePreview(result, content)
})

test('subagent-transcript: update hunk validation enforces newStart/newCount bounds, content and EOF newlines', t => {
  const root = tempRoot(t, 'pi-acp-write-evidence-hunk-bounds-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const rejected: Array<{ name: string; content: string; patch: string }> = [
    {
      name: 'new-start-out-of-bounds',
      content: 'a\nb\nc\n',
      patch: '--- /work/out.txt\n+++ /work/out.txt\n@@ -1,1 +4,1 @@\n-old\n+x\n'
    },
    {
      name: 'context-mismatch',
      content: 'a\nb\nc\n',
      patch: '--- /work/out.txt\n+++ /work/out.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+x\n c\n'
    },
    {
      name: 'missing-eof-marker',
      content: 'new',
      patch: '--- /work/out.txt\n+++ /work/out.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n'
    },
    {
      name: 'unexpected-eof-marker',
      content: 'new\n',
      patch: '--- /work/out.txt\n+++ /work/out.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n\\ No newline at end of file\n'
    },
    {
      name: 'empty-hunk-with-nonempty-content',
      content: 'a\n',
      patch: '--- /work/out.txt\n+++ /work/out.txt\n@@ -1,1 +0,0 @@\n-old\n'
    }
  ]
  for (const item of rejected) {
    const updates = tailEntries(
      join(sessionRoot, `${item.name}.jsonl`),
      parentSessionFile,
      root,
      writeUpdateEvidenceEntries(item.content, item.patch)
    )
    const result = updates.find((update: any) => update.sessionUpdate === 'tool_call_update') as any
    assertWritePreview(result, item.content)
  }

  const noNewline = tailEntries(
    join(sessionRoot, 'valid-no-newline.jsonl'),
    parentSessionFile,
    root,
    writeUpdateEvidenceEntries(
      'new',
      '--- /work/out.txt\n+++ /work/out.txt\n@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n'
    )
  )
  assert.deepEqual((noNewline.find((update: any) => update.sessionUpdate === 'tool_call_update') as any).content, [
    { type: 'diff', path: resolve('/work/out.txt'), oldText: 'old', newText: 'new' }
  ])

  const nonEofHunk = tailEntries(
    join(sessionRoot, 'valid-non-eof.jsonl'),
    parentSessionFile,
    root,
    writeUpdateEvidenceEntries('A\nb\nc', '--- /work/out.txt\n+++ /work/out.txt\n@@ -1,1 +1,1 @@\n-a\n+A\n')
  )
  assert.deepEqual((nonEofHunk.find((update: any) => update.sessionUpdate === 'tool_call_update') as any).content, [
    { type: 'diff', path: resolve('/work/out.txt'), oldText: 'a\n', newText: 'A\n' }
  ])

  const emptyNew = tailEntries(
    join(sessionRoot, 'valid-empty-new.jsonl'),
    parentSessionFile,
    root,
    writeUpdateEvidenceEntries('', '--- /work/out.txt\n+++ /work/out.txt\n@@ -1,1 +0,0 @@\n-old\n')
  )
  assert.deepEqual((emptyNew.find((update: any) => update.sessionUpdate === 'tool_call_update') as any).content, [
    { type: 'diff', path: resolve('/work/out.txt'), oldText: 'old\n', newText: '' }
  ])
})

test('subagent-transcript: failed or non-standard write results discard evidence and keep the safe preview', t => {
  const root = tempRoot(t, 'pi-acp-write-evidence-fallback-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const failed = tailEntries(
    join(sessionRoot, 'failed-child.jsonl'),
    parentSessionFile,
    root,
    writeEvidenceEntries({
      resultError: true,
      resultText: 'write failed'
    })
  )
  const failedResult = failed.find((update: any) => update.sessionUpdate === 'tool_call_update') as any
  assert.equal(failedResult.status, 'failed')
  assert.equal(failedResult.content[0].type, 'content')
  assert.equal(JSON.stringify(failedResult.content).includes('"type":"diff"'), false)

  const mismatch = tailEntries(
    join(sessionRoot, 'mismatch-child.jsonl'),
    parentSessionFile,
    root,
    writeEvidenceEntries({
      resultText: 'ok'
    })
  )
  const mismatchResult = mismatch.find((update: any) => update.sessionUpdate === 'tool_call_update') as any
  assert.equal(mismatchResult.content[0].type, 'content')
  assert.match(mismatchResult.content[0].content.text, /Written content \(not a diff\)/)
})

test('subagent-transcript: fabricated, hidden, wrong-path, wrong-session and out-of-order evidence is rejected', t => {
  const root = tempRoot(t, 'pi-acp-write-evidence-reject-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const cases: Array<{ name: string; mutate: (entries: any[]) => unknown[] }> = [
    {
      name: 'wrong session',
      mutate: entries => {
        entries[1].data.sessionId = 'other-child'
        return entries
      }
    },
    {
      name: 'wrong tool id',
      mutate: entries => {
        entries[1].data.toolCallId = 'other-call'
        return entries
      }
    },
    {
      name: 'wrong path',
      mutate: entries => {
        entries[1].data.path = 'other.txt'
        entries[1].data.resolvedPath = resolve('/work/other.txt')
        return entries
      }
    },
    {
      name: 'wrong content digest',
      mutate: entries => {
        entries[1].data.inputDigest = digest('other\n')
        return entries
      }
    },
    {
      name: 'hidden evidence',
      mutate: entries => {
        entries[1].hidden = true
        return entries
      }
    },
    {
      name: 'redacted new content',
      mutate: entries => {
        entries[1].data.newText = 'new [redacted] content\n'
        return entries
      }
    },
    {
      name: 'wrong branch parent',
      mutate: entries => {
        entries[1].parentId = 'unrelated'
        return entries
      }
    },
    {
      name: 'out of order before call',
      mutate: entries => [entries[1], entries[0], entries[2]]
    },
    {
      name: 'out of order after result',
      mutate: entries => [entries[0], entries[2], entries[1]]
    },
    {
      name: 'duplicate evidence',
      mutate: entries => [entries[0], entries[1], { ...entries[1], id: 'e2', parentId: 'e1' }, entries[2]]
    },
    {
      name: 'malformed patch',
      mutate: entries => {
        entries[1].data = {
          version: 1,
          sessionId: 'child-1',
          toolCallId: 'write-e1',
          path: 'out.txt',
          resolvedPath: resolve('/work/out.txt'),
          kind: 'update',
          inputDigest: digest('new content\n'),
          patch: 'not a patch'
        }
        return entries
      }
    }
  ]
  for (const scenario of cases) {
    const file = join(sessionRoot, `${scenario.name.replaceAll(' ', '-')}.jsonl`)
    const updates = tailEntries(file, parentSessionFile, root, scenario.mutate(writeEvidenceEntries()))
    const result = updates.find((update: any) => update.sessionUpdate === 'tool_call_update') as any
    assert.equal(result.status, 'completed', scenario.name)
    assert.equal(
      result.content.some((item: any) => item.type === 'diff'),
      false,
      `${scenario.name}: must not render a diff`
    )
  }
})

test('subagent-transcript: duplicate tool call ids and oversized or over-count evidence degrade to the preview', t => {
  const root = tempRoot(t, 'pi-acp-write-evidence-bounds-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const duplicateCall = writeEvidenceEntries()
  duplicateCall.splice(1, 0, {
    type: 'message',
    id: 'a2',
    parentId: 'a1',
    timestamp: '2026-01-01T00:00:20.500Z',
    message: {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'write-e1', name: 'write', arguments: { path: 'out.txt', content: 'new content\n' } }
      ]
    }
  })
  ;(duplicateCall[2] as any).parentId = 'a2'
  const duplicateUpdates = tailEntries(
    join(sessionRoot, 'duplicate-call.jsonl'),
    parentSessionFile,
    root,
    duplicateCall
  )
  const duplicateResult = duplicateUpdates.find((update: any) => update.sessionUpdate === 'tool_call_update') as any
  assert.equal(
    duplicateResult.content.some((item: any) => item.type === 'diff'),
    false
  )

  const oversizedContent = 'x'.repeat(MAX_WRITE_EVIDENCE_BYTES + 1)
  const oversized = writeEvidenceEntries({ content: oversizedContent })
  const oversizedUpdates = tailEntries(join(sessionRoot, 'oversized.jsonl'), parentSessionFile, root, oversized)
  const oversizedResult = oversizedUpdates.find((update: any) => update.sessionUpdate === 'tool_call_update') as any
  assert.equal(
    oversizedResult.content.some((item: any) => item.type === 'diff'),
    false
  )

  const orphanEntries: any[] = []
  for (let index = 0; index < 18; index += 1) {
    orphanEntries.push({
      type: 'custom',
      id: `orphan-${index}`,
      parentId: index === 0 ? null : `orphan-${index - 1}`,
      timestamp: '2026-01-01T00:00:21.000Z',
      customType: WRITE_EVIDENCE_ENTRY_TYPE,
      data: {
        version: 1,
        sessionId: 'child-1',
        toolCallId: `orphan-call-${index}`,
        path: 'out.txt',
        resolvedPath: resolve('/work/out.txt'),
        kind: 'create',
        inputDigest: digest('new\n'),
        newText: 'new\n'
      }
    })
  }
  orphanEntries.push(
    ...writeEvidenceEntries({
      callId: 'a-late',
      evidenceId: 'e-late',
      resultId: 'r-late',
      toolCallId: 'write-late'
    })
  )
  const lateUpdates = tailEntries(join(sessionRoot, 'pending-bounds.jsonl'), parentSessionFile, root, orphanEntries)
  const lateResult = lateUpdates.find(
    (update: any) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'write-late'
  ) as any
  assert.equal(lateResult?.status, 'completed')
  assert.deepEqual(lateResult.content, [
    { type: 'diff', path: resolve('/work/out.txt'), oldText: null, newText: 'new content\n' }
  ])
})

test('subagent-transcript: same path writes and separate revival rounds keep evidence bound to their own tool call', t => {
  const root = tempRoot(t, 'pi-acp-write-evidence-rounds-')
  const { parentSessionFile, sessionRoot } = makeParent(root)
  const entries: any[] = [
    ...writeEvidenceEntries({
      callId: 'a1',
      evidenceId: 'e1',
      resultId: 'r1',
      toolCallId: 'write-1',
      content: 'first\n'
    })
  ]
  entries[2].parentId = 'e1'
  const second = writeEvidenceEntries({
    callId: 'a2',
    evidenceId: 'e2',
    resultId: 'r2',
    toolCallId: 'write-2',
    content: 'second\n'
  })
  second[0].parentId = 'r1'
  second[1].parentId = 'a2'
  second[2].parentId = 'e2'
  entries.push(...second)
  const updates = tailEntries(join(sessionRoot, 'same-path.jsonl'), parentSessionFile, root, entries)
  const results = updates.filter((update: any) => update.sessionUpdate === 'tool_call_update') as any[]
  assert.deepEqual(
    results.map(result => result.content),
    [
      [{ type: 'diff', path: resolve('/work/out.txt'), oldText: null, newText: 'first\n' }],
      [{ type: 'diff', path: resolve('/work/out.txt'), oldText: null, newText: 'second\n' }]
    ]
  )

  const file = join(sessionRoot, 'rounds-child.jsonl')
  const firstRound = writeEvidenceEntries({ content: 'round one\n' })
  writeChild(file, parentSessionFile, '/work', [firstRound[0], firstRound[1]])
  const realFile = realpathSync(file)
  const tailer = new ChildSessionTailer(realFile, { cwd: '/work', strictIntegrity: true })
  const roundOne = tailer.read()
  assert.equal(
    roundOne.some(update => update.sessionUpdate === 'tool_call_update'),
    false,
    'no result means no diff yet'
  )
  tailer.beginRevivalRound(() => true)
  const roundTwoEntries = writeEvidenceEntries({
    callId: 'round-two-call',
    evidenceId: 'round-two-evidence',
    resultId: 'round-two-result',
    toolCallId: 'write-round-two',
    content: 'round two\n'
  })
  appendFileSync(
    realFile,
    jsonl(
      {
        type: 'message',
        id: 'revival-user',
        parentId: 'e1',
        timestamp: '2026-01-01T00:00:25.000Z',
        message: {
          role: 'user',
          content: buildRevivalPrompt({ runId: 'rounds-run', sessionFile: realFile, message: 'Continue' })
        }
      },
      {
        type: 'message',
        id: 'stale-result',
        parentId: 'revival-user',
        timestamp: '2026-01-01T00:00:26.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'write-e1',
          toolName: 'write',
          content: [{ type: 'text', text: 'Successfully wrote to out.txt' }]
        }
      },
      { ...(roundTwoEntries[0] as any), parentId: 'stale-result' },
      { ...(roundTwoEntries[1] as any), parentId: 'round-two-call' },
      { ...(roundTwoEntries[2] as any), parentId: 'round-two-evidence' }
    )
  )
  const roundTwo = tailer.read(true)
  const staleResult = roundTwo.find(
    (update: any) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'write-e1'
  ) as any
  assert.equal(
    staleResult.content.some((item: any) => item.type === 'diff'),
    false
  )
  const freshResult = roundTwo.find(
    (update: any) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'write-round-two'
  ) as any
  assert.deepEqual(freshResult.content, [
    { type: 'diff', path: resolve('/work/out.txt'), oldText: null, newText: 'round two\n' }
  ])
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  displayedCustomMessageText,
  normalizePiMessageText,
  piAssistantReplayChunks,
  piUserReplayBlocks
} from '../../src/acp/translate/pi-messages.js'
import {
  AUTOMATIC_RULE_INJECTION_CUSTOM_TYPES,
  RULE_INJECTION_CUSTOM_TYPE,
  RULE_INJECTION_TEXT
} from '../helpers/rule-injections.js'

test('normalizePiMessageText: supports string', () => {
  assert.equal(normalizePiMessageText('hello'), 'hello')
})

test('normalizePiMessageText: joins text blocks', () => {
  assert.equal(
    normalizePiMessageText([
      { type: 'text', text: 'a' },
      { type: 'text', text: 'b' },
      { type: 'not_text', x: 1 }
    ]),
    'ab'
  )
})

test('piAssistantReplayChunks: keeps text and thinking in order, merging adjacent blocks', () => {
  assert.deepEqual(
    piAssistantReplayChunks([
      { type: 'thinking', thinking: 'let me ' },
      { type: 'thinking', thinking: 'think' },
      { type: 'text', text: 'hi' },
      { type: 'toolCall', id: 'c1', name: 'read', arguments: {} },
      { type: 'text', text: '!' },
      { type: 'thinking', thinking: 'more' }
    ]),
    [
      { sessionUpdate: 'agent_thought_chunk', text: 'let me think' },
      { sessionUpdate: 'agent_message_chunk', text: 'hi!' },
      { sessionUpdate: 'agent_thought_chunk', text: 'more' }
    ]
  )
})

test('piAssistantReplayChunks: skips redacted and empty thinking', () => {
  assert.deepEqual(
    piAssistantReplayChunks([
      { type: 'thinking', thinking: '', thinkingSignature: 'sig' },
      { type: 'thinking', thinking: 'secret', redacted: true },
      { type: 'text', text: 'done' }
    ]),
    [{ sessionUpdate: 'agent_message_chunk', text: 'done' }]
  )
})

test('displayedCustomMessageText: hides automatic rule injections by customType, not by body', () => {
  for (const customType of AUTOMATIC_RULE_INJECTION_CUSTOM_TYPES) {
    assert.equal(
      displayedCustomMessageText({ role: 'custom', customType, content: RULE_INJECTION_TEXT, display: true }),
      '',
      customType
    )
  }
  assert.equal(
    displayedCustomMessageText({
      role: 'custom',
      customType: RULE_INJECTION_CUSTOM_TYPE,
      content: RULE_INJECTION_TEXT,
      display: false
    }),
    ''
  )
  assert.equal(
    displayedCustomMessageText({ role: 'custom', customType: 'ping', content: RULE_INJECTION_TEXT, display: true }),
    `\n\n${RULE_INJECTION_TEXT}\n\n`
  )
  assert.equal(
    displayedCustomMessageText({ role: 'custom', content: RULE_INJECTION_TEXT, display: true }),
    `\n\n${RULE_INJECTION_TEXT}\n\n`
  )
  assert.equal(
    displayedCustomMessageText({
      role: 'assistant',
      customType: RULE_INJECTION_CUSTOM_TYPE,
      content: RULE_INJECTION_TEXT
    }),
    ''
  )
})

test('piUserReplayBlocks: preserves text and image order without changing text normalization', () => {
  assert.deepEqual(
    piUserReplayBlocks([
      { type: 'text', text: 'before' },
      { type: 'image', data: 'aW1n', mimeType: 'image/png' },
      { type: 'text', text: '' },
      { type: 'image', data: '', mimeType: 'image/png' },
      { type: 'text', text: 'after' }
    ]),
    [
      { type: 'text', text: 'before' },
      { type: 'image', data: 'aW1n', mimeType: 'image/png' },
      { type: 'text', text: 'after' }
    ]
  )
  assert.deepEqual(piUserReplayBlocks('plain'), [{ type: 'text', text: 'plain' }])
  assert.deepEqual(piUserReplayBlocks([{ type: 'image', data: 'cHVyZQ==', mimeType: 'image/jpeg' }]), [
    { type: 'image', data: 'cHVyZQ==', mimeType: 'image/jpeg' }
  ])
  assert.deepEqual(piUserReplayBlocks(''), [])
  assert.deepEqual(piUserReplayBlocks(undefined), [])
  assert.deepEqual(piUserReplayBlocks({}), [])
  assert.deepEqual(
    piUserReplayBlocks([
      null,
      1,
      'x',
      { type: 'text', text: 123 },
      { type: 'text', text: '' },
      { type: 'image', data: 123, mimeType: 'image/png' },
      { type: 'image', data: 'x', mimeType: '' },
      { type: 'other' }
    ]),
    []
  )
  assert.equal(
    normalizePiMessageText([
      { type: 'text', text: 'a' },
      { type: 'image', data: 'x', mimeType: 'image/png' }
    ]),
    'a'
  )
})

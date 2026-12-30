import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SUBAGENT_FOOTER_CONTEXT_CONFIG_ID,
  SUBAGENT_FOOTER_MODEL_CONFIG_ID,
  formatSubagentTokenCount,
  subagentFooterConfigOptions
} from '../../src/acp/subagent-metadata.js'

const CONTEXT_VALUE_ID = 'context'
const MODEL_VALUE_ID = 'model'

test('verify footer: decimal k/m boundaries round to one decimal and promote 1000k to 1m', () => {
  const cases: Array<[number, string]> = [
    [0, '0'],
    [7, '7'],
    [999, '999'],
    [1_000, '1k'],
    [1_049, '1k'],
    [1_050, '1.1k'],
    [1_249, '1.2k'],
    [1_250, '1.3k'],
    [99_949, '99.9k'],
    [99_950, '100k'],
    [999_949, '999.9k'],
    [999_950, '1m'],
    [1_000_000, '1m'],
    [1_050_000, '1.1m'],
    [12_340_000, '12.3m'],
    [12_350_000, '12.4m']
  ]
  for (const [count, expected] of cases) {
    assert.equal(formatSubagentTokenCount(count), expected, String(count))
  }
})

test('verify footer: complete [Context, Model] array with fixed IDs and unknown fallbacks', () => {
  assert.equal(subagentFooterConfigOptions({}), null)
  assert.equal(subagentFooterConfigOptions({ model: '[redacted]', used: -1, size: 0 }), null)
  assert.equal(subagentFooterConfigOptions({ model: '   ' }), null)

  const cases: Array<{
    state: Parameters<typeof subagentFooterConfigOptions>[0]
    context: string
    model: string
  }> = [
    {
      state: { model: 'acme/model', used: 1_250, size: 1_000_000 },
      context: 'Context: 1.3k / 1m tokens',
      model: 'Model: acme/model'
    },
    {
      state: { used: 999 },
      context: 'Context: 999 tokens',
      model: 'Model: unknown'
    },
    {
      state: { used: 0 },
      context: 'Context: 0 tokens',
      model: 'Model: unknown'
    },
    {
      state: { size: 200_000 },
      context: 'Context: unknown / 200k tokens',
      model: 'Model: unknown'
    },
    {
      state: { model: 'acme/model' },
      context: 'Context: unknown',
      model: 'Model: acme/model'
    },
    {
      state: { model: '   ', used: 1_200 },
      context: 'Context: 1.2k tokens',
      model: 'Model: unknown'
    }
  ]

  for (const { state, context, model } of cases) {
    const options = subagentFooterConfigOptions(state)
    assert.ok(options, JSON.stringify(state))
    assert.equal(options.length, 2)

    const contextOption = options[0] as any
    const modelOption = options[1] as any
    assert.equal(contextOption.type, 'select')
    assert.equal(contextOption.id, SUBAGENT_FOOTER_CONTEXT_CONFIG_ID)
    assert.equal(contextOption.name, 'Context')
    assert.equal(contextOption.options.length, 1)
    assert.equal(contextOption.options[0].value, CONTEXT_VALUE_ID)
    assert.equal(contextOption.currentValue, CONTEXT_VALUE_ID)
    assert.equal(contextOption.options[0].name, context)

    assert.equal(modelOption.type, 'select')
    assert.equal(modelOption.id, SUBAGENT_FOOTER_MODEL_CONFIG_ID)
    assert.equal(modelOption.name, 'Model')
    assert.equal(modelOption.options.length, 1)
    assert.equal(modelOption.options[0].value, MODEL_VALUE_ID)
    assert.equal(modelOption.currentValue, MODEL_VALUE_ID)
    assert.equal(modelOption.options[0].name, model)
  }
})

test('verify footer: anonymous agents omit the type and named agents show the type alongside thinking', () => {
  const metadata = { model: 'acme/model', thinking: 'off' }
  for (const agent of [undefined, 'unknown', 'subagent', '[redacted]']) {
    assert.deepEqual(
      subagentFooterConfigOptions(metadata, agent)?.map(option => option.id),
      [SUBAGENT_FOOTER_CONTEXT_CONFIG_ID, SUBAGENT_FOOTER_MODEL_CONFIG_ID]
    )
  }
  assert.deepEqual(
    subagentFooterConfigOptions(metadata, 'scout')?.map(option => (option.type === 'select' ? option.options : null)),
    [
      [{ value: 'context', name: 'Context: unknown' }],
      [{ value: 'model', name: 'Model: acme/model · Thinking: off' }],
      [{ value: 'agent', name: 'Agent: scout' }]
    ]
  )
})

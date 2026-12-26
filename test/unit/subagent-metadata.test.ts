import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SUBAGENT_FOOTER_CONTEXT_CONFIG_ID,
  SUBAGENT_FOOTER_MODEL_CONFIG_ID,
  formatSubagentTokenCount,
  mergeSubagentMetadata,
  metadataFromAssistantMessage,
  metadataFromRow,
  metadataSnapshotFromState,
  subagentMetadataCardCreate,
  subagentMetadataCardTitle,
  subagentMetadataCardId,
  subagentFooterConfigOptions,
  subagentMetadataCardText,
  subagentMetadataCardUpdate
} from '../../src/acp/subagent-metadata.js'

test('subagent-metadata: unknown and known states render fixed read-only cards per child', () => {
  assert.equal(subagentMetadataCardText({}), 'Model: unknown\nContext: unknown')
  assert.equal(
    subagentMetadataCardText({ model: 'openai/gpt', used: 123 }),
    'Model: openai/gpt\nContext: 123 tokens (window unknown)'
  )
  assert.equal(
    subagentMetadataCardText({ model: 'openai/gpt', size: 200_000 }),
    'Model: openai/gpt\nContext: unknown / 200000 tokens'
  )
  assert.equal(
    subagentMetadataCardText({ model: 'openai/gpt', used: 123, size: 200_000 }),
    'Model: openai/gpt\nContext: 123 / 200000 tokens'
  )

  const create = subagentMetadataCardCreate('subagent:parent:tc:0', {}) as any
  assert.equal(create.sessionUpdate, 'tool_call')
  assert.equal(create.toolCallId, subagentMetadataCardId('subagent:parent:tc:0'))
  assert.equal(create.toolCallId, 'subagent-metadata:subagent:parent:tc:0')
  assert.equal(create.title, 'Model and context · unknown · uncertain context')
  assert.equal(create.kind, 'other')
  assert.equal(create.status, 'completed')
  assert.equal(create.content[0].content.text, 'Model: unknown\nContext: unknown')

  const update = subagentMetadataCardUpdate('subagent:parent:tc:0', { model: 'openai/gpt', used: 5, size: 10 }) as any
  assert.equal(update.sessionUpdate, 'tool_call_update')
  assert.equal(update.toolCallId, create.toolCallId)
  assert.equal(update.title, 'Model and context · openai/gpt · 5/10')
  assert.equal(update.content[0].content.text, 'Model: openai/gpt\nContext: 5 / 10 tokens')
  assert.notEqual(subagentMetadataCardId('subagent:parent:tc:0'), subagentMetadataCardId('subagent:parent:tc:1'))
})

test('subagent-metadata: async status uses resolved model, launch fallback, window and explicit capacity only', () => {
  const launch = metadataFromRow({ model: 'anthropic/claude', status: 'running' }, 'status')!
  assert.equal(launch.model, 'anthropic/claude')
  assert.equal(launch.modelActual, false)
  let merged = mergeSubagentMetadata(undefined, launch)
  assert.equal(merged.changed, true)
  assert.equal(subagentMetadataCardText(merged.state), 'Model: anthropic/claude\nContext: unknown')

  const resolved = metadataFromRow(
    {
      model: 'anthropic/claude',
      resolvedModel: { provider: 'openai', model: 'gpt-5' },
      tokens: { input: 500, output: 50, total: 550, window: 321, windowPeak: 900 },
      contextLimit: 200_000,
      lastActivityAt: 2_000
    },
    'status'
  )!
  assert.equal(resolved.model, 'openai/gpt-5')
  assert.equal(resolved.modelActual, true)
  assert.equal(resolved.used, 321)
  assert.equal(resolved.size, 200_000)
  assert.equal('total' in resolved, false)

  merged = mergeSubagentMetadata(merged.state, resolved)
  assert.equal(merged.changed, true)
  assert.equal(merged.state.model, 'openai/gpt-5')
  assert.equal(merged.state.used, 321)
  assert.equal(merged.state.size, 200_000)

  // A model reported without resolvedModel counts as actual only after a reply exists.
  const observed = metadataFromRow(
    { model: 'anthropic/claude', tokens: { input: 1, output: 1, total: 2, window: 1 } },
    'status'
  )!
  assert.equal(observed.modelActual, true)
  const startupOnly = metadataFromRow({ model: 'anthropic/claude', launchModel: 'anthropic/claude' }, 'status')!
  assert.equal(startupOnly.modelActual, false)
})

test('subagent-metadata: foreground progress/results estimate the latest window and never use cumulative tokens', () => {
  const progress = metadataFromRow(
    { model: 'anthropic/claude', window: 450, windowPeak: 900, tokens: 12_345, turnCount: 2, startedAt: 100 },
    'progress'
  )!
  assert.equal(progress.model, 'anthropic/claude')
  assert.equal(progress.modelActual, true)
  assert.equal(progress.used, 450)
  assert.equal(progress.size, undefined)

  let merged = mergeSubagentMetadata(undefined, progress)
  assert.equal(merged.state.used, 450)
  assert.equal(merged.state.size, undefined)

  // A final result without a window estimate keeps the live window and does not substitute usage totals.
  const result = metadataFromRow(
    {
      model: 'anthropic/claude',
      usage: { input: 10_000, output: 2_000, cacheRead: 3_000, cacheWrite: 1_000, cost: 1 },
      progress: { tokens: 12_000 }
    },
    'result'
  )!
  assert.equal(result.used, undefined)
  assert.equal(result.size, undefined)
  merged = mergeSubagentMetadata(merged.state, result)
  assert.equal(merged.changed, false)
  assert.equal(merged.state.used, 450)

  const explicitCapacity = metadataFromRow(
    { model: 'anthropic/claude', window: 100, contextWindow: 200_000 },
    'progress'
  )!
  assert.equal(explicitCapacity.used, 100)
  assert.equal(explicitCapacity.size, 200_000)

  const cumulativeOnly = metadataFromRow(
    { model: 'anthropic/claude', tokens: 99_999, totalTokens: 88_888 },
    'progress'
  )!
  assert.equal(cumulativeOnly.used, undefined)
  assert.equal(cumulativeOnly.size, undefined)
})

test('subagent-metadata: child JSONL assistant replies provide latest valid model and same-reply usage', () => {
  const valid = metadataFromAssistantMessage({
    role: 'assistant',
    provider: 'anthropic',
    model: 'claude-sonnet',
    usage: { input: 1_000, output: 200, cacheRead: 250, cacheWrite: 50, totalTokens: 1_500 }
  })!
  assert.equal(valid.model, 'anthropic/claude-sonnet')
  assert.equal(valid.modelActual, true)
  assert.equal(valid.used, 1_250)
  assert.equal(valid.source, 'jsonl')

  assert.equal(metadataFromAssistantMessage({ role: 'user', provider: 'anthropic', model: 'x', usage: {} }), undefined)
  assert.equal(metadataFromAssistantMessage({ role: 'assistant', redacted: true, model: 'x', usage: {} }), undefined)
  assert.equal(metadataFromAssistantMessage({ role: 'assistant' }), undefined)
  assert.equal(metadataFromAssistantMessage({ role: 'assistant', usage: { input: 5, cacheRead: 1 } }), undefined)
  assert.equal(
    metadataFromAssistantMessage({ role: 'assistant', provider: 'openai', model: 'gpt', usage: { input: 5 } })?.used,
    undefined
  )
  const noProvider = metadataFromAssistantMessage({
    role: 'assistant',
    model: 'plain-model',
    usage: { input: 10, cacheRead: 5 }
  })!
  assert.equal(noProvider.model, 'plain-model')
  assert.equal(noProvider.used, 15)

  const snapshot = metadataSnapshotFromState(mergeSubagentMetadata(undefined, valid).state, 'jsonl')
  assert.equal(snapshot?.model, 'anthropic/claude-sonnet')
  assert.equal(snapshot?.used, 1_250)
  assert.equal(metadataSnapshotFromState({}, 'jsonl'), undefined)
})

test('subagent-metadata: merging ignores empty and older snapshots, actual beats startup, visible changes only', () => {
  let current = mergeSubagentMetadata(undefined, {
    model: 'anthropic/claude',
    used: 100,
    size: 200_000,
    source: 'status',
    sequence: 10
  })
  assert.equal(current.changed, true)

  const empty = mergeSubagentMetadata(current.state, { source: 'status', sequence: 11 })
  assert.equal(empty.changed, false)
  assert.equal(empty.state.model, 'anthropic/claude')
  assert.equal(empty.state.used, 100)
  assert.equal(empty.state.size, 200_000)

  const older = mergeSubagentMetadata(current.state, {
    model: 'older/model',
    used: 5,
    source: 'status',
    sequence: 9
  })
  assert.equal(older.changed, false)
  assert.equal(older.state.model, 'anthropic/claude')
  assert.equal(older.state.used, 100)

  const same = mergeSubagentMetadata(current.state, {
    model: 'anthropic/claude',
    used: 100,
    size: 200_000,
    source: 'status',
    sequence: 12
  })
  assert.equal(same.changed, false)
  assert.equal(same.state.used, 100)

  // Lower-rank foreground/JSONL data cannot overwrite a trusted status snapshot.
  const lowerRank = mergeSubagentMetadata(current.state, {
    model: 'other/model',
    used: 999,
    source: 'jsonl'
  })
  assert.equal(lowerRank.changed, false)
  assert.equal(lowerRank.state.model, 'anthropic/claude')
  assert.equal(lowerRank.state.used, 100)

  // A startup model only fills an unknown model; a real observed model replaces it regardless of rank.
  const startup = mergeSubagentMetadata(undefined, {
    model: 'launch/model',
    modelActual: false,
    source: 'status',
    sequence: 1
  })
  assert.equal(startup.state.model, 'launch/model')
  assert.equal(startup.changed, true)
  const jsonlActual = mergeSubagentMetadata(startup.state, {
    model: 'provider/actual',
    modelActual: true,
    source: 'jsonl'
  })
  assert.equal(jsonlActual.changed, true)
  assert.equal(jsonlActual.state.model, 'provider/actual')
  assert.equal(jsonlActual.state.modelActual, true)
  const lateStartup = mergeSubagentMetadata(jsonlActual.state, {
    model: 'late/startup',
    modelActual: false,
    source: 'status',
    sequence: 99
  })
  assert.equal(lateStartup.changed, false)
  assert.equal(lateStartup.state.model, 'provider/actual')

  // Same string observed instead of startup is not a visible change.
  current = mergeSubagentMetadata(startup.state, {
    model: 'launch/model',
    modelActual: true,
    source: 'jsonl'
  })
  assert.equal(current.changed, false)
  assert.equal(current.state.modelActual, true)
})

test('subagent-metadata: hidden, redacted, multiline and oversized fields stay hidden or bounded', () => {
  const hidden = metadataFromRow(
    {
      redacted: true,
      hidden: true,
      display: false,
      model: 'secret/model',
      resolvedModel: { provider: 'secretprov', model: 'secretmodel' },
      tokens: { window: 123 },
      contextLimit: 999
    },
    'status'
  )
  assert.equal(hidden, undefined)

  const redactedModel = metadataFromRow({ model: '[redacted]', contextLimit: 200_000 }, 'status')!
  assert.equal(redactedModel.model, undefined)
  assert.equal(redactedModel.size, 200_000)

  const multiline = metadataFromRow({ model: 'provider/line one\nline two\u0000\tthree' }, 'progress')!
  assert.equal(multiline.model, 'provider/line one line two three')
  assert.equal(multiline.model?.includes('\n'), false)

  const oversized = 'm'.repeat(5_001)
  const bounded = metadataFromRow({ model: oversized }, 'progress')!
  assert.equal(Array.from(bounded.model ?? '').length <= 120, true)
  assert.equal(bounded.model?.endsWith('…'), true)

  const hiddenNested = metadataFromRow(
    {
      redacted: false,
      resolvedModel: { provider: 'p', model: 'm', hidden: true },
      tokens: { window: 50, hidden: true },
      progress: { window: 70, contextLimit: 100, redacted: true }
    },
    'result'
  )!
  assert.equal(hiddenNested.model, undefined)
  assert.equal(hiddenNested.used, undefined)
  assert.equal(hiddenNested.size, undefined)
})

test('subagent-metadata: foreground result startup model never overrides observed progress or JSONL model', () => {
  let merged = mergeSubagentMetadata(undefined, metadataFromRow({ model: 'configured/model' }, 'result')!)
  assert.equal(merged.state.model, 'configured/model')
  assert.equal(merged.state.modelActual, false)

  const progress = metadataFromRow({ model: 'configured/model', launchModel: 'configured/model' }, 'progress')!
  assert.equal(progress.modelActual, false)
  merged = mergeSubagentMetadata(merged.state, progress)
  assert.equal(merged.state.modelActual, false)

  const actualProgress = metadataFromRow(
    { model: 'provider/observed', launchModel: 'configured/model', window: 500, turnCount: 2 },
    'progress'
  )!
  assert.equal(actualProgress.modelActual, true)
  merged = mergeSubagentMetadata(merged.state, actualProgress)
  assert.equal(merged.state.model, 'provider/observed')
  assert.equal(merged.state.modelActual, true)

  const lateResult = metadataFromRow({ model: 'configured/model' }, 'result')!
  assert.equal(lateResult.modelActual, false)
  merged = mergeSubagentMetadata(merged.state, lateResult)
  assert.equal(merged.state.model, 'provider/observed')

  const jsonl = metadataFromAssistantMessage({
    role: 'assistant',
    provider: 'provider',
    model: 'jsonl-actual',
    usage: { input: 10, cacheRead: 5 }
  })!
  const resultStartup = mergeSubagentMetadata(undefined, metadataFromRow({ model: 'configured/model' }, 'result')!)
  const fromJsonl = mergeSubagentMetadata(resultStartup.state, jsonl)
  assert.equal(fromJsonl.state.model, 'provider/jsonl-actual')
  assert.equal(fromJsonl.state.modelActual, true)
  const afterJsonl = mergeSubagentMetadata(fromJsonl.state, metadataFromRow({ model: 'configured/model' }, 'result')!)
  assert.equal(afterJsonl.changed, false)
  assert.equal(afterJsonl.state.model, 'provider/jsonl-actual')

  const title = subagentMetadataCardTitle({ model: 'provider/jsonl-actual', used: 15, size: 200_000 })
  assert.equal(title, 'Model and context · provider/jsonl-actual · 15/200000')
})

test('subagent-metadata: footer token counts use decimal k/m units, one decimal and promote 1000k to 1m', () => {
  const cases: Array<[number, string]> = [
    [0, '0'],
    [999, '999'],
    [1_000, '1k'],
    [1_049, '1k'],
    [1_050, '1.1k'],
    [1_200, '1.2k'],
    [1_250, '1.3k'],
    [10_000, '10k'],
    [999_949, '999.9k'],
    [999_950, '1m'],
    [1_000_000, '1m'],
    [1_050_000, '1.1m'],
    [1_200_000, '1.2m'],
    [1_250_000, '1.3m']
  ]
  for (const [count, expected] of cases) {
    assert.equal(formatSubagentTokenCount(count), expected, String(count))
  }
})

test('subagent-metadata: footer options render [Context, Model] with fixed IDs and missing-data fallbacks', () => {
  assert.equal(subagentFooterConfigOptions({}), null)

  const cases: Array<[Parameters<typeof subagentFooterConfigOptions>[0], string, string]> = [
    [{ model: 'openai/gpt', used: 1_200, size: 200_000 }, 'Context: 1.2k / 200k tokens', 'Model: openai/gpt'],
    [{ used: 1_200 }, 'Context: 1.2k tokens', 'Model: unknown'],
    [{ size: 200_000 }, 'Context: unknown / 200k tokens', 'Model: unknown'],
    [{ model: 'openai/gpt' }, 'Context: unknown', 'Model: openai/gpt'],
    [{ model: 'openai/gpt', used: 999 }, 'Context: 999 tokens', 'Model: openai/gpt']
  ]
  for (const [state, contextText, modelText] of cases) {
    const options = subagentFooterConfigOptions(state)!
    assert.equal(options.length, 2)
    const context = options[0] as any
    const model = options[1] as any
    assert.equal(context.type, 'select')
    assert.equal(context.id, SUBAGENT_FOOTER_CONTEXT_CONFIG_ID)
    assert.equal(context.name, 'Context')
    assert.equal(context.options.length, 1)
    assert.equal(context.currentValue, context.options[0].value)
    assert.equal(context.options[0].name, contextText)
    assert.equal(model.type, 'select')
    assert.equal(model.id, SUBAGENT_FOOTER_MODEL_CONFIG_ID)
    assert.equal(model.name, 'Model')
    assert.equal(model.options.length, 1)
    assert.equal(model.currentValue, model.options[0].value)
    assert.equal(model.options[0].name, modelText)
  }

  // Fixed value IDs do not change when display values change.
  const before = subagentFooterConfigOptions({ model: 'openai/gpt', used: 100, size: 200_000 })!
  const after = subagentFooterConfigOptions({ model: 'openai/gpt', used: 1_300, size: 200_000 })!
  assert.equal((before[0] as any).options[0].value, (after[0] as any).options[0].value)
  assert.equal((before[1] as any).options[0].value, (after[1] as any).options[0].value)
  assert.equal((before[0] as any).currentValue, (before[0] as any).options[0].value)
  assert.equal((before[1] as any).currentValue, (before[1] as any).options[0].value)
})

import {
  asRecord,
  isRedactedMarkerText,
  isRoutineRedactedPlaceholder,
  nonEmptyString,
  safeDisplayText,
  safeSingleLineLabel
} from './subagent-text.js'

export type SubagentToolClass = 'launch' | 'resume' | 'management'

/** Classifies pi-subagents tools: launch vs resume vs other management actions. */
export function subagentToolKind(toolName: string): SubagentToolClass | null {
  if (toolName === 'subagent') return 'launch'
  if (toolName === 'subagent_resume') return 'resume'
  if (toolName.startsWith('subagent_')) return 'management'
  return null
}

/** Compatibility predicate for the launch tool only. */
export function isSubagentTool(toolName: string): boolean {
  return subagentToolKind(toolName) === 'launch'
}

export function isSubagentResumeTool(toolName: string): boolean {
  return subagentToolKind(toolName) === 'resume'
}

/** The tool's management actions (status, steer, stop, ...) report on runs; only these start one. */
export function isSubagentLaunchArgs(args: unknown): boolean {
  const action = nonEmptyString(asRecord(args)?.action)
  return !action || action.toLowerCase() === 'resume'
}

export type ResumeArgs = {
  targetId: string
  raw: Record<string, unknown>
}

/** Parses top-level `subagent_resume` arguments; management-style actions are rejected. */
export function parseResumeArgs(args: unknown): ResumeArgs | null {
  const record = asRecord(args)
  const targetId = nonEmptyString(record?.id)
  if (!record || !targetId || record.action !== undefined) return null
  return { targetId, raw: record }
}

export function isSubagentResumeArgs(args: unknown): boolean {
  return parseResumeArgs(args) !== null
}

export type LaunchChild = { agent?: string; label?: string; task?: string; taskHidden?: boolean; keyHint?: string }

export type TaskFields = { task?: string; taskHidden?: boolean }

type RedactionPolicy = 'explicit-hidden' | 'routine-placeholder'

function readTaskFields(record: Record<string, unknown>, keys: readonly string[], policy: RedactionPolicy): TaskFields {
  if (record.redacted === true || record.hidden === true || record.display === false) return { taskHidden: true }
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) continue
    const value = record[key]
    if (typeof value !== 'string') return { taskHidden: true }
    if (policy === 'routine-placeholder' && isRoutineRedactedPlaceholder(value)) return {}
    if (isRedactedMarkerText(value)) return { taskHidden: true }
    const text = safeDisplayText(value)
    return text ? { task: text } : { taskHidden: true }
  }
  return {}
}

export function taskFieldState(record: Record<string, unknown>, keys: readonly string[]): TaskFields {
  return readTaskFields(record, keys, 'explicit-hidden')
}

export function snapshotTaskFieldState(record: Record<string, unknown>, keys: readonly string[]): TaskFields {
  return readTaskFields(record, keys, 'routine-placeholder')
}

function parseLaunchChild(record: Record<string, unknown>): LaunchChild | null {
  const taskState = taskFieldState(record, ['task'])
  const child: LaunchChild = {
    agent: nonEmptyString(record.agent),
    label: safeSingleLineLabel(record.label),
    task: taskState.task,
    taskHidden: taskState.taskHidden
  }
  if (!child.agent && !child.task && !child.label && !child.taskHidden) return null
  return child
}

/** True only for plain top-level `tasks` args with one parseable child per entry. */
export function isPositionalTaskLaunchArgs(args: unknown): boolean {
  const record = asRecord(args)
  if (!record || !Array.isArray(record.tasks) || record.tasks.length === 0) return false
  for (const field of [
    'action',
    'workflow',
    'workflowScript',
    'args',
    'chain',
    'parallel',
    'concurrency',
    'agent',
    'task',
    'step'
  ]) {
    if (record[field] !== undefined) return false
  }
  if (asRecord(record.options)?.chain !== undefined) return false
  return record.tasks.every(raw => {
    const item = asRecord(raw)
    return item !== null && parseLaunchChild(item) !== null
  })
}

export function parseLaunchChildren(args: unknown): LaunchChild[] {
  const record = asRecord(args)
  if (!record) return []
  const fromList = (list: unknown, keyHint?: (index: number) => string): LaunchChild[] => {
    if (!Array.isArray(list)) return []
    return list.flatMap((raw, index) => {
      const item = asRecord(raw)
      if (!item) return []
      const child = parseLaunchChild(item)
      if (!child) return []
      const hint = keyHint?.(index)
      if (hint) child.keyHint = hint
      return [child]
    })
  }
  if (Array.isArray(record.tasks)) return fromList(record.tasks, index => `task-${index + 1}`)
  if (Array.isArray(record.chain)) {
    // Production workflow scripts key sequential steps as step-N and parallel step items as step-N-M.
    return record.chain.flatMap((raw, stepIndex) => {
      const step = asRecord(raw)
      if (!step) return []
      const number = stepIndex + 1
      if (Array.isArray(step.parallel)) {
        return step.parallel.flatMap((rawItem, itemIndex) => {
          const item = asRecord(rawItem)
          const child = item ? parseLaunchChild(item) : null
          if (!child) return []
          child.keyHint = `step-${number}-${itemIndex + 1}`
          return [child]
        })
      }
      const child = parseLaunchChild(step)
      if (!child) return []
      child.keyHint = `step-${number}`
      return [child]
    })
  }
  const launchArgs = asRecord(record.args)
  if (nonEmptyString(record.workflow)?.toLowerCase() === 'parallel' && Array.isArray(launchArgs?.tasks)) {
    return fromList(launchArgs.tasks, index => `task-${index + 1}`)
  }
  if (Object.hasOwn(record, 'agent') || Object.hasOwn(record, 'task') || Object.hasOwn(record, 'label')) {
    const child = parseLaunchChild(record)
    return child ? [child] : []
  }
  return []
}

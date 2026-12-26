export const BACKGROUND_TASK_NOTIFICATION_TYPE = 'background-task-notification'

export type BackgroundTaskFixture = {
  taskId: string
  taskName?: string
  status: 'completed' | 'failed' | 'cancelled' | 'killed' | 'lost'
  exitCode?: number
  error?: string
  outputFile?: string
  summaryTail?: string
  summary?: string
}

const escapeXml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function backgroundNotificationBlock(task: BackgroundTaskFixture): string {
  const name = task.taskName ?? task.taskId
  const lines = [
    '<background-task-notification>',
    `  <task-id>${task.taskId}</task-id>`,
    `  <task-name>${escapeXml(name)}</task-name>`,
    `  <status>${task.status}</status>`
  ]
  if (task.exitCode !== undefined) lines.push(`  <exit-code>${task.exitCode}</exit-code>`)
  if (task.error !== undefined) lines.push(`  <error>${escapeXml(task.error)}</error>`)
  lines.push(`  <output-file>${escapeXml(task.outputFile ?? `/tmp/tasks/${task.taskId}.output`)}</output-file>`)
  if (task.summaryTail !== undefined) lines.push(`  <summary-tail>${escapeXml(task.summaryTail)}</summary-tail>`)
  lines.push(
    `  <summary>${escapeXml(task.summary ?? `Background task ${JSON.stringify(name)} ${task.status}`)}</summary>`
  )
  lines.push('  <guidance>Do not call bg_status to reconfirm.</guidance>')
  lines.push('</background-task-notification>')
  return lines.join('\n')
}

export function backgroundNotificationContent(tasks: BackgroundTaskFixture[]): string {
  return tasks.map(backgroundNotificationBlock).join('\n\n')
}

export function backgroundLaunchResult(taskId = 'b2aee364b', taskName = 'demo') {
  return {
    content: [
      {
        type: 'text',
        text: `Started background task ${taskName} (${taskId})\nStatus: running\nPID: 123\nOutput: /tmp/tasks/${taskId}.output`
      }
    ],
    details: { fullOutputPath: `/tmp/tasks/${taskId}.output` }
  }
}

export function backgroundNotificationMessage(
  tasks: BackgroundTaskFixture[],
  opts: { details?: unknown; display?: boolean; timestamp?: number } = {}
) {
  const content = backgroundNotificationContent(tasks)
  const first = tasks[0]
  const details =
    opts.details ??
    (first
      ? {
          id: first.taskId,
          name: first.taskName,
          status: first.status,
          outputPath: first.outputFile ?? `/tmp/tasks/${first.taskId}.output`,
          ...(first.exitCode !== undefined ? { exitCode: first.exitCode } : {}),
          ...(first.error !== undefined ? { error: first.error } : {})
        }
      : undefined)
  return {
    role: 'custom',
    customType: BACKGROUND_TASK_NOTIFICATION_TYPE,
    display: opts.display ?? true,
    content,
    ...(details !== undefined ? { details } : {}),
    ...(opts.timestamp !== undefined ? { timestamp: opts.timestamp } : {})
  }
}

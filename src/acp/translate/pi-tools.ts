import type { ToolCallContent, ToolCallLocation, ToolKind } from '@agentclientprotocol/sdk/unstable'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { basename, dirname, isAbsolute, relative, resolve as resolvePath, sep } from 'node:path'

export function getToolPath(args: unknown): string | undefined {
  const record = args as { path?: unknown; file_path?: unknown } | null | undefined
  if (typeof record?.path === 'string') return record.path
  if (typeof record?.file_path === 'string') return record.file_path
  return undefined
}

export function toToolCallTitle(
  toolName: string,
  locations: ToolCallLocation[] | undefined,
  projectCwd: string
): string {
  const path = locations?.[0]?.path
  if (toolName !== 'read' || !path) return toolName

  // Zed renders the title as Markdown. Keep paths literal and on one line.
  const label = (text: string) => text.replace(/[\r\n\t]+/g, ' ').replace(/[\\`*_[\]<>]/g, '\\$&')
  const skill = basename(path) === 'SKILL.md' ? basename(dirname(path)) : undefined
  const rel = relative(projectCwd, path)
  const inside = rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  const displayPath = label(inside ? rel.split(sep).join('/') || '.' : path)
  return skill ? `read skill ${label(skill)} · ${displayPath}` : `read ${displayPath}`
}

export function toToolCallLocations(
  toolName: string,
  args: unknown,
  cwd: string,
  line?: number
): ToolCallLocation[] | undefined {
  let path = getToolPath(args)
  if (!path) return undefined

  if (toolName === 'read') {
    if (!path.trim()) return undefined
    if (path === '~' || path.startsWith('~/')) path = homedir() + path.slice(1)
    else if (path.startsWith('file://')) {
      try {
        path = fileURLToPath(path)
      } catch {
        return undefined
      }
    }
    // pi's offset and ACP's line are both 1-based.
    const offset = (args as { offset?: unknown }).offset
    line = typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0 ? offset : undefined
  }

  const resolvedPath = isAbsolute(path) ? path : resolvePath(cwd, path)
  return [{ path: resolvedPath, ...(typeof line === 'number' ? { line } : {}) }]
}

export function toToolKind(toolName: string): ToolKind {
  switch (toolName) {
    case 'read':
      return 'read'
    case 'write':
    case 'edit':
      return 'edit'
    case 'bash':
      return 'execute'
    default:
      return 'other'
  }
}

export function toolTextContent(text: string): ToolCallContent[] {
  return [{ type: 'content', content: { type: 'text', text } }]
}

export function toolResultToText(result: unknown): string {
  if (!result) return ''

  const details = (result as any)?.details

  // pi's edit tool returns a terse success message in content and the full unified diff in details.diff.
  const diff = details?.diff
  if (typeof diff === 'string' && diff.trim()) {
    return diff
  }

  // pi tool results generally look like: { content: [{type:"text", text:"..."}], details: {...} }
  const content = (result as any).content
  if (Array.isArray(content)) {
    const texts = content
      .map((c: any) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : ''))
      .filter(Boolean)
    if (texts.length) return texts.join('')
  }

  // The bash tool frequently returns stdout/stderr in `details` rather than content blocks.
  const stdout =
    (typeof details?.stdout === 'string' ? details.stdout : undefined) ??
    (typeof (result as any)?.stdout === 'string' ? (result as any).stdout : undefined) ??
    (typeof details?.output === 'string' ? details.output : undefined) ??
    (typeof (result as any)?.output === 'string' ? (result as any).output : undefined)

  const stderr =
    (typeof details?.stderr === 'string' ? details.stderr : undefined) ??
    (typeof (result as any)?.stderr === 'string' ? (result as any).stderr : undefined)

  const exitCode =
    (typeof details?.exitCode === 'number' ? details.exitCode : undefined) ??
    (typeof (result as any)?.exitCode === 'number' ? (result as any).exitCode : undefined) ??
    (typeof details?.code === 'number' ? details.code : undefined) ??
    (typeof (result as any)?.code === 'number' ? (result as any).code : undefined)

  if ((typeof stdout === 'string' && stdout.trim()) || (typeof stderr === 'string' && stderr.trim())) {
    const parts: string[] = []
    if (typeof stdout === 'string' && stdout.trim()) parts.push(stdout)
    if (typeof stderr === 'string' && stderr.trim()) parts.push(`stderr:\n${stderr}`)
    if (typeof exitCode === 'number') parts.push(`exit code: ${exitCode}`)
    return parts.join('\n\n').trimEnd()
  }

  try {
    return JSON.stringify(result, null, 2)
  } catch {
    return String(result)
  }
}

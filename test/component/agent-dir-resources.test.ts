import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'
import { writeFakePiCommand } from '../helpers/fake-pi-command.js'
import { renderMarkdownEscapes } from '../helpers/markdown.js'

type ResourceFixture = {
  root: string
  home: string
  defaultAgent: string
  customAgent: string
  project: string
}

type FixtureOptions = {
  customAgent?: boolean
  quietStartup?: boolean
  update?: { installed: string; latest: string }
}

const posixLiteral = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

// 更新探测有 800ms/2000ms 进程超时；使用轻量 shell 脚本避免并发负载下 Node 启动超时导致用例抖动。
function writeFakeNpm(dir: string, latest: string): void {
  if (process.platform === 'win32') {
    writeFileSync(join(dir, 'npm.cmd'), `@echo off\r\necho ${latest}\r\n`)
    return
  }
  const launcher = join(dir, 'npm')
  writeFileSync(launcher, `#!/bin/sh\nprintf '%s\\n' ${posixLiteral(latest)}\n`)
  chmodSync(launcher, 0o755)
}

function writeFakePiVersion(dir: string, installed: string): string {
  if (process.platform === 'win32') {
    return writeFakePiCommand(
      dir,
      `if (process.argv[2] !== '--version') process.exit(1);
console.log(${JSON.stringify(installed)});
`
    )
  }
  const launcher = join(dir, 'pi')
  writeFileSync(
    launcher,
    `#!/bin/sh\nif [ "$1" != "--version" ]; then exit 1; fi\nprintf '%s\\n' ${posixLiteral(installed)}\n`
  )
  chmodSync(launcher, 0o755)
  return launcher
}

function resourceFixture(t: TestContext, opts: FixtureOptions = {}): ResourceFixture {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-agent-dir-'))
  const home = join(root, 'home')
  const defaultAgent = join(home, '.pi', 'agent')
  const customAgent = join(root, 'custom-agent')
  const project = join(root, '.project')
  const previousEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_ACP_PI_COMMAND: process.env.PI_ACP_PI_COMMAND,
    PI_SKIP_VERSION_CHECK: process.env.PI_SKIP_VERSION_CHECK,
    PI_OFFLINE: process.env.PI_OFFLINE,
    PATH: process.env.PATH
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  const files = [
    [join(project, 'AGENTS.md'), ''],
    [join(defaultAgent, 'extensions', 'default-extension.ts'), ''],
    [join(customAgent, 'extensions', 'custom-extension.js'), '']
  ]
  if (opts.quietStartup !== undefined) {
    files.push([join(project, '.pi', 'settings.json'), JSON.stringify({ quietStartup: opts.quietStartup })])
  }
  for (const [path, content] of files) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  if (opts.customAgent) process.env.PI_CODING_AGENT_DIR = customAgent
  else delete process.env.PI_CODING_AGENT_DIR

  if (opts.update) {
    const bin = join(root, 'bin')
    mkdirSync(bin, { recursive: true })
    const piCommand = writeFakePiVersion(bin, opts.update.installed)
    const npmCommand = join(bin, 'npm')
    writeFakeNpm(bin, opts.update.latest)
    // 首次执行新建的临时脚本可能明显变慢；先预热，使更新探测的进程超时只受真实命令行为影响。
    execFileSync(piCommand, ['--version'], { stdio: 'ignore' })
    execFileSync(npmCommand, [], { stdio: 'ignore' })
    process.env.PI_ACP_PI_COMMAND = piCommand
    process.env.PATH = bin
    delete process.env.PI_SKIP_VERSION_CHECK
    delete process.env.PI_OFFLINE
  } else {
    // Keep startup version checks offline and independent of installed pi/npm binaries.
    process.env.PATH = ''
    delete process.env.PI_ACP_PI_COMMAND
    process.env.PI_SKIP_VERSION_CHECK = '1'
  }
  return { root, home, defaultAgent, customAgent, project }
}

async function runNewSession(t: TestContext, fixture: ResourceFixture) {
  const timers: Array<() => void> = []
  const realSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (!ms) {
      timers.push(() => fn(...args))
      return 0 as unknown as ReturnType<typeof setTimeout>
    }
    return realSetTimeout(fn, ms, ...args)
  })
  const proc = new FakePiRpcProcess()
  t.mock.method(proc, 'getState', async () => ({ thinkingLevel: 'medium' }))
  const emittedStartupInfo: string[] = []
  const session = {
    sessionId: 'startup-session',
    cwd: fixture.project,
    proc,
    setStartupInfo(text: string) {
      emittedStartupInfo.push(text)
    },
    sendStartupInfoIfPending() {},
    announce() {},
    async publishContextUsage() {}
  }
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'sessions', {
    value: {
      async create() {
        return session
      }
    }
  })
  const response = await agent.newSession({ cwd: fixture.project, mcpServers: [] })
  return { response, emittedStartupInfo, timers, conn }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve))
}

const expectedUpdateNotice = (installed: string, latest: string) =>
  `New version available: v${latest} (installed v${installed}). Run: \`npm i -g @earendil-works/pi-coding-agent\`\n`

const startupLine = (...parts: string[]) => `- ${join(...parts)}`

// Regression for the startup resource paths reported in #167.
for (const custom of [false, true]) {
  test(`startup info lists extensions from the ${custom ? 'custom' : 'default'} agent directory`, async t => {
    const fixture = resourceFixture(t, { customAgent: custom })
    const { response, emittedStartupInfo, timers, conn } = await runNewSession(t, fixture)
    const startupInfo = response._meta.piAcp.startupInfo
    assert.ok(startupInfo)
    assert.deepEqual(emittedStartupInfo, [])
    const context = startupInfo.split('## Context\n')[1]?.split('\n## ')[0]?.split('\n')[0]
    assert.equal(context && renderMarkdownEscapes(context), startupLine(fixture.project, 'AGENTS.md'))
    const content = startupInfo.split('## Extensions\n')[1]?.split('\n## ')[0]
    assert.ok(content)
    const items = content
      .split('\n')
      .filter(line => line.startsWith('- '))
      .map(renderMarkdownEscapes)
      .sort()
    assert.deepEqual(items, [
      startupLine(
        custom ? fixture.customAgent : fixture.defaultAgent,
        'extensions',
        custom ? 'custom-extension.js' : 'default-extension.ts'
      )
    ])

    assert.equal(timers.length, 2)
    for (const timer of timers) timer()
    await flush()
    const commandUpdate = conn.updates
      .map(({ update }) => update as any)
      .find(update => update.sessionUpdate === 'available_commands_update')
    assert.ok(commandUpdate)
    assert.equal(
      commandUpdate.availableCommands.some((command: any) => command.name === 'compact'),
      true
    )
  })
}

test(
  'startup chat shows only the update notice while metadata keeps resources',
  { skip: process.platform === 'win32' },
  async t => {
    const fixture = resourceFixture(t, {
      quietStartup: false,
      update: { installed: '1.2.3', latest: '2.0.0' }
    })
    const { response, emittedStartupInfo } = await runNewSession(t, fixture)
    const notice = expectedUpdateNotice('1.2.3', '2.0.0')
    const startupInfo = response._meta.piAcp.startupInfo
    assert.ok(startupInfo)
    assert.ok(startupInfo.includes(notice))
    assert.ok(startupInfo.includes('## Context\n'))
    assert.ok(startupInfo.includes('## Extensions\n'))
    assert.deepEqual(emittedStartupInfo, [notice])
    assert.equal(emittedStartupInfo[0]!.includes('## Context'), false)
    assert.equal(emittedStartupInfo[0]!.includes('## Extensions'), false)
    assert.equal(emittedStartupInfo[0]!.includes(fixture.project), false)
  }
)

test(
  'quiet startup keeps the update notice in metadata and chat without startup resources',
  { skip: process.platform === 'win32' },
  async t => {
    const fixture = resourceFixture(t, {
      quietStartup: true,
      update: { installed: '1.2.3', latest: '2.0.0' }
    })
    const { response, emittedStartupInfo } = await runNewSession(t, fixture)
    const notice = expectedUpdateNotice('1.2.3', '2.0.0')
    assert.equal(response._meta.piAcp.startupInfo, notice)
    assert.deepEqual(emittedStartupInfo, [notice])
    assert.equal(response._meta.piAcp.startupInfo.includes('## Context'), false)
  }
)

test('quiet startup without an update notice suppresses chat and metadata startup info', async t => {
  const fixture = resourceFixture(t, { quietStartup: true })
  const { response, emittedStartupInfo } = await runNewSession(t, fixture)
  assert.equal(response._meta.piAcp.startupInfo, null)
  assert.deepEqual(emittedStartupInfo, [])
})

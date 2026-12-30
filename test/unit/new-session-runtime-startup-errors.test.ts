import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { SessionStore } from '../../src/acp/session-store.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'
import { writeFakePiCommand } from '../helpers/fake-pi-command.js'

function startupFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-startup-failure-'))
  const previousEnv = {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_ACP_PI_COMMAND: process.env.PI_ACP_PI_COMMAND,
    PI_SKIP_VERSION_CHECK: process.env.PI_SKIP_VERSION_CHECK
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  process.env.PI_CODING_AGENT_DIR = root
  process.env.PI_SKIP_VERSION_CHECK = '1'
  process.env.PI_ACP_PI_COMMAND = writeFakePiCommand(
    root,
    `
if (process.argv[2] !== '--version') process.exit(1);
process.on('exit', () => require('node:fs').writeFileSync('probe-exited', ''));
console.log('1.2.3');
`
  )
  return root
}

class FakeSessions {
  closeCalls: string[] = []

  constructor(private readonly session: any) {}

  async create() {
    return this.session
  }

  close(sessionId: string) {
    this.closeCalls.push(sessionId)
  }
}

test('PiAcpAgent: a failed session creation waits for the concurrent version probe', async t => {
  const root = startupFixture(t)
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  const failure = new Error('spawn failed')
  Reflect.set(agent, 'sessions', {
    async create() {
      throw failure
    }
  })
  await assert.rejects(agent.newSession({ cwd: root, mcpServers: [] }), failure)
  assert.ok(existsSync(join(root, 'probe-exited')))
})

test('PiAcpAgent: newSession returns AUTH_REQUIRED when pi reports an auth error after spawn', async t => {
  const conn = new FakeAgentSideConnection()
  const root = startupFixture(t)
  const sessionFile = join(root, 'sessions', 'failed.jsonl')
  const sessionMapPath = join(root, 'session-map.json')

  mkdirSync(join(root, 'sessions'), { recursive: true })
  writeFileSync(
    sessionFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 's-auth',
      timestamp: '2026-05-07T00:00:00.000Z',
      cwd: root
    }) + '\n',
    'utf-8'
  )

  const session = {
    sessionId: 's-auth',
    cwd: root,
    proc: {
      async getAvailableModels() {
        throw new Error('Authentication required: missing key')
      },
      async getState() {
        return { thinkingLevel: 'medium', model: null, sessionFile }
      }
    }
  }

  const sessions = new FakeSessions(session)
  const store = new SessionStore(sessionMapPath)
  store.upsert({ sessionId: 's-auth', cwd: root, sessionFile })
  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = sessions as any
  ;(agent as any).store = store as any

  await assert.rejects(
    () => agent.newSession({ cwd: root, mcpServers: [] } as any),
    (e: any) => e?.code === -32000
  )

  assert.deepEqual(sessions.closeCalls, ['s-auth'])
  assert.equal(existsSync(sessionFile), false)
  assert.equal(store.get('s-auth'), null)
})

test('PiAcpAgent: newSession returns Internal error on non-auth model probe failures after spawn', async t => {
  const conn = new FakeAgentSideConnection()
  const root = startupFixture(t)

  const session = {
    sessionId: 's-internal',
    cwd: root,
    proc: {
      async getAvailableModels() {
        throw new Error('socket hang up')
      },
      async getState() {
        return { thinkingLevel: 'medium', model: null }
      }
    }
  }

  const sessions = new FakeSessions(session)
  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = sessions as any

  await assert.rejects(
    () => agent.newSession({ cwd: root, mcpServers: [] } as any),
    (e: any) => e?.code === -32603 && String(e?.message ?? '').includes('socket hang up')
  )

  assert.deepEqual(sessions.closeCalls, ['s-internal'])
})

for (const failure of ['discovery', 'auth', 'invalid-current', 'inconsistent-current', 'state']) {
  test(`PiAcpAgent: cleans up only the new session after ${failure} configuration failure`, async t => {
    const root = startupFixture(t)
    const sessionFile = join(root, 'failed.jsonl')
    const existingFile = join(root, 'existing.jsonl')
    writeFileSync(sessionFile, 'new session\n')
    writeFileSync(existingFile, 'existing session\n')
    const store = new SessionStore(join(root, 'map.json'))
    store.upsert({ sessionId: 'failed', cwd: root, sessionFile })
    store.upsert({ sessionId: 'existing', cwd: root, sessionFile: existingFile })
    const session = {
      sessionId: 'failed',
      cwd: root,
      proc: {
        async getAvailableModels() {
          return { models: [{ provider: 'test', id: 'model' }] }
        },
        async getState() {
          if (failure === 'state') throw new Error('state read failed')
          return {
            sessionFile,
            thinkingLevel: failure === 'invalid-current' ? '' : failure === 'inconsistent-current' ? 'medium' : 'max'
          }
        },
        async getAvailableThinkingLevels() {
          if (failure === 'discovery') throw new Error('discovery failed')
          if (failure === 'auth') throw new Error('Authentication required: missing key')
          return ['low', 'high', 'max']
        }
      }
    }
    const sessions = new FakeSessions(session)
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    Reflect.set(agent, 'sessions', sessions)
    Reflect.set(agent, 'store', store)
    await assert.rejects(agent.newSession({ cwd: root, mcpServers: [] }), {
      code: failure === 'auth' ? -32000 : -32603
    })
    assert.ok(existsSync(join(root, 'probe-exited')))
    assert.deepEqual(sessions.closeCalls, ['failed'])
    assert.equal(existsSync(sessionFile), false)
    assert.equal(store.get('failed'), null)
    assert.equal(existsSync(existingFile), true)
    assert.equal(store.get('existing')?.sessionFile, existingFile)
    assert.deepEqual(conn.updates, [])
  })
}

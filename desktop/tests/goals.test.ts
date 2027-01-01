import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { defaults } from '../../src/config.js'
import { createAgentService } from '../../src/server/agent-service.js'
import type { Provider } from '../../src/core/types.js'
import { Goals } from '../goals.js'
import type { GoalState } from '../shared.js'

async function fixture(t: TestContext, replies: string[]) {
  const root = await mkdtemp(join(tmpdir(), 'kraken-goals-'))
  const workspace = join(root, 'project'), home = join(root, 'home')
  await mkdir(workspace)
  const events: GoalState[] = []
  let goals: Goals, calls = 0
  const provider: Provider = { name: 'test:goals', async complete(messages, tools, signal) {
    if (messages.at(-1)?.role === 'tool') {
      if (replies[calls - 1] === 'stale' && messages.at(-1)?.toolCallId === 'step-' + calls) {
        return { content: '', toolCalls: [{ id: 'later', name: 'read_file', arguments: '{"path":"missing"}' }] }
      }
      return { content: 'reported' }
    }
    assert.ok(tools.some(t => t.name === 'goal_report'))
    const status = replies[calls++]
    if (status === 'wait') await delay(10000, undefined, { signal })
    if (!status) return { content: 'no report' }
    return { content: '', toolCalls: [{ id: 'step-' + calls, name: 'goal_report', arguments: JSON.stringify({ status: status === 'stale' ? 'continue' : status, reason: 'step ' + calls }) }] }
  } }
  const service = await createAgentService({ workspace, home, config: { ...defaults }, isolated: true, provider,
    hostTools: id => goals.tools(id) })
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }) })
  const { id } = await service.createSession()
  goals = new Goals(service, home, false, (_, state) => events.push(state))
  async function until(check: () => boolean) {
    const end = Date.now() + 5000
    while (!check()) { if (Date.now() > end) assert.fail(JSON.stringify(events)); await delay(10) }
  }
  return { id, service, goals, home, events, calls: () => calls, until }
}

test('only a goal report continues the goal, then detaches and persists verified status', async t => {
  const { id, service, goals, events, until, home } = await fixture(t, ['continue', 'completed'])
  await goals.action(id, 'start', 'test')
  await until(() => events.at(-1)?.status === 'completed')
  assert.deepEqual(events.map(e => e.status), ['active', 'active', 'completed'])
  assert.equal(events.at(-1)?.turns, 2)
  assert.deepEqual(goals.tools(id), [])
  const other = new Goals(service, home, false, () => {})
  assert.deepEqual(await other.get(id), events.at(-1))
  await service.deleteSession(id)
  await assert.rejects(other.get(id))
})

test('a second goal starts and continues while a different session is running', async t => {
  const { id, service, goals, events, calls, until } = await fixture(t, ['wait', 'continue', 'completed'])
  const other = await service.createSession()
  await goals.action(id, 'start', 'wait')
  await until(() => calls() === 1)
  await goals.action(other.id, 'start', 'continue in parallel')
  await until(() => events.at(-1)?.status === 'completed')
  assert.equal((await goals.get(other.id))?.turns, 2)
  assert.equal((await goals.get(id))?.status, 'active')
  await goals.action(id, 'pause')
  await until(() => !service.activity().length)
  assert.equal((await goals.get(other.id))?.status, 'completed')
})

test('pause cancels the owned turn, restart is inert, resume and cancel are explicit', async t => {
  const { id, service, goals, events, calls, until, home } = await fixture(t, ['wait', 'blocked'])
  await goals.action(id, 'start', 'test')
  await until(() => calls() === 1)
  await assert.rejects(goals.action(id, 'start', 'replace'))
  await goals.action(id, 'pause')
  await until(() => !service.activity().length)
  assert.equal((await goals.get(id))?.status, 'paused')
  await writeFile(join(home, 'goals', id + '.json'), JSON.stringify(events[0]))
  assert.equal((await new Goals(service, home, false, () => {}).get(id))?.status, 'paused')
  await goals.action(id, 'resume')
  await until(() => events.at(-1)?.status === 'blocked')
  await goals.action(id, 'cancel')
  assert.equal((await goals.get(id))?.status, 'cancelled')
  await assert.rejects(goals.action(id, 'resume'))
})

test('automatic goals stop at five turns and pause on an unreported answer', async t => {
  const { id, goals, events, calls, until } = await fixture(t, Array(5).fill('continue'))
  await goals.action(id, 'start', 'test')
  await until(() => events.at(-1)?.status === 'paused')
  assert.equal(calls(), 5)
  await goals.action(id, 'resume')
  await until(() => events.at(-1)?.status === 'paused')
  assert.equal(calls(), 6)
  assert.match(events.at(-1)?.reason ?? '', /未报告/)
})

test('work after a progress report invalidates permission to continue', async t => {
  const { id, goals, events, calls, until } = await fixture(t, ['stale'])
  await goals.action(id, 'start', 'test')
  await until(() => events.at(-1)?.status === 'paused')
  assert.equal(calls(), 1)
})

test('Demo does not claim completion for a failed read', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kraken-goals-demo-'))
  const home = join(root, 'home')
  const service = await createAgentService({ workspace: root, home, config: { ...defaults }, isolated: true })
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }) })
  const { id } = await service.createSession()
  const events: GoalState[] = []
  const goals = new Goals(service, home, true, (_, state) => events.push(state))
  await goals.action(id, 'start', '/read missing')
  for (let i = 0; i < 300 && events.length < 2; i++) await delay(10)
  assert.equal((await goals.get(id))?.status, 'blocked')
})

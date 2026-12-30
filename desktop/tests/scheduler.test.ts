import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { HostStore } from '../host-store.js'
import { Scheduler } from '../scheduler.js'
import type { ScheduleInput, ScheduledTask } from '../shared.js'

const input: ScheduleInput = { name: 'Review', prompt: '/files', cadence: { kind: 'interval', minutes: 5 } }
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'kraken-clock-'))
  const data = join(root, 'data')
  const store = new HostStore(data)
  const add = () => {
    const project = join(root, randomUUID())
    mkdirSync(project)
    return store.add(project).workspaceId
  }
  const id = add()
  const now = { value: Date.UTC(2026, 0, 1) }
  const calls: { id: string; sessionId: string; prompt: string }[] = []
  const results: ScheduledTask[] = []
  const busy = new Set<string>()
  const host = {
    serial: (_id: string, action: () => Promise<void>) => action(),
    busy: (id: string) => busy.has(id),
    changed() {},
    finished: (_id: string, task: ScheduledTask) => { results.push(task) },
    async prepare(id: string) {
      const sessionId = randomUUID()
      return { sessionId, async start(prompt: string) {
        // A crash at dispatch must never leave an unclaimed, still-due slot on disk.
        const claimed = new HostStore(data).schedules(id).find(t => t.runs[0]?.sessionId === sessionId)
        assert.equal(claimed?.runs[0]?.status, 'running')
        assert.ok(claimed.nextRun === null || claimed.nextRun > now.value)
        calls.push({ id, sessionId, prompt })
      } }
    },
  }
  const scheduler = new Scheduler(store, host, () => now.value)
  scheduler.start()
  t.after(() => { scheduler.stop(); rmSync(root, { recursive: true, force: true }) })
  return { id, add, scheduler, store, data, host, now, calls, results, busy }
}

test('coalesces missed intervals, waits on busy work, serializes one project and lets others run', async t => {
  const { scheduler, id, add, now, calls, busy } = setup(t)
  const other = add()
  const [first] = scheduler.save(id, input)
  const [second] = scheduler.save(id, { ...input, prompt: '/read hello.txt', cadence: { kind: 'interval', minutes: 7 } })
  scheduler.save(other, input)
  busy.add(id)
  now.value += 1_000_000
  await scheduler.tick()
  assert.deepEqual(calls.map(c => c.id), [other])
  assert.equal(scheduler.list(id)[1].nextRun, first.nextRun)
  await assert.rejects(scheduler.action(id, first.id, 'run'), /正忙/)
  busy.delete(id)
  await Promise.all([scheduler.tick(), scheduler.tick()])
  assert.equal(calls[1].prompt, '/files')
  assert.equal(scheduler.list(id)[1].nextRun, first.nextRun! + 900_000)
  scheduler.finish(id, calls[0].sessionId, 'completed') // another project cannot unlock it
  await scheduler.tick()
  assert.equal(calls.length, 2)
  scheduler.finish(id, calls[1].sessionId, 'completed')
  await scheduler.tick()
  assert.equal(calls[2].prompt, second.prompt)
  scheduler.finish(id, calls[2].sessionId, 'failed')
  assert.equal(scheduler.list(id)[0].runs[0].status, 'failed')
  await scheduler.tick()
  assert.equal(calls.length, 3)
})

test('a queued timer rechecks its deadline and paused state under the workspace lock', async t => {
  const { scheduler, host, id, now, calls } = setup(t)
  const [task] = scheduler.save(id, input)
  now.value = task.nextRun!
  host.serial = async (_, action) => {
    await scheduler.action(id, task.id, 'pause')
    await action()
  }
  await scheduler.tick()
  assert.equal(calls.length, 0)
  assert.equal(scheduler.list(id)[0].nextRun, null)
  const [edited] = scheduler.save(id, { ...input, name: 'Still paused' }, task.id)
  assert.equal(edited.enabled, false)
  now.value += 6700
  const [resumed] = await scheduler.action(id, task.id, 'resume')
  assert.equal(resumed.nextRun, now.value + 300_000)
  now.value += 3000
  assert.equal(scheduler.save(id, input, task.id)[0].nextRun, resumed.nextRun)
})

test('an interrupted one-shot survives restart as interrupted without replay; an unclaimed one fires once', async t => {
  const { scheduler, host, data, id, now, calls } = setup(t)
  const at = now.value + 1500
  const once = { ...input, cadence: { kind: 'once', at } } as const
  assert.throws(() => scheduler.save(id, { ...input, cadence: { kind: 'once', at: now.value } }), /将来/)
  const [one] = scheduler.save(id, once)
  await scheduler.action(id, one.id, 'run')
  assert.equal(scheduler.list(id)[0].enabled, false)
  const [two] = scheduler.save(id, once)
  scheduler.stop()
  now.value += 90_000
  const restart = new Scheduler(new HostStore(data), host, () => now.value)
  try {
    restart.start()
    await restart.tick()
    assert.equal(calls.length, 2)
    const [pending, previous] = restart.list(id)
    assert.equal(previous.runs[0].status, 'interrupted')
    assert.equal(pending.id, two.id)
    assert.equal(pending.nextRun, null)
    restart.finish(id, calls[1].sessionId, 'completed')
    await restart.tick()
    assert.equal(calls.length, 2)
    await assert.rejects(restart.action(id, two.id, 'resume'), /将来/)
    assert.equal(restart.save(id, { ...input, cadence: { kind: 'once', at: now.value + 2000 } }, two.id)[0].enabled, true)
  } finally { restart.stop() }
})

test('manual runs preserve interval phase and history; pausing does not cancel or lose an active run', async t => {
  const { scheduler, id, now, calls, results } = setup(t)
  const [task] = scheduler.save(id, input)
  now.value += 1000
  const [running] = await scheduler.action(id, task.id, 'run')
  assert.equal(running.nextRun, task.nextRun)
  await assert.rejects(scheduler.action(id, task.id, 'delete'), /停止/)
  await assert.rejects(scheduler.action(id, task.id, 'run'), /正忙/)
  assert.throws(() => scheduler.save(id, input, task.id), /结束/)
  await scheduler.action(id, task.id, 'pause')
  scheduler.finish(id, calls[0].sessionId, 'cancelled')
  assert.equal(scheduler.list(id)[0].runs[0].status, 'cancelled')
  for (let i = 1; i <= 11; i++) {
    now.value += 60000
    await scheduler.action(id, task.id, 'run')
    scheduler.finish(id, calls[i].sessionId, 'completed')
  }
  const [paused] = scheduler.list(id)
  assert.equal(paused.nextRun, null)
  assert.equal(paused.runs.length, 10)
  assert.equal(paused.runs[0].startedAt, now.value)
  assert.equal(results.length, 12)
  assert.deepEqual(await scheduler.action(id, task.id, 'delete'), [])
  await assert.rejects(scheduler.action(id, task.id, 'run'), /移除/)
})

test('failed preparation, lost workers and stale replies cannot leave a task running or leak error payloads', async t => {
  const { id, host, scheduler, calls } = setup(t)
  const [task] = scheduler.save(id, input)
  const prepare = host.prepare
  host.prepare = async () => { throw new Error('sensitive data') }
  const [failed] = await scheduler.action(id, task.id, 'run')
  assert.equal(failed.runs[0].status, 'failed')
  assert.doesNotMatch(failed.runs[0].error!, /sensitive data/)
  host.prepare = prepare
  await scheduler.action(id, task.id, 'run')
  scheduler.disconnected(id)
  scheduler.finish(id, calls[0].sessionId, 'completed')
  assert.equal(scheduler.list(id)[0].runs[0].status, 'interrupted')
  host.prepare = async () => ({ sessionId: randomUUID(), async start() { throw new Error('lost acknowledgement') } })
  assert.equal((await scheduler.action(id, task.id, 'run'))[0].runs[0].status, 'interrupted')
})

test('a storage failure prevents dispatch, and forgetting a project stops pending tasks', async t => {
  const { id, store, scheduler, calls, now } = setup(t)
  const [task] = scheduler.save(id, input)
  const save = t.mock.method(store, 'saveSchedules', () => { throw new Error('disk full') })
  await assert.rejects(scheduler.action(id, task.id, 'run'), /disk full/)
  save.mock.restore()
  assert.equal(scheduler.list(id)[0].runs.length, 0)
  store.forget(id)
  now.value += 300_000
  await scheduler.tick()
  assert.equal(calls.length, 0)
})

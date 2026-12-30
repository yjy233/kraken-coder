import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { HostStore } from '../host-store.js'
import { nextRun, validateScheduleInput } from '../schedule-calendar.js'
import type { ScheduledTask } from '../shared.js'

const weekly = { kind: 'weekly' as const, days: [1, 3, 5], time: '09:30' }
const input = { name: '每周检查', prompt: '/files', cadence: weekly }

test('schedule input validates calendar fields and never accepts host-controlled values', () => {
  const submitted = structuredClone(input)
  const validated = validateScheduleInput({ ...submitted, name: '  每周检查 ', prompt: '\n/files  ' })
  submitted.cadence.days.push(6)
  assert.deepEqual(validated, input)
  for (const cadence of [
    { kind: 'once', at: 0 }, { kind: 'interval', minutes: 525600 }, { kind: 'daily', time: '23:59' },
    { kind: 'weekly', days: [0, 6], time: '00:00' },
  ]) assert.deepEqual(validateScheduleInput({ ...input, cadence }).cadence, cadence)
  for (const invalid of [
    null, [], {}, { ...input, name: ' ' }, { ...input, prompt: '\n' }, { ...input, name: 'n'.repeat(81) },
    { ...input, prompt: 'p'.repeat(32001) }, { ...input, prompt: 'cmd\0' }, { ...input, enabled: true },
    { ...input, runs: [] }, { ...input, id: randomUUID() }, { ...input, nextRun: 1 },
  ]) assert.throws(() => validateScheduleInput(invalid))
  for (const cadence of [
    null, {}, { kind: 'unrecognized' }, { kind: 'once', at: '42' }, { kind: 'once', at: NaN },
    { kind: 'once', at: Number.MAX_SAFE_INTEGER }, { kind: 'once', at: Infinity }, { kind: 'once', at: 3.5 },
    { kind: 'interval', minutes: 0 }, { kind: 'interval', minutes: 1.5 }, { kind: 'interval', minutes: 525601 },
    { kind: 'daily', time: '24:00' }, { kind: 'daily', time: '12:60' }, { kind: 'daily', time: '2:00' },
    { kind: 'daily', time: '12:00', days: [0] }, { ...weekly, days: [] }, { ...weekly, days: [1, 1] },
    { ...weekly, days: [7] }, { ...weekly, days: [-1] }, { ...weekly, days: ['1'] }, { ...weekly, days: new Array(3) },
  ]) assert.throws(() => validateScheduleInput({ ...input, cadence }))
})

test('next occurrence is strictly in the future and missed intervals preserve the original phase', () => {
  const once = { kind: 'once', at: 10 } as const
  assert.equal(nextRun(once, 9), 10)
  assert.equal(nextRun(once, 10), null)
  assert.equal(nextRun(once, 11), null)
  const interval = { kind: 'interval', minutes: 5 } as const
  assert.equal(nextRun(interval, 42), 300042)
  assert.equal(nextRun(interval, 25, 42), 42)
  assert.equal(nextRun(interval, 300042, 42), 600042)
  assert.equal(nextRun(interval, 10_000_000_000, 42), 10_000_200_042)
})

test('calendar recurrence uses local wall time across week, month and year boundaries', () => {
  const daily = { kind: 'daily', time: '00:00' } as const
  const midnight = new Date(2027, 0, 1).getTime()
  assert.equal(nextRun(daily, midnight - 1), midnight)
  assert.equal(nextRun(daily, midnight), new Date(2027, 0, 2).getTime())
  const friday = new Date(2027, 0, 1, 9, 30).getTime()
  assert.equal(nextRun(input.cadence, midnight), friday)
  assert.equal(nextRun(input.cadence, friday), new Date(2027, 0, 4, 9, 30).getTime())
  assert.equal(nextRun({ ...weekly, days: [0] }, friday), new Date(2027, 0, 3, 9, 30).getTime())
  assert.equal(nextRun({ ...weekly, days: [5] }, friday), new Date(2027, 0, 8, 9, 30).getTime())
})

test('local DST skips an absent hour and runs only once during a repeated hour', () => {
  const original = process.env.TZ
  try {
    process.env.TZ = 'America/New_York'
    const daily = { kind: 'daily', time: '02:30' } as const
    const gap = Date.parse('2026-03-08T03:30-04:00')
    assert.equal(nextRun(daily, Date.parse('2026-03-08T01:00-05:00')), gap)
    assert.equal(nextRun(daily, gap), Date.parse('2026-03-09T02:30-04:00'))
    const first = Date.parse('2026-11-01T01:30-04:00')
    const repeat = { ...daily, time: '01:30' }
    assert.equal(nextRun(repeat, first - 1), first)
    assert.equal(nextRun(repeat, first), Date.parse('2026-11-02T01:30-05:00'))
  } finally {
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  }
})

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'kraken-schedules-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'data'), project = join(root, 'repo')
  mkdirSync(project)
  const store = new HostStore(data)
  const { workspaceId } = store.add(project)
  const task: ScheduledTask = {
    ...structuredClone(input), id: randomUUID(), enabled: true, nextRun: 1500,
    runs: [{ startedAt: 1234, status: 'running', sessionId: 'active-1' }, { startedAt: 500, status: 'failed', error: '未创建会话' }],
  }
  return { data, store, project, workspaceId, task, file: join(data, 'projects.json') }
}

test('old registries load empty, per-project schedules persist and no live references escape', t => {
  const { data, project, workspaceId, task } = fixture(t)
  const store = new HostStore(data)
  assert.deepEqual(store.schedules(workspaceId), [])
  assert.deepEqual(store.allSchedules(), [])
  mkdirSync(project + '-two')
  const other = store.add(project + '-two')
  const original = structuredClone(task)
  store.saveSchedules(workspaceId, [task])
  task.runs.length = 0
  if (task.cadence.kind === 'weekly') task.cadence.days.push(0)
  store.schedules(workspaceId)[0].prompt = 'changed'
  store.allSchedules()[0].tasks[0].runs[0].status = 'failed'
  assert.deepEqual(store.schedules(workspaceId), [original])
  assert.deepEqual(store.schedules(other.workspaceId), [])
  assert.ok(!('schedules' in store.get(workspaceId)))
  store.setLastSession(workspaceId, 'user-session')
  const reloaded = new HostStore(data)
  assert.deepEqual(reloaded.allSchedules(), [{ workspaceId, tasks: [original] }])
  reloaded.forget(workspaceId)
  const next = new HostStore(data)
  assert.deepEqual(next.allSchedules(), [])
  assert.throws(() => next.schedules(workspaceId))
  assert.throws(() => next.saveSchedules(workspaceId, [original]))
  assert.equal(next.add(project).workspaceId, workspaceId)
  assert.deepEqual(next.schedules(workspaceId), [])
})

test('enumerating schedules does not probe a missing project, dispatch still rechecks its identity', t => {
  const { store, workspaceId, task, project } = fixture(t)
  store.saveSchedules(workspaceId, [task])
  renameSync(project, project + '-moved')
  mkdirSync(project)
  assert.deepEqual(store.allSchedules(), [{ workspaceId, tasks: [task] }])
  assert.throws(() => store.schedules(workspaceId), /目录已移动/)
  assert.throws(() => store.saveSchedules(workspaceId, []), /目录已移动/)
  store.forget(workspaceId)
  assert.deepEqual(store.allSchedules(), [])
  assert.deepEqual(store.schedules(store.add(project).workspaceId), [])
})

test('invalid schedules and histories cannot be saved or silently loaded over a damaged registry', t => {
  const { store, workspaceId, task, file, data } = fixture(t)
  store.saveSchedules(workspaceId, [task])
  const initial = readFileSync(file, 'utf8')
  for (const tasks of [
    null, [null], [task, task], Array.from({ length: 101 }, () => ({ ...task, id: randomUUID() })),
    [{ ...task, id: '../escape' }], [{ ...task, enabled: false }], [{ ...task, enabled: 1 }],
    [{ ...task, nextRun: null }], [{ ...task, nextRun: 'now' }], [{ ...task, approval: 'full-auto' }],
    [{ ...task, cadence: { kind: 'once', at: 20 } }], [{ ...task, runs: new Array(11).fill(task.runs[1]) }],
    [{ ...task, runs: task.runs.slice().reverse() }], [{ ...task, runs: [null] }],
    ...[{ startedAt: -0.5 }, { status: 'unknown' }, { sessionId: '../evil' }, { error: 'e'.repeat(501) },
      { workspaceId }].map(patch => [{ ...task, runs: [{ ...task.runs[0], ...patch }] }]),
  ]) {
    assert.throws(() => store.saveSchedules(workspaceId, tasks as ScheduledTask[]))
    assert.deepEqual(store.schedules(workspaceId), [task])
    const contents = JSON.parse(initial)
    contents.projects[0].schedules = tasks
    const broken = JSON.stringify(contents)
    writeFileSync(file, broken)
    assert.throws(() => new HostStore(data))
    assert.equal(readFileSync(file, 'utf8'), broken)
    writeFileSync(file, initial)
  }
})

test('failed atomic writes retain the prior due time and history', t => {
  const { store, workspaceId, task, file, data } = fixture(t)
  store.saveSchedules(workspaceId, [task])
  renameSync(file, file + '.bak')
  mkdirSync(file)
  assert.throws(() => store.saveSchedules(workspaceId, [{ ...task, enabled: false, nextRun: null, runs: [] }]))
  assert.deepEqual(store.schedules(workspaceId), [task])
  assert.ok(!readdirSync(data).some(name => name.endsWith('.tmp')))
})

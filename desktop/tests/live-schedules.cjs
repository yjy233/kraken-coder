// Exercise the real timer, project worker and renderer with a local Demo project.
const assert = require('node:assert/strict')
const { once } = require('node:events')

module.exports = async function liveSchedules({ run, present, click, until, text, send, capture, idle, win }) {
  const project = () => run('window.kraken.bootstrap().then(data => data.projects[0])')
  const { workspaceId, lastSession } = await project()
  assert.ok(lastSession)
  const api = (method, ...args) => run(`window.kraken.${method}(...${JSON.stringify([workspaceId, ...args])})`)
  const field = async (name, value) => {
    const selector = 'dialog [name="' + name + '"]'
    await until(() => present(selector), selector)
    await run(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)})
      el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
    })()`)
  }
  async function reload() {
    const loaded = once(win().webContents, 'did-finish-load')
    win().reload()
    await loaded
    await until(() => present('.empty .compose textarea:enabled'), 'restore original empty session')
    assert.equal((await project()).lastSession, lastSession)
  }

  await send('/schedule')
  await until(() => present('dialog[aria-label="定时任务"]'), 'schedule command')
  await click('.schedule-add:enabled')
  await field('name', '项目文件巡检')
  await field('prompt', '/files')
  await field('kind', 'interval')
  await field('minutes', '30')
  await capture('schedule-editor')
  await click('dialog button[type=submit]:enabled')
  await until(() => present('.schedule-item[data-enabled=true]'), 'create schedule')
  const [created] = await api('listSchedules')
  assert.equal(created.name, '项目文件巡检')
  assert.deepEqual(created.cadence, { kind: 'interval', minutes: 30 })
  await click('.schedule-edit:enabled')
  await field('minutes', '60')
  await click('dialog button[type=submit]:enabled')
  await until(async () => (await api('listSchedules'))[0]?.cadence.minutes === 60, 'edit interval')
  await click('.schedule-pause:enabled')
  await until(() => present('.schedule-item[data-enabled=false]'), 'pause schedule')
  await reload()
  await click('button[aria-label="定时任务"]:enabled')
  await until(() => present('.schedule-item[data-enabled=false]'), 'restore paused schedule')
  assert.equal((await api('listSchedules'))[0].nextRun, null)
  await click('.schedule-pause:enabled')
  await until(() => present('.schedule-item[data-enabled=true]'), 'resume schedule')

  await click('.schedule-run:enabled')
  await until(() => present('.schedule-item[data-status=completed]'), 'manual run completed')
  await idle()
  const [manual] = await api('listSchedules')
  assert.equal(manual.id, created.id)
  assert.equal(manual.runs.length, 1)
  assert.ok(manual.enabled && manual.nextRun > Date.now())
  const result = manual.runs[0].sessionId
  assert.ok(result && result !== lastSession)
  assert.equal((await project()).lastSession, lastSession, 'background work must not switch sessions')
  await until(() => present('.session-select[title="/files"]'), 'new session visible in sidebar')
  if (!(await present('.schedule-session'))) await click('.schedule-history')
  await capture('schedules')
  await click('.schedule-session:enabled')
  await until(async () => (await text()).includes('calculator.js'), 'scheduled /files result')
  assert.equal((await project()).lastSession, result)
  await click('.session-select[title="新会话"]')
  await until(() => present('.empty .compose textarea:enabled'), 'back to original session')
  await click('button[aria-label="定时任务"]:enabled')
  await click('.schedule-delete:enabled')
  assert.equal((await api('listSchedules')).length, 1, 'delete requires confirmation')
  await click('.schedule-confirm-delete:enabled')
  await until(async () => !(await present('.schedule-item')) && !(await api('listSchedules')).length, 'delete schedule')
  await click('dialog .dialog-title button')
  assert.ok((await api('sessions')).some(s => s.id === result), 'deleting a schedule keeps the session')

  // Hold the project busy with a real scheduled question. A second deadline
  // must wait for the user to stop the first turn, without stealing focus.
  const [question] = await api('saveSchedule', { name: '收集需求', prompt: '/ask',
    cadence: { kind: 'once', at: Date.now() + 500 } })
  await until(() => present('.session-select[title="/ask"] .dot[aria-label="等待回答"]'), 'scheduled question and title')
  assert.equal((await project()).lastSession, lastSession)
  const at = Date.now() + 1000
  const [deadline] = await api('saveSchedule', { name: '单次巡检', prompt: '/files', cadence: { kind: 'once', at } })
  const task = async id => (await api('listSchedules')).find(item => item.id === id)
  await until(() => Date.now() > at + 100, 'second deadline passed')
  assert.equal((await task(deadline.id)).runs.length, 0, 'busy project cannot start another task')
  await click('button[aria-label="定时任务"]:enabled')
  const pending = '.schedule-item[data-id="' + question.id + '"][data-status=running]'
  await click(pending + ' .schedule-history:enabled')
  await click(pending + ' .schedule-session:enabled')
  await until(() => present('.question-card'), 'scheduled question opened from history')
  const asking = (await task(question.id)).runs[0].sessionId
  assert.equal((await project()).lastSession, asking)
  await click('.compose .stop')
  await until(async () => (await task(question.id)).runs[0].status === 'cancelled', 'scheduled run cancelled')
  await until(async () => (await task(deadline.id)).runs[0]?.status === 'completed', 'deadline dispatched after cancellation')
  await idle()
  assert.equal((await project()).lastSession, asking)
  await click('.session-select[title="新会话"]')
  await until(() => present('.empty .compose textarea:enabled'), 'original session selected after deferred run')
  await reload()
  const single = await task(deadline.id)
  assert.equal(single.enabled, false)
  assert.equal(single.nextRun, null)
  assert.equal(single.runs.length, 1)
  assert.ok(single.runs[0].startedAt >= at)
  const timed = single.runs[0].sessionId
  assert.ok(timed && asking && new Set([timed, asking, result, lastSession]).size === 4)
  assert.equal((await api('sessions')).length, 4)

  for (const id of [single.id, question.id]) await api('scheduleAction', id, 'delete')
  for (const sessionId of [result, asking, timed]) {
    await run(`window.kraken.deleteSession(${JSON.stringify({ workspaceId, sessionId })})`)
  }
  await reload()
  assert.equal((await api('sessions')).length, 1)
  console.log('PASS: /schedule, edit, pause, reload, resume, run now, session history, delete, timed question, cancellation and defer until idle')
}

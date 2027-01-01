// Run the real main/preload/worker/renderer without exposing test operations in production.
const { app, dialog, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const { tmpdir } = require('node:os')
const { randomUUID } = require('node:crypto')
const { join } = require('node:path')
const fs = require('node:fs')
const { setTimeout: wait } = require('node:timers/promises')

const root = fs.mkdtempSync(join(tmpdir(), 'kraken-app-test-'))
const data = join(root, 'profile')
const project = join(root, 'calculator')
const proof = randomUUID()
fs.mkdirSync(data)
fs.cpSync(join(__dirname, '../../examples/buggy-calculator'), project, { recursive: true })
fs.writeFileSync(join(project, 'hello.txt'), proof)
fs.writeFileSync(join(project, 'notes.md'), 'TODO 复查计算器边界条件\nFIXME 补上负数用例\n')
fs.writeFileSync(join(project, '.env'), 'KRAKEN_APPROVAL=full-auto\nKRAKEN_PROVIDER=responses\n')
app.setPath('userData', data)
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [project] })
dialog.showErrorBox = (title, error) => { console.error(title, error); app.exit(1) }
const shot = process.env.KRAKEN_SCREENSHOTS
const win = () => BrowserWindow.getAllWindows()[0]
const run = code => win().webContents.executeJavaScript(code, true)
const text = () => run('document.body.innerText')
async function until(fn, label) {
  const start = Date.now()
  while (Date.now() - start < 18000) {
    if (await fn()) return
    await wait(60)
  }
  throw new Error('Timed out: ' + label + '\n' + await text())
}
const present = selector => run('!!document.querySelector(' + JSON.stringify(selector) + ')')
async function click(selector) {
  await until(() => present(selector), selector)
  await run('document.querySelector(' + JSON.stringify(selector) + ').click()')
}
async function capture(name) {
  if (!shot) return
  await wait(300)
  fs.mkdirSync(shot, { recursive: true })
  // Chromium can discard a compositor surface during a window focus change.
  for (let attempt = 0; ; attempt++) {
    try {
      const image = await win().webContents.capturePage()
      fs.writeFileSync(join(shot, name + '.png'), image.resize({ width: 1140 }).toPNG())
      return
    } catch (error) {
      if (error.message !== 'UnknownVizError' || attempt >= 2) throw error
      await wait(200)
    }
  }
}
async function send(message) {
  await until(() => present('.compose textarea:enabled'), 'composer')
  await run(`(() => {
    const el = document.querySelector('.compose textarea:enabled')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el, ${JSON.stringify(message)})
    el.dispatchEvent(new Event('input', {bubbles:true}))
  })()`)
  await click('button.send:not([disabled])')
}
// A final assistant message can arrive before the worker publishes the idle state.
const idle = () => until(() => run('window.kraken.bootstrap().then(({activity}) => !Object.values(activity).flat().length)'), 'idle worker')
async function smoke() {
  await until(() => win() && present('.welcome'), 'welcome')
  assert.equal(await run('typeof require'), 'undefined')
  assert.equal(await run('typeof window.kraken.startTurn'), 'function')
  await capture('welcome')
  await click('.welcome button.open')
  await until(() => present('textarea'), 'project and worker handshake')
  await capture('project')
  await require('./live-schedules.cjs')({ run, present, click, until, text, send, capture, idle, win })
  await require('./live-window.cjs')({ run, present, click, until, text, send, capture, idle })
  await until(async () => (await text()).includes(proof), 'read random marker')
  await capture('read')
  win().reload()
  await wait(350)
  await until(async () => (await text()).includes(proof), 'restored session')
  await click('.policy')
  await click('.checkbox input')
  await click('button[type="submit"]')
  await until(async () => !(await present('dialog')) && await present('textarea'), 'save settings')
  await send('/fix')
  await click('.approval-actions .primary')
  await until(() => present('.approval .patch'), 'pending patch')
  await capture('patch')
  const original = fs.readFileSync(join(project, 'calculator.js'), 'utf8')
  assert.match(original, /a - b/)
  await click('.approval-actions .secondary')
  await until(async () => (await text()).includes('User denied'), 'denial')
  assert.equal(fs.readFileSync(join(project, 'calculator.js'), 'utf8'), original)
  await send('/fix')
  await click('.approval-actions .primary')
  await until(() => present('.approval .patch'), 'second patch')
  await click('.approval-actions .primary')
  await until(async () => (await text()).includes('node --test') && !(await present('.approval .patch')), 'test after patch')
  await click('.approval-actions .primary')
  await until(async () => (await text()).includes('修改后 node --test calculator.test.js 通过'), 'test result')
  assert.match(fs.readFileSync(join(project, 'calculator.js'), 'utf8'), /a \+ b/)
  assert.equal(fs.readFileSync(join(project, '.env'), 'utf8'), 'KRAKEN_APPROVAL=full-auto\nKRAKEN_PROVIDER=responses\n')
  await capture('fixed')
  await click('button.project-add')
  await until(async () => !(await text()).includes(proof) && await present('textarea'), 'new session')
  await send('/agents')
  await until(async () => (await text()).includes('notes.md:2') && (await text()).includes('notes.md:1'), 'child results')
  assert.equal(await run("document.querySelectorAll('.agent-heading').length"), 2)
  await capture('agents')
  await click('.agent-heading')
  await until(() => present('.agent-pane .agent-result'), 'inspect child result')
  const first = await run("document.querySelectorAll('.agent-pane .agent-turn-result').length")
  const tools = await run("document.querySelectorAll('.agent-pane .agent-tools .completed').length")
  await run("document.querySelectorAll('.agent-heading')[1].click()")
  await until(() => run("document.querySelectorAll('.agent-pane .agent-turn-result').length === " + (3 - first)), 'followup history')
  assert.equal(await run("document.querySelectorAll('.agent-pane .agent-tools .completed').length") + tools, 3)
  await click('.agent-pane button[aria-label="关闭子 Agent 详情"]')
  await click('.agent-tabs button:nth-child(2)')
  await until(() => present('.agent-mail .delivered'), 'mailbox')
  assert.equal(await run("document.querySelectorAll('.agent-mail .delivered').length"), 7)
  assert.equal(await present('.agent-mail .pending'), false)
  await capture('mail')
  win().reload()
  await wait(350)
  await until(() => present('.agent-heading'), 'restored agents')
  await click('.agent-tabs button:nth-child(2)')
  assert.equal(await run("document.querySelectorAll('.agent-mail .delivered').length"), 7)
  console.log('PASS: isolated desktop, IPC, session restore, shell, rejection, patch, two agents and seven durable receipts')
  await require('./commands.cjs')({ run, present, click, until, send, capture })
  await require('./questions.cjs')({ run, present, click, until, text, send, capture, idle, win })
  await require('./canvas.cjs')({ run, present, click, until, text, send, capture, idle, win })
  await require('./images.cjs')({ project, run, present, click, until, text, send, capture, idle, win })
  await require('./live-agents.cjs')({ run, present, click, until, text, send, capture, project })
  await idle()
  await require('./live-browser.cjs')({ run, present, click, until, text, send, capture })
  await idle()
  await require('./live-chrome.cjs')({ run, present, click, until, text, send, capture, idle })
  await require('./live-context.cjs')({ run, present, click, until, text, send, capture, idle, win })
  await require('./live-canvas-links.cjs')({ run, present, click, until, text, send, capture, idle, win })
  await require('./live-rich-canvas.cjs')({ run, present, click, until, text, send, capture, idle, win })
  await require('./live-vault.cjs')({ run, present, click, until, text, send, idle, win, root })
  await require('./extensions.cjs')({ root, win, run, present, click, until, text, send, capture, idle })
  await require('./live-global-model.cjs')({ run, present, click, until, text, send, idle, win, root })
}
app.on('web-contents-created', (_, contents) => {
  contents.on('console-message', info => { if (info.level === 'error') console.error(info.message) })
  contents.on('did-fail-load', (_, code, description) => console.error(code, description))
})
// Chromium may finish writing profile files during shutdown.
app.on('will-quit', () => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
require('../build/main.cjs')
app.whenReady().then(smoke).then(() => app.quit()).catch(async error => {
  console.error(error)
  await capture('error').catch(() => {})
  app.exit(1)
})

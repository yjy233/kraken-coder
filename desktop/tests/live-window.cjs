// Verify the window can be changed before the very first message, including in Demo.
const assert = require('node:assert/strict')

module.exports = async function liveWindow({ run, present, click, until, text, send, capture, idle }) {
  const field = 'select[aria-label="最大上下文窗口"]'
  const meter = () => run("document.querySelector('.context-meter')?.innerText")
  const opened = () => until(() => present('dialog[aria-label="上下文窗口"] ' + field + ':focus'), 'focused window setting')
  const select = value => run(`(() => {
    const el = document.querySelector('${field}')
    el.value = ${JSON.stringify(value)}
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  async function save() {
    await click('dialog button[type=submit]')
    await until(async () => !(await present('dialog')) && await present('textarea:not([disabled])'), 'save context settings')
  }

  assert.match(await meter(), /上下文窗口\s*自动/)
  await click('.context-meter')
  await opened()
  assert.equal(await present('dialog select[aria-label="工具权限"]'), false)
  assert.equal(await present('dialog input[type=range]'), false, 'Demo auto uses its character budget')
  await select('chars')
  assert.equal(await run("document.querySelector('dialog input[type=number]').value"), '120000')
  assert.equal(await present('dialog input[type=range]'), false)
  await save()
  assert.match(await meter(), /120,000 字符/)
  await send('/context')
  await opened()
  assert.equal(await run("document.activeElement.value"), 'chars')
  await select('1048576')
  await until(async () => (await text()).includes('838,860 tokens'), '1M token compression threshold')
  await capture('window-settings')
  await save()
  assert.match(await meter(), /1M tokens/)
  await send('/read hello.txt')
  await until(async () => /约 [\d,]+ \/ 1M tokens/.test(await meter()), 'Demo uses configured token window')
  await idle()
  await click('.context-meter')
  await opened()
  assert.equal(await run("document.activeElement.value"), '1048576')
  await select('auto')
  await save()
  assert.match(await meter(), /上下文窗口\s*自动/)
  console.log('PASS: visible context settings, /context, character fallback and Demo 1M token window')
}

// Local model fixture, real Chromium view and actual worker/approval round trip.
const { BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { createServer } = require('node:http')

module.exports = async function checkBrowser({ run, present, click, until, text, send, capture }) {
  const marker = randomUUID(), hidden = randomUUID()
  let auto = false, step = 0, denied = 0, inputRef, buttonRef, failure, base
  const contents = () => BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.webContents)
  const server = createServer(async (req, res) => {
    try {
      if (req.url === '/denied') denied++
      if (req.url === '/page') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        return res.end('<title>Kraken 预览</title><h1>' + marker + '</h1>' +
          '<input placeholder="搜索"><input type="password" value="' + hidden + '"><button>提交</button><p></p>' +
          '<script>document.querySelector("button").onclick=()=>document.querySelector("p").textContent=document.querySelector("input").value</script>')
      }
      if (req.method !== 'POST') return res.writeHead(404).end()
      let raw = ''
      for await (const chunk of req) raw += chunk
      const { messages, tools } = JSON.parse(raw)
      assert.ok(tools.some(t => t.function.name === 'browser'))
      assert.ok(!raw.includes(hidden), 'hidden input values must not be sent to model')
      const reply = messages.at(-1)
      const observation = reply.role === 'tool' ? JSON.parse(reply.content) : null
      let args
      switch (step++) {
        case 0: args = { action: 'navigate', url: base + '/page' }; break
        case 1: {
          assert.equal(observation.ok, true, JSON.stringify(observation))
          const { text, controls } = observation.result
          assert.match(text, new RegExp(marker))
          assert.deepEqual(controls.map(c => c.label), ['搜索', '提交'])
          ;[inputRef, buttonRef] = controls.map(c => c.ref)
          args = { action: 'fill', ref: inputRef, text: '浏览器操作成功' }
          break
        }
        case 2: assert.ok(observation.result.filled); args = { action: 'click', ref: buttonRef }; break
        case 3: assert.ok(observation.result.clicked); args = { action: 'snapshot' }; break
        case 4: assert.match(observation.result.text, /浏览器操作成功/); args = auto ? { action: 'scroll', dy: 30 } : { action: 'navigate', url: base + '/denied' }; break
        case 5: if (auto) assert.ok(observation.result.scrolled); else assert.match(observation.error, /User denied/); break
        default: throw new Error('Unexpected model call')
      }
      const message = args ? { role: 'assistant', content: '', tool_calls: [
        { id: randomUUID(), type: 'function', function: { name: 'browser', arguments: JSON.stringify(args) } },
      ] } : { role: 'assistant', content: auto ? '完全权限浏览器验收通过' : '浏览器验收通过' }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ choices: [{ finish_reason: args ? 'tool_calls' : 'stop', message }] }))
    } catch (error) { failure = error; res.writeHead(500).end() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  base = 'http://127.0.0.1:' + server.address().port
  const set = (selector, value) => run(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
  try {
    await click('.policy')
    await set('dialog select', '3')
    await until(() => present('dialog input[type=url]'), 'custom provider')
    await set('dialog input[type=url]', base + '/v1')
    await set('dialog input[list=catalog]', 'browser-acceptance')
    await click('dialog button[type=submit]')
    await until(async () => !(await present('dialog')) && await present('textarea'), 'browser model')
    await click('button.project-add')
    await until(() => present('textarea:not([disabled])'), 'browser session')
    await send('测试侧边浏览器')
    for (const label of ['打开网页', '填写', '点击', '读取页面', '打开网页']) {
      await until(async () => {
        if (failure) throw failure
        return run("document.querySelector('.approval pre')?.innerText.includes(" + JSON.stringify('浏览器 · ' + label) + ')')
      }, 'browser approval ' + label)
      assert.ok(await present('.browser-pane .approval'))
      if (step === 1) assert.equal(contents(), undefined)
      else assert.ok(contents()?.getVisible(), 'approval keeps the web page visible')
      if (step === 2) await capture('browser-approval')
      await click('.approval-actions .' + (step === 5 ? 'secondary' : 'primary'))
    }
    await until(async () => (await text()).includes('浏览器验收通过'), 'browser result')
    assert.ifError(failure)
    assert.equal(denied, 0)
    await until(() => contents()?.getVisible(), 'visible native browser')
    const page = contents().webContents
    assert.equal(page.getURL(), base + '/page')
    assert.equal(page.session.isPersistent(), false)
    assert.deepEqual(await page.executeJavaScript('[typeof require, typeof window.kraken, document.querySelector("p").innerText]'),
      ['undefined', 'undefined', '浏览器操作成功'])
    assert.equal(await run("document.querySelector('.browser-address input').value"), base + '/page')
    await capture('browser')
    await click('.policy')
    await until(() => !contents()?.getVisible(), 'native view hidden during modal')
    await click('dialog [aria-label="关闭"]')
    await until(() => contents()?.getVisible(), 'native view restored after modal')
    await set('.browser-address input', 'file:///tmp/forbidden')
    await click('.browser-address button')
    await until(() => present('.browser-error'), 'invalid URL rejected')
    assert.equal(page.getURL(), base + '/page')
    await click('button.project-add')
    await until(() => page.isDestroyed(), 'browser closed on session change')
    // The same sequence must now complete without a single permission click.
    await click('.policy')
    await set('dialog select[aria-label="工具权限"]', 'full-auto')
    await click('dialog button[type=submit]')
    await until(async () => !(await present('dialog')) && await present('textarea:not([disabled])'), 'full access settings')
    auto = true
    step = 0
    await send('不逐次审批测试内置浏览器')
    await until(async () => {
      if (failure) throw failure
      assert.equal(await present('.approval'), false)
      return (await text()).includes('完全权限浏览器验收通过')
    }, 'no approvals in full-auto')
    assert.equal(step, 6)
    await click('.policy')
    await set('dialog select[aria-label="工具权限"]', 'ask')
    await click('dialog button[type=submit]')
    await until(async () => !(await present('dialog')) && await present('textarea:not([disabled])'), 'restore ask permissions')
    console.log('PASS: live side browser in ask and full-auto, denial, sandbox, modal and session cleanup')
  } catch (error) { throw failure || error }
  finally { server.closeAllConnections(); server.close() }
}

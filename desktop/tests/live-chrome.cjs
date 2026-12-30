// Exercise the desktop renderer, main/worker IPC and a real, separate Chrome
// process. The model and page are local fixtures. No personal profile is used.
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { existsSync } = require('node:fs')
const { createServer } = require('node:http')
const { homedir } = require('node:os')

module.exports = async function checkChrome({ run, present, click, until, text, send, capture, idle }) {
  if (process.platform !== 'darwin' || !['/Applications', homedir() + '/Applications']
    .some(path => existsSync(path + '/Google Chrome.app/Contents/MacOS/Google Chrome'))) {
    console.log('SKIP: external Chrome acceptance requires Google Chrome on macOS')
    return
  }
  const marker = randomUUID(), password = randomUUID()
  const titles = new Set()
  const checkTitles = async () => {
    await until(() => titles.has('🔵 Kraken · 示例表单') && titles.has('🔵 Kraken · 已提交'), 'controlled tab marker after title change')
    assert.deepEqual([...titles].sort(), ['🔵 Kraken · 示例表单', '🔵 Kraken · 已提交'].sort())
    titles.clear()
  }
  let auto = false, step = 0, denied = 0, pageRequests = 0, input, button, failure, base
  const server = createServer(async (req, res) => {
    try {
      if (req.url.startsWith('/title?')) {
        titles.add(decodeURIComponent(req.url.slice(7)))
        return res.writeHead(204).end()
      }
      if (req.url === '/denied') denied++
      if (req.url === '/page') {
        pageRequests++
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        return res.end('<title>示例表单</title><h1>' + marker + '</h1>' +
          '<input placeholder="输入"><input type="password" value="' + password + '"><button>确定</button><p></p>' +
          '<a href="javascript:void(0)">非网页链接</a><a href="file:///local">本地文件</a>' +
          '<iframe hidden srcdoc="<title>内嵌文档</title>"></iframe>' +
          `<script>
            function report() {
              if (document.title.startsWith('🔵') && document.querySelector('iframe').contentDocument.title === '内嵌文档')
                fetch('/title?' + encodeURIComponent(document.title))
            }
            window.addEventListener('load', report)
            new MutationObserver(report).observe(document.head, {subtree:true, childList:true, characterData:true})
            document.querySelector('button').onclick = () => {
              document.querySelector('p').textContent = document.querySelector('input').value
              document.title = '已提交'
            }
          </script>`)
      }
      if (req.method !== 'POST') return res.writeHead(404).end()
      let raw = ''
      for await (const chunk of req) raw += chunk
      const { messages, tools } = JSON.parse(raw)
      assert.ok(tools.some(t => t.function.name === 'chrome'))
      assert.ok(!raw.includes(password))
      const reply = messages.at(-1)
      const observation = reply.role === 'tool' ? JSON.parse(reply.content) : null
      let args
      switch (step++) {
        case 0: args = { action: 'navigate', url: base + '/page' }; break
        case 1:
          assert.equal(observation.ok, true, JSON.stringify(observation))
          assert.ok(observation.result.untrustedPage && observation.result.text.includes(marker))
          assert.ok(!observation.result.text.includes('🔵 Kraken'), 'tab marker must stay out of page observations')
          assert.deepEqual(observation.result.controls.map(item => item.label), ['输入', '确定'])
          ;[input, button] = observation.result.controls
          args = { action: 'fill', ref: input.ref, text: '外部窗口输入 🐙' }
          break
        case 2: assert.ok(observation.result.filled); args = { action: 'click', ref: button.ref }; break
        case 3: assert.ok(observation.result.clicked); args = { action: 'scroll', dy: 50 }; break
        case 4: assert.ok(observation.result.scrolled); args = { action: 'snapshot' }; break
        case 5:
          assert.match(observation.result.text, /外部窗口输入 🐙/)
          if (!auto) args = { action: 'click', ref: button.ref }
          break
        case 6: assert.match(observation.error, /过期/); args = { action: 'navigate', url: base + '/denied' }; break
        case 7: assert.match(observation.error, /User denied/); break
        default: throw new Error('Unexpected Chrome model call')
      }
      const message = args ? { role: 'assistant', content: '', tool_calls: [
        { id: randomUUID(), type: 'function', function: { name: 'chrome', arguments: JSON.stringify(args) } },
      ] } : { role: 'assistant', content: auto ? '完全权限 Chrome 验证完成' : '外部浏览器验证完成' }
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
  const open = () => present('button.chrome-toggle.active')
  async function savePolicy(policy) {
    await set('dialog select[aria-label="工具权限"]', policy)
    await click('dialog button[type=submit]')
    await until(async () => !(await present('dialog')) && await present('textarea:not([disabled])'), 'Chrome policy ' + policy)
    assert.equal(await run('window.kraken.bootstrap().then(({ projects }) => projects[0].settings.approval)'), policy)
  }
  async function newSession() {
    await click('button.project-add')
    await until(async () => !(await open()) && await present('.empty .compose textarea:not([disabled])'), 'Chrome closed on session change')
  }
  try {
    await idle()
    if (await present('.browser-pane')) await click('button[aria-label="浏览器"]')
    await click('.policy')
    await set('dialog select', '3')
    await until(() => present('dialog input[type=url]'), 'custom Chrome test model')
    await set('dialog input[type=url]', base + '/v1')
    await set('dialog input[list=catalog]', 'external-chrome-test')
    await savePolicy('ask')
    await newSession()
    await send('/chrome')
    await until(open, 'user opens Chrome')
    await click('button.chrome-close:not([disabled])')
    await until(async () => !(await open()), 'user closes Chrome')
    await send('请在外部 Chrome 中测试表单')
    for (const label of ['打开网页', '填写', '点击', '滚动', '读取页面', '打开网页']) {
      await until(async () => {
        if (failure) throw failure
        return run("document.querySelector('.approval pre')?.innerText.includes(" + JSON.stringify('外部 Chrome · ' + label) + ')')
      }, 'Chrome approval ' + label)
      assert.equal(await open(), step !== 1)
      if (step === 1) assert.equal(pageRequests, 0)
      if (step === 2) await capture('chrome-approval')
      await click('.approval-actions .' + (step === 7 ? 'secondary' : 'primary'))
    }
    await until(async () => (await text()).includes('外部浏览器验证完成'), 'Chrome result')
    assert.ifError(failure)
    assert.equal(step, 8)
    assert.equal(pageRequests, 1)
    assert.equal(denied, 0)
    await checkTitles()
    await idle()
    await newSession()
    console.log('PASS: real external Chrome in ask mode, launch, approvals, stale controls, denial and session change')

    // Repeat the five actions in a fresh session with no permission clicks.
    await click('.policy')
    await savePolicy('full-auto')
    auto = true
    step = 0
    await send('测试完全权限下的外部 Chrome 操作')
    await until(async () => {
      if (failure) throw failure
      assert.equal(await present('.approval'), false, 'full-auto Chrome must not prompt')
      return (await text()).includes('完全权限 Chrome 验证完成')
    }, 'Chrome without approvals in full-auto')
    await idle()
    assert.equal(step, 6)
    assert.equal(pageRequests, 2)
    assert.equal(denied, 0)
    assert.ok(await open())
    await checkTitles()
    await newSession()
    await click('.policy')
    await savePolicy('ask')
    console.log('PASS: real external Chrome in full-auto, navigate, fill, click, scroll and snapshot without approvals')
  } catch (error) { throw failure || error }
  finally { server.closeAllConnections(); server.close() }
}

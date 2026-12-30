// Exercise HTML from an actual render_canvas tool call. Only a trusted user
// gesture may move a URL into the separate, session-owned Chromium view.
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer } = require('node:http')

module.exports = async function liveCanvasLinks({ run, present, click, until, text, send, capture, idle, win }) {
  // Use Chromium's own encoders to keep the fixture self-contained.
  const thumbs = await run(`['png', 'webp'].map((format, i) => {
    const canvas = document.createElement('canvas')
    canvas.width = 96; canvas.height = 66
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = i ? '#e4f7f1' : '#e5eafe'
    ctx.fillRect(0, 0, 96, 66)
    ctx.fillStyle = i ? '#298068' : '#506acc'
    ;[20, 32, 24, 41, 48].forEach((height, x) => ctx.fillRect(14 + 14 * x, 56 - height, 9, height))
    return canvas.toDataURL('image/' + format)
  })`)
  const requests = []
  let base, calls = 0, failure
  const server = createServer(async (req, res) => {
    try {
      if (req.url === '/v1/models') return res.end('{"data":[]}')
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        if (req.url !== '/favicon.ico') requests.push(req.url)
        if (!/^\/article\/[12]$/.test(req.url)) return res.writeHead(404).end()
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        return res.end('<title>阅读原文</title><h1>文章 ' + req.url.at(-1) + '</h1>')
      }
      let raw = ''
      for await (const chunk of req) raw += chunk
      const { tools, messages } = JSON.parse(raw)
      assert.ok(tools.some(t => t.function.name === 'render_canvas'))
      const message = { role: 'assistant', content: '' }
      if (++calls === 1) {
        const content = `<style>
          body{padding:34px 40px;background:#f6f8fc;color:#172137;font-family:system-ui}
          h1{margin:0 0 24px}.guard{display:none}.summary{margin:6px 0 0;color:#586784}
          .story{display:block;background:white;padding:24px;border-radius:14px;margin:14px 0;color:#244ea4}
          .headline{font-size:24px;font-weight:600}.thumb{float:right;border-radius:8px}
        </style>
        <h1>工程周报</h1>
        <a class="story" href="${base}/article/1" target="_blank" ping="${base}/ping" onclick="parent.canvasAttack=true">
          <img class="thumb" src="${thumbs[0]}"><div id="first" class="headline">如何验证一次修复</div><p class="summary">从复现失败到确认补丁生效，跟踪一次验证的全过程。</p></a>
        <a class="story" href="${base}/article/2">
          <img class="thumb" src="${thumbs[1]}"><div id="second" class="headline">为工具调用添加回归测试</div><p class="summary">用本地模型和真实浏览器验证权限、执行结果和历史回放。</p></a>
        <a class="guard" href="javascript:parent.canvasAttack=true">无效链接</a><a class="guard" href="file:///not-a-page">本地文件</a>
        <img src="${base}/pixel" onerror="parent.canvasAttack=true"><script>parent.canvasAttack=true</script>`
        const card = { title: '本周精选', format: 'html', content }
        message.tool_calls = [{ id: 'weekly', type: 'function', function: { name: 'render_canvas', arguments: JSON.stringify(card) } }]
      } else {
        assert.equal(calls, 2)
        assert.equal(JSON.parse(messages.at(-1).content).result.rendered, true)
        message.content = '点击文章标题可阅读原文。'
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }] }))
    } catch (error) { failure = error; res.writeHead(500).end() }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  base = 'http://127.0.0.1:' + server.address().port
  const set = (selector, value) => run(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
  const frame = '.canvas-content iframe.canvas-html'
  const view = () => win().contentView.children.find(child => child.webContents)
  async function preview(selector) {
    await until(() => run(`document.querySelector('${selector}')?.contentDocument?.querySelectorAll('a[role=link] .headline').length === 2`), 'two Canvas article links')
    await until(() => run(`(() => {
      const imgs = document.querySelector('${selector}').contentDocument.images
      return imgs.length === 2 && ['png', 'webp'].every((format, i) =>
        imgs[i].src.startsWith('data:image/' + format + ';base64,') && imgs[i].naturalWidth === 96 && imgs[i].clientHeight > 0)
    })()`), 'embedded PNG and WebP thumbnails decoded')
    assert.ok(await run(`(() => {
      const frame = document.querySelector('${selector}'), doc = frame.contentDocument
      return frame.getAttribute('sandbox') === 'allow-same-origin' && doc.querySelectorAll('[role=link]').length === 2 &&
        !doc.querySelector('script, [href], [src]:not(img), [onclick], [onerror], [ping], [target]') && !window.canvasAttack
    })()`), 'inactive HTML, no native navigation or resource URLs')
  }
  async function openArticle(selector, id) {
    win().focus()
    const wc = win().webContents
    wc.focus()
    await until(() => win().isFocused(), 'focus desktop for native click')
    // The 960px preview is scaled independently in the transcript and dialog.
    const point = await run(`(async () => {
      const frame = document.querySelector('${selector}')
      frame.scrollIntoView({ block: 'center', behavior: 'instant' })
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const rect = frame.getBoundingClientRect(), item = frame.contentDocument.getElementById('${id}').getBoundingClientRect()
      const x = Math.round(rect.x + (frame.clientLeft + item.x + item.width / 2) * rect.width / frame.offsetWidth)
      const y = Math.round(rect.y + (frame.clientTop + item.y + item.height / 2) * rect.height / frame.offsetHeight)
      return document.elementFromPoint(x, y) === frame ? { x, y } : null
    })()`)
    assert.ok(point, 'article must be visible and clickable')
    wc.sendInputEvent({ type: 'mouseMove', ...point })
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 })
  }
  async function article(n) {
    const url = base + '/article/' + n
    await until(async () => view()?.getVisible() && view().webContents.getURL() === url &&
      !view().webContents.isLoadingMainFrame() && !(await present('.canvas-dialog[open]')) &&
      await run("document.querySelector('.browser-pane .browser-address input')?.value") === url, 'article ' + n + ' in side browser')
    assert.equal(await view().webContents.executeJavaScript('document.querySelector("h1").innerText'), '文章 ' + n)
    assert.equal(await run('Boolean(window.canvasAttack)'), false)
  }

  try {
    await idle()
    await click('.model')
    await set('dialog select', '3')
    await until(() => present('dialog input[type=url]'), 'Canvas fixture provider')
    await set('dialog input[type=url]', base + '/v1')
    await set('dialog input[list=catalog]', 'canvas-links')
    await click('dialog button[type=submit]')
    await until(async () => !(await present('dialog')) && await present('.compose textarea:enabled'), 'save Canvas provider')
    await click('button.project-add')
    await until(() => present('.empty .compose textarea:enabled'), 'new Canvas session')
    await send('用画布整理本周文章，点击标题阅读原文。')
    await until(async () => {
      if (failure) throw failure
      return (await text()).includes('点击文章标题可阅读原文')
    }, 'Canvas model result')
    await idle()
    await preview(frame)
    await run(`document.querySelector('${frame}').contentDocument.getElementById('first').click()`)
    await capture('canvas-links')
    assert.equal(await present('.browser-pane'), false, 'untrusted synthetic click must not navigate')
    const loaded = once(win().webContents, 'did-finish-load')
    win().reload()
    await loaded
    await preview(frame)
    assert.deepEqual(requests, [], 'neither initial render nor replay may fetch an article or tracking image')
    await openArticle(frame, 'first')
    await article(1)
    assert.deepEqual(requests, ['/article/1'])
    await capture('canvas-article')
    await click('button[aria-label="放大画布"]')
    const expanded = '.canvas-dialog[open] ' + frame
    await preview(expanded)
    await openArticle(expanded, 'second')
    await article(2)
    assert.deepEqual(requests, ['/article/1', '/article/2'])
    await click('.browser-pane button[aria-label="后退"]:enabled')
    await article(1)
    await click('.browser-pane button[aria-label="关闭浏览器"]')
    await until(async () => !view() && !(await present('.browser-pane')), 'close Canvas browser')
    assert.equal(calls, 2, 'opening a card must not call the model')
    console.log('PASS: sandboxed HTML Canvas, inert replay, trusted inline and expanded clicks, browser history')
  } catch (error) { throw failure || error }
  finally { server.closeAllConnections(); server.close() }
}

// Multiple tool calls and assistant fences must build the same widgets on replay.
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer } = require('node:http')

module.exports = async function liveRichCanvas({ run, present, click, until, text, send, capture, idle, win }) {
  await idle()
  const pixel = await run(`(() => {
    const c = document.createElement('canvas'), ctx = c.getContext('2d')
    c.width = 24; c.height = 16
    ctx.fillStyle = '#ecf2fa'; ctx.fillRect(0, 0, 24, 16)
    ctx.fillStyle = '#b8d4e5'; ctx.fillRect(0, 0, 2, 2)
    return c.toDataURL('image/png')
  })()`)
  const unexpected = []
  let calls = 0, failure
  const server = createServer(async (req, res) => {
    try {
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/v1/models') return res.end('{"data":[]}')
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        unexpected.push(req.url)
        return res.writeHead(404).end()
      }
      assert.equal(req.headers.authorization, undefined)
      let raw = ''
      for await (const chunk of req) raw += chunk
      const { tools, messages } = JSON.parse(raw)
      assert.ok(tools.some(t => t.function.name === 'render_canvas'))
      const message = { role: 'assistant', content: '' }
      if (++calls === 1) {
        message.tool_calls = cards.map((card, i) => ({ id: 'rich-' + i, type: 'function',
          function: { name: 'render_canvas', arguments: JSON.stringify(card) } }))
      } else {
        assert.equal(calls, 2)
        const receipts = messages.filter(m => m.role === 'tool')
        assert.equal(receipts.length, cards.length)
        for (const receipt of receipts) assert.ok(JSON.parse(receipt.content).result?.rendered, receipt.content)
        const fence = '```'
        message.content = [fence + 'canvas', JSON.stringify(stack), fence, '',
          fence + 'jsoncanvas', JSON.stringify(graph), fence, '', '路线画布已生成。'].join('\n')
      }
      res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }] }))
    } catch (error) { failure = error; res.writeHead(500).end() }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const cards = [
    { type: 'list', title: '行程', searchable: true, items: [
      { title: '杭州', description: '西湖', url: base + '/hangzhou' }, { title: '苏州', description: '拙政园' }
    ] },
    { type: 'map', title: '城市', markers: [{ name: '杭州', lat: 30.27, lng: 120.15 }, { name: '苏州', lat: 31.3, lng: 120.62 }] },
    { type: 'gallery', title: '照片', images: [{ src: pixel, caption: '西湖' }, { src: pixel, caption: '拙政园' }] },
    { type: 'chart', title: '步数', chartType: 'line', labels: ['周一', '周二', '周三'],
      series: [{ name: '上午', data: [15, 12, 24] }, { name: '下午', data: [22, 26, 20] }] },
    { type: 'table', title: '预算', columns: ['项目', '金额'], rows: [['车票', 120], ['门票', 80]] }
  ]
  const stack = { type: 'stack', title: '出行准备', blocks: [
    { type: 'heading', text: '确认车票' }, { type: 'progress', value: 75 }, { type: 'image', src: pixel }
  ] }
  const graph = {
    nodes: [
      { id: 'bg', type: 'group', x: -30, y: -25, width: 670, height: 290, label: '路线规划', color: '5', background: pixel, backgroundStyle: 'repeat' },
      { id: 'note', type: 'text', x: 0, y: 0, width: 220, height: 100, text: '**行程安排**', color: '4' },
      { id: 'doc', type: 'file', x: 370, y: 0, width: 240, height: 100, file: 'docs/guide.md', subpath: '#路线' },
      { id: 'page', type: 'link', x: 370, y: 140, width: 240, height: 100, url: base + '/guide' }
    ],
    edges: [
      { id: 'guide', fromNode: 'note', toNode: 'doc', fromSide: 'right', toSide: 'left', fromEnd: 'arrow', toEnd: 'arrow', label: '参考', color: '#306692' },
      { id: 'loop', fromNode: 'note', toNode: 'note', fromSide: 'bottom', toSide: 'bottom', toEnd: 'none' }
    ]
  }
  const set = (selector, value) => run(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
  const attr = (selector, name) => run(`document.querySelector('${selector}').getAttribute('${name}')`)
  const count = selector => run(`document.querySelectorAll('${selector}').length`)
  async function widgets() {
    await until(() => present('.kc-graph-bg[data-style=repeat] canvas'), 'tiled group background')
    for (const kind of ['list', 'map', 'gallery', 'chart', 'table', 'stack', 'image', 'graph']) {
      assert.equal(await count('.kc-widget[data-kind=' + kind + ']'), 1, 'one ' + kind + ' widget')
    }
    await until(() => run(`(() => {
      const images = document.querySelectorAll('.kc-photos img')
      return images.length === 3 && [...images].every(i => i.naturalWidth === 24)
    })()`), 'decoded gallery and composite images')
    assert.equal(await run("document.querySelector('.kc-widget[data-kind=stack] progress').value"), 75)
    assert.deepEqual(await run("[...document.querySelectorAll('.kc-graph-node')].map(n => n.dataset.id)"), ['bg', 'note', 'doc', 'page'])
    assert.equal(await run("document.querySelector('.kc-graph-node[data-id=note] strong')?.textContent"), '行程安排')
    assert.ok(await run("document.querySelector('.kc-graph-node[data-id=doc]').textContent.includes('guide.md#路线')"))
    assert.equal(await count('.kc-graph-edge'), 2)
    assert.equal(await run("document.querySelector('.kc-graph-edge-label').textContent"), '参考')
  }
  try {
    await click('[aria-label="打开画布"]')
    await click('.kc-picker .kc-examples button:last-child')
    await until(() => present('.kc-viewer .kc-graph-node strong'), 'Obsidian example')
    await capture('obsidian-example')
    await click('.kc-viewer button[aria-label="关闭预览"]')
    await send('/canvas')
    await click('.kc-picker .kc-examples button:nth-child(3)')
    await until(() => run("document.querySelector('.kc-viewer .kc-photos img')?.naturalWidth > 0"), 'offline sample gallery')
    await click('.kc-picker .kc-examples button:nth-child(2)')
    await until(() => present('.kc-viewer .kc-widget[data-kind=map]'), 'local map example')
    await run(`(() => {
      const input = document.querySelector('.kc-viewer input[type=file]')
      const files = new DataTransfer()
      files.items.add(new File([JSON.stringify(${JSON.stringify(graph)})], 'trip.canvas'))
      input.files = files.files
      input.dispatchEvent(new Event('change'))
    })()`)
    await until(() => present('.kc-viewer .kc-graph-node strong'), 'local .canvas import')
    await capture('local-obsidian')
    await click('.kc-viewer button[aria-label="关闭预览"]')
    assert.equal(calls, 0)
    await click('.model')
    await set('dialog select', '3')
    await until(() => present('dialog input[type=url]'), 'rich Canvas provider')
    await set('dialog input[type=url]', base + '/v1')
    await set('dialog input[list=catalog]', 'rich-canvas-test')
    await click('dialog button[type=submit]')
    await until(async () => !(await present('dialog')) && await present('.compose textarea:enabled'), 'save rich Canvas provider')
    await click('button.project-add')
    await until(() => present('.empty .compose textarea:enabled'), 'new rich Canvas session')
    await send('请用画布规划杭州、苏州的行程。')
    await until(async () => {
      if (failure) throw failure
      return (await text()).includes('路线画布已生成')
    }, 'rich Canvas model result')
    await idle()
    await widgets()
    await click('.kc-entry .kc-open')
    await click('.kc-graph-link')
    assert.equal(await present('.browser-pane'), false, 'synthetic clicks must not navigate')
    const filter = '.kc-widget[data-kind=list] input[type=search]'
    await set(filter, '拙政园')
    assert.equal(await count('.kc-entry:not([hidden])'), 1)
    assert.ok(await run("document.querySelector('.kc-entry:not([hidden])').textContent.includes('苏州')"))
    await set(filter, '')
    assert.equal(await count('.kc-entry:not([hidden])'), 2)
    await click('.kc-geo-place:last-of-type')
    assert.ok(await present('.kc-geo-marker[aria-label="苏州"][aria-pressed=true]'))
    const map = await attr('.kc-geo-ground', 'transform')
    await click('.kc-geo-zoom-in')
    assert.notEqual(await attr('.kc-geo-ground', 'transform'), map)
    await click('.kc-chart-legend button')
    assert.equal(await attr('.kc-chart-legend button', 'aria-pressed'), 'false')
    await click('.kc-table-scroll th:nth-child(2) button')
    assert.equal(await run("document.querySelector('.kc-table-scroll tbody td').textContent"), '门票')
    const fit = await attr('.kc-graph-view', 'viewBox')
    await click('.kc-graph [data-graph-action=in]')
    assert.notEqual(await attr('.kc-graph-view', 'viewBox'), fit)
    await click('.kc-graph [data-graph-action=fit]')
    assert.equal(await attr('.kc-graph-view', 'viewBox'), fit)
    await click('.canvas-card:has(.kc-graph) button[aria-label="放大画布"]')
    await until(() => present('.canvas-dialog[open] .kc-graph-view'), 'expanded graph')
    await capture('canvas-graph')
    await click('.canvas-dialog .canvas-mode button:last-child')
    await until(() => present('.canvas-dialog .canvas-source'), 'graph source')
    assert.ok(await run("document.querySelector('.canvas-dialog .canvas-source').textContent.includes('fromNode')"))
    await click('.canvas-dialog .canvas-mode button:first-child')
    await until(() => present('.canvas-dialog .kc-graph-view'), 'graph preview restored')
    await click('.canvas-dialog button[aria-label="关闭画布"]')
    await until(async () => !(await present('.canvas-dialog')), 'close expanded graph')
    const loaded = once(win().webContents, 'did-finish-load')
    win().reload()
    await loaded
    await widgets()
    assert.equal(calls, 2, 'replay must not call the model')
    assert.deepEqual(unexpected, [], 'cards must not fetch links or images')
    console.log('PASS: interactive Canvas widgets, JSON Canvas, grouped cards, source, expansion and replay')
  } catch (error) { throw failure || error }
  finally { server.closeAllConnections(); server.close() }
}

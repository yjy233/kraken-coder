// Exercise project settings, the actual worker/provider boundary and journal replay.
const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { once } = require('node:events')

module.exports = async function liveContext({ run, present, click, until, text, send, capture, idle, win }) {
  let catalog = 0
  const requests = []
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/v1/models') { catalog++; return res.end('{"data":[]}') }
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push(JSON.parse(raw))
    if (requests.length > 2) {
      const step = requests.length - 2
      const message = step <= 20 ? { role: 'assistant', content: '', tool_calls: [
        { id: 'step-' + step, type: 'function', function: { name: 'list_files', arguments: '{}' } },
      ] } : { role: 'assistant', content: '二十次工具调用已完成' }
      return res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }],
        usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200,
          cost: 0.001, currency: 'USD' } }))
    }
    const message = { role: 'assistant', content: requests.length === 1
      ? '接口有返回用量，可以在输入框下方查看本次请求的明细。' : '本次接口没有返回用量，显示本地估算值。' }
    const usage = requests.length === 1 ? { prompt_tokens: 38_121, completion_tokens: 599, total_tokens: 38_720,
      prompt_tokens_details: { cached_tokens: 32_768, cache_write_tokens: 512 },
      completion_tokens_details: { reasoning_tokens: 145 }, cost: 0.004697, currency: 'USD' } : undefined
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message }], usage }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const set = (selector, value) => run(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
  const effort = 'select[aria-label="推理强度"]', windowSize = 'select[aria-label="最大上下文窗口"]'
  const summary = () => run("document.querySelector('.context-meter > span')?.textContent")
  const details = () => run("document.querySelector('#context-details')?.textContent")
  const totals = () => run("document.querySelector('.billing-panel')?.textContent")
  const badge = () => run("document.querySelector('.billing-button')?.textContent")
  const closeUsage = () => click('dialog:has(.billing-panel) [aria-label=关闭]')
  async function save() {
    await click('dialog button[type=submit]')
    await until(async () => !(await present('dialog')) && await present('textarea:not([disabled])'), 'save model settings')
  }
  try {
    if (await present('.browser-pane')) await click('button[aria-label="浏览器"]')
    await click('.model')
    await set('dialog select', '3')
    await until(() => present(effort), 'online controls')
    await set('dialog input[type=url]', 'http://127.0.0.1:' + server.address().port + '/v1')
    await set('dialog input[list=catalog]', 'context-test')
    await set(effort, 'high')
    await set(windowSize, 'custom')
    await until(() => present('dialog input[type=number]'), 'custom token limit')
    await set('dialog input[type=number]', '100000')
    await until(async () => (await text()).includes('80,000 tokens'), 'custom compression threshold')
    assert.ok(await run(`(() => {
      const save = document.querySelector('dialog button[type=submit]').getBoundingClientRect()
      return save.bottom <= document.querySelector('dialog').getBoundingClientRect().bottom
    })()`))
    await capture('context-custom')
    await save()
    await click('.model')
    assert.equal(await run("document.querySelector('select[aria-label=最大上下文窗口]').value"), 'custom')
    assert.equal(await run("document.querySelector('dialog input[type=number]').value"), '100000')
    await set(windowSize, '131072')
    await set('dialog input[type=range]', '75')
    await until(async () => (await text()).includes('98,304 tokens'), 'manual threshold')
    await capture('context-settings')
    await save()
    await send('查看本次请求的上下文用量')
    await until(async () => (await text()).includes('接口有返回用量'), 'provider response')
    await idle()
    assert.equal(requests[0].reasoning_effort, 'high')
    assert.equal(catalog, 0)
    assert.equal(await summary(), '38,720 / 128K tokens · 30%')
    assert.match(await details(), /接口返回.*38,121 \/ 599.*98,304 tokens.*推理强度高/)
    assert.equal(await badge(), '会话 $0.004697命中 86%')
    await capture('usage-summary')
    await click('.billing-button')
    assert.match(await totals(), /费用\$0\.004697.*命中率86%.*模型请求1 次.*推理 tokens145.*32,768 \/ 5,353.*写入 tokens512/)
    await capture('usage-billing')
    await closeUsage()
    // Opening the separate Chrome app can leave this test window in the
    // background. Electron only dispatches mouse events to the focused window.
    require('electron').app.focus({ steal: true })
    win().focus()
    const wc = win().webContents
    await until(() => win().isFocused(), 'focused desktop window')
    await until(async () => {
      const pos = await run("(() => { const r = document.querySelector('.context-meter').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()")
      wc.sendInputEvent({ type: 'mouseMove', ...pos })
      return run("document.querySelector('.context-meter').matches(':hover') && getComputedStyle(document.querySelector('#context-details')).display !== 'none'")
    }, 'meter tooltip')
    await capture('context-usage')
    const reloaded = once(wc, 'did-finish-load')
    win().reload()
    await reloaded
    await until(async () => await summary() === '38,720 / 128K tokens · 30%', 'restored usage')
    assert.equal(await badge(), '会话 $0.004697命中 86%')
    assert.equal(requests.length, 1, 'viewing the bill and replaying it must be local')
    await click('.context-meter')
    await until(() => present('dialog[aria-label="上下文窗口"] select[aria-label="最大上下文窗口"]:focus'), 'focused online window setting')
    assert.equal(await run("document.querySelector('select[aria-label=推理强度]').value"), 'high')
    assert.equal(await run("document.querySelector('select[aria-label=最大上下文窗口]').value"), '131072')
    assert.equal(await run("document.querySelector('dialog input[type=range]').value"), '75')
    await set('dialog input[type=range]', '50')
    await until(async () => (await text()).includes('65,536 tokens'), 'changed threshold')
    await save()
    assert.match(await details(), /上次请求压缩阈值98,304 tokens.*当前压缩比例50%/)
    await click('.context-meter')
    await set(windowSize, 'custom')
    await set('dialog input[type=number]', '1000000')
    await until(async () => (await text()).includes('500,000 tokens'), 'precise custom threshold')
    await capture('context-dialog')
    await set(effort, 'auto')
    await set(windowSize, 'auto')
    await save()
    await send('如果接口没有返回用量呢？')
    await until(async () => (await text()).includes('本次接口没有返回用量'), 'estimated usage')
    await idle()
    assert.equal(catalog, 1)
    assert.equal(requests[1].reasoning_effort, undefined)
    assert.match(await summary(), /^约 [\d,]+ tokens · 字符 /)
    assert.match(await details(), /未识别窗口.*本地估算.*120,000/)
    assert.match(await badge(), /\$0\.004697（部分）.*86%（部分）/)
    await send('/usage')
    await until(() => present('dialog .billing-panel'), 'local usage command')
    assert.match(await totals(), /模型请求2 次.*本地估算用量1 \/ 2 次.*返回费用的请求1 \/ 2 次/)
    await click('.billing-scopes button:nth-child(2)')
    assert.match(await totals(), /费用未返回.*命中率未返回.*模型请求1 次/)
    await closeUsage()
    assert.equal(requests.length, 2, 'slash command must not send another request')
    console.log('PASS: model effort, manual window, API usage, tooltip, replay and auto fallback')
    await send('继续超过旧版的步数上限')
    await until(async () => (await text()).includes('二十次工具调用已完成'), 'cross the old sixteen-step cap')
    await idle()
    assert.equal(requests.length, 23)
    assert.equal(requests.at(-1).messages.filter(m => m.role === 'tool').length, 20)
    assert.match(await details(), /本轮模型步数21 \/ 2,000/)
    await click('.billing-button')
    assert.match(await totals(), /已知费用\$0\.025697（部分）.*模型请求23 次.*返回费用的请求22 \/ 23 次/)
    await click('.billing-scopes button:nth-child(2)')
    assert.match(await totals(), /费用\$0\.021.*缓存命中率80%.*模型请求21 次.*总 tokens22,050.*16,800 \/ 4,200/)
    await click('.billing-scopes button:nth-child(3)')
    assert.match(await totals(), /费用\$0\.001.*模型请求1 次.*800 \/ 200/)
    await closeUsage()
    console.log('PASS: session, turn and request cost, weighted cache hits, missing telemetry, local /usage and replay')
    console.log('PASS: desktop worker passed step 16, executed 20 tools and finished on step 21 of 2000')
  } finally { server.closeAllConnections(); server.close() }
}

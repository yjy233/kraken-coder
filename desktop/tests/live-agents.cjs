// Drive the real Compatible adapter and Chromium controls without a network account.
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { createServer } = require('node:http')
const fs = require('node:fs')
const { join } = require('node:path')

module.exports = async function checkAgentControls({ run, present, click, until, text, send, capture, project }) {
  const marker = randomUUID()
  const patch = '*** Begin Patch\n*** Update File: notes.md\n@@\n-TODO 复查计算器边界条件\n+ready\n*** End Patch'
  const call = (name, args) => ({ role: 'assistant', content: '', tool_calls: [
    { id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] })
  const reply = content => ({ role: 'assistant', content })
  const wait = () => call('wait_agent', { timeout_ms: 30000 })
  let attempts = 0, error, childStream, secondStream
  const chunk = (res, delta, finish_reason = null) => res.write('data: ' +
    JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n')
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') return res.writeHead(404).end()
      let raw = ''
      for await (const chunk of req) raw += chunk
      const { messages, tools } = JSON.parse(raw)
      assert.ok(tools.some(t => t.function.name === 'spawn_agent'))
      assert.ok(messages.every(m => !m.agentMail && !m.agentInputId))
      assert.equal(req.headers.authorization, undefined)
      const child = messages[0].content.includes('[Kraken subagent /root/reviewer]')
      const last = messages.at(-1)
      let message
      if (last.content === '并行核对文件') {
        secondStream = res
        res.setHeader('Content-Type', 'text/event-stream')
        chunk(res, { content: '正在核对另一条会话' })
        return
      } else if (child) {
        if (last.content === '等待补充说明') message = wait()
        else if (last.content.includes(marker)) {
          childStream = res
          res.setHeader('Content-Type', 'text/event-stream')
          chunk(res, { reasoning_content: '检查补充说明' })
          chunk(res, { content: '已收到' })
          return
        }
        else if (last.content === '申请修改') message = call('apply_patch', { patch })
        else throw new Error('Unexpected child request')
      } else if (!attempts++) message = call('spawn_agent', { name: 'reviewer', task: '等待补充说明', role: 'worker' })
      else if (last.content.includes('"kind":"cancelled"')) message = reply('已停止子任务，未写入文件')
      else message = wait()
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }] }))
    } catch (e) { error = e; res.writeHead(500).end() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const set = (selector, value) => run(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
  async function contact(value) {
    await click('.agent-controls button:first-child')
    await set('.agent-note textarea', value)
    await click('.agent-submit:not([disabled])')
  }
  try {
    await click('.policy')
    await until(() => present('dialog select'), 'provider selection')
    await set('dialog select', '3')
    await until(() => present('dialog input[type=url]'), 'base URL')
    await set('dialog input[type=url]', 'http://127.0.0.1:' + server.address().port + '/v1')
    await set('dialog input[list=catalog]', 'agent-acceptance')
    await click('dialog button[type=submit]')
    await until(async () => !(await present('dialog')) && await present('button.project-add'), 'compatible provider')
    await click('button.project-add')
    await until(async () => !(await present('.agent-card')) && await present('textarea'), 'new model session')
    await send('审查项目，等待补充说明')
    await until(() => present('.agent-status.waiting'), 'child waiting')
    await click('.agent-heading')
    await until(() => present('.agent-pane .agent-tools'), 'open live child')
    await contact(marker)
    const paneText = selector => run(`document.querySelector('.agent-pane ${selector}')?.textContent`)
    await until(async () => await paneText('.agent-output.streaming') === '已收到', 'live child prefix')
    assert.equal(await paneText('.agent-reason p'), '检查补充说明')
    await click('.agent-tools summary')
    await until(async () => (await paneText('.agent-tools details[open]'))?.includes('30000'), 'tool arguments')
    await capture('agent-streaming')
    await click('button.project-add')
    await until(() => present('.empty .compose textarea:enabled'), 'second session')
    assert.equal(await present('.agent-pane'), false)
    await send('并行核对文件')
    await until(async () => (await text()).includes('正在核对另一条会话'), 'concurrent response')
    await until(() => run('document.querySelectorAll(".session-select .dot").length === 2'), 'two live sidebar indicators')
    await capture('parallel-sessions')
    const select = async title => {
      const selector = '.session-select[title="' + title + '"]'
      await click(selector)
      await until(() => present(selector + '[aria-current=page]'), 'switch to ' + title)
    }
    await select('审查项目，等待补充说明')
    if (!await present('.agent-pane')) await click('.agent-heading')
    await until(async () => await paneText('.agent-output.streaming') === '已收到', 'restore child prefix')
    assert.ok(!(await text()).includes('正在核对另一条会话'))
    chunk(childStream, { content: '补充' })
    await until(async () => await paneText('.agent-output.streaming') === '已收到补充', 'second child delta')
    await select('并行核对文件')
    await until(async () => (await text()).includes('正在核对另一条会话'), 'restore root prefix')
    await click('button.stop')
    await until(async () => secondStream.destroyed && !(await present('button.stop')), 'cancel second session')
    await select('审查项目，等待补充说明')
    if (!await present('.agent-pane')) await click('.agent-heading')
    await until(async () => await paneText('.agent-output.streaming') === '已收到补充', 'independent cancellation')
    chunk(childStream, { content: '说明' }, 'stop')
    childStream.end('data: [DONE]\n\n')
    await until(() => present('.agent-heading .agent-status.completed'), 'child delivered')
    assert.match(await paneText('.agent-result'), /已收到补充说明/)
    assert.equal(await present('.agent-output.streaming'), false)
    await contact('申请修改')
    await until(() => present('.approval .patch'), 'worker needs approval')
    assert.equal(await run("document.querySelector('.approval-agent').textContent"), '/root/reviewer')
    await capture('child-approval')
    await click('.agent-stop')
    await until(async () => (await text()).includes('已停止子任务，未写入文件'), 'root received cancellation')
    assert.equal(await present('.approval'), false)
    assert.match(fs.readFileSync(join(project, 'notes.md'), 'utf8'), /^TODO/)
    assert.ifError(error)
    await click('.agent-heading')
    await until(() => present('.agent-pane .agent-turn-result'), 'prior execution stays inspectable')
    await click('.agent-pane button[aria-label="关闭子 Agent 详情"]')
    console.log('PASS: concurrent chats, independent stop, streaming child pane, resume prefixes, followup, approval and cancellation')
  } catch (e) { throw error || e }
  finally { server.closeAllConnections(); server.close() }
}

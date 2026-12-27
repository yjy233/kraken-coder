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
  let attempts = 0, error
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
      if (child) {
        if (last.content === '等待补充说明') message = wait()
        else if (last.content.includes(marker)) message = reply('已收到补充说明')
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
    await contact(marker)
    await until(() => present('.agent-status.completed'), 'child delivered')
    await contact('申请修改')
    await until(() => present('.approval .patch'), 'worker needs approval')
    assert.equal(await run("document.querySelector('.approval-agent').textContent"), '/root/reviewer')
    await capture('child-approval')
    await click('.agent-stop')
    await until(async () => (await text()).includes('已停止子任务，未写入文件'), 'root received cancellation')
    assert.equal(await present('.approval'), false)
    assert.match(fs.readFileSync(join(project, 'notes.md'), 'utf8'), /^TODO/)
    assert.ifError(error)
    console.log('PASS: local Compatible endpoint, live message, followup, attributed approval, interrupt and cancellation report')
  } catch (e) { throw error || e }
  finally { server.closeAllConnections(); server.close() }
}

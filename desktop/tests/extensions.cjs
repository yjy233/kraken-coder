// Run against a throwaway project and a local Compatible endpoint. Only native dialogs are stubbed.
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const fs = require('node:fs')
const { createServer } = require('node:http')
const { join } = require('node:path')
const { dialog } = require('electron')

module.exports = async function checkExtensions({ root, win, run, present, click, until, text, send, capture, idle }) {
  const project = join(root, 'workspace'), extra = join(root, 'personal'), plugin = join(root, 'team-qa')
  const skillBody = randomUUID(), hookBody = randomUUID(), mcpBody = randomUUID(), privateValue = randomUUID()
  function skill(root, name, body) {
    const dir = join(root, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Check ' + name + '\n---\n' + body)
  }
  skill(join(project, '.agents/skills'), 'workspace-check', 'Project skill')
  skill(extra, 'personal-check', 'Personal skill')
  skill(join(plugin, 'skills'), 'review', skillBody)
  const write = (name, data) => fs.writeFileSync(join(plugin, name), JSON.stringify(data))
  write('plugin.json', { $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'team-qa', version: '1.0.0' })
  fs.mkdirSync(join(plugin, 'hooks'))
  write('hooks/hooks.json', { hooks: { UserPromptSubmit: [{ hooks: [{
    type: 'command', command: 'touch hook-started && echo ' + hookBody,
  }] }] } })
  write('mcp.json', { mcpServers: { local: { command: process.env.npm_node_execpath || 'node', args: ['server.cjs'], env: { PRIVATE: privateValue } } } })
  fs.writeFileSync(join(plugin, 'server.cjs'), `
    require('node:fs').writeFileSync('../mcp-started', 'yes')
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line)
      if (!id) return
      const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} } }
        : { content: [{ type: 'text', text: params.name + ' ' + ${JSON.stringify(mcpBody)} }] }
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })`)

  let calls = 0, failure
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(404).end()
    try {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const { messages, tools } = JSON.parse(raw)
      const last = messages.at(-1)
      assert.ok(!raw.includes(privateValue))
      const hasMcp = tools.some(t => t.function.name === 'mcp_call_tool')
      const message = { role: 'assistant', content: '' }
      if (++calls === 1) {
        assert.ok(hasMcp)
        assert.ok(last.content.includes('$team-qa:review') && last.content.includes(skillBody) && last.content.includes(hookBody))
        message.tool_calls = [{ id: randomUUID(), type: 'function', function: {
          name: 'mcp_call_tool', arguments: JSON.stringify({ server: 'team-qa:local', tool: 'check' }),
        } }]
      } else if (calls === 2) {
        assert.equal(JSON.parse(last.content).result.content[0].text, 'check ' + mcpBody)
        message.content = '扩展调用通过'
      } else {
        assert.equal(calls, 3)
        assert.ok(!hasMcp && !messages[0].content.includes('team-qa:review'))
        assert.equal(last.content, '$team-qa:review 停用测试')
        message.content = '插件已停用'
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }] }))
    } catch (error) { failure = error; res.writeHead(500).end() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const originalPicker = dialog.showOpenDialog, originalConfirm = dialog.showMessageBox
  let confirmations = 0
  dialog.showOpenDialog = async (...args) => {
    const folder = { 打开本地项目: project, 添加技能目录: extra, 添加本地插件: plugin }[args.at(-1).title]
    assert.ok(folder)
    return { canceled: false, filePaths: [folder] }
  }
  dialog.showMessageBox = async (...args) => {
    const { message, detail, defaultId, cancelId } = args.at(-1)
    assert.ok(message.includes('team-qa') && detail.includes(plugin) && detail.includes('MCP'))
    assert.equal(defaultId, cancelId)
    return { response: confirmations++ ? 1 : 0 }
  }
  const set = (selector, value) => run(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
  const draft = () => run("document.querySelector('.compose textarea').value")
  const inventory = name => run(`window.kraken.bootstrap().then(({ projects }) =>
    window.kraken.extensions(projects.find(p => p.name === ${JSON.stringify(name)}).workspaceId))`)
  const source = '.extension-source[data-name="team-qa"]'
  const close = () => click('dialog .dialog-title button:enabled')
  try {
    await click('button[aria-label="添加项目"]:enabled')
    await until(() => present('.intro [title$="/workspace"]'), 'isolated project')
    await send('/skills')
    await until(() => present('.skill-choice[data-skill="workspace-check"]'), 'workspace discovery')
    const folder = join(project, '.agents/skills')
    fs.writeFileSync(join(folder, 'workspace-check/SKILL.md'), 'broken frontmatter')
    await click('.refresh-extensions:enabled')
    await until(() => present('.extension-alerts'), 'invalid skill diagnostics')
    assert.equal(await present('.skill-choice[data-skill="workspace-check"]'), false)
    skill(folder, 'workspace-check', 'Updated project skill')
    await click('.refresh-extensions:enabled')
    await until(() => present('.skill-choice[data-skill="workspace-check"]'), 'refresh corrected skill')
    assert.equal(await present('.extension-alerts'), false)
    await click('.add-skill:enabled')
    await until(async () => (await inventory('workspace')).skills.some(s => s.name === 'personal-check'), 'external skill root')
    await click('.skills-tab:enabled')
    await click('.skill-choice[data-skill="personal-check"]')
    await until(async () => (await draft()).trim() === '/skill personal-check', 'Demo skill command')
    await click('button.send:not([disabled])')
    await until(async () => (await text()).includes('Personal skill'), 'read external SKILL.md')
    await idle()
    await send('/plugins')
    await click('.add-plugin:enabled')
    await until(async () => confirmations === 1 && await present('.add-plugin:enabled'), 'plugin trust cancelled')
    assert.ok(!(await inventory('workspace')).sources.some(s => s.kind === 'plugin'))
    await click('.add-plugin:enabled')
    await until(() => present(source), 'trusted plugin')
    const catalog = await inventory('workspace')
    assert.deepEqual(catalog.plugins[0].hookEvents, ['UserPromptSubmit'])
    assert.deepEqual(catalog.plugins[0].mcpServers, ['local'])
    assert.ok([privateValue, hookBody, skillBody].every(value => !JSON.stringify(catalog).includes(value)))
    assert.deepEqual((await inventory('calculator')).sources, [])
    const { projects } = await run('window.kraken.bootstrap()')
    const projectId = name => projects.find(p => p.name === name).workspaceId
    const pluginId = catalog.sources.find(s => s.kind === 'plugin').id
    const disable = name => run(`window.kraken.changeExtension('${projectId(name)}', '${pluginId}', 'disable')`)
    await assert.rejects(disable('calculator'), /无效的扩展操作/)
    await capture('extensions')
    await close()

    // Saving settings restarts the project worker. Check that the grants survive this and a renderer reload.
    await click('.policy')
    await set('dialog select', '3')
    await until(() => present('dialog input[type=url]'), 'custom provider')
    await set('dialog input[type=url]', 'http://127.0.0.1:' + server.address().port + '/v1')
    await set('dialog input[list=catalog]', 'extensions-test')
    await click('dialog .checkbox input')
    await click('dialog button[type=submit]')
    await until(async () => !(await present('dialog')) && (await text()).includes('extensions-test'), 'restart worker')
    const loaded = once(win().webContents, 'did-finish-load')
    win().reload()
    await loaded
    await click('.extensions-trigger:enabled')
    await until(() => present('.skill-choice[data-skill="personal-check"]'), 'reloaded sources')
    await capture('skills')
    await click('.skill-choice[data-skill="team-qa:review"]')
    await until(async () => (await draft()).trim() === '$team-qa:review', 'insert plugin skill')
    await set('.compose textarea', '请检查 $team-qa:rev')
    await until(() => present('.command-menu [data-skill="team-qa:review"]'), 'matching plugin skill')
    const key = (key, isComposing) => run(`document.querySelector('.compose textarea').dispatchEvent(
      new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, isComposing: ${isComposing}, bubbles: true }))`)
    await key('Enter', true)
    assert.equal(await draft(), '请检查 $team-qa:rev')
    await key('Tab', false)
    await until(async () => (await draft()).trim() === '请检查 $team-qa:review', 'complete plugin mention')
    await click('button.send:not([disabled])')
    const approval = label => until(() => {
      if (failure) throw failure
      return run(`document.querySelector('.approval pre')?.innerText.includes(${JSON.stringify(label)})`)
    }, label)
    await approval('team-qa / UserPromptSubmit')
    await assert.rejects(disable('workspace'), /任务|审批/)
    assert.equal(fs.existsSync(join(project, 'hook-started')), false)
    await click('.approval-actions .primary')
    await approval('MCP team-qa:local')
    assert.ok(fs.existsSync(join(project, 'hook-started')))
    assert.equal(fs.existsSync(join(root, 'mcp-started')), false)
    await click('.approval-actions .primary')
    await until(async () => (await text()).includes('扩展调用通过'), 'local MCP result')
    assert.ok(fs.existsSync(join(root, 'mcp-started')))
    await idle()
    await send('/plugins')
    await click(source + ' .toggle-source:enabled')
    await until(async () => !(await inventory('workspace')).plugins.length, 'disable plugin')
    await close()
    await send('$team-qa:review 停用测试')
    await until(async () => (await text()).includes('插件已停用'), 'disable applies on next turn')
    await idle()
    await send('/plugins')
    await click(source + ' .toggle-source:enabled')
    await until(async () => (await inventory('workspace')).plugins.length === 1, 'enable again')
    assert.equal(confirmations, 3)
    await click(source + ' .remove-source:enabled')
    await click('.confirm-remove:enabled')
    await until(async () => !(await inventory('workspace')).sources.some(s => s.kind === 'plugin'), 'remove local plugin')
    assert.ok(fs.existsSync(join(plugin, 'plugin.json')))
    await close()
    console.log('PASS: project and personal skills, plugin trust, isolation, reload, mentions, hook/MCP approvals, disable, enable and remove')
  } catch (error) { throw failure || error }
  finally {
    dialog.showOpenDialog = originalPicker
    dialog.showMessageBox = originalConfirm
    server.closeAllConnections()
    server.close()
  }
}

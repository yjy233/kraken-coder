// Real project switches, worker requests and renderer settings. Nothing leaves loopback.
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { mkdirSync, readFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { join } = require('node:path')
const { dialog, safeStorage } = require('electron')

module.exports = async function liveGlobalModel({ run, present, click, until, text, send, idle, win, root }) {
  const first = randomUUID(), local = randomUUID(), rotated = randomUUID()
  const originalPicker = dialog.showOpenDialog, originals = Object.getOwnPropertyDescriptors(safeStorage)
  const records = new Map()
  const cipher = {
    async isAsyncEncryptionAvailable() { return true },
    async encryptStringAsync(value) {
      const handle = randomUUID()
      records.set(handle, value)
      return Buffer.from(handle)
    },
    async decryptStringAsync(data) {
      const result = records.get(data.toString())
      if (!result) throw new Error('Unknown test credential')
      return { result, shouldReEncrypt: false }
    },
  }
  const calls = [], catalog = []
  let holdReply
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/v1/models' || req.url === '/other/models') {
      catalog.push(req.headers.authorization)
      return res.end('{"data":[{"id":"shared-model"}]}')
    }
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') return res.writeHead(404).end()
    let raw = ''
    for await (const chunk of req) raw += chunk
    calls.push({ model: JSON.parse(raw).model, auth: req.headers.authorization })
    if (holdReply) await holdReply
    const message = { role: 'assistant', content: '全局模型验证成功 ' + calls.length }
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message }] }))
  })
  const set = (selector, value) => run(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
  const current = () => run('window.kraken.bootstrap().then(({ projects }) => projects[0])')
  async function open(name) {
    const path = join(root, name)
    mkdirSync(path, { recursive: true })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    await click('button[aria-label="添加项目"]:enabled')
    await until(async () => await present(`main header span[title$="/${name}"]`) && await present('.compose textarea:enabled'), name)
    return current()
  }
  async function save() {
    await click('dialog button[type=submit]:enabled')
    await until(async () => !(await present('dialog')) && await present('.compose textarea:enabled'), 'save model scope')
  }
  async function request(key, model = 'shared-model') {
    const n = calls.length + 1
    await send('测试模型 ' + n)
    await until(async () => (await text()).includes('全局模型验证成功 ' + n), 'project model request')
    await idle()
    assert.equal(calls.length, n)
    assert.equal(calls.at(-1).model, model)
    assert.ok(calls.at(-1).auth === 'Bearer ' + key, 'worker must use the selected credential')
  }
  try {
    Object.assign(safeStorage, cipher)
    for (const name of Object.keys(cipher)) assert.equal(safeStorage[name], cipher[name])
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = 'http://127.0.0.1:' + server.address().port
    async function configure(key) {
      await set('dialog select[aria-label="模型服务"]', '3')
      await until(() => present('dialog input[type=url]'), 'compatible provider')
      await set('dialog input[type=url]', origin + '/v1')
      await set('dialog input[list=catalog]', 'shared-model')
      await set('dialog input[type=password]', key)
    }
    await idle()
    const a = await open('model-source')
    await click('.model')
    await configure(first)
    await set('dialog select[aria-label="工具权限"]', 'workspace-write')
    await set('dialog select[aria-label="最大上下文窗口"]', '131072')
    await set('dialog select[aria-label="推理强度"]', 'high')
    await save()

    // Even a crafted bridge call cannot promote a project key to a different endpoint.
    const changed = { ...(await current()).settings, baseUrl: origin + '/other' }
    await assert.rejects(run(`window.kraken.saveSettings("${a.workspaceId}", ${JSON.stringify(changed)}, undefined, 'setGlobal', true)`))
    const noKey = { ...changed, baseUrl: 'https://openrouter.ai/api/v1' }
    await assert.rejects(run(`window.kraken.saveSettings("${a.workspaceId}", ${JSON.stringify(noKey)}, undefined, 'setGlobal')`), /API Key/)
    await click('.model')
    await click('dialog button[data-scope="global"]')
    const copy = 'dialog input[data-copy-project-key]'
    await until(() => present(copy + ':not(:checked)'), 'explicit key promotion')
    assert.equal(await run("document.querySelector('dialog input[type=password]').value"), '')
    await click(copy)
    await save()
    assert.equal((await current()).useGlobalModel, true)
    assert.equal((await current()).settings.approval, 'workspace-write')

    const b = await open('model-follower')
    assert.equal(b.useGlobalModel, true)
    assert.equal(b.settings.baseUrl, origin + '/v1')
    assert.equal(b.settings.approval, 'ask')
    assert.equal(b.settings.allowShell, false)
    assert.equal(b.settings.contextWindowTokens, null)
    assert.equal(b.settings.reasoningEffort, 'auto')
    await request(first)
    await run(`window.kraken.listModels("${b.workspaceId}", "${origin}/v1")`)
    assert.ok(catalog.at(-1) === 'Bearer ' + first, 'model catalog should follow the selected scope')
    await run(`window.kraken.listModels("${b.workspaceId}", "${origin}/other")`)
    assert.ok(catalog.at(-1) === undefined, 'never send the shared key to a different endpoint')

    await click('.model')
    await click('dialog button[data-scope="project"]')
    await configure(local)
    await save()
    assert.ok(!(await current()).useGlobalModel)
    await request(local)
    await open('model-source')
    await request(first)
    await open('model-follower')
    await click('.model')
    await click('dialog button[data-scope="global"]')
    await save()
    await request(first)

    // A global edit must refresh already-open followers without overwriting either local credential.
    await open('model-source')
    await click('.model')
    await set('dialog input[list=catalog]', 'updated-model')
    await set('dialog input[type=password]', rotated)
    await save()
    await open('model-follower')
    await request(rotated, 'updated-model')
    for (const [project, key] of [[a, first], [b, local]]) {
      await run(`window.kraken.listModels("${project.workspaceId}", "${origin}/v1", undefined, false)`)
      assert.ok(catalog.at(-1) === 'Bearer ' + key, 'each project retains its own credential')
    }
    const loaded = once(win().webContents, 'did-finish-load')
    win().reload()
    await loaded
    await until(() => present('.compose textarea:enabled'), 'reload follower')
    const view = await run(`window.kraken.openRecent("${b.workspaceId}")`)
    assert.equal(view.project.useGlobalModel, true)
    assert.equal(view.project.settings.model, 'updated-model')
    assert.equal(view.localModel.model, 'shared-model')
    assert.equal(view.hasKey, true)
    // Scheduled execution on B must use the current global key. A cannot replace it mid-turn.
    const api = (method, ...args) => run(`window.kraken.${method}(...${JSON.stringify([b.workspaceId, ...args])})`)
    const [task] = await api('saveSchedule', { name: '全局凭证', prompt: '任务凭证测试', cadence: { kind: 'interval', minutes: 30 } })
    const count = calls.length
    let release
    holdReply = new Promise(resolve => { release = resolve })
    try {
      await api('scheduleAction', task.id, 'run')
      await until(() => calls.length === count + 1, 'scheduled follower request')
      assert.ok(calls.at(-1).auth === 'Bearer ' + rotated)
      assert.equal(calls.at(-1).model, 'updated-model')
      await assert.rejects(run(`window.kraken.saveSettings("${a.workspaceId}", ${JSON.stringify(view.project.settings)}, undefined, 'setGlobal')`), /任务/)
    } finally { release() }
    await until(async () => (await api('listSchedules'))[0]?.runs[0]?.status === 'completed', 'scheduled follower finished')
    await api('scheduleAction', task.id, 'delete')
    const exposed = JSON.stringify([view, await run('window.kraken.bootstrap()'), await text()])
    const registry = readFileSync(join(root, 'profile', 'projects.json'), 'utf8')
    for (const key of [first, local, rotated]) {
      assert.ok(!exposed.includes(key) && !registry.includes(key), 'credentials stay out of project data and views')
    }
    console.log('PASS: global model, explicit key promotion, inheritance, project overrides, endpoint isolation and global rotation')
  } finally {
    dialog.showOpenDialog = originalPicker
    server.closeAllConnections()
    server.close()
    for (const name of Object.keys(cipher)) {
      if (originals[name]) Object.defineProperty(safeStorage, name, originals[name])
      else delete safeStorage[name]
    }
  }
}

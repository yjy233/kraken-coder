// Exercise the real settings dialog, IPC and project worker with a throwaway
// credential and an in-memory stand-in for the OS keychain.
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { readFileSync, readdirSync } = require('node:fs')
const { createServer } = require('node:http')
const { join } = require('node:path')
const { dialog, safeStorage } = require('electron')

module.exports = async function liveVault({ run, present, click, until, text, send, idle, win, root }) {
  const first = randomUUID(), replacement = randomUUID()
  const nativeError = 'Error while encrypting the text provided to safeStorage.encryptStringAsync.'
  const records = new Map()
  let failing = true, attempts = 0
  const cipher = {
    async isAsyncEncryptionAvailable() { return true },
    async encryptStringAsync(value) {
      attempts++
      if (failing) throw new Error(nativeError)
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
  const originals = Object.getOwnPropertyDescriptors(safeStorage)
  const auth = []
  const server = createServer((req, res) => {
    req.resume()
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/v1/models') return res.end('{"data":[]}')
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') return res.writeHead(404).end()
    auth.push(req.headers.authorization)
    const message = { role: 'assistant', content: '凭证测试完成 ' + auth.length }
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message }] }))
  })
  const set = (selector, value) => run(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
  async function save() {
    await click('dialog button[type=submit]')
    await until(async () => !(await present('dialog')) && await present('.compose textarea:enabled'), 'save credentials')
  }
  async function request(key) {
    const n = auth.length + 1
    await send('测试接口 ' + n)
    await until(async () => (await text()).includes('凭证测试完成 ' + n), 'local provider response')
    await idle()
    assert.equal(auth.length, n)
    assert.ok(auth.at(-1) === (key ? 'Bearer ' + key : undefined), 'worker used the expected credential')
  }
  try {
    Object.assign(safeStorage, cipher)
    for (const name of Object.keys(cipher)) assert.equal(safeStorage[name], cipher[name])
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    await idle()
    const { projects } = await run('window.kraken.bootstrap()')
    const { workspaceId } = projects.find(p => p.name === 'calculator')
    const profile = join(root, 'profile'), home = join(profile, 'workspaces', workspaceId)
    async function check(state) {
      const view = await run(`window.kraken.openRecent(${JSON.stringify(workspaceId)})`)
      assert.equal(view.hasKey, state !== 'deleted')
      assert.equal(view.temporaryKey, state === 'temporary')
      assert.equal(await present('.temporary-key-notice'), state === 'temporary')
      const files = readdirSync(home).filter(name => name.startsWith('key-'))
      assert.equal(files.length, state === 'deleted' ? 0 : 1)
      if (files.length) {
        const data = readFileSync(join(home, files[0]))
        if (state === 'temporary') assert.equal(data.length, 0, 'only an empty marker survives a restart')
        else assert.ok(records.has(data.toString()))
      }
      const exposed = JSON.stringify([view, await run('window.kraken.bootstrap()'), await text()])
      const registry = readFileSync(join(profile, 'projects.json'), 'utf8')
      for (const value of [first, replacement, nativeError]) {
        assert.ok(!exposed.includes(value) && !registry.includes(value), 'no secrets or OS errors in project data')
      }
    }

    await click('.model')
    await set('dialog select', '3')
    await until(() => present('dialog input[type=url]'), 'compatible provider')
    await set('dialog input[type=url]', 'http://127.0.0.1:' + server.address().port + '/v1')
    await set('dialog input[list=catalog]', 'vault-test')
    await set('dialog input[type=password]', first)
    await save()
    assert.equal(attempts, 1)
    await check('temporary')
    await click('button.project-add')
    await until(() => present('.empty .compose textarea:enabled'), 'new vault session')
    await request(first)

    await click('.model')
    assert.equal(await run("document.querySelector('dialog input[type=password]').value"), '')
    await save()
    assert.equal(attempts, 1, 'a blank field preserves the temporary key')
    await check('temporary')
    await request(first)

    await click('.temporary-key-notice button:enabled')
    await until(async () => (await text()).includes('仍无法加密密钥'), 'unsuccessful retry')
    await check('temporary')
    failing = false
    await click('.temporary-key-notice button:enabled')
    await until(async () => !(await present('.temporary-key-notice')), 'retry saved the key')
    assert.equal(attempts, 3)
    const loaded = once(win().webContents, 'did-finish-load')
    win().reload()
    await loaded
    await until(() => present('.compose textarea:enabled'), 'reopen encrypted project')
    await check('encrypted')
    await request(first)

    await click('.model')
    await set('dialog input[type=password]', replacement)
    const show = dialog.showMessageBox
    try {
      failing = true
      dialog.showMessageBox = async (_window, options) => {
        assert.equal(options.cancelId, 0)
        assert.equal(options.defaultId, 0)
        return { response: 0 }
      }
      await click('dialog button[type=submit]')
      await until(async () => (await text()).includes('已保留原密钥'), 'cancel temporary replacement')
      await check('encrypted')
    } finally {
      dialog.showMessageBox = show
      failing = false
    }
    await save()
    await check('encrypted')
    await request(replacement)
    await click('.model')
    await run(`Array.from(document.querySelectorAll('dialog label.checkbox'))
      .find(label => label.textContent.includes('删除已保存的密钥')).querySelector('input').click()`)
    await save()
    await check('deleted')
    await request()
    console.log('PASS: encryption error, temporary API key, blank save, retry, replacement and deletion')
  } finally {
    server.closeAllConnections()
    server.close()
    for (const name of Object.keys(cipher)) {
      if (originals[name]) Object.defineProperty(safeStorage, name, originals[name])
      else delete safeStorage[name]
    }
  }
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { reference } from '../../src/learning/reference.js'
import { ToolRegistry } from '../../src/tools/registry.js'
import { browserTool, type BrowserRequest } from '../browser-tool.js'
import { ExternalChrome } from '../chrome.js'

test('in ask mode external Chrome navigation never launches the browser before manual approval', async () => {
  const browser = new ExternalChrome(() => { assert.fail('Chrome must not open') })
  const signal = new AbortController().signal
  let approvals = 0
  const registry = new ToolRegistry({
    policy: 'ask', shellEnabled: false, algorithms: reference, emit() {},
    approve: async request => {
      approvals++
      assert.equal(request.name, 'chrome')
      assert.match(request.preview, /外部 Chrome · 打开网页/)
      assert.match(request.preview, /临时 Chrome 窗口/)
      return false
    },
  })
  registry.register(browserTool('s', async (session, request, signal) => {
    assert.equal(session, 's')
    assert.equal(request.target, 'chrome')
    return browser.run(request, signal)
  }, 'chrome'))
  const call = async (args: object) => JSON.parse((await registry.execute({ id: 'call', name: 'chrome', arguments: JSON.stringify(args) }, signal)).content)
  assert.match((await call({ action: 'navigate', url: 'https://example.com' })).error, /User denied/)
  assert.equal((await call({ action: 'snapshot' })).ok, false)
  assert.equal((await call({ action: 'navigate', url: 'file:///example' })).ok, false)
  assert.equal((await call({ action: 'navigate', url: 'https://example.com', script: 'foo' })).ok, false)
  assert.equal(approvals, 1)
  assert.equal((await browser.control({ action: 'status' })).open, false)
  await browser.dispose()
})

test('Chrome approvals bind to the current session and reject stale or cancelled navigation without launching', async () => {
  const controller = new AbortController()
  const callback = () => { assert.fail('Chrome must not open') }
  const old = new ExternalChrome(callback), next = new ExternalChrome(callback)
  const request: BrowserRequest = { target: 'chrome', inspect: true, command: { action: 'navigate', url: 'https://example.com' } }
  const { page } = await old.run(request, controller.signal)
  const approved: BrowserRequest = { ...request, inspect: false, page }
  await old.dispose()
  await assert.rejects(old.run(approved, controller.signal), /已关闭/)
  await assert.rejects(next.run(approved, controller.signal), /已变化/)
  controller.abort()
  await assert.rejects(next.run({ ...request, inspect: true }, controller.signal), /aborted/)
  await next.dispose()
})

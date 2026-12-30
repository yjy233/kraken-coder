import test from 'node:test'
import assert from 'node:assert/strict'
import { reference } from '../../src/learning/reference.js'
import { ToolRegistry } from '../../src/tools/registry.js'
import { browserAction, browserTool, webAddress, type BrowserRequest } from '../browser-tool.js'
import { BrowserChannel } from '../browser-channel.js'

test('browser accepts only bounded actions, HTTP(S) destinations and snapshot references', () => {
  assert.equal(webAddress('https://example.com'), 'https://example.com/')
  assert.equal(webAddress('http://127.0.0.1:3000/'), 'http://127.0.0.1:3000/')
  for (const url of ['file:///tmp/x', 'data:text/html,abc', 'kraken://app/', 'javascript:alert(1)',
    'https://a:b@host', 'https://host\n/x', '//example.com', 'http://host/' + 'x'.repeat(4096)]) {
    assert.throws(() => webAddress(url))
  }
  for (const action of [{ action: 'fill', ref: '#selector', text: 'a' }, { action: 'navigate' }, { action: 'scroll', dy: 4500 },
    { action: 'click', ref: '' }, { action: 'snapshot', url: 'http://x/' }, { action: 'eval', script: 'a' }]) {
    assert.throws(() => browserAction(action))
  }
})

test('only full-auto bypasses side browser approval and read-only cannot run it', async () => {
  for (const policy of ['ask', 'full-auto', 'auto-review', 'workspace-write', 'read-only'] as const) {
    const requests: BrowserRequest[] = []
    let accept = false, approvals = 0
    const registry = new ToolRegistry({
      policy, shellEnabled: false, algorithms: reference, emit() {},
      reviewer: async () => { throw new Error('Reviewer must not grant browser access') },
      approve: async request => {
        approvals++
        assert.match(request.preview, /example\.com/)
        assert.match(request.preview, /当前模型/)
        return accept
      },
    })
    registry.register(browserTool('session-1', async (id, request) => {
      assert.equal(id, 'session-1')
      requests.push(request)
      return request.inspect ? { page: 'current-page' } : { text: 'ok' }
    }))
    const call = { id: 'action', name: 'browser', arguments: JSON.stringify({ action: 'navigate', url: 'https://example.com' }) }
    const run = async () => JSON.parse((await registry.execute(call, new AbortController().signal)).content)
    assert.equal((await run()).ok, policy === 'full-auto')
    if (policy !== 'full-auto') assert.ok(requests.every(r => r.inspect))
    accept = true
    assert.equal((await run()).ok, policy !== 'read-only')
    assert.equal(approvals, policy === 'read-only' || policy === 'full-auto' ? 0 : 2)
    if (policy === 'read-only') assert.deepEqual(requests, [])
    else assert.deepEqual(requests.at(-1), { inspect: false, page: 'current-page', command: { action: 'navigate', url: 'https://example.com/' } })
  }
})

test('browser channel cancels pending requests, ignores late replies and scopes results to request ids', async () => {
  const sent: unknown[] = []
  const channel = new BrowserChannel(msg => sent.push(msg))
  const action = { inspect: true, command: { action: 'snapshot' } } as const
  const controller = new AbortController()
  const old = channel.call('s', action, controller.signal)
  controller.abort()
  await assert.rejects(old, /aborted/)
  assert.deepEqual(sent.at(-1), { type: 'browser-cancel', id: 1 })
  const fresh = channel.call('s', action, new AbortController().signal)
  channel.reply(1, 'old')
  channel.reply(2, 'new')
  assert.equal(await fresh, 'new')
})

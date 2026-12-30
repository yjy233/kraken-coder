import test from 'node:test'
import assert from 'node:assert/strict'
import { reference } from '../../src/learning/reference.js'
import { HookRunner } from '../../src/extensions/hooks.js'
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

for (const name of ['browser', 'chrome'] as const) test(`${name}: only full-auto skips approval and read-only denies access`, async () => {
  for (const policy of ['ask', 'full-auto', 'auto-review', 'workspace-write', 'read-only'] as const) {
    const requests: BrowserRequest[] = []
    let accept = false, approvals = 0
    const registry = new ToolRegistry({
      policy, shellEnabled: false, algorithms: reference, emit() {},
      reviewer: async () => { throw new Error('Reviewer must not grant browser access') },
      approve: async request => {
        approvals++
        assert.equal(request.name, name)
        assert.match(request.preview, /example\.com/)
        assert.match(request.preview, /当前模型/)
        return accept
      },
    })
    registry.register(browserTool('session-1', async (id, request) => {
      assert.equal(id, 'session-1')
      assert.equal(request.target, name === 'chrome' ? name : undefined)
      requests.push(request)
      return request.inspect ? { page: 'current-page' } : { text: 'ok' }
    }, name))
    const call = { id: 'action', name, arguments: JSON.stringify({ action: 'navigate', url: 'https://example.com' }) }
    const run = async () => JSON.parse((await registry.execute(call, new AbortController().signal)).content)
    assert.equal((await run()).ok, policy === 'full-auto')
    if (policy !== 'full-auto') assert.ok(requests.every(r => r.inspect))
    accept = true
    assert.equal((await run()).ok, policy !== 'read-only')
    assert.equal(approvals, policy === 'read-only' || policy === 'full-auto' ? 0 : 2)
    if (policy === 'read-only') assert.deepEqual(requests, [])
    else assert.deepEqual(requests.at(-1), { ...(name === 'chrome' ? { target: 'chrome' } : {}),
      inspect: false, page: 'current-page', command: { action: 'navigate', url: 'https://example.com/' } })
  }
})

test('full-auto honors explicit hook approval and denial before controlling Chrome', async t => {
  let approvals = 0, inspections = 0, executions = 0
  const registry = new ToolRegistry({
    policy: 'full-auto', shellEnabled: false, algorithms: reference, emit() {},
    approve: async () => { approvals++; return false },
  })
  registry.hooks = new HookRunner([], {
    cwd: '.', session_id: 's', turn_id: 't', transcript_path: '', model: 'demo', permission_mode: 'bypassPermissions',
  }, async () => false, () => {})
  registry.register(browserTool('s', async (_id, request) => {
    if (request.inspect) { inspections++; return { page: 'current-page' } }
    executions++
    return {}
  }, 'chrome'))
  let block = false
  t.mock.method(registry.hooks, 'run', async (event: string) => event !== 'PreToolUse' ? {} :
    block ? { block: 'restricted' } : { ask: true })
  const run = async () => registry.execute({ id: 'action', name: 'chrome', arguments: '{"action":"snapshot"}' }, new AbortController().signal)
  assert.match((await run()).content, /User denied chrome/)
  block = true
  assert.match((await run()).content, /PreToolUse blocked chrome: restricted/)
  assert.deepEqual({ approvals, inspections, executions }, { approvals: 1, inspections: 1, executions: 0 })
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

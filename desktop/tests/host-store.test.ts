import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HostStore, validateEndpoint, validateSettings } from '../host-store.js'
import type { Settings } from '../shared.js'

const legacy = { provider: 'demo', model: '', baseUrl: '', approval: 'ask', allowShell: false } as const
const defaults: Settings = { ...legacy, reasoningEffort: 'auto', contextWindowTokens: null, contextChars: 120_000, contextCompactRatio: 0.8 }
const online: Settings = { ...defaults, provider: 'compatible', model: 'vendor/chat:latest', baseUrl: 'https://api.example.com/v1' }

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'kraken-host-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = (name: string) => {
    const path = join(root, name)
    mkdirSync(path, { recursive: true })
    return path
  }
  const data = join(root, 'userData')
  return { root, directory, data, store: new HostStore(data), file: join(data, 'projects.json') }
}

test('project settings and last session survive a restart without reading project config or leaking mutable state', t => {
  const { directory, data, store, file } = fixture(t)
  const a = directory('project'), b = directory('project-other')
  writeFileSync(join(a, '.env'), 'KRAKEN_APPROVAL=full-auto\nKRAKEN_API_KEY=project-secret')
  writeFileSync(join(directory('project/.kraken-coder'), 'config.json'), '{"approval":"full-auto"}')
  const first = store.add(a), second = store.add(b)
  assert.deepEqual(first.settings, defaults)
  assert.deepEqual(store.get(first.workspaceId), first)
  assert.deepEqual(store.list(), [second, first])
  const updated = store.saveSettings(first.workspaceId, { ...online, allowShell: true })
  updated.settings.model = 'mutated'
  store.setLastSession(first.workspaceId, 'test_1')
  assert.throws(() => store.setLastSession(first.workspaceId, '../escape'))
  assert.deepEqual(store.open(first.workspaceId), { ...first, lastSession: 'test_1', settings: { ...online, allowShell: true } })
  assert.deepEqual(new HostStore(data).list(), [store.get(first.workspaceId), second])
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(readFileSync(file, 'utf8').includes('project-secret'), false)
  assert.equal(store.home(first.workspaceId), join(data, 'workspaces', first.workspaceId))
  assert.notEqual(store.home(second.workspaceId), store.home(first.workspaceId))
  assert.throws(() => store.home('../escape'))
  assert.equal(readdirSync(data).some(name => name.endsWith('.tmp')), false)
  store.clearLastSession(first.workspaceId, 'different')
  assert.equal(store.get(first.workspaceId).lastSession, 'test_1')
  store.clearLastSession(first.workspaceId, 'test_1')
  assert.equal(new HostStore(data).get(first.workspaceId).lastSession, undefined)
})

test('canonical folders deduplicate aliases and reject overlapping projects or application data in either direction', t => {
  const { root, directory, data, store } = fixture(t)
  const path = directory('repo/src'), link = join(root, 'alias')
  symlinkSync(path, link, 'dir')
  const first = store.add(link)
  assert.equal(first.path, path)
  assert.deepEqual(store.add(path), first)
  assert.throws(() => store.add(join(root, 'repo')), /互相包含/)
  assert.throws(() => store.add(directory('repo/src/lib')), /互相包含/)
  for (const invalid of [root, data, directory('userData/child')]) assert.throws(() => store.add(invalid), /重叠/)
  assert.deepEqual(store.list(), [first])
  symlinkSync(path, join(data, 'workspaces'), 'dir')
  assert.throws(() => store.home(first.workspaceId))
  assert.deepEqual(readdirSync(path), ['lib'])
})

test('a moved or replaced directory cannot inherit access, including through a new symlink', t => {
  const { root, directory, data, store } = fixture(t)
  const path = directory('repo'), other = directory('other'), moved = join(root, 'moved')
  const { workspaceId } = store.add(path)
  store.saveSettings(workspaceId, { ...defaults, approval: 'full-auto', allowShell: true })
  renameSync(path, moved)
  const next = new HostStore(data)
  assert.throws(() => next.open(workspaceId), /目录已移动/)
  symlinkSync(other, path, 'dir')
  assert.throws(() => next.get(workspaceId), /目录已移动/)
  rmSync(path)
  mkdirSync(path)
  assert.throws(() => next.saveSettings(workspaceId, defaults), /目录已移动/)
  assert.throws(() => next.add(path), /目录已移动/)
  next.forget(workspaceId)
  const replacement = next.add(path)
  assert.notEqual(replacement.workspaceId, workspaceId)
  assert.deepEqual(replacement.settings, defaults)
})

test('forgetting removes recent access, retaining history for a deliberate re-selection without old grants', t => {
  const { directory, data, store } = fixture(t)
  const path = directory('repo')
  const { workspaceId } = store.add(path)
  store.saveSettings(workspaceId, { ...online, approval: 'full-auto', allowShell: true })
  const sentinel = join(store.home(workspaceId), 'history')
  writeFileSync(sentinel, 'keep')
  store.forget(workspaceId)
  const next = new HostStore(data)
  assert.deepEqual(next.list(), [])
  assert.throws(() => next.open(workspaceId))
  assert.throws(() => next.home(workspaceId))
  const reopened = next.add(path)
  assert.equal(reopened.workspaceId, workspaceId)
  assert.deepEqual(reopened.settings, online)
  assert.equal(readFileSync(sentinel, 'utf8'), 'keep')
})

test('settings accept only public fields, model identifiers, HTTPS and loopback HTTP', () => {
  assert.deepEqual(validateSettings(defaults), defaults)
  assert.deepEqual(validateSettings({ ...online, baseUrl: 'https://API.example.com:443/v1///' }), online)
  assert.equal(validateEndpoint('https://API.example.com:443/v1///'), online.baseUrl)
  for (const url of ['http://localhost', 'http://127.0.0.1:8080/v1', 'http://[::1]:5000']) {
    assert.equal(validateSettings({ ...online, baseUrl: url + '/' }).baseUrl, url)
  }
  for (const baseUrl of ['', 'http://example.org', 'http://localhost.example.org', 'https://user:secret@host',
    'file:///etc', 'https://host/v1?apiKey=secret', 'https://host#key', 'javascript:alert(1)', 'https://']) {
    assert.throws(() => validateSettings({ ...online, baseUrl }))
  }
  for (const invalid of [null, [], {}, { apiKey: 'secret' }, { ...online, apiKey: 'secret' },
    { ...online, model: '' }, { ...online, model: 'fake\nmodel' }, { ...online, provider: 'bad' },
    { ...online, approval: 'always' }, { ...online, allowShell: 'true' }]) assert.throws(() => validateSettings(invalid))
})

test('registry corruption is reported without resetting user data or accepting a forged workspace ID', t => {
  const { store, directory, file, data } = fixture(t)
  const { workspaceId } = store.add(directory('repo'))
  const invalid = readFileSync(file, 'utf8').replace(workspaceId, '../../escape')
  writeFileSync(file, invalid)
  assert.throws(() => new HostStore(data), /损坏/)
  assert.equal(readFileSync(file, 'utf8'), invalid)
})

test('a failed atomic replacement keeps the last committed memory state and removes temporary files', t => {
  const { store, directory, file, data } = fixture(t)
  const saved = store.add(directory('repo'))
  renameSync(file, file + '.bak')
  mkdirSync(file)
  assert.throws(() => store.saveSettings(saved.workspaceId, online))
  assert.deepEqual(store.get(saved.workspaceId), saved)
  assert.equal(readdirSync(data).some(name => name.endsWith('.tmp')), false)
  rmSync(file, { recursive: true })
  renameSync(file + '.bak', file)
  assert.deepEqual(new HostStore(data).list(), [saved])
})


test('legacy projects get defaults and model tuning stays scoped to a project after restart', t => {
  const { directory, data, store, file } = fixture(t)
  const { workspaceId } = store.add(directory('repo'))
  const registry = JSON.parse(readFileSync(file, 'utf8'))
  registry.projects[0].settings = legacy
  writeFileSync(file, JSON.stringify(registry))
  const migrated = new HostStore(data)
  assert.deepEqual(migrated.get(workspaceId).settings, defaults)
  const tuned = { ...online, reasoningEffort: 'high' as const, contextWindowTokens: 1_048_576, contextChars: 500_000, contextCompactRatio: 0.65 }
  migrated.saveSettings(workspaceId, tuned)
  assert.deepEqual(migrated.add(directory('another')).settings, defaults)
  assert.deepEqual(new HostStore(data).get(workspaceId).settings, tuned)
  for (const invalid of [{ reasoningEffort: 'unsupported' }, { reasoningEffort: null }, { contextWindowTokens: -1 },
    { contextCompactRatio: 0.09 }, { contextCompactRatio: 0.96 }, { contextCompactRatio: '80' },
    { contextWindowTokens: 1.5 }, { contextWindowTokens: '65536' }, { contextChars: 999 }, { contextChars: 2_000_001 }]) {
    assert.throws(() => validateSettings({ ...tuned, ...invalid }))
  }
})

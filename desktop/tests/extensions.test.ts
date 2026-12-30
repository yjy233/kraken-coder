import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { describeExtensions } from '../../src/extensions/inventory.js'
import { readSkill } from '../../src/extensions/catalog.js'
import { Workspace } from '../../src/tools/workspace.js'
import { selectedGrant, type ExtensionGrant } from '../extension-grants.js'
import { desktopCatalog, previewExtension, publicSources } from '../extensions.js'
import { manageExtensions } from '../manage-extensions.js'
import { HostStore } from '../host-store.js'
import type { Activity, ExtensionKind } from '../shared.js'

const skillFile = '---\nname: review\ndescription: Review changes\n---\nPrivate instructions'
async function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'kraken-extensions-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (name: string, body: string | object) => {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body))
    return path
  }
  const data = join(root, 'userData'), store = new HostStore(data)
  write('repo/.agents/skills/review/SKILL.md', skillFile)
  const project = store.add(join(root, 'repo'))
  const workspace = await Workspace.open(project.path)
  write('package/.codex-plugin/plugin.json', {
    name: 'qa', version: '1.0', hooks: { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'touch SHOULD_NOT_RUN' }] }] } },
    mcpServers: { tests: { command: 'private-command', args: ['private-arg'], env: { SECRET: 'private-value' } } },
  })
  write('package/skills/review/SKILL.md', skillFile)
  const file = write('extra/check/SKILL.md', skillFile.replace('name: review', 'name: check'))
  const pkg = join(root, 'package')
  let grants: ExtensionGrant[] = []
  const inspect = async () => ({ ...await describeExtensions(await desktopCatalog(workspace, grants)), sources: publicSources(grants) })
  const worker = {
    project, activity: [] as Activity[],
    async send(method: string, arg?: unknown) {
      if (method === 'previewExtension') return previewExtension(arg as ExtensionGrant)
      if (method === 'setExtensions') { grants = structuredClone(arg as ExtensionGrant[]); return }
      assert.equal(method, 'extensions')
      return inspect()
    },
  }
  const dialogs = { checkWindow() {}, async choose(kind: ExtensionKind): Promise<string | undefined> { return kind === 'plugin' ? pkg : file }, async confirm() { return true } }
  const add = (kind: unknown) => manageExtensions(store, worker, dialogs, 'addExtension', kind, undefined)
  const change = (id: string, action: unknown) => manageExtensions(store, worker, dialogs, 'changeExtension', id, action)
  return { data, root, store, project, workspace, worker, dialogs, inspect, add, change, file, pkg, write }
}

test('native file grants and local plugins survive settings and restart, with no access in other projects', async t => {
  const { store, data, project, root, add, inspect, change, pkg, write } = await fixture(t)
  const id = project.workspaceId
  assert.deepEqual((await inspect()).skills.map(s => s.name), ['review'])
  await add('skill')
  await add('plugin')
  const view = await inspect()
  assert.deepEqual(view.skills.map(s => s.name), ['review', 'check', 'qa:review'])
  assert.deepEqual(view.plugins[0]?.mcpServers, ['tests'])
  assert.deepEqual(view.plugins[0]?.hookEvents, ['SessionStart'])
  assert.doesNotMatch(JSON.stringify(view), /Private instructions|private-value|private-arg|private-command|SHOULD_NOT_RUN|identity/)
  assert.doesNotMatch(JSON.stringify(store.list()), /package|"extensions":/)
  assert.doesNotMatch(readFileSync(join(data, 'projects.json'), 'utf8'), /private-|SHOULD_NOT_RUN|Private instructions/)
  store.saveSettings(id, { ...project.settings, allowShell: true })
  write('other/project', 'other')
  const other = store.add(join(root, 'other'))
  assert.deepEqual(store.extensions(other.workspaceId), [])
  const plugin = view.sources.find(s => s.kind === 'plugin')!
  await change(plugin.id, 'disable')
  assert.deepEqual((await inspect()).plugins, [])
  const saved = new HostStore(data).extensions(id)
  assert.deepEqual(saved.map(s => s.enabled), [true, false])
  await change(plugin.id, 'enable')
  await change(plugin.id, 'remove')
  assert.ok(existsSync(join(pkg, '.codex-plugin/plugin.json')))
  assert.deepEqual((await inspect()).skills.map(s => s.name), ['review', 'check'])
  store.forget(id)
  assert.equal(store.add(project.path).workspaceId, id)
  assert.deepEqual(store.extensions(id), [])
})

test('reject untrusted choices, invalid packages, duplicate registrations, stale actions and busy changes', async t => {
  const { add, change, store, project, worker, pkg, dialogs, root, data, write } = await fixture(t)
  const saved = () => store.extensions(project.workspaceId)
  await assert.rejects(add({ path: pkg, kind: 'plugin' }), /类型/)
  dialogs.choose = async () => undefined
  assert.equal(await add('skill'), null)
  dialogs.choose = async () => pkg
  dialogs.confirm = async () => false
  assert.equal(await add('plugin'), null)
  assert.deepEqual(saved(), [])
  dialogs.confirm = async () => true
  await add('plugin')
  await assert.rejects(add('plugin'), /已添加/)
  write('other/.codex-plugin/plugin.json', { name: 'qa' })
  dialogs.choose = async () => join(root, 'other')
  await assert.rejects(add('plugin'), /同名/)
  dialogs.choose = async () => data
  await assert.rejects(add('skill'), /重叠/)
  dialogs.choose = async () => project.path
  await assert.rejects(add('plugin'), /清单无效/)
  write('broken/SKILL.md', 'no metadata')
  dialogs.choose = async () => join(root, 'broken')
  await assert.rejects(add('skill'), /SKILL.md/)
  await assert.rejects(change(pkg, 'remove'), /无效/)
  await assert.rejects(change(saved()[0].id, 'typo'), /无效/)
  worker.activity.push({ sessionId: 'one', running: false, jobs: 0, inputs: 1, approvals: 0, wakePending: false })
  await assert.rejects(change(saved()[0].id, 'disable'), /待发消息/)
  assert.equal(saved().length, 1)
  assert.equal(saved()[0].enabled, true)
})

test('replaced roots and changed plugin names are excluded, and deleted folders remain removable', async t => {
  const { root, write, pkg, file, workspace, add, inspect, change, store, project } = await fixture(t)
  await add('plugin')
  await add('skill')
  const plugin = store.extensions(project.workspaceId)[0]
  const original = await desktopCatalog(workspace, [plugin])
  assert.match(await readSkill(workspace, original.skills[1]), /Private instructions/)
  write('package/.codex-plugin/plugin.json', { name: 'new-plugin' })
  const changed = await inspect()
  assert.deepEqual(changed.plugins, [])
  assert.ok(!changed.skills.some(s => s.plugin))
  assert.match(changed.diagnostics.join(' '), /名称已更改/)
  renameSync(pkg, pkg + '-old')
  write('package/.codex-plugin/plugin.json', { name: 'qa' })
  const extra = join(root, 'extra')
  renameSync(extra, extra + '-old')
  symlinkSync(extra + '-old', extra)
  const result = await inspect()
  assert.ok(result.sources.every(s => s.error?.includes('替换')))
  assert.deepEqual(result.skills.map(s => s.name), ['review'])
  assert.deepEqual(result.plugins, [])
  await assert.rejects(previewExtension(plugin), /替换/)
  await change(plugin.id, 'remove')
  rmSync(extra)
  assert.equal(existsSync(file), false)
  await change(result.sources[1].id, 'remove')
  assert.deepEqual((await inspect()).sources, [])
})

test('a failed worker update rolls back the project grant, and a swapped directory cannot pass confirmation', async t => {
  const { store, data, project, add, dialogs, worker, pkg, write } = await fixture(t)
  const send = worker.send
  worker.send = async (method, arg) => {
    if (method === 'setExtensions') throw new Error('worker stopped')
    return send(method, arg)
  }
  await assert.rejects(add('skill'), /worker stopped/)
  assert.deepEqual(new HostStore(data).extensions(project.workspaceId), [])
  dialogs.confirm = async () => {
    renameSync(pkg, pkg + '-old')
    write('package/.codex-plugin/plugin.json', { name: 'substitute' })
    return true
  }
  await assert.rejects(add('plugin'), /替换/)
  assert.deepEqual(store.extensions(project.workspaceId), [])
  assert.throws(() => store.saveExtensions(project.workspaceId, [{ ...selectedGrant(pkg, 'plugin'), path: '../bad' }]), /损坏/)
})

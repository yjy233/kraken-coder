import { loadExtensionCatalog } from '../src/extensions/catalog.js'
import { describeExtensions } from '../src/extensions/inventory.js'
import type { Workspace } from '../src/tools/workspace.js'
import { checkGrant, type ExtensionGrant } from './extension-grants.js'
import type { ExtensionSource } from './shared.js'

export type ExtensionPreview = { name: string; skills: number; hooks: string[]; servers: string[] }

/** Scan the selected package without starting hooks or MCP, or exporting private manifest fields. */
export async function previewExtension(grant: ExtensionGrant): Promise<ExtensionPreview> {
  checkGrant(grant)
  const plugin = grant.kind === 'plugin'
  const catalog = await loadExtensionCatalog(undefined, plugin ? [grant.path] : [], plugin ? [] : [grant.path])
  const meta = await describeExtensions(catalog)
  const pkg = meta.plugins[0]
  if (plugin && !pkg) throw new Error('插件清单无效。' + (meta.diagnostics[0] ?? '请选择插件根目录'))
  if (!plugin && !meta.skills.length) throw new Error('没有找到可用的 SKILL.md。' + (meta.diagnostics[0] ?? '请检查目录和技能文件'))
  checkGrant(grant)
  return { name: pkg?.name ?? grant.name, skills: meta.skills.length, hooks: pkg?.hookEvents ?? [], servers: pkg?.mcpServers ?? [] }
}

export function publicSources(grants: ExtensionGrant[]): ExtensionSource[] {
  return grants.map(({ id, kind, name, path, enabled, identity }) => {
    const source = { id, kind, name, path, enabled }
    if (enabled) {
      try { checkGrant({ ...source, identity }) }
      catch (e) { return { ...source, error: (e as Error).message } }
    }
    return source
  })
}

/** The tool loop and the inventory see the same eligible roots; changed identities fail closed. */
export async function desktopCatalog(workspace: Workspace, grants: ExtensionGrant[]) {
  const sources = publicSources(grants)
  const active = sources.filter(s => s.enabled && !s.error)
  const plugins = new Map(active.filter(s => s.kind === 'plugin').map(s => [s.path, s.name]))
  const skills = active.filter(s => s.kind === 'skill').map(s => s.path)
  const catalog = await loadExtensionCatalog(workspace, [...plugins.keys()], skills)
  // A directory can also be replaced during the asynchronous scan.
  const scanned = new Set(active.map(s => s.id))
  for (const grant of grants) if (scanned.has(grant.id)) checkGrant(grant)
  for (const s of sources) if (s.error) catalog.diagnostics.push(s.name + ' · ' + s.error)
  // A renamed manifest must not take over another plugin's namespace or run unreviewed hooks.
  catalog.plugins = catalog.plugins.filter(plugin => {
    if (plugins.get(plugin.root) === plugin.name) return true
    catalog.diagnostics.push(plugin.root + ' · 插件名称已更改，请移除后重新添加')
    return false
  })
  const names = new Set(catalog.plugins.map(p => p.name))
  catalog.skills = catalog.skills.filter(skill => !skill.plugin || names.has(skill.plugin))
  return catalog
}

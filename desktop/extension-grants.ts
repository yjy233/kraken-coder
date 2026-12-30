import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import type { ExtensionKind, ExtensionSource } from './shared.js'

// Only the native host mints grants. A renderer can reference an existing grant by ID.
export type ExtensionGrant = Omit<ExtensionSource, 'error'> & { identity: string }
export function directoryIdentity(path: string): string {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory()) throw new Error('所选位置必须是文件夹')
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}

export function selectedGrant(path: string, kind: ExtensionKind): ExtensionGrant {
  if (!isAbsolute(path) || (kind !== 'skill' && kind !== 'plugin')) throw new Error('无效的扩展来源')
  const stat = lstatSync(path)
  if (kind === 'skill' && stat.isFile() && basename(path) === 'SKILL.md' && stat.nlink === 1) path = dirname(path)
  else if (!stat.isDirectory()) throw new Error('请选择扩展目录或技能文件 SKILL.md')
  const root = realpathSync.native(path)
  return { id: randomUUID(), kind, path: root, identity: directoryIdentity(root), enabled: true, name: basename(root) }
}

export function checkGrant(grant: ExtensionGrant) {
  try {
    if (realpathSync.native(grant.path) === grant.path && directoryIdentity(grant.path) === grant.identity) return
  } catch { /* Do not follow a moved or replaced grant. The user can remove it and select again. */ }
  throw new Error('扩展目录已移动、被替换或不可访问，请移除后重新选择')
}

export function validateGrants(input: unknown): ExtensionGrant[] {
  const invalid = new Error('扩展记录损坏，请检查项目列表')
  if (!Array.isArray(input) || input.length > 128) throw invalid
  const ids = new Set<string>(), paths = new Set<string>(), plugins = new Set<string>()
  let skillCount = 0, pluginCount = 0
  return input.map(row => {
    if (!row || typeof row !== 'object') throw invalid
    const { id, identity, kind, path, name, enabled } = row
    if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) || ids.has(id) ||
        typeof identity !== 'string' || !/^\d+:\d+:-?\d+$/.test(identity) || (kind !== 'plugin' && kind !== 'skill') ||
        typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || resolve(path) !== path ||
        typeof name !== 'string' || !name || typeof enabled !== 'boolean') throw invalid
    if (paths.has(kind + ':' + path)) throw new Error('该目录已添加，请在列表中管理')
    if (kind === 'plugin' && enabled) {
      if (plugins.has(name)) throw new Error('同名插件已启用，请先停用现有插件')
      plugins.add(name)
    }
    if ((kind === 'skill' ? ++skillCount : ++pluginCount) > 64) throw new Error('每类扩展最多登记 64 个目录')
    ids.add(id)
    paths.add(kind + ':' + path)
    return { id, identity, kind, path, name, enabled }
  })
}

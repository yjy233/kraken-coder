import { randomUUID } from 'node:crypto'
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { defaults as runtime, validateConfig } from '../src/config.js'
import { apiUrl } from '../src/providers/http.js'
import { validateModelId } from '../src/providers/profiles.js'
import { directoryIdentity, validateGrants, type ExtensionGrant } from './extension-grants.js'
import { isTimestamp, validateScheduleInput } from './schedule-calendar.js'
import type { ModelConfig, ModelMode, Project, ScheduledTask, ScheduleRun, Settings } from './shared.js'

const defaults: Settings = {
  provider: 'demo', model: '', baseUrl: '', approval: 'ask', allowShell: false,
  reasoningEffort: 'auto', contextWindowTokens: null, contextChars: runtime.contextChars, contextCompactRatio: runtime.contextCompactRatio,
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const validSession = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id)

/** Use the same canonical endpoint when saving credentials and fetching a model catalog. */
export function validateEndpoint(input: unknown): string {
  try {
    if (typeof input !== 'string' || input.length > 2048 || !/^https?:\/\/[^/]/i.test(input) ||
        /[\x00-\x20\x7f\s\\?#]/.test(input)) throw new Error()
    apiUrl(input, '') // Share the provider's HTTPS / loopback HTTP and credential restrictions.
    return new URL(input).href.replace(/\/+$/, '')
  } catch {
    throw new Error('模型地址须为 HTTPS 或本机回环 HTTP，不能包含凭证、查询或片段')
  }
}

/** Older project records omit effort and window settings. Never spread caller data into the registry. */
export function validateSettings(input: unknown): Settings {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !Object.hasOwn(defaults, key)) ||
      ['provider', 'model', 'baseUrl', 'approval', 'allowShell'].some(key => !Object.hasOwn(input, key))) throw new Error('项目设置字段无效')
  const { provider, model, baseUrl, approval, allowShell, reasoningEffort = 'auto',
    contextWindowTokens = null, contextChars = runtime.contextChars, contextCompactRatio = runtime.contextCompactRatio } = input as Settings
  if (!['demo', 'compatible', 'responses'].includes(provider) ||
      !['read-only', 'ask', 'auto-review', 'workspace-write', 'full-auto'].includes(approval) ||
      typeof allowShell !== 'boolean' || typeof model !== 'string' || typeof baseUrl !== 'string') {
    throw new Error('项目设置无效')
  }
  if (provider !== 'demo' || model) validateModelId(model)
  const endpoint = provider === 'demo' && !baseUrl ? '' : validateEndpoint(baseUrl)
  validateConfig({ ...runtime, reasoningEffort, contextWindowTokens, contextChars, contextCompactRatio })
  return { provider, model, baseUrl: endpoint, approval, allowShell, reasoningEffort, contextWindowTokens, contextChars, contextCompactRatio }
}

function validateSchedules(input: unknown): ScheduledTask[] {
  const invalid = new Error('定时任务记录损坏，请检查项目列表')
  if (!Array.isArray(input)) throw invalid
  if (input.length > 100) throw new Error('每个项目最多保存 100 个定时任务')
  const ids = new Set<string>()
  return Array.from(input, (task: ScheduledTask) => {
    if (!task || typeof task !== 'object' || Array.isArray(task)) throw invalid
    const { id, enabled, nextRun, runs, ...input } = task
    if (typeof id !== 'string' || !uuid.test(id) || ids.has(id) || typeof enabled !== 'boolean' ||
        (enabled ? !isTimestamp(nextRun) : nextRun !== null) || !Array.isArray(runs) || runs.length > 10) throw invalid
    const fields = validateScheduleInput(input)
    if (enabled && fields.cadence.kind === 'once' && fields.cadence.at !== nextRun) throw invalid
    ids.add(id)
    const history = Array.from(runs, (run, index): ScheduleRun => {
      if (!run || typeof run !== 'object' || Array.isArray(run) || !isTimestamp(run.startedAt) ||
          !['running', 'completed', 'cancelled', 'failed', 'interrupted'].includes(run.status) ||
          (run.status === 'running' && index > 0) || (run.sessionId !== undefined && !validSession(run.sessionId)) ||
          (run.error !== undefined && (typeof run.error !== 'string' || run.error.length > 500)) ||
          Object.keys(run).some(key => !['startedAt', 'status', 'sessionId', 'error'].includes(key))) throw invalid
      return { ...run }
    })
    return { ...fields, id, enabled, nextRun, runs: history }
  })
}

type Entry = Omit<Project, 'name'> & { identity: string; hidden?: boolean; extensions?: ExtensionGrant[]; schedules?: ScheduledTask[] }
function modelConfig({ provider, model, baseUrl }: ModelConfig): ModelConfig {
  return { provider, model, baseUrl }
}

function validateGlobalModel(input: unknown): ModelConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['provider', 'model', 'baseUrl'].includes(key))) {
    throw new Error('全局模型设置字段无效')
  }
  return modelConfig(validateSettings({ ...input, approval: 'ask', allowShell: false }))
}

function contains(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}
const overlap = (a: string, b: string) => contains(a, b) || contains(b, a)

function readRegistry(path: string): { entries: Entry[]; globalModel?: ModelConfig } {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return { entries: [] }
  const invalid = new Error('项目列表损坏，未覆盖原文件')
  if (!stat.isFile() || stat.nlink !== 1) throw invalid
  let data: { version: number; projects: Entry[]; globalModel?: ModelConfig }
  try { data = JSON.parse(readFileSync(path, 'utf8')) } catch { throw invalid }
  if (data?.version !== 1 || !Array.isArray(data.projects)) throw invalid
  const globalModel = data.globalModel === undefined ? undefined : validateGlobalModel(data.globalModel)
  const ids = new Set<string>()
  const active: string[] = []
  const entries = data.projects.map(item => {
    if (!item || typeof item.workspaceId !== 'string' || !uuid.test(item.workspaceId) || ids.has(item.workspaceId) ||
        typeof item.path !== 'string' || !isAbsolute(item.path) || resolve(item.path) !== item.path || item.path.includes('\0') ||
        typeof item.identity !== 'string' || !/^\d+:\d+:-?\d+$/.test(item.identity) ||
        (item.lastSession !== undefined && !validSession(item.lastSession)) ||
        (item.useGlobalModel !== undefined && typeof item.useGlobalModel !== 'boolean') ||
        (item.useGlobalModel && !globalModel) ||
        (item.hidden !== undefined && typeof item.hidden !== 'boolean')) throw invalid
    ids.add(item.workspaceId)
    if (!item.hidden) {
      if (active.some(root => overlap(root, item.path))) throw invalid
      active.push(item.path)
    }
    return { workspaceId: item.workspaceId, path: item.path, identity: item.identity,
      useGlobalModel: item.useGlobalModel || undefined,
      extensions: validateGrants(item.extensions ?? []),
      schedules: item.hidden || item.schedules === undefined ? [] : validateSchedules(item.schedules),
      settings: validateSettings(item.settings), lastSession: item.lastSession, hidden: item.hidden }
  })
  return { entries, globalModel }
}

/** One writer in the desktop main process. No repository settings, .env files or credentials are read here. */
export class HostStore {
  private readonly root: string
  private readonly rootIdentity: string
  private readonly file: string
  private entries: Entry[]
  private defaultModel?: ModelConfig

  constructor(userData: string) {
    if (!isAbsolute(userData)) throw new Error('应用数据目录必须是绝对路径')
    mkdirSync(userData, { recursive: true, mode: 0o700 })
    this.rootIdentity = directoryIdentity(userData)
    this.root = realpathSync.native(userData)
    this.file = join(this.root, 'projects.json')
    const { entries, globalModel } = readRegistry(this.file)
    this.entries = entries
    this.defaultModel = globalModel
    for (const row of this.entries) for (const grant of row.extensions ?? []) this.checkExtensionPath(grant.path)
  }

  private checkRoot(): void {
    if (realpathSync.native(this.root) !== this.root || directoryIdentity(this.root) !== this.rootIdentity) {
      throw new Error('应用数据目录已变化，请重新启动')
    }
  }

  private save(entries: Entry[], globalModel = this.defaultModel): void {
    this.checkRoot()
    const temp = this.file + '.' + randomUUID() + '.tmp'
    const fd = openSync(temp, 'wx', 0o600)
    try {
      try {
        writeFileSync(fd, JSON.stringify({ version: 1, projects: entries, globalModel }) + '\n')
        fsyncSync(fd)
      } finally { closeSync(fd) }
      renameSync(temp, this.file)
      this.entries = entries
      this.defaultModel = globalModel
    } finally { rmSync(temp, { force: true }) }
  }

  private entry(id: string): Entry {
    const item = this.entries.find(row => !row.hidden && row.workspaceId === id)
    if (!item) throw new Error('未登记此项目，请重新选择文件夹')
    try {
      if (realpathSync.native(item.path) !== item.path || directoryIdentity(item.path) !== item.identity ||
          overlap(item.path, this.root)) throw new Error()
    } catch {
      throw new Error('项目目录已移动、被替换或不可访问，请移出最近项目后重新选择')
    }
    return item
  }

  // Resolve only when exposing a project. The registry retains the independent local model.
  private project({ workspaceId, path, settings, lastSession, useGlobalModel }: Entry): Project {
    return { workspaceId, path, name: basename(path), ...(lastSession ? { lastSession } : {}),
      ...(useGlobalModel ? { useGlobalModel } : {}),
      settings: { ...settings, ...(useGlobalModel ? this.defaultModel : {}) } }
  }

  globalModel(): ModelConfig | undefined { return this.defaultModel && modelConfig(this.defaultModel) }
  localModel(workspaceId: string): ModelConfig { return modelConfig(this.entry(workspaceId).settings) }

  // Keep missing projects removable, without touching each project on application startup.
  list(): Project[] { return this.entries.filter(row => !row.hidden).map(row => this.project(row)) }
  get(workspaceId: string): Project { return this.project(this.entry(workspaceId)) }

  add(path: string): Project {
    if (!isAbsolute(path)) throw new Error('项目目录必须是绝对路径')
    const canonical = realpathSync.native(path)
    const identity = directoryIdentity(canonical)
    if (overlap(canonical, this.root)) throw new Error('项目不能与应用数据目录重叠')
    for (const row of this.entries) {
      if (row.hidden) continue
      if (row.path === canonical || row.identity === identity) return this.open(row.workspaceId)
      if (overlap(canonical, row.path)) throw new Error('项目目录不能互相包含，请先移出重叠的最近项目')
    }
    const previous = this.entries.find(row => row.path === canonical && row.identity === identity)
    const item: Entry = previous ? { ...previous, hidden: false } : {
      workspaceId: randomUUID(), path: canonical, identity, settings: { ...defaults },
      useGlobalModel: this.defaultModel ? true : undefined,
    }
    this.save([item, ...this.entries.filter(row => row !== previous)])
    return this.project(item)
  }

  open(workspaceId: string): Project {
    const item = this.entry(workspaceId)
    if (this.entries[0] !== item) this.save([item, ...this.entries.filter(row => row !== item)])
    return this.project(item)
  }

  globalHome(): string {
    this.checkRoot()
    const home = join(this.root, 'global')
    mkdirSync(home, { recursive: true, mode: 0o700 })
    directoryIdentity(home)
    return home
  }

  home(workspaceId: string): string {
    const item = this.entry(workspaceId)
    this.checkRoot()
    const homes = join(this.root, 'workspaces'), home = join(homes, item.workspaceId)
    for (const dir of [homes, home]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      directoryIdentity(dir) // A pre-existing symlink must not redirect journals into a project.
    }
    return home
  }

  forget(workspaceId: string): void {
    const item = this.entries.find(row => !row.hidden && row.workspaceId === workspaceId)
    if (!item) throw new Error('未登记此项目')
    // Only the native folder picker can reactivate the same directory. Require new grants.
    const settings: Settings = { ...item.settings, approval: 'ask', allowShell: false }
    this.save(this.entries.map(row => row === item ? { ...item, settings, extensions: [], schedules: [], hidden: true } : row))
  }

  schedules(workspaceId: string): ScheduledTask[] {
    return structuredClone(this.entry(workspaceId).schedules ?? [])
  }

  // Enumerating timers must not probe potentially unavailable project folders.
  // The scheduler rechecks directory identity before dispatching a turn.
  allSchedules(): { workspaceId: string; tasks: ScheduledTask[] }[] {
    return this.entries.flatMap(({ workspaceId, hidden, schedules }) =>
      !hidden && schedules?.length ? [{ workspaceId, tasks: structuredClone(schedules) }] : [])
  }

  saveSchedules(workspaceId: string, tasks: ScheduledTask[]): void {
    const item = this.entry(workspaceId)
    const schedules = validateSchedules(tasks)
    this.save(this.entries.map(row => row === item ? { ...item, schedules } : row))
  }

  checkExtensionPath(path: string) {
    if (overlap(this.root, path)) throw new Error('扩展目录不能与应用数据目录重叠')
  }

  extensions(workspaceId: string): ExtensionGrant[] {
    return structuredClone(this.entry(workspaceId).extensions ?? [])
  }

  saveExtensions(workspaceId: string, grants: ExtensionGrant[]) {
    const item = this.entry(workspaceId)
    const extensions = validateGrants(grants)
    for (const grant of extensions) this.checkExtensionPath(grant.path)
    this.save(this.entries.map(row => row === item ? { ...item, extensions } : row))
  }

  saveSettings(workspaceId: string, settings: Settings, mode: ModelMode = 'project'): Project {
    const item = this.entry(workspaceId)
    if (!['project', 'global', 'setGlobal'].includes(mode)) throw new Error('模型配置方式无效')
    if (mode === 'global' && !this.defaultModel) throw new Error('请先设置全局默认模型')
    const validated = validateSettings(settings)
    const globalModel = mode === 'setGlobal' ? modelConfig(validated) : this.defaultModel
    const updated = { ...item, useGlobalModel: mode === 'project' ? undefined : true,
      settings: mode === 'project' ? validated : { ...validated, ...modelConfig(item.settings) } }
    this.save(this.entries.map(row => row === item ? updated : row), globalModel)
    return this.project(updated)
  }

  clearLastSession(workspaceId: string, sessionId: string): void {
    const item = this.entry(workspaceId)
    if (item.lastSession === sessionId) {
      this.save(this.entries.map(row => row === item ? { ...item, lastSession: undefined } : row))
    }
  }

  setLastSession(workspaceId: string, sessionId: string): void {
    const item = this.entry(workspaceId)
    if (!validSession(sessionId)) throw new Error('无效的会话 ID')
    if (item.lastSession !== sessionId) {
      this.save(this.entries.map(row => row === item ? { ...item, lastSession: sessionId } : row))
    }
  }
}

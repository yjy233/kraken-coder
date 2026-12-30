import type { ExtensionGrant } from './extension-grants.js'
import type { BrowserRequest } from './browser-tool.js'
import { utilityProcess } from 'electron'
import { join } from 'node:path'
import type { Activity, GoalState, Project, ServerFrame, TurnState } from './shared.js'

interface Delegate {
  browser(worker: ProjectWorker, session: string, request: BrowserRequest, signal: AbortSignal): Promise<unknown>
  activity(worker: ProjectWorker, status: Activity[]): void
  goal(worker: ProjectWorker, sessionId: string, goal: GoalState): void
  scheduledState(worker: ProjectWorker, sessionId: string, status: TurnState['status']): void
  frame(worker: ProjectWorker, token: string, frame: ServerFrame): void
  exit(worker: ProjectWorker, unexpected: boolean): void
}

function workerEnv() {
  const env: Record<string, string> = {}
  for (const k of ['HOME', 'TMPDIR', 'USER', 'LANG', 'LC_ALL']) {
    if (process.env[k]) env[k] = process.env[k]!
  }
  // Finder has a shorter PATH than a login shell. Never source startup files or the project's .env.
  env.PATH = [...new Set(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
    ...(process.env.PATH ?? '').split(':').filter(dir => dir.startsWith('/'))])].join(':')
  return env
}

export class ProjectWorker {
  readonly child: Electron.UtilityProcess
  private pending = new Map<number, { resolve(value: any): void; reject(e: Error): void; timeout: NodeJS.Timeout }>()
  private seq = 0
  private closing = false
  private dead = false
  private readonly exit: Promise<void>
  activity: Activity[] = []
  readonly tokens = new Set<string>()
  readonly ready: Promise<void>

  constructor(readonly project: Project, home: string, key: string, delegate: Delegate, grants: ExtensionGrant[]) {
    this.child = utilityProcess.fork(join(__dirname, 'worker.cjs'), [], {
      serviceName: 'Kraken Agent', env: workerEnv(), cwd: home,
    })
    const browserCalls = new Map<number, AbortController>()
    this.exit = new Promise(done => {
      this.child.once('exit', () => {
        this.dead = true
        for (const call of browserCalls.values()) call.abort()
        for (const req of this.pending.values()) {
          clearTimeout(req.timeout)
          req.reject(new Error('项目进程已退出，请重新打开项目并核对执行状态'))
        }
        this.pending.clear()
        delegate.exit(this, !this.closing)
        done()
      })
    })
    this.child.on('message', data => {
      if (this.dead) return
      if (data.type === 'browser-cancel') {
        browserCalls.get(data.id)?.abort()
      } else if (data.type === 'browser') {
        const { id } = data
        const controller = new AbortController()
        browserCalls.set(id, controller)
        const reply = (value: unknown, error?: string) => {
          browserCalls.delete(id)
          if (!this.dead && !controller.signal.aborted) this.child.postMessage({ type: 'browser-reply', id, value, error })
        }
        void delegate.browser(this, data.session, data.request, controller.signal).then(
          value => reply(value), error => reply(undefined, error instanceof Error ? error.message : '浏览器请求失败'))
      } else if (data.type === 'activity') {
        delegate.activity(this, data.activity)
        this.activity = data.activity
      } else if (data.type === 'goal') {
        delegate.goal(this, data.sessionId, data.goal)
      } else if (data.type === 'scheduled-state') {
        delegate.scheduledState(this, data.sessionId, data.status)
      } else if (data.type === 'frame') {
        if (this.tokens.has(data.token)) delegate.frame(this, data.token, data.frame)
      } else if (data.type === 'reply') {
        const req = this.pending.get(data.id)
        if (!req) return
        this.pending.delete(data.id)
        clearTimeout(req.timeout)
        if (data.error) req.reject(new Error(data.error))
        else req.resolve(data.value)
      }
    })
    this.ready = this.send('init', project, home, key || null, grants).then(reply => {
      if (reply.version !== 1 || reply.workspaceId !== project.workspaceId || reply.workspace !== project.path) {
        throw new Error('工作进程版本或目录不一致')
      }
    }).catch(error => {
      this.closing = true
      this.child.kill()
      throw error
    })
  }
  send(method: string, ...args: unknown[]): Promise<any> {
    if (this.dead || this.closing) return Promise.reject(new Error('项目已关闭'))
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('请求超时，结果未知。请先核对会话，避免重复执行。'))
      }, 15_000)
      this.pending.set(id, { resolve, reject, timeout })
      try { this.child.postMessage({ id, method, args }) }
      catch (error) { clearTimeout(timeout); this.pending.delete(id); reject(error) }
    })
  }
  async close(force: boolean) {
    if (this.dead || this.closing) return this.exit
    if (!force && this.activity.length) throw new Error('当前项目仍有任务、待审批或待发消息')
    const result = this.send('shutdown', force)
    this.closing = true
    try { await result }
    catch (error) {
      if (!force && !this.dead) { this.closing = false; throw error }
      this.child.kill()
    }
    const kill = setTimeout(() => this.child.kill(), 2500)
    try { await this.exit } finally { clearTimeout(kill) }
  }
}

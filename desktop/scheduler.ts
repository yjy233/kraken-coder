import { randomUUID } from 'node:crypto'
import type { HostStore } from './host-store.js'
import { nextRun, validateScheduleInput } from './schedule-calendar.js'
import type { ScheduledTask, ScheduleRun } from './shared.js'

type Store = Pick<HostStore, 'schedules' | 'saveSchedules' | 'allSchedules'>
type Status = Exclude<ScheduleRun['status'], 'running'>
interface Host {
  serial(id: string, action: () => Promise<void>): Promise<void>
  busy(id: string): boolean
  prepare(id: string): Promise<{ sessionId: string; start(prompt: string): Promise<void> }>
  changed(id: string): void
  finished(id: string, task: ScheduledTask): void
}

const running = (task: ScheduledTask) => task.runs[0]?.status === 'running'
function find(tasks: ScheduledTask[], id: unknown) {
  const task = tasks.find(t => t.id === id)
  if (!task) throw new Error('定时任务已移除，请刷新列表')
  return task
}
function future(task: ScheduledTask, now: number) {
  const next = nextRun(task.cadence, now)
  if (next === null) throw new Error('请选择将来的执行时间')
  return next
}

/** One main-process clock. IPC and clock dispatch share the project lock; a
 * running Agent turn never holds that lock while waiting for tools or approval. */
export class Scheduler {
  private timer?: NodeJS.Timeout
  private stopped = true
  private ticking = false
  private active = new Map<string, string>()
  private retry = new Map<string, number>()

  constructor(private store: Store, private host: Host, private now = Date.now) {}

  start() {
    this.stopped = false
    // A previously claimed slot must not be re-issued after an unclean exit.
    for (const { workspaceId, tasks } of this.store.allSchedules()) {
      if (!tasks.some(running)) continue
      try { this.list(workspaceId) } catch { /* Missing projects can still be forgotten. */ }
    }
    this.wake()
  }
  stop() {
    this.stopped = true
    clearTimeout(this.timer)
  }
  wake() {
    if (this.stopped || this.ticking) return
    clearTimeout(this.timer)
    let earliest = Infinity
    for (const { workspaceId, tasks } of this.store.allSchedules()) {
      if (this.active.has(workspaceId) || this.host.busy(workspaceId)) continue
      for (const task of tasks) if (task.enabled && task.nextRun !== null) {
        earliest = Math.min(earliest, Math.max(task.nextRun, this.retry.get(workspaceId) ?? 0))
      }
    }
    if (earliest !== Infinity) {
      // Periodically check wall time so system clock changes cannot strand a long timer.
      this.timer = setTimeout(() => void this.tick(), Math.max(0, Math.min(60_000, earliest - this.now())))
      this.timer.unref()
    }
  }
  async tick() {
    if (this.stopped || this.ticking) return
    this.ticking = true
    try {
      const now = this.now()
      const due = this.store.allSchedules().filter(({ workspaceId: id, tasks }) =>
        !this.active.has(id) && !this.host.busy(id) && (this.retry.get(id) ?? 0) <= now &&
        tasks.some(t => t.enabled && t.nextRun !== null && t.nextRun <= now))
      await Promise.all(due.map(({ workspaceId: id }) => this.host.serial(id, async () => {
        if (this.stopped || this.active.has(id) || this.host.busy(id)) return
        // An edit, pause or deletion may have queued ahead of the timer.
        const tasks = this.list(id)
        const first = tasks.filter(t => t.enabled && t.nextRun !== null && t.nextRun <= this.now())
          .sort((a, b) => a.nextRun! - b.nextRun!)[0]
        if (first) await this.launch(id, tasks, first, false)
      }).catch(() => {
        // Never execute without validating the project and persisting the claim.
        this.retry.set(id, this.now() + 60_000)
      })))
    } finally {
      this.ticking = false
      this.wake()
    }
  }

  private commit(id: string, tasks: ScheduledTask[]) {
    this.store.saveSchedules(id, tasks)
    this.retry.delete(id)
    this.host.changed(id)
    this.wake()
    return tasks
  }
  list(id: string) {
    const tasks = this.store.schedules(id)
    let changed = false
    for (const task of tasks) {
      const run = task.runs[0]
      if (run?.status === 'running' && (!run.sessionId || this.active.get(id) !== run.sessionId)) {
        run.status = 'interrupted'
        run.error = '上次执行中断，请核对会话后再决定是否重跑'
        changed = true
      }
    }
    return changed ? this.commit(id, tasks) : tasks
  }
  save(id: string, value: unknown, taskId?: unknown) {
    const input = validateScheduleInput(value)
    const tasks = this.list(id)
    const now = this.now()
    if (taskId === undefined) {
      if (tasks.length >= 100) throw new Error('每个项目最多保留 100 个定时任务')
      const task: ScheduledTask = { ...input, id: randomUUID(), enabled: true, nextRun: null, runs: [] }
      task.nextRun = future(task, now)
      tasks.unshift(task)
    } else {
      const task = find(tasks, taskId)
      if (running(task)) throw new Error('请在本次执行结束后编辑任务')
      const wasOnce = task.cadence.kind === 'once' && (task.cadence.at <= now || !!task.runs.length)
      const unchanged = JSON.stringify(task.cadence) === JSON.stringify(input.cadence)
      Object.assign(task, input)
      const next = future(task, now)
      if (!task.enabled && wasOnce) task.enabled = true
      if (task.enabled && (!unchanged || task.nextRun === null)) task.nextRun = next
    }
    return this.commit(id, tasks)
  }
  async action(id: string, taskId: unknown, action: unknown) {
    const tasks = this.list(id)
    const task = find(tasks, taskId)
    if (action === 'run') {
      if (this.host.busy(id) || this.active.has(id)) throw new Error('项目正忙，请在任务结束后再立即运行')
      return this.launch(id, tasks, task, true)
    }
    if (action === 'delete') {
      if (running(task)) throw new Error('请先在会话中停止正在执行的任务')
      return this.commit(id, tasks.filter(t => t !== task))
    }
    if (action === 'pause' && task.enabled) {
      task.enabled = false
      task.nextRun = null
    } else if (action === 'resume' && !task.enabled) {
      task.nextRun = future(task, this.now())
      task.enabled = true
    } else throw new Error('请检查定时任务的操作和当前状态')
    return this.commit(id, tasks)
  }

  private async launch(id: string, tasks: ScheduledTask[], task: ScheduledTask, manual: boolean) {
    const run: ScheduleRun = { startedAt: this.now(), status: 'running' }
    // Collapse missed slots, preserve the original interval phase, and consume
    // a one-shot even when the user explicitly runs it ahead of time.
    if (task.cadence.kind === 'once') {
      task.nextRun = null
      task.enabled = false
    } else if (!manual || (task.nextRun !== null && task.nextRun <= run.startedAt)) {
      task.nextRun = nextRun(task.cadence, run.startedAt, task.nextRun ?? undefined)
    }
    task.runs = [run, ...task.runs.slice(0, 9)]
    let prepared: Awaited<ReturnType<Host['prepare']>>
    try { prepared = await this.host.prepare(id) }
    catch {
      run.status = 'failed'
      run.error = '无法创建执行会话，请检查项目、模型设置和凭证'
      this.commit(id, tasks)
      this.host.finished(id, task)
      return tasks
    }
    run.sessionId = prepared.sessionId
    this.active.set(id, run.sessionId)
    try { this.commit(id, tasks) }
    catch (error) { this.active.delete(id); throw error }
    try { await prepared.start(task.prompt) }
    catch {
      // A lost IPC acknowledgement does not prove the Agent never started.
      this.finish(id, run.sessionId, 'interrupted')
      return this.list(id)
    }
    return tasks
  }

  finish(id: string, sessionId: string, status: Status) {
    if (this.active.get(id) !== sessionId) return
    this.active.delete(id)
    const tasks = this.store.schedules(id)
    const task = tasks.find(t => running(t) && t.runs[0].sessionId === sessionId)
    if (!task) return
    const run = task.runs[0]
    run.status = status
    if (status === 'interrupted') run.error = '执行中断或结果未知，请先核对会话'
    if (status === 'failed') run.error = '执行失败，请打开会话查看详情'
    this.commit(id, tasks)
    this.host.finished(id, task)
  }
  disconnected(id: string) {
    const sessionId = this.active.get(id)
    if (sessionId) this.finish(id, sessionId, 'interrupted')
  }
}

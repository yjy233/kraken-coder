import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentService } from '../src/server/agent-service.js'
import { checkStorageDirectory, sessionId } from '../src/session/store.js'
import type { Tool } from '../src/tools/registry.js'
import type { GoalAction, GoalState, TurnState } from './shared.js'

type Run = {
  state: GoalState; remaining: number; turn?: string; off?: () => void
  demoSuccess?: boolean
  report?: { status: 'completed' | 'blocked' | 'continue'; reason: string }
}
const limit = 5

/** One worker owns the runs. Only an explicit tool report can authorize another turn. */
export class Goals {
  private runs = new Map<string, Run>()
  private folder: string
  constructor(private service: AgentService, home: string, private demo: boolean,
    private notify: (id: string, state: GoalState) => void) {
    this.folder = join(home, 'goals')
  }
  private path(id: string) {
    checkStorageDirectory(this.folder)
    return join(this.folder, sessionId(id) + '.json')
  }
  private save(id: string, state: GoalState) {
    const path = this.path(id), temp = path + '.' + randomUUID()
    mkdirSync(this.folder, { recursive: true, mode: 0o700 })
    try {
      writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 })
      renameSync(temp, path)
    } finally { rmSync(temp, { force: true }) }
    this.notify(id, state)
  }
  async get(id: string): Promise<GoalState | null> {
    await this.service.session(id) // Enforce the same project/provider binding as a turn.
    const current = this.runs.get(id)
    if (current) return current.state
    const path = this.path(id), stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return null
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128000) throw new Error('目标记录无效')
    const state: GoalState = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof state?.objective !== 'string' || !state.objective.trim() || state.objective.length > 16000 ||
        !Number.isSafeInteger(state.turns) || state.turns < 0 || !['active','paused','completed','blocked','cancelled'].includes(state.status) ||
        (state.reason !== undefined && typeof state.reason !== 'string')) throw new Error('目标记录无效')
    // Never resume unattended after a crash or a project worker restart.
    if (state.status === 'active') return { ...state, status: 'paused', reason: '上次运行中断，请核对结果后恢复' }
    return state
  }
  tools(id: string): Tool[] {
    const run = this.runs.get(id)
    if (!run || this.demo) return []
    return [{
      name: 'goal_report', effect: 'state',
      description: `Goal mode is active (turn ${run.state.turns}). You MUST call goal_report as the last tool before answering. Report completed with verification evidence, blocked when user input is required, or continue with meaningful progress and a concrete autonomous next step.`,
      parameters: { type: 'object', additionalProperties: false, required: ['status','reason'], properties: {
        status: { type: 'string', enum: ['completed','blocked','continue'] }, reason: { type: 'string', maxLength: 1000 },
      } },
      prepare: async args => ({ preview: '更新目标进度', run: async signal => {
        signal.throwIfAborted()
        if (this.runs.get(id) !== run || !String(args.reason).trim()) throw new Error('目标已停止或缺少进度说明')
        run.report = { status: args.status as NonNullable<Run['report']>['status'], reason: String(args.reason).trim() }
        return { recorded: true, remaining: run.remaining }
      } }),
    }]
  }
  async action(id: string, action: GoalAction, objective?: string) {
    const old = await this.get(id), run = this.runs.get(id)
    if (action === 'pause' || action === 'cancel') {
      if (!old || (!run && (action === 'pause' || !['paused','blocked'].includes(old.status)))) throw new Error('目标未运行')
      const status = action === 'pause' ? 'paused' : 'cancelled'
      this.detach(id, run)
      try { if (run?.turn) await this.service.cancelTurn(id, run.turn) }
      finally { this.save(id, { ...old, status, reason: undefined }) }
      return
    }
    if (run || this.service.activity().some(a => a.sessionId === id)) throw new Error('请先处理当前会话的任务或待发消息')
    let state: GoalState
    if (action === 'resume' && old && ['paused','blocked'].includes(old.status)) {
      state = { ...old, status: 'active', reason: undefined }
    } else if (action === 'start' && typeof objective === 'string' && objective.trim() && objective.length <= 16000) {
      if (old && ['paused', 'blocked'].includes(old.status)) throw new Error('请先恢复或取消已有目标')
      state = { objective: objective.trim(), status: 'active', turns: 0 }
    } else throw new Error('无法执行该目标操作，请检查状态和目标内容（最多 16000 字符）')
    await this.next(id, { state, remaining: limit })
  }
  private detach(id: string, run?: Run) {
    run?.off?.()
    this.runs.delete(id)
  }
  private async next(id: string, run: Run) {
    run.state = { ...run.state, turns: run.state.turns + 1 }
    run.remaining--
    run.report = undefined
    run.turn = undefined
    this.runs.set(id, run)
    try {
      this.save(id, run.state)
      run.off = this.service.subscribe(id, frame => {
        if (frame.type === 'event' && frame.turnId === run.turn) {
          const e = frame.event
          // Subsequent work or steering supersedes a report, even if a tool failed.
          if (e.type === 'tool.start' || (e.type === 'tool.end' && !e.ok) ||
              (e.type === 'message' && (e.message as { role?: string })?.role === 'user')) run.report = undefined
          if (this.demo && e.type === 'turn.completed') {
            const answer = String(e.answer)
            if (run.state.objective === '/fix') run.demoSuccess = answer.includes('修改后 node --test calculator.test.js 通过')
            else if (run.state.objective === '/agents') run.demoSuccess = answer.startsWith('两个只读子代理已返回结果')
            else {
              try { run.demoSuccess = JSON.parse(answer)?.ok === true } catch { run.demoSuccess = false }
            }
          }
          return
        }
        if (frame.type !== 'state' || !frame.turn) return
        if (frame.turn.status === 'running') { run.turn ??= frame.turn.id; return }
        if (frame.turn.id !== run.turn) return
        run.off?.()
        // AgentService releases this session and drains explicit user inputs after publishing state.
        const turn = frame.turn
        queueMicrotask(() => this.finish(id, run, turn))
      })
      await this.service.startTurn(id, run.state.objective)
    } catch (error) {
      this.detach(id, run)
      this.save(id, { ...run.state, status: 'paused', reason: '目标启动失败，请检查项目状态' })
      throw error
    }
  }
  private finish(id: string, run: Run, turn: TurnState) {
    if (this.runs.get(id) !== run) return
    const report = run.report
    let status: GoalState['status'] = 'paused', reason: string | undefined
    if (turn.status !== 'completed') reason = turn.error || '回合已停止'
    else if (this.demo) {
      status = run.demoSuccess ? 'completed' : 'blocked'
      reason = run.demoSuccess ? '离线演示命令已完成' : '离线演示未完成，请检查命令和工具结果'
    }
    else if (!report) reason = '模型未报告目标进度，请核对结果'
    else if (report.status !== 'continue') { status = report.status; reason = report.reason }
    else if (!run.remaining) reason = `已连续运行 ${limit} 轮，请确认是否继续`
    else if (this.service.activity().some(a => a.sessionId === id)) reason = '当前会话有其他任务或待发消息，请处理后恢复'
    else {
      run.state = { ...run.state, reason: report.reason }
      void this.next(id, run).catch(() => this.notify(id, { ...run.state, status: 'paused', reason: '续跑失败，请检查项目状态' }))
      return
    }
    this.detach(id, run)
    try { this.save(id, { ...run.state, status, reason }) }
    catch { this.notify(id, { ...run.state, status: 'paused', reason: '无法保存目标状态，请检查存储权限' }) }
  }
}

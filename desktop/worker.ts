import { BrowserChannel } from './browser-channel.js'
import { browserTool } from './browser-tool.js'
import { defaults } from '../src/config.js'
import { createAgentService, type AgentService } from '../src/server/agent-service.js'
import type { ExtensionGrant } from './extension-grants.js'
import { desktopCatalog, previewExtension, publicSources } from './extensions.js'
import { Goals } from './goals.js'
import type { Project, ServerFrame } from './shared.js'

let grants: ExtensionGrant[] = []
let goals: Goals
const channel = process.parentPort
const browser = new BrowserChannel(message => channel.postMessage(message))
let service: AgentService | undefined
const subscriptions = new Map<string, () => void>()

async function boot(project: Project, home: string, key: string | null, initial: ExtensionGrant[]) {
  if (service) throw new Error('重复启动工作进程')
  grants = initial
  const { provider, model, baseUrl, approval, allowShell, reasoningEffort, contextWindowTokens, contextChars, contextCompactRatio } = project.settings
  service = await createAgentService({
    workspace: project.path, home, isolated: true, apiKey: key, allowShell,
    config: { ...defaults, provider, model, baseUrl, approval, reasoningEffort, contextWindowTokens, contextChars, contextCompactRatio },
    hostCatalog: workspace => desktopCatalog(workspace, grants),
    hostTools: id => [browserTool(id, browser.call), browserTool(id, browser.call, 'chrome'), ...goals.tools(id)],
    onActivity: () => channel.postMessage({ type: 'activity', activity: service?.activity() ?? [] }),
  })
  goals = new Goals(service, home, provider === 'demo', (sessionId, goal) => channel.postMessage({ type: 'goal', sessionId, goal }))
  const info = await service.info()
  return { workspaceId: project.workspaceId, version: info.version, workspace: info.workspace }
}

async function run(method: string, [session, a, b, c, d]: any[]) {
  if (method === 'init') return boot(session, a, b, c)
  if (!service) throw new Error('工作进程未就绪')
  switch (method) {
    case 'sessions': return service.sessions()
    case 'archives': return service.archives()
    case 'archiveSession': return service.archiveSession(session)
    case 'restoreSession': return service.restoreSession(session)
    case 'deleteSession': return service.deleteSession(session)
    case 'createSession': return service.createSession()
    case 'extensions': return { ...await service.extensions(), sources: publicSources(grants) }
    case 'previewExtension': return previewExtension(session)
    case 'setExtensions':
      if (service.activity().length) throw new Error('请先完成项目任务、审批和待发消息')
      grants = session
      return
    case 'getGoal': return goals.get(session)
    case 'goalAction': return goals.action(session, a, b)
    case 'startScheduled': {
      // The host creates a fresh session. Follow only its first turn, even if
      // the user adds a follow-up or a background job later wakes the session.
      let turnId: string | undefined
      let announced = false
      const off = service.subscribe(session, frame => {
        if (frame.type === 'event' && !announced && (frame.event.type === 'turn.input' ||
            (frame.event.type === 'message' && (frame.event.message as { role?: string })?.role === 'user'))) {
          // Only now is the first prompt available to the session index.
          announced = true
          channel.postMessage({ type: 'scheduled-state', sessionId: session, status: 'running' })
        }
        if (frame.type !== 'state' || !frame.turn) return
        turnId ??= frame.turn.id
        if (turnId !== frame.turn.id || frame.turn.status === 'running') return
        off()
        channel.postMessage({ type: 'scheduled-state', sessionId: session, status: frame.turn.status })
      })
      try { return await service.startTurn(session, a) }
      catch (error) { off(); throw error }
    }
    case 'startTurn': return service.startTurn(session, a)
    case 'approve': return service.approve(session, a, b)
    case 'answerQuestion': return service.answerQuestion(session, a, b)
    case 'cancelTurn': return service.cancelTurn(session, a)
    case 'agentAction': return service.agentAction(session, a, b, c, d)
    case 'cancelJob': return service.cancelJob(session, a)
    case 'queueInput': return service.queueInput(session, a, b, c)
    case 'removeInput': return service.removeInput(session, a)
    case 'resumeFollowUps': return service.resumeFollowUps(session)
    case 'watch': {
      let initial: ServerFrame | undefined
      const off = service.subscribe(session, frame => {
        if (frame.type === 'snapshot') initial = frame
        else channel.postMessage({ type: 'frame', token: a, frame })
      })
      subscriptions.set(a, off)
      return initial
    }
    case 'unwatch':
      subscriptions.get(session)?.()
      subscriptions.delete(session)
      return
    case 'shutdown':
      if (!session && service.activity().length) throw new Error('项目仍有任务或待发消息，请先完成或停止')
      for (const off of subscriptions.values()) off()
      subscriptions.clear()
      return service.close()
    default: throw new Error('未知操作')
  }
}

channel.on('message', async ({ data }) => {
  if (data.type === 'browser-reply') return browser.reply(data.id, data.value, data.error)
  const { id, method, args } = data
  try {
    const value = await run(method, args)
    channel.postMessage({ type: 'reply', id, value })
    if (method === 'shutdown') setImmediate(() => process.exit(0))
  } catch (error) {
    const message = error instanceof Error ? error.message : '工作进程请求失败'
    channel.postMessage({ type: 'reply', id, error: message })
  }
})

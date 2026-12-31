import { ExternalChrome } from './chrome.js'
import { SideBrowser } from './browser.js'
import type { BrowserRequest } from './browser-tool.js'
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, powerMonitor, protocol, safeStorage, session } from 'electron'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canvasFrame, canvasPolicy } from '../src/client/canvas.js'
import { imagePath, localImage } from '../src/tools/images.js'
import { listChatModels } from '../src/providers/models.js'
import { profileForBaseUrl } from '../src/providers/profiles.js'
import { HostStore, validateEndpoint, validateSettings } from './host-store.js'
import { checkedKey, Vault } from './vault.js'
import { manageExtensions } from './manage-extensions.js'
import { ProjectWorker } from './project-worker.js'
import { Scheduler } from './scheduler.js'
import type { Activity, ActivityMap, BrowserControl, ChromeControl, GoalState, ModelConfig, Project, ProjectView, HostEvent, ServerFrame, Target, TurnState } from './shared.js'

const origin = 'kraken://app/'
const assets: Record<string, string> = {
  'index.html': 'text/html; charset=utf-8', 'main.js': 'text/javascript; charset=utf-8',
  'main.css': 'text/css; charset=utf-8', 'avatar.jpg': 'image/jpeg',
}
protocol.registerSchemesAsPrivileged([{ scheme: 'kraken', privileges: { standard: true, secure: true } }])
const workers = new Map<string, ProjectWorker>()
const idle = new Map<ProjectWorker, NodeJS.Timeout>()
const locks = new Map<string, Promise<unknown>>()
const vault = new Vault(safeStorage)
let store: HostStore
let scheduler: Scheduler
let win: BrowserWindow | undefined
let browser: SideBrowser | undefined
let chrome: ExternalChrome | undefined
const chromeCleanup = new Set<Promise<void>>()
let closing = false, stopped = false, promptOpen = false
let windowGeneration = 0

function emit(event: HostEvent) {
  if (win && !win.isDestroyed()) win.webContents.send('kraken:event', event)
}
function summary(): ActivityMap {
  return Object.fromEntries([...workers].map(([id, worker]) => [id, worker.activity]))
}
function onIdle(worker: ProjectWorker) {
  clearTimeout(idle.get(worker))
  idle.delete(worker)
  if (closing || worker.tokens.size || worker.activity.length) return
  const id = worker.project.workspaceId
  idle.set(worker, setTimeout(() => {
    void serial(id, async () => {
      if (workers.get(id) === worker && !worker.tokens.size && !worker.activity.length) await worker.close(false)
    }).catch(() => {})
  }, 120_000))
}
function serial<T>(id: string, action: () => Promise<T>): Promise<T> {
  // A global edit waits for outstanding operations and excludes new opens,
  // scheduled starts and project edits until all affected workers have closed.
  const before = id === '*' ? [...locks.values()] : [locks.get(id), locks.get('*')]
  const next = Promise.allSettled(before).then(action)
  locks.set(id, next)
  const clear = () => { if (locks.get(id) === next) locks.delete(id) }
  next.then(clear, clear)
  return next
}
function closeBrowser() {
  if (chrome) {
    const closing = chrome.dispose()
    chromeCleanup.add(closing)
    void closing.then(() => chromeCleanup.delete(closing))
    chrome = undefined
  }
  browser?.dispose()
  browser = undefined
}
const delegate = {
  async browser(worker: ProjectWorker, sessionId: string, request: BrowserRequest, signal: AbortSignal) {
    const workspaceId = worker.project.workspaceId
    if (closing || workers.get(workspaceId) !== worker || !browser?.matches({ workspaceId, sessionId })) {
      throw new Error('浏览器仅对当前打开的会话可用')
    }
    if (request.target === 'chrome') {
      if (!chrome) throw new Error('Chrome 会话已关闭')
      return chrome.run(request, signal)
    }
    return browser.run(request, signal)
  },
  activity(worker: ProjectWorker, next: Activity[]) {
    const id = worker.project.workspaceId
    if (workers.get(id) !== worker) return
    const old = worker.activity
    worker.activity = next
    onIdle(worker)
    if (old.length && !next.length) scheduler.wake()
    emit({ type: 'activity', activity: summary() })
    if (closing || win?.isFocused() || !Notification.isSupported()) return
    for (const item of next) {
      const previous = old.find(x => x.sessionId === item.sessionId)
      const asking = item.questions && !previous?.questions
      if (!asking && (!item.approvals || previous?.approvals)) continue
      const note = new Notification(asking
        ? { title: 'Kraken · 等待回答', body: '有问题需要你回答，点击查看会话。' }
        : { title: 'Kraken · 等待审批', body: '有一项操作需要确认，点击查看详情。' })
      note.on('click', () => show({ workspaceId: id, sessionId: item.sessionId }))
      note.show()
    }
  },
  goal(worker: ProjectWorker, sessionId: string, goal: GoalState) {
    const workspaceId = worker.project.workspaceId
    if (workers.get(workspaceId) === worker) emit({ type: 'goal', target: { workspaceId, sessionId }, goal })
  },
  scheduledState(worker: ProjectWorker, sessionId: string, status: TurnState['status']) {
    const id = worker.project.workspaceId
    if (workers.get(id) !== worker) return
    if (status === 'running') return emit({ type: 'schedules', workspaceId: id })
    void serial(id, async () => scheduler.finish(id, sessionId, status)).catch(() => scheduler.wake())
  },
  frame(worker: ProjectWorker, token: string, frame: ServerFrame) {
    if (workers.get(worker.project.workspaceId) === worker && win && !win.isDestroyed()) {
      win.webContents.send('kraken:frame', token, frame)
    }
  },
  exit(worker: ProjectWorker, unexpected: boolean) {
    clearTimeout(idle.get(worker))
    idle.delete(worker)
    const id = worker.project.workspaceId
    if (workers.get(id) !== worker) return
    workers.delete(id)
    if (unexpected) void serial(id, async () => scheduler.disconnected(id)).catch(() => scheduler.wake())
    scheduler.wake()
    if (browser?.target.workspaceId === id) closeBrowser()
    if (unexpected) emit({ type: 'disconnected', workspaceId: id, message: '项目进程已中断，重新连接后请核实上次操作的结果。' })
    emit({ type: 'activity', activity: summary() })
  },
}

function needsKey(model: ModelConfig) {
  return model.provider === 'responses' || model.provider === 'compatible' && !!profileForBaseUrl(model.baseUrl)
}

function keyHome(id: string, global: boolean) {
  return global ? store.globalHome() : store.home(id)
}

async function connect(project: Project) {
  const { workspaceId: id, settings } = project
  const home = store.home(id)
  let entry = { key: '', temporary: false }
  if (settings.provider !== 'demo') {
    try { entry = await vault.read(project.useGlobalModel ? store.globalHome() : home, settings.baseUrl) }
    catch {
      // Allow recovery without destroying inaccessible ciphertext or sending an unauthenticated request.
      if (workers.has(id)) throw new Error('无法读取凭证，请检查系统钥匙串')
      return { worker: undefined, hasKey: false, temporaryKey: false, keyUnavailable: true }
    }
    if (!entry.key && needsKey(settings)) return { worker: undefined, hasKey: false, temporaryKey: false, keyUnavailable: true }
  }
  let worker = workers.get(id)
  if (!worker) {
    if (closing) throw new Error('正在退出')
    store.get(id)
    worker = new ProjectWorker(project, home, entry.key, delegate, store.extensions(id))
    workers.set(id, worker)
  }
  await worker.ready
  onIdle(worker)
  return { worker, hasKey: !!entry.key, temporaryKey: entry.temporary }
}

async function view(project: Project): Promise<ProjectView> {
  const { worker, hasKey, temporaryKey, keyUnavailable } = await connect(project)
  return { project, sessions: worker ? await worker.send('sessions') : [], hasKey, temporaryKey, keyUnavailable,
    globalModel: store.globalModel(), localModel: store.localModel(project.workspaceId) }
}

function createScheduler() {
  return new Scheduler(store, {
    serial,
    busy: id => closing || !!workers.get(id)?.activity.length,
    async prepare(id) {
      // Do not reorder recent projects, switch the visible conversation or
      // transfer an existing tab to an unattended turn.
      const { worker } = await connect(store.get(id))
      if (!worker || closing) throw new Error('当前项目无法启动')
      const sessionId: string = (await worker.send('createSession')).id
      return { sessionId, async start(prompt) {
        if (closing) throw new Error('应用正在退出')
        await worker.send('startScheduled', sessionId, prompt)
      } }
    },
    changed: workspaceId => emit({ type: 'schedules', workspaceId }),
    finished(workspaceId, task) {
      if (closing || win?.isFocused() || !Notification.isSupported()) return
      const { sessionId, status } = task.runs[0]
      const title = status === 'completed' ? '已完成' : status === 'cancelled' ? '已停止' : '未完成'
      const note = new Notification({ title: 'Kraken · 定时任务' + title, body: task.name })
      note.on('click', () => show(sessionId ? { workspaceId, sessionId } : undefined))
      note.show()
    },
  })
}

function checkedId(id: unknown): string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('无效的目标 ID')
  return id
}
function release(token: string) {
  if (browser?.token === token) closeBrowser()
  for (const worker of workers.values()) if (worker.tokens.delete(token)) {
    void worker.send('unwatch', token).catch(() => {})
    onIdle(worker)
  }
}
function detach() {
  ++windowGeneration
  for (const worker of workers.values()) for (const token of worker.tokens) release(token)
}
const projectCommands = new Set(['openRecent', 'forgetProject', 'saveSettings', 'retryKey', 'keyStatus', 'sessions', 'archives', 'createSession', 'extensions', 'addExtension', 'changeExtension', 'listModels', 'listSchedules', 'saveSchedule', 'scheduleAction'])
const sessionMutations = new Set(['archiveSession', 'restoreSession', 'deleteSession'])
const sessionCommands = new Set([...sessionMutations, 'watch', 'getGoal', 'goalAction', 'agentAction', 'startTurn', 'cancelTurn', 'cancelJob', 'approve', 'answerQuestion', 'queueInput', 'removeInput', 'resumeFollowUps'])
async function request(method: string, args: unknown[]) {
  if (closing) throw new Error('应用正在退出')
  const generation = windowGeneration
  const [target, a, b, c] = args
  if (method === 'bootstrap') return { projects: store.list(), activity: summary() }
  if (method === 'unwatch') return release(checkedId(target))
  if (method === 'localImage') {
    const owner = browser
    if (!target || !owner?.matches(target as Target) || typeof a !== 'string') throw new Error('图片所属会话已切换')
    const root = store.get(checkedId((target as Target).workspaceId)).path
    const result = await localImage(root, a)
    if (generation !== windowGeneration || browser !== owner) throw new Error('图片所属会话已切换')
    if (!result.outside || b !== true) return result
    const confirmed = await dialog.showMessageBox(win!, {
      type: 'question', message: '在当前会话中查看项目外的图片？',
      detail: imagePath(a) + '\n\n仅在本机预览。图片内容不会发送给模型。', buttons: ['取消', '查看图片'], cancelId: 0, defaultId: 0,
    })
    if (confirmed.response !== 1 || generation !== windowGeneration || browser !== owner) return result
    const image = await localImage(root, a, true)
    if (generation !== windowGeneration || browser !== owner) throw new Error('图片所属会话已切换')
    return image
  }
  if (method === 'chrome') {
    if (!target || !browser?.matches(target as Target) || !chrome) throw new Error('Chrome 会话已切换')
    return chrome.control(a as ChromeControl)
  }
  if (method === 'browser') {
    if (!target || !browser?.matches(target as Target)) throw new Error('浏览器会话已切换')
    return browser.control(a as BrowserControl)
  }
  if (method === 'chooseProject') {
    const result = await dialog.showOpenDialog(win!, { title: '打开本地项目', properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths[0] || generation !== windowGeneration) return null
    return serial('*', async () => {
      if (closing || generation !== windowGeneration) return null
      return view(store.add(result.filePaths[0]))
    })
  }
  if (!projectCommands.has(method) && !sessionCommands.has(method)) throw new Error('未支持的操作')
  const id = checkedId(projectCommands.has(method) ? target : (target as Target)?.workspaceId)
  if (method === 'listModels') {
    const endpoint = validateEndpoint(a)
    // Only the credential snapshot needs serialization. A slow catalog must not block cancellation.
    const key = await serial(id, async () => {
      const project = store.get(id)
      const home = keyHome(id, c === undefined ? !!project.useGlobalModel : c === true)
      return checkedKey(b) ?? (await vault.read(home, endpoint)).key
    })
    if (generation !== windowGeneration || closing) throw new Error('窗口已关闭')
    if (!key && profileForBaseUrl(endpoint)) throw new Error('请先填写该服务的 API Key')
    return listChatModels(endpoint, key)
  }
  return serial(method === 'saveSettings' && c === 'setGlobal' ? '*' : id, async () => {
    if (generation !== windowGeneration || closing) throw new Error('窗口已关闭')
    const worker = workers.get(id)
    if (method === 'forgetProject') {
      await worker?.close(false)
      store.forget(id)
      scheduler.wake()
      return
    }
    if (method === 'openRecent') return view(store.open(id))
    const project = store.get(id)
    if (method === 'keyStatus') {
      const endpoint = validateEndpoint(a)
      try {
        const entry = await vault.read(keyHome(id, b === true), endpoint)
        return { hasKey: !!entry.key, temporaryKey: entry.temporary }
      } catch { return { hasKey: false, temporaryKey: false, keyUnavailable: true } }
    }
    if (method === 'listSchedules') return scheduler.list(id)
    if (method === 'saveSchedule') return scheduler.save(id, a, b)
    if (method === 'scheduleAction') return scheduler.action(id, a, b)
    if (method === 'retryKey') {
      // Retry only the current project's active endpoint, without restarting its worker.
      const home = keyHome(id, !!project.useGlobalModel), { baseUrl, provider } = project.settings
      if (provider === 'demo' || baseUrl !== a) throw new Error('项目设置已变更，请重新打开项目')
      const entry = await vault.read(home, baseUrl)
      if (!entry.key) throw new Error('请在项目设置中重新填写 API Key')
      if (!entry.temporary) return
      await vault.save(home, baseUrl, entry.key)
      if ((await vault.read(home, baseUrl)).temporary) throw new Error('仍无法加密密钥，请检查系统安全存储后重试。')
      return
    }
    if (method === 'saveSettings') {
      const mode = c === undefined ? (project.useGlobalModel ? 'global' : 'project') : c
      if (mode !== 'global' && mode !== 'setGlobal' && mode !== 'project') throw new Error('模型配置范围无效')
      const input = validateSettings(a)
      const globalModel = store.globalModel()
      if (mode === 'global' && (!globalModel || b !== undefined)) throw new Error('请先设置全局默认模型，或切换到项目独立配置')
      const settings = mode === 'global' ? { ...input, ...globalModel } : input
      const home = keyHome(id, mode !== 'project')
      const affected = [...workers.values()].filter(other =>
        other === worker || mode === 'setGlobal' && other.project.useGlobalModel)
      const busy = affected.find(other => other.activity.length)
      if (busy) throw new Error('请等「' + busy.project.name + '」的任务结束并处理待发消息后再修改设置')
      let key = checkedKey(b)
      if (args[4] === true) {
        // Promotion is explicit and can never forward a key to an edited URL.
        if (mode !== 'setGlobal' || key !== undefined || project.useGlobalModel || settings.provider === 'demo' ||
            settings.provider !== project.settings.provider || settings.baseUrl !== project.settings.baseUrl) {
          throw new Error('仅可将当前项目的密钥用于相同的模型服务和接口地址')
        }
        key = (await vault.read(store.home(id), settings.baseUrl)).key
        if (!key) throw new Error('当前项目没有可复用的密钥')
      }
      if (needsKey(settings) && key === undefined && !(await vault.read(home, settings.baseUrl)).key) {
        throw new Error('请填写该模型服务的 API Key，或选择已配置的全局默认模型')
      }
      if (settings.provider !== 'demo' && mode !== 'global') await vault.save(home, settings.baseUrl, key, async () => {
        if (!win || generation !== windowGeneration || closing) return false
        const result = await dialog.showMessageBox(win, {
          type: 'warning', message: '无法加密新密钥，要移除旧密钥吗？',
          detail: (mode === 'setGlobal' ? '继续会移除该接口的全局密钥，影响所有跟随项目。' : '继续会移除此项目在该接口已保存的密钥。') +
            '新密钥仅本次运行有效，重启后需重新填写。取消会保留旧密钥和原设置。',
          buttons: ['取消', '移除旧密钥并临时使用新密钥'], cancelId: 0, defaultId: 0,
        })
        return result.response === 1 && generation === windowGeneration && !closing
      })
      await Promise.all(affected.map(other => other.close(false)))
      return view(store.saveSettings(id, settings, mode))
    }
    if (!worker) throw new Error('请打开项目设置，重新配置模型或选择离线 Demo')
    await worker.ready
    if (method === 'addExtension' || method === 'changeExtension') {
      return manageExtensions(store, worker, {
        checkWindow() {
          if (!win || win.isDestroyed() || generation !== windowGeneration || closing) throw new Error('窗口已关闭')
        },
        async choose(kind) {
          const skill = kind === 'skill'
          const result = await dialog.showOpenDialog(win!, {
            title: skill ? '添加技能目录' : '添加本地插件',
            message: skill ? '选择包含 SKILL.md 的目录、技能集合或单个 SKILL.md。' : '选择含有 plugin.json 或 .codex-plugin/plugin.json 的插件根目录。',
            properties: skill ? ['openFile', 'openDirectory', 'showHiddenFiles'] : ['openDirectory', 'showHiddenFiles'],
            buttonLabel: skill ? '添加并启用' : '检查插件',
          })
          return result.canceled ? undefined : result.filePaths[0]
        },
        async confirm(path, preview) {
          const { name, hooks, servers, skills } = preview
          const result = await dialog.showMessageBox(win!, {
            type: 'warning', message: '在「' + worker.project.name + '」信任并启用插件 ' + name + '？',
            detail: [path, '技能 ' + skills + ' 个 · Hook ' + hooks.length + ' 类 · MCP ' + servers.length + ' 个',
              '插件内容会随本地目录更新。开启 Shell 后，插件可按项目审批策略以你的身份执行命令，访问本机文件和网络。完全权限模式会自动执行。仅启用你信任的插件。'].join('\n\n'),
            buttons: ['取消', '信任并启用'], cancelId: 0, defaultId: 0,
          })
          return result.response === 1
        },
      }, method, a, b)
    }
    if (projectCommands.has(method)) return worker.send(method)
    const sessionId = checkedId((target as Target).sessionId)
    if (sessionMutations.has(method)) {
      store.home(id) // Revalidate the storage root before a destructive operation.
      await worker.send(method, sessionId)
      if (method !== 'restoreSession') {
        if (browser?.matches({ workspaceId: id, sessionId })) closeBrowser()
        store.clearLastSession(id, sessionId)
      }
      return
    }
    if (method === 'watch') {
      const token = checkedId(a)
      worker.tokens.add(token)
      onIdle(worker)
      try {
        const first = await worker.send(method, sessionId, token)
        if (!win || !worker.tokens.has(token) || generation !== windowGeneration) throw new Error('已切换窗口')
        closeBrowser()
        browser = new SideBrowser(token, { workspaceId: id, sessionId }, win, emit)
        chrome = new ExternalChrome(state => emit({ type: 'chrome-state', target: { workspaceId: id, sessionId }, state }))
        store.setLastSession(id, sessionId)
        return first
      } catch (error) { release(token); throw error }
    }
    if (method === 'agentAction') return worker.send(method, sessionId, checkedId(a), checkedId(b), c, args[4])
    if (method === 'getGoal' || method === 'goalAction') return worker.send(method, sessionId, a, b)
    if (method === 'startTurn') return worker.send(method, sessionId, a)
    if (method === 'resumeFollowUps') return worker.send(method, sessionId)
    return worker.send(method, sessionId, checkedId(a), b, c)
  })
}

function show(target?: Target) {
  if (closing) return
  if (win) {
    if (win.isMinimized()) win.restore()
    win.show(); win.focus()
    if (target) emit({ type: 'focus', target })
    return
  }
  const window = win = new BrowserWindow({
    width: 1320, height: 850, minWidth: 860, minHeight: 570,
    title: 'Kraken Desktop', titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 18 },
    backgroundColor: '#ffffff', show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), sandbox: true, nodeIntegration: false,
      contextIsolation: true, webSecurity: true, webviewTag: false,
    },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  // Canvas subframes load during a live turn. Only replacing the top-level
  // document invalidates renderer subscriptions and session-owned browsers.
  window.webContents.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) detach()
  })
  window.webContents.on('render-process-gone', () => { detach(); if (!closing) window.reload() })
  window.on('closed', () => { detach(); win = undefined })
  window.once('ready-to-show', () => window.show())
  void window.loadURL(origin + 'index.html').then(() => { if (target) emit({ type: 'focus', target }) })
}

async function shutdown() {
  if (closing || promptOpen) return
  const active = [...workers.values()].filter(worker => worker.activity.length)
  if (active.length) {
    promptOpen = true
    const result = await dialog.showMessageBox({
      type: 'warning', message: '停止任务并退出 Kraken？',
      detail: active.map(worker => worker.project.name).join('、') + ' 仍有任务或待发消息。退出将中止执行并清空待发消息。关闭窗口则可以继续运行。',
      buttons: ['返回应用', '停止并退出'], cancelId: 0, defaultId: 0,
    })
    promptOpen = false
    if (result.response !== 1) { show(); return }
  }
  closing = true
  scheduler?.stop()
  await Promise.allSettled([...locks.values()])
  await Promise.allSettled([...workers.values()].map(worker => worker.close(true)))
  closeBrowser()
  await Promise.allSettled(chromeCleanup)
  stopped = true
  app.quit()
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => { if (app.isReady()) show() })
  app.on('activate', () => { if (app.isReady() && store) show() })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !workers.size) app.quit() })
  app.on('before-quit', event => { if (!stopped) { event.preventDefault(); void shutdown() } })
  void app.whenReady().then(() => {
    store = new HostStore(app.getPath('userData'))
    scheduler = createScheduler()
    powerMonitor.on('resume', () => scheduler.wake())
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' },
    ]))
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    protocol.handle('kraken', async ({ url }) => {
      if (url === origin + 'canvas-frame.html') return new Response(canvasFrame, { headers: {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': canvasPolicy, 'Referrer-Policy': 'no-referrer',
      } })
      const file = url.slice(origin.length)
      if (!url.startsWith(origin) || !Object.hasOwn(assets, file)) return new Response(null, { status: 404 })
      return new Response(new Uint8Array(await readFile(join(__dirname, file))), { headers: {
        'Content-Type': assets[file]!, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "frame-ancestors 'none'",
      } })
    })
    ipcMain.handle('kraken:request', async (event, method, args) => {
      try {
        if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
            event.senderFrame.url !== origin + 'index.html' || typeof method !== 'string' || !Array.isArray(args)) {
          throw new Error('无效窗口请求')
        }
        return { ok: true, value: await request(method, args) }
      } catch (error) { return { ok: false, message: error instanceof Error ? error.message : '请求失败' } }
    })
    show()
    scheduler.start()
  }).catch(error => { dialog.showErrorBox('Kraken 启动失败', String(error)); app.quit() })
}

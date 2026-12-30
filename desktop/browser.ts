import { session, WebContentsView, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { browserAction, webAddress, type BrowserRequest } from './browser-tool.js'
import { pageAction } from './browser-page.js'
import type { BrowserControl, BrowserState, HostEvent, Target } from './shared.js'

function allowed(url: string) {
  try { webAddress(url); return true } catch { return false }
}

// A watch owns one in-memory Chromium partition. Never load external content
// in the app renderer, inherit its preload, or expose the page to other sessions.
export class SideBrowser {
  private view?: WebContentsView
  private page = randomUUID()
  private controls = new Map<string, string>()
  private bounds?: Electron.Rectangle
  private agent?: string
  private error?: string
  private lifetime = new AbortController()

  constructor(readonly token: string, readonly target: Target, private win: BrowserWindow, private emit: (event: HostEvent) => void) {}

  matches({ workspaceId, sessionId }: Target) {
    return this.target.workspaceId === workspaceId && this.target.sessionId === sessionId
  }

  private create() {
    const isolated = session.fromPartition('kraken-web-' + randomUUID(), { cache: false })
    isolated.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
    isolated.setPermissionCheckHandler(() => false)
    isolated.setDevicePermissionHandler(() => false)
    isolated.on('will-download', event => event.preventDefault())
    isolated.webRequest.onBeforeRequest((details, reply) => {
      const resource = details.resourceType !== 'mainFrame' && /^(?:data|blob|wss?):/.test(details.url)
      reply({ cancel: !resource && !allowed(details.url) })
    })
    const view = this.view = new WebContentsView({ webPreferences: {
      session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
      webSecurity: true, navigateOnDragDrop: false, disableDialogs: true, devTools: false,
    } })
    const wc = view.webContents
    view.setVisible(false)
    this.win.contentView.addChildView(view)
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-frame-navigate', event => { if (!allowed(event.url)) event.preventDefault() })
    wc.on('will-redirect', event => { if (!allowed(event.url)) event.preventDefault() })
    wc.on('will-prevent-unload', event => event.preventDefault())
    wc.on('did-start-navigation', event => {
      if (!event.isMainFrame) return
      this.page = randomUUID()
      this.controls.clear()
      this.error = undefined
      this.update()
    })
    wc.on('did-fail-load', (_, code, reason, _url, main) => {
      if (main && code !== -3) { this.error = '网页加载失败 · ' + reason; this.update() }
    })
    wc.on('render-process-gone', () => { this.error = '页面已中断，请重新加载'; this.update() })
    const update = () => this.update()
    wc.on('did-start-loading', update)
    wc.on('did-stop-loading', update)
    wc.on('did-navigate', update)
    wc.on('did-navigate-in-page', update)
    wc.on('page-title-updated', update)
    return view
  }

  private state(): BrowserState {
    const wc = this.view?.webContents
    return {
      url: wc?.getURL() ?? '', title: wc?.getTitle().slice(0, 200) ?? '', loading: !!wc?.isLoadingMainFrame(),
      canGoBack: !!wc?.navigationHistory.canGoBack(), canGoForward: !!wc?.navigationHistory.canGoForward(),
      agent: this.agent, error: this.error,
    }
  }

  private update() {
    if (this.lifetime.signal.aborted || this.view?.webContents.isDestroyed()) return
    const state = this.state()
    if (this.bounds) this.view?.setBounds(this.bounds)
    this.view?.setVisible(!!this.bounds && !!state.url && !state.error)
    this.emit({ type: 'browser-state', target: this.target, state })
  }

  control(control: BrowserControl) {
    if (control?.action === 'layout') {
      const b = control.bounds
      if (b === null) this.bounds = undefined
      else {
        const [width, height] = this.win.getContentSize()
        if (![b.x, b.y, b.width, b.height].every(Number.isSafeInteger) ||
          b.x < 0 || b.y < 44 || b.width <= 0 || b.height <= 0 || b.x + b.width > width + 1 || b.y + b.height > height + 1) {
          throw new Error('浏览器尺寸无效')
        }
        this.bounds = { x: b.x, y: b.y, width: b.width, height: b.height }
      }
    } else if (control?.action === 'clear') {
      this.closePage()
    } else {
      const wc = this.view?.webContents
      if (!this.bounds && control?.action !== 'open-link') throw new Error('请先展开浏览器')
      switch (control?.action) {
        case 'open-link':
        case 'navigate': {
          const url = webAddress(control.url)
          if (control.action === 'open-link') this.emit({ type: 'browser-open', target: this.target })
          void (this.view ?? this.create()).webContents.loadURL(url).catch(() => { /* did-fail-load handles errors */ })
          break
        }
        case 'back': wc?.navigationHistory.goBack(); break
        case 'forward': wc?.navigationHistory.goForward(); break
        case 'reload': wc?.reload(); break
        case 'stop': wc?.stop(); break
        default: throw new Error('无效的浏览器操作')
      }
    }
    this.update()
    return this.state()
  }

  async run(request: BrowserRequest, signal: AbortSignal) {
    const command = browserAction(request.command)
    const active = AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(25_000)])
    active.throwIfAborted()
    const current = this.state()
    if (command.action !== 'navigate' && (!allowed(current.url) || current.loading || current.error)) {
      throw new Error('请先打开网页并等待加载完成')
    }
    const control = 'ref' in command ? this.controls.get(command.ref) : undefined
    if ('ref' in command && !control) throw new Error('控件已过期，请重新读取页面')
    if (request.inspect) {
      const url = current.url && new URL(current.url)
      return { page: this.page, location: url && url.origin + url.pathname, control }
    }
    if (this.agent) throw new Error('浏览器正在执行另一项操作')
    this.agent = command.action
    this.emit({ type: 'browser-open', target: this.target })
    this.update()
    const stop = () => { if (command.action === 'navigate') this.view?.webContents.stop() }
    try {
      // Do not carry out a background operation before the native panel is mounted.
      for (let i = 0; !this.bounds && i < 200; i++) await wait(25, undefined, { signal: active })
      if (!this.bounds || !this.win.isVisible() || this.win.isMinimized()) throw new Error('请展开当前会话的浏览器')
      if (request.page !== this.page) throw new Error('审批后页面已变化，请重新确认')
      active.throwIfAborted()
      const wc = (this.view ?? this.create()).webContents
      if (command.action === 'navigate') {
        active.addEventListener('abort', stop, { once: true })
        await wc.loadURL(command.url)
        active.throwIfAborted()
        if (new URL(wc.getURL()).origin !== new URL(command.url).origin) {
          return { redirected: true, message: 'Redirected to a different origin. Use snapshot to inspect the destination.' }
        }
      }
      const action = command.action === 'navigate' ? { action: 'snapshot' } : command
      const url = webAddress(wc.getURL())
      const code = '(' + pageAction.toString() + ')(...' + JSON.stringify([action, randomUUID(), url]) + ')'
      const page = this.page
      const result = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code }])
      active.throwIfAborted()
      if (action.action === 'snapshot') {
        if (page !== this.page || !this.bounds) throw new Error('页面已变化，请重新读取')
        this.controls.clear()
        for (const item of result.controls) this.controls.set(item.ref, item.role + ' · ' + item.label)
        return { untrustedPage: true, ...result }
      }
      return result
    } finally {
      active.removeEventListener('abort', stop)
      this.agent = undefined
      this.update()
    }
  }

  private closePage() {
    const view = this.view
    this.view = undefined
    this.page = randomUUID()
    this.controls.clear()
    this.error = undefined
    if (!view || view.webContents.isDestroyed()) return
    const isolated = view.webContents.session
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(view)
    view.webContents.close()
    void isolated.clearStorageData().catch(() => {})
    void isolated.closeAllConnections().catch(() => {})
  }

  dispose() {
    this.lifetime.abort()
    this.closePage()
  }
}

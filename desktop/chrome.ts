import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { browserAction, webAddress, type BrowserAction, type BrowserRequest } from './browser-tool.js'
import { pageAction } from './browser-page.js'
import { markControlledTab } from './chrome-marker.js'
import { ChromePipe } from './chrome-pipe.js'
import type { ChromeControl, ChromeState } from './shared.js'

interface Tab {
  pipe: ChromePipe
  session: string
  frame: string
  url: string
  loading: boolean
  loader?: string
  context?: number
}

// Limit the model to the original, visible tab of a dedicated Chrome process.
// The renderer and worker never receive a pipe, CDP method, script or selector.
export class ExternalChrome {
  private tab?: Tab
  private page = randomUUID()
  private controls = new Map<string, string>()
  private busy = false
  private disposed = false
  private cleanup = new Set<Promise<void>>()

  constructor(private emit: (state: ChromeState) => void) {}

  private invalidate() {
    this.page = randomUUID()
    this.controls.clear()
    if (this.tab) this.tab.context = undefined
  }

  private async open(signal: AbortSignal) {
    if (this.tab) return this.tab
    const pipe = new ChromePipe(({ sessionId, method, params }) => {
      const tab = this.tab
      if (!tab || pipe !== tab.pipe || !tab.session) return
      if (method === 'Target.detachedFromTarget' && params.sessionId === tab.session) return pipe.close()
      if (sessionId !== tab.session) return
      if (method === 'Page.frameNavigated' && !params.frame.parentId) {
        this.invalidate()
        tab.frame = params.frame.id
        tab.loader = params.frame.loaderId
        tab.url = params.frame.url + (params.frame.urlFragment ?? '')
      } else if (method === 'Page.navigatedWithinDocument' && params.frameId === tab.frame) {
        this.invalidate()
        tab.url = params.url
      } else if (method === 'Page.frameStartedLoading' && params.frameId === tab.frame) {
        this.invalidate()
        tab.loading = true
      } else if (method === 'Page.frameStoppedLoading' && params.frameId === tab.frame) {
        tab.loading = false
      } else if (method === 'Page.javascriptDialogOpening') {
        void pipe.send('Page.handleJavaScriptDialog', { accept: false }, tab.session).catch(() => {})
      }
    }, () => {
      if (this.tab?.pipe !== pipe) return
      this.tab = undefined
      this.invalidate()
      if (!this.disposed) this.emit({ open: false })
    })
    this.cleanup.add(pipe.closed)
    void pipe.closed.then(() => this.cleanup.delete(pipe.closed))
    const tab: Tab = { pipe, session: '', frame: '', url: '', loading: false }
    this.tab = tab
    this.invalidate()
    try {
      await pipe.send('Browser.setDownloadBehavior', { behavior: 'deny' })
      let id: string | undefined
      while (!id) {
        const { targetInfos } = await pipe.send('Target.getTargets')
        id = targetInfos.find((item: { type: string; url: string }) => item.type === 'page' && item.url === 'about:blank')?.targetId
        if (!id) await wait(50, undefined, { signal })
      }
      tab.session = (await pipe.send('Target.attachToTarget', { targetId: id, flatten: true })).sessionId
      await pipe.send('Page.enable', {}, tab.session)
      // Chrome's automation infobar describes the entire window. Mark only the
      // original tab, including its initial blank document and future navigations.
      await pipe.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(${markControlledTab.toString()})()`, worldName: 'KrakenTabMarker', runImmediately: true,
      }, tab.session)
      await pipe.send('Page.setInterceptFileChooserDialog', { enabled: true }, tab.session)
      const { frameTree: { frame } } = await pipe.send('Page.getFrameTree', {}, tab.session)
      tab.frame = frame.id
      tab.loader = frame.loaderId
      tab.url = frame.url + (frame.urlFragment ?? '')
      signal.throwIfAborted()
      this.emit({ open: true })
      return tab
    } catch (error) {
      pipe.close()
      throw error
    }
  }

  private async exclusive<T>(signal: AbortSignal, task: (active: AbortSignal) => Promise<T>) {
    if (this.disposed) throw new Error('Chrome 会话已关闭')
    if (this.busy) throw new Error('Chrome 正在执行另一项操作')
    const active = AbortSignal.any([signal, AbortSignal.timeout(25_000)])
    active.throwIfAborted()
    this.busy = true
    const stop = () => this.tab?.pipe.close()
    active.addEventListener('abort', stop, { once: true })
    try {
      const result = await task(active)
      active.throwIfAborted()
      return result
    } catch (error) {
      if (active.aborted) throw new Error('已停止或超时，已关闭此会话的 Chrome 窗口')
      throw error
    } finally {
      active.removeEventListener('abort', stop)
      this.busy = false
    }
  }

  async control(control: ChromeControl): Promise<ChromeState> {
    switch (control?.action) {
      case 'status': break
      case 'close': this.tab?.pipe.close(); break
      case 'focus':
      case 'open':
        await this.exclusive(new AbortController().signal, async signal => {
          const tab = await this.open(signal)
          await tab.pipe.send('Page.bringToFront', {}, tab.session)
        })
        break
      default: throw new Error('无效的 Chrome 操作')
    }
    return { open: !!this.tab?.frame }
  }

  async run(request: BrowserRequest, signal: AbortSignal) {
    const command = browserAction(request.command)
    return this.exclusive(signal, async active => {
      let location = ''
      if (command.action !== 'navigate') {
        if (!this.tab || this.tab.loading || this.tab.url === 'about:blank') throw new Error('请先在外部 Chrome 打开网页并等待加载完成')
        const url = new URL(webAddress(this.tab.url))
        location = url.origin + url.pathname
      }
      const control = 'ref' in command ? this.controls.get(command.ref) : undefined
      if ('ref' in command && !control) throw new Error('控件已过期，请重新读取页面')
      if (request.inspect) return { page: this.page, location, control }
      if (request.page !== this.page) throw new Error('审批后 Chrome 页面已变化，请重新确认')
      const tab = await this.open(active)
      const page = this.page
      await tab.pipe.send('Page.bringToFront', {}, tab.session)
      active.throwIfAborted()
      if (page !== this.page || (command.action !== 'navigate' && request.page !== page)) throw new Error('Chrome 页面已变化，请重新确认')
      if (command.action === 'navigate') {
        const { errorText, isDownload, frameId, loaderId } = await tab.pipe.send('Page.navigate', { url: command.url }, tab.session)
        if (errorText || isDownload) throw new Error('Chrome 网页加载失败')
        while (this.tab === tab && tab.loading) await wait(50, undefined, { signal: active })
        if (this.tab !== tab || tab.frame !== frameId || (loaderId && loaderId !== tab.loader)) {
          throw new Error('Chrome 页面已变化，请重新确认')
        }
        if (new URL(webAddress(tab.url)).origin !== new URL(command.url).origin) {
          return { redirected: true, message: 'Redirected to another origin. Use snapshot to inspect the new page.' }
        }
        return this.evaluate(tab, { action: 'snapshot' }, active)
      }
      return this.evaluate(tab, command, active)
    })
  }

  private async evaluate(tab: Tab, command: Exclude<BrowserAction, { action: 'navigate' }>, signal: AbortSignal) {
    const page = this.page, url = webAddress(tab.url)
    if (!tab.context) {
      const { executionContextId } = await tab.pipe.send('Page.createIsolatedWorld', {
        frameId: tab.frame, worldName: 'Kraken',
      }, tab.session)
      if (page !== this.page) throw new Error('Chrome 页面已变化，请重新读取')
      tab.context = executionContextId
    }
    signal.throwIfAborted()
    const { result, exceptionDetails } = await tab.pipe.send('Runtime.callFunctionOn', {
      functionDeclaration: pageAction.toString(), executionContextId: tab.context,
      arguments: [command, randomUUID(), url].map(value => ({ value })), returnByValue: true,
    }, tab.session)
    signal.throwIfAborted()
    if (exceptionDetails) throw new Error('页面或控件已变化，或操作不受支持，请重新读取 Chrome 页面')
    if (command.action === 'snapshot') {
      if (page !== this.page) throw new Error('Chrome 页面已变化，请重新读取')
      this.controls.clear()
      for (const item of result.value.controls) this.controls.set(item.ref, item.role + ' · ' + item.label)
      return { untrustedPage: true, ...result.value }
    }
    return result.value
  }

  async dispose() {
    this.disposed = true
    this.tab?.pipe.close()
    await Promise.all(this.cleanup)
  }
}

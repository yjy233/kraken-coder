import type { BrowserCall } from './browser-tool.js'

// Reverse requests carry only a validated browser operation, never renderer IPC or executable code.
export class BrowserChannel {
  private nextId = 0
  private pending = new Map<number, (value: unknown, error?: Error) => void>()
  constructor(private send: (message: unknown) => void) {}

  call: BrowserCall = (session, request, signal) => {
    signal.throwIfAborted()
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => cancel(new Error('浏览器请求超时')), 30_000)
      const finish = (value: unknown, error?: Error) => {
        this.pending.delete(id)
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve(value)
      }
      const cancel = (error: Error) => {
        finish(undefined, error)
        this.send({ type: 'browser-cancel', id })
      }
      const abort = () => cancel(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      this.pending.set(id, finish)
      try { this.send({ type: 'browser', id, session, request }) }
      catch (e) { finish(undefined, e as Error) }
    })
  }
  reply(id: number, value: unknown, error?: string) {
    this.pending.get(id)?.(value, error ? new Error(error) : undefined)
  }
}

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'

export function chromePath() {
  const paths = process.platform === 'darwin'
    ? ['/Applications', join(homedir(), 'Applications')].map(dir => join(dir, 'Google Chrome.app/Contents/MacOS/Google Chrome'))
    : process.platform === 'win32'
      ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
          .flatMap(dir => dir ? [join(dir, 'Google/Chrome/Application/chrome.exe')] : [])
      : ['/usr/bin/google-chrome', '/opt/google/chrome/google-chrome']
  return paths.find(path => existsSync(path))
}

type Packet = { id?: number; sessionId?: string; method?: string; params?: any; result?: any; error?: unknown }

// Chrome DevTools Protocol uses NUL-delimited UTF-8 on fd 3/4. These pipes belong
// to this process only. Never discover/connect to a debugging port or user profile.
export class ChromePipe {
  private next = 0
  private input: Writable
  private pending = new Map<number, { resolve: (data: any) => void; reject: (error: Error) => void }>()
  private child
  private stopping = false
  readonly closed: Promise<void>

  constructor(event: (message: Packet) => void, onExit: () => void) {
    const binary = chromePath()
    if (!binary) throw new Error('未找到 Google Chrome，请先安装到默认应用目录')
    const folder = mkdtempSync(join(tmpdir(), 'kraken-chrome-'))
    const cleanup = () => rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
    try {
      mkdirSync(join(folder, 'Default'))
      writeFileSync(join(folder, 'Default/Preferences'), JSON.stringify({
        credentials_enable_service: false, profile: { password_manager_enabled: false, default_content_setting_values: {
          geolocation: 2, notifications: 2, media_stream_mic: 2, media_stream_camera: 2, popups: 2, automatic_downloads: 2,
        } },
      }))
      // Don't pass project environment variables, API keys or a cwd in a project to Chrome.
      const env = Object.fromEntries(['HOME', 'TMPDIR', 'USER', 'LANG', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR',
        'SystemRoot', 'LOCALAPPDATA', 'TEMP'].flatMap(k => process.env[k] ? [[k, process.env[k]]] : []))
      this.child = spawn(binary, [
        '--user-data-dir=' + folder, '--remote-debugging-pipe', '--enable-automation', '--no-first-run', '--no-default-browser-check',
        '--disable-background-networking', '--disable-sync', '--disable-extensions', '--disable-component-update',
        '--disable-default-apps', '--disable-search-engine-choice-screen', '--use-mock-keychain', '--password-store=basic', 'about:blank',
      ], { env, cwd: folder, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
    } catch (error) { void cleanup(); throw error }
    const child = this.child
    this.closed = new Promise<void>(done => {
      child.once('close', () => {
        this.close()
        void cleanup().then(done)
      })
    })
    const stop = () => this.close()
    this.input = child.stdio[3] as Writable
    child.on('error', stop)
    this.input.on('error', stop)
    const output = child.stdio[4] as Readable
    output.on('error', stop)
    output.once('end', stop)
    let buffer = ''
    output.setEncoding('utf8')
    output.on('data', (data: string) => {
      buffer += data
      if (buffer.length > 4_000_000) return stop()
      let end: number
      while (!this.stopping && (end = buffer.indexOf('\0')) !== -1) {
        const raw = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        let message: Packet
        try { message = JSON.parse(raw) } catch { return stop() }
        if (message.id === undefined) { event(message); continue }
        const pending = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) pending?.reject(new Error('Chrome 操作失败，请检查窗口和当前网页'))
        else pending?.resolve(message.result)
      }
    })
    this.onExit = onExit
  }

  private onExit: () => void

  send(method: string, params = {}, sessionId?: string): Promise<any> {
    if (this.stopping) return Promise.reject(new Error('Chrome 窗口已关闭'))
    const id = ++this.next
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.input.write(JSON.stringify({ id, method, params, sessionId }) + '\0')
    })
  }

  close() {
    if (this.stopping) return
    this.stopping = true
    for (const call of this.pending.values()) call.reject(new Error('Chrome 窗口已关闭'))
    this.pending.clear()
    this.onExit()
    const child = this.child
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      const force = setTimeout(() => child.kill('SIGKILL'), 1500)
      child.once('exit', () => clearTimeout(force))
    }
  }
}

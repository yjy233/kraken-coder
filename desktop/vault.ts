import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type Cipher = {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(value: string): Promise<Buffer>
  decryptStringAsync(data: Buffer): Promise<{ result: string }>
}

export function checkedKey(key: unknown): string | undefined {
  if (key !== undefined && (typeof key !== 'string' || !/^[!-~]{0,4096}$/.test(key))) throw new Error('API Key 格式无效')
  return key
}

/** One credential per project and normalized API endpoint. No plaintext fallback on disk. */
export class Vault {
  private readonly temporary = new Map<string, string>()
  private readonly writes = new Map<string, Promise<void>>()
  constructor(private cipher: Cipher) {}
  private file(home: string, url: string) {
    return join(home, 'key-' + createHash('sha256').update(url).digest('hex') + '.bin')
  }
  async read(home: string, url: string) {
    const file = this.file(home, url)
    await this.writes.get(file)
    if (this.temporary.has(file)) return { key: this.temporary.get(file)!, temporary: true }
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return { key: '', temporary: false }
    if (stat.isFile() && stat.size === 0) throw new Error('临时密钥已失效，请在项目设置中重新填写 API Key')
    try {
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024) throw new Error()
      const { result } = await this.cipher.decryptStringAsync(readFileSync(file))
      // A copied credential must not be sent to a different project or endpoint.
      const record = JSON.parse(result)
      if (record?.version !== 1 || record.scope !== file || !checkedKey(record.key)) throw new Error()
      return { key: record.key as string, temporary: false }
    } catch {
      throw new Error('读取已保存的 API Key 失败，请检查系统安全存储或重新设置密钥')
    }
  }
  async save(home: string, url: string, key?: string, confirmRemoval?: () => Promise<boolean>) {
    if (key === undefined) return
    checkedKey(key)
    const file = this.file(home, url)
    // Serialize replacements and deletions so a slow encryption cannot restore a deleted key.
    const previous = this.writes.get(file) ?? Promise.resolve()
    const write = previous.catch(() => {}).then(() => this.replace(file, key, confirmRemoval))
    this.writes.set(file, write)
    try { await write }
    finally { if (this.writes.get(file) === write) this.writes.delete(file) }
  }
  private async encrypt(file: string, key: string) {
    // A successful availability probe does not guarantee that the OS will allow this write.
    try {
      if (!(await this.cipher.isAsyncEncryptionAvailable())) return
      const data = await this.cipher.encryptStringAsync(JSON.stringify({ version: 1, scope: file, key }))
      if (Buffer.isBuffer(data) && data.length) return data
    } catch {
      // Never pass native errors (which can include input) to the renderer.
      return
    }
  }
  private async replace(file: string, key: string, confirmRemoval?: () => Promise<boolean>) {
    if (!key) {
      rmSync(file, { force: true })
      this.temporary.delete(file)
      return
    }
    const data = await this.encrypt(file, key)
    if (!data) {
      // Never discard an existing credential silently or reactivate it on restart.
      const stat = lstatSync(file, { throwIfNoEntry: false })
      if (stat && stat.size !== 0 && !(await confirmRemoval?.())) {
        throw new Error('已保留原密钥，未保存更改。请检查系统安全存储后重试。')
      }
      if (stat?.isFile() && stat.size === 0) {
        this.temporary.set(file, key)
        return
      }
    }
    // An empty file marks a required key, so a restart cannot silently turn a
    // scheduled task into an anonymous request to a compatible endpoint.
    const tmp = file + randomUUID()
    try {
      writeFileSync(tmp, data ?? Buffer.alloc(0), { flag: 'wx', mode: 0o600 })
      renameSync(tmp, file)
      if (data) this.temporary.delete(file)
      else this.temporary.set(file, key)
    } finally { rmSync(tmp, { force: true }) }
  }
}

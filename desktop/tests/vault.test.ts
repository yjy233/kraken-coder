import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Vault, checkedKey, type Cipher } from '../vault.js'

const endpoint = 'https://models.example.com/v1'
const otherEndpoint = 'https://models.example.com/other'
const empty = { key: '', temporary: false }

/** Opaque handles stand in for the native keychain. No credentials or OS prompts are needed. */
class TestCipher implements Cipher {
  available = true
  fail = false
  records = new Map<string, string>()
  async isAsyncEncryptionAvailable() { return this.available }
  async encryptStringAsync(value: string) {
    if (!this.available || this.fail) throw new Error('encryption failed')
    const handle = 'handle-' + this.records.size
    this.records.set(handle, value)
    return Buffer.from(handle)
  }
  async decryptStringAsync(data: Buffer) {
    const result = this.records.get(data.toString())
    if (!result) throw new Error('invalid ciphertext ' + data.toString())
    return { result }
  }
}
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'kraken-vault-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const a = join(root, 'project-a'), b = join(root, 'project-b')
  mkdirSync(a); mkdirSync(b)
  const cipher = new TestCipher()
  return { a, b, cipher, vault: new Vault(cipher) }
}

test('credentials are private, project and endpoint scoped, and survive a fresh Vault instance', async t => {
  const { a, b, cipher, vault } = fixture(t)
  await vault.save(a, endpoint, 'fake-key-A')
  assert.deepEqual(await vault.read(b, endpoint), empty)
  assert.deepEqual(await vault.read(a, otherEndpoint), empty)
  await vault.save(a, otherEndpoint, 'fake-key-other')
  await vault.save(b, endpoint, 'fake-key-B')
  await vault.save(a, endpoint, undefined)
  const next = new Vault(cipher)
  assert.deepEqual(await next.read(a, endpoint), { key: 'fake-key-A', temporary: false })
  assert.deepEqual(await next.read(a, otherEndpoint), { key: 'fake-key-other', temporary: false })
  assert.deepEqual(await next.read(b, endpoint), { key: 'fake-key-B', temporary: false })
  for (const dir of [a, b]) {
    for (const file of readdirSync(dir)) {
      assert.match(file, /^key-[a-f0-9]{64}\.bin$/)
      assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600)
      assert.match(readFileSync(join(dir, file), 'utf8'), /^handle-\d+$/)
    }
  }
  await next.save(a, endpoint, '')
  assert.deepEqual(await next.read(a, endpoint), empty)
  assert.equal((await next.read(a, otherEndpoint)).key, 'fake-key-other')
  assert.equal((await next.read(b, endpoint)).key, 'fake-key-B')
})

test('confirmed temporary replacement never restores the old value or permits anonymous requests on restart', async t => {
  const { a, b, cipher, vault } = fixture(t)
  await vault.save(a, endpoint, 'old')
  cipher.available = false
  await vault.save(a, endpoint, 'temporary', async () => true)
  assert.deepEqual(await vault.read(a, endpoint), { key: 'temporary', temporary: true })
  assert.deepEqual(await vault.read(a, otherEndpoint), empty)
  assert.deepEqual(await vault.read(b, endpoint), empty)
  assert.equal(readdirSync(a).length, 1)
  assert.equal(statSync(join(a, readdirSync(a)[0])).size, 0)
  await assert.rejects(new Vault(cipher).read(a, endpoint), /临时密钥已失效/)
  await vault.save(a, endpoint, '')
  assert.deepEqual(await vault.read(a, endpoint), empty)
  assert.deepEqual(readdirSync(a), [])
  await vault.save(a, endpoint, 'another-temporary')
  cipher.available = true
  await vault.save(a, endpoint, 'stored')
  assert.deepEqual(await vault.read(a, endpoint), { key: 'stored', temporary: false })
})

test('a copied or corrupt ciphertext is never returned for another project or endpoint', async t => {
  const { a, b, vault } = fixture(t)
  await vault.save(a, endpoint, 'fake-key-A')
  const original = readdirSync(a)[0]!
  await vault.save(a, otherEndpoint, 'fake-key-other')
  const other = readdirSync(a).find(file => file !== original)!
  copyFileSync(join(a, original), join(a, other))
  copyFileSync(join(a, original), join(b, original))
  await assert.rejects(vault.read(a, otherEndpoint), /读取已保存/)
  await assert.rejects(vault.read(b, endpoint), /读取已保存/)
  writeFileSync(join(a, original), 'secret-from-backend')
  await assert.rejects(vault.read(a, endpoint), (error: Error) => !error.message.includes('secret-from-backend'))
})

test('declining a temporary replacement preserves the committed value and hides native errors', async t => {
  const { a, cipher, vault } = fixture(t)
  await vault.save(a, endpoint, 'previous')
  cipher.fail = true
  await assert.rejects(vault.save(a, endpoint, 'replacement', async () => false), /已保留原密钥/)
  await assert.rejects(vault.save(a, endpoint, 'replacement'), /已保留原密钥/)
  assert.deepEqual(await vault.read(a, endpoint), { key: 'previous', temporary: false })
  assert.equal(readdirSync(a).length, 1)
  await vault.save(a, endpoint, '')
  assert.deepEqual(await vault.read(a, endpoint), empty)
})

for (const failure of ['probe', 'encrypt', 'empty result']) {
  test(`safeStorage ${failure} failure keeps a new key in memory and requires re-entry on restart`, async t => {
    const { a, b, cipher, vault } = fixture(t)
    if (failure === 'probe') cipher.isAsyncEncryptionAvailable = async () => { throw new Error('probe failed') }
    if (failure === 'encrypt') cipher.encryptStringAsync = async value => { throw new Error('native error ' + value) }
    if (failure === 'empty result') cipher.encryptStringAsync = async () => Buffer.alloc(0)
    await vault.save(a, endpoint, 'first')
    await vault.save(a, endpoint, undefined)
    assert.deepEqual(await vault.read(a, endpoint), { key: 'first', temporary: true })
    assert.deepEqual(await vault.read(b, endpoint), empty)
    assert.deepEqual(await vault.read(a, otherEndpoint), empty)
    const next = new Vault(cipher)
    await assert.rejects(next.read(a, endpoint), /临时密钥已失效/)
    await next.save(a, endpoint, 'second')
    assert.deepEqual(await next.read(a, endpoint), { key: 'second', temporary: true })
    const [marker] = readdirSync(a)
    assert.equal(statSync(join(a, marker)).size, 0)
    assert.equal(statSync(join(a, marker)).mode & 0o777, 0o600)
    await next.save(a, endpoint, '')
    assert.deepEqual(await next.read(a, endpoint), empty)
  })
}

test('filesystem failures are not mistaken for safeStorage failures', async t => {
  const { a, cipher, vault } = fixture(t)
  const missing = join(a, 'missing')
  await assert.rejects(vault.save(missing, endpoint, 'test'), { code: 'ENOENT' })
  cipher.fail = true
  await assert.rejects(vault.save(missing, endpoint, 'temporary'), { code: 'ENOENT' })
  assert.deepEqual(await vault.read(missing, endpoint), empty)
})

test('an in-flight encryption cannot resurrect a key deleted afterwards', async t => {
  const { a, cipher, vault } = fixture(t)
  let started!: () => void, release!: () => void
  const encrypting = new Promise<void>(resolve => { started = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const encrypt = cipher.encryptStringAsync.bind(cipher)
  cipher.encryptStringAsync = async value => {
    started()
    await gate
    return encrypt(value)
  }
  const save = vault.save(a, endpoint, 'pending')
  await encrypting
  const remove = vault.save(a, endpoint, '')
  release()
  await Promise.all([save, remove])
  assert.deepEqual(await vault.read(a, endpoint), empty)
  assert.deepEqual(readdirSync(a), [])
})

test('IPC key validation distinguishes no update, deletion, and invalid input', async t => {
  const { a, vault } = fixture(t)
  assert.equal(checkedKey(undefined), undefined)
  assert.equal(checkedKey(''), '')
  assert.equal(checkedKey('!abc-123_~'), '!abc-123_~')
  for (const value of [false, 1, null, {}, 'a b', 'a\nb', '\0', 'X'.repeat(4097)]) {
    assert.throws(() => checkedKey(value), /格式无效/)
  }
  await assert.rejects(vault.save(a, endpoint, 'bad key'), /格式无效/)
  assert.deepEqual(readdirSync(a), [])
})

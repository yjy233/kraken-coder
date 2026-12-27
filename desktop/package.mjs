import { packager } from '@electron/packager'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

if (process.platform !== 'darwin') throw new Error('请在 macOS 上构建和签名 Kraken Desktop。')

const root = import.meta.dirname
const require = createRequire(import.meta.url)
const { name, productName, main, version } = require('./package.json')
const electronVersion = require('electron/package.json').version
const zip = `electron-v${electronVersion}-darwin-arm64.zip`

// Mirror downloads live in different hashed folders. An explicit electronZipDir skips
// Electron's downloader, so validate the cached archive against the installed package.
async function electronZipDir() {
  const cache = process.env.electron_config_cache || join(homedir(), 'Library/Caches/electron')
  let dir = process.env.ELECTRON_ZIP_DIR
  if (!dir && existsSync(cache)) {
    dir = (await readdir(cache)).map(entry => join(cache, entry)).find(path => existsSync(join(path, zip)))
  }
  if (!dir) return undefined // Fall back to Electron Packager's normal download.
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(join(dir, zip))) hash.update(chunk)
  if (hash.digest('hex') !== require('electron/checksums.json')[zip]) {
    throw new Error(`Electron 缓存校验失败，无法打包 ${join(dir, zip)}`)
  }
  return dir
}

const out = join(root, 'release')
await mkdir(out, { recursive: true })
const temp = await mkdtemp(join(out, '.kraken-'))
const previous = join(temp, 'previous.app')
let preserveBackup = false
try {
  // Never give Packager the project tree. The build is self-contained, including all JS dependencies.
  const dir = join(temp, 'app')
  await mkdir(join(dir, 'build'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name, productName, version, main }))
  for (const file of ['main.cjs', 'preload.cjs', 'worker.cjs', 'index.html', 'main.css', 'main.js', 'avatar.jpg']) {
    const src = join(root, 'build', file)
    if (!(await lstat(src)).isFile()) throw new Error(`构建产物必须是常规文件 ${file}`)
    await copyFile(src, join(dir, 'build', file))
  }

  const icon = join(root, 'icon.icns')
  if (!(await lstat(icon)).isFile()) throw new Error('找不到原生应用图标。')
  console.log(`正在构建 ${productName} ${version} · macOS arm64 · Electron ${electronVersion}`)
  const [built] = await packager({
    dir, out: join(temp, 'out'), tmpdir: temp, name: productName, appVersion: version,
    platform: 'darwin', arch: 'arm64', electronVersion, electronZipDir: await electronZipDir(),
    appBundleId: 'dev.kraken-coder.desktop', appCategoryType: 'public.app-category.developer-tools',
    asar: true, prune: false, icon, quiet: true,
  })
  if (!built) throw new Error('未生成 macOS 应用。')
  const bundle = productName + '.app'
  const app = join(built, bundle)
  // Local ad-hoc identity only. This neither selects a developer certificate nor submits to Apple.
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', app], { stdio: 'inherit' })
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=1', app], { stdio: 'inherit' })

  // Keep the previous app usable if the build or signing fails. Leave sibling releases untouched.
  const destination = join(out, basename(built))
  await mkdir(destination, { recursive: true })
  const target = join(destination, bundle)
  if (existsSync(target)) await rename(target, previous)
  try { await rename(app, target) }
  catch (error) {
    if (existsSync(previous)) {
      preserveBackup = true
      await rename(previous, target)
      preserveBackup = false
    }
    throw error
  }
  console.log(`已验证本地临时签名，未公证。\n${target}`)
} finally {
  if (preserveBackup) console.error(`上次构建仍保留在 ${previous}`)
  else await rm(temp, { recursive: true, force: true })
}

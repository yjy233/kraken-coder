import { build } from 'esbuild'
import { cp, mkdir, rm } from 'node:fs/promises'

await rm('build', { recursive: true, force: true })
await mkdir('build', { recursive: true })
const electron = {
  bundle: true, platform: 'node', format: 'cjs', target: 'node24',
  external: ['electron'], outdir: 'build', outExtension: { '.js': '.cjs' }, logLevel: 'info',
}
await Promise.all([
  build({ ...electron, entryPoints: ['main.ts', 'preload.ts', 'worker.ts'] }),
  build({ bundle: true, entryPoints: ['renderer/main.tsx'], platform: 'browser',
    target: 'chrome140', jsx: 'automatic', logLevel: 'info', minify: true, outdir: 'build' }),
  cp('renderer/index.html', 'build/index.html'),
  cp('../web/kraken-avatar.jpg', 'build/avatar.jpg'),
])

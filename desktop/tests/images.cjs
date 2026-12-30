const { dialog } = require('electron')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { copyFileSync, writeFileSync } = require('node:fs')
const { dirname, join } = require('node:path')

module.exports = async function checkImages({ project, run, present, click, until, send, capture, idle, win }) {
  const logo = join(project, 'logo.jpg')
  const outside = join(dirname(project), 'external.jpg')
  copyFileSync(join(__dirname, '../../web/kraken-avatar.jpg'), logo)
  copyFileSync(logo, outside)
  await idle()
  await click('button.project-add')
  await until(() => present('.empty .compose textarea'), 'new image session')
  await send('/image logo.jpg')
  const image = () => run("document.querySelector('.conversation > .chat-image img')?.naturalWidth > 0")
  await until(image, 'local image from a successful tool call')
  await idle()
  assert.ok(await run("document.querySelector('.chat-image img').src.startsWith('data:image/jpeg;base64,')"))
  await capture('images')
  await click('button[aria-label="放大图片"]')
  await until(() => present('.image-dialog[open] img'), 'image lightbox')
  await click('button[aria-label="原始尺寸"]')
  await until(() => present('.image-zoom.actual'), 'original dimensions')
  await click('button[aria-label="关闭图片"]')
  await until(async () => !(await present('.image-dialog')), 'dismiss lightbox')
  const reloaded = once(win().webContents, 'did-finish-load')
  win().reload()
  await reloaded
  await until(image, 'restore image from the journal')

  await send('![项目图](logo.jpg) ![远程图](https://invalid.example/test.jpg) ![无效图](javascript:bad) `![示例](logo.jpg)`')
  await until(() => run("document.querySelector('.user-message img[alt=项目图]')?.naturalWidth > 0"), 'Markdown image')
  await idle()
  assert.equal(await run("document.querySelectorAll('.user-message img').length"), 1)
  assert.equal(await present('.user-message .image-invalid'), true)
  assert.ok(await run("document.querySelector('.user-message .image-request').textContent.includes('invalid.example')"))
  assert.equal(await present('.conversation img[src^="https:"], .conversation img[src^="file:"]'), false)

  writeFileSync(join(project, 'image-example.md'), '![example](logo.jpg)')
  await send('/read image-example.md')
  await until(() => present('.demo-result pre'), 'raw file contents')
  await idle()
  assert.equal(await present('.demo-result img, .tool-detail img, .answer img'), false)

  const original = dialog.showMessageBox
  let requests = 0
  dialog.showMessageBox = async (_, options) => {
    assert.ok(options.detail.startsWith(outside))
    return { response: requests++ === 0 ? 0 : 1 }
  }
  try {
    await send('/image ' + outside)
    const consent = '.conversation > .chat-image .image-request button'
    await until(() => present(consent), 'outside image needs explicit consent')
    await idle()
    assert.equal(requests, 0)
    await click(consent)
    await until(() => requests === 1 && present(consent), 'denial preserves the prompt')
    assert.equal(await run("document.querySelectorAll('.conversation > .chat-image img').length"), 1)
    await click(consent)
    await until(() => run("document.querySelectorAll('.conversation > .chat-image img')[1]?.naturalWidth > 0"), 'explicit native consent')
    assert.equal(requests, 2)
  } finally { dialog.showMessageBox = original }
  console.log('PASS: image tool, restore, zoom, Markdown, remote opt-in, blocked sources and project boundary')
}

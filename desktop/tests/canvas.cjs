const assert = require('node:assert/strict')
const { once } = require('node:events')

module.exports = async function checkCanvas({ run, present, click, until, send, capture, idle, win }) {
  await idle()
  await click('button.project-add')
  await until(() => present('.empty .compose textarea'), 'new canvas session')
  await send('/canvas')
  const image = () => run("document.querySelector('.canvas-content img')?.naturalWidth > 0")
  await until(image, 'static Canvas preview')
  await idle()
  assert.equal(await present('.approval, iframe, object, embed'), false)
  assert.equal(await run("document.querySelector('.canvas-content img').src.startsWith('data:image/svg+xml')"), true)
  await capture('canvas')
  await click('.canvas-mode button:last-child')
  await until(() => present('pre.canvas-source'), 'view Canvas source')
  assert.match(await run("document.querySelector('.canvas-source').textContent"), /<svg/)
  // Keep this isolated smoke test out of the user's system clipboard.
  await run("Object.defineProperty(navigator, 'clipboard', {value: { writeText: async text => { window.copiedCanvas = text } } }); void 0")
  await click('button[aria-label="复制源码"]')
  await until(() => present('button[aria-label="已复制"]'), 'copy Canvas source')
  assert.equal(await run("window.copiedCanvas === document.querySelector('.canvas-source').textContent"), true)
  await click('button[aria-label="放大画布"]')
  await until(() => present('dialog[open] .canvas-source'), 'expanded Canvas source')
  await click('dialog .canvas-mode button:first-child')
  await until(() => run("document.querySelector('dialog .canvas-content img')?.naturalWidth > 0"), 'expanded preview')
  await click('button[aria-label="关闭画布"]')
  await until(async () => !(await present('.canvas-dialog')), 'close Canvas')
  const reloaded = once(win().webContents, 'did-finish-load')
  win().reload()
  await reloaded
  await until(image, 'Canvas restored from the journal')
  // Unlike a frame, SVG image mode cannot run script or load remote subresources.
  // Exercise the shared converter inside Chromium, under the real renderer CSP.
  const { canvasImage } = await import('../../src/client/canvas.js')
  const result = await run(`(async () => {
    const convert = ${canvasImage.toString()}
    const content = '<style>h1{color:blue}</style><h1>hello</h1><iframe src="https://invalid.example"></iframe>' +
      '<img src="https://invalid.example"><script>window.badCanvas = true</script><a href="https://invalid.example" onclick="bad()">link</a>'
    const img = new Image()
    img.src = convert({ format: 'html', content })
    await img.decode()
    const xml = decodeURIComponent(img.src.split(',')[1])
    return { width: img.naturalWidth, visible: xml.includes('hello'), stripped: !/iframe|script|onclick|invalid.example/.test(xml),
      bad: Boolean(window.badCanvas), fallback: !convert({ format: 'svg', content: '<div>oops</div>' }) }
  })()`)
  assert.ok(result.width > 0 && result.visible && result.stripped && !result.bad && result.fallback)
  console.log('PASS: Canvas preview, source, expanded view, history and inert HTML')
}

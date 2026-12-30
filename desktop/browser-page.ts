import type { BrowserAction } from './browser-tool.js'

// Serialized as a fixed function into an isolated Chromium world. Arguments are
// JSON data, never model-supplied source, selectors, or expressions.
export function pageAction(command: Exclude<BrowserAction, { action: 'navigate' }>, nonce: string, url: string) {
  if (location.href !== url) throw new Error('页面已跳转，请重新读取')
  const scope = globalThis as typeof globalThis & { targets?: Map<string, { node: HTMLElement; label: string; href?: string }> }
  const visible = (node: HTMLElement) => {
    const box = node.getBoundingClientRect()
    return node.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && box.width > 0 && box.height > 0 &&
      box.top < innerHeight && box.bottom > 0 && box.left < innerWidth && box.right > 0
  }
  const allowed = (node: HTMLElement) => {
    if (node instanceof HTMLAnchorElement) return ['http:', 'https:'].includes(node.protocol) && !node.username && !node.password
    return !(node instanceof HTMLInputElement) ||
      ['text', 'search', 'url', 'button', 'submit', 'radio', 'checkbox'].includes(node.type)
  }
  const href = (node: HTMLElement) => node instanceof HTMLAnchorElement ? node.href : undefined
  const label = (node: HTMLElement) => (node.getAttribute('aria-label') || node.innerText ||
    node.getAttribute('placeholder') || node.getAttribute('title') || node.getAttribute('name') || '').trim().slice(0, 140)
  if (command.action === 'snapshot') {
    const targets = scope.targets = new Map()
    const controls = []
    for (const node of document.querySelectorAll<HTMLElement>('a[href], button, input, textarea, [role=button], [role=link]')) {
      if (!visible(node) || !allowed(node) || node.matches(':disabled, [aria-disabled=true]')) continue
      const ref = nonce + ':' + targets.size, name = label(node)
      targets.set(ref, { node, label: name, href: href(node) })
      controls.push({ ref, role: node.getAttribute('role') || node.localName, label: name })
      if (targets.size >= 40) break
    }
    // Limit extraction to the viewport and exclude form values, scripts and hidden text.
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    let text = ''
    for (let i = 0; i < 20000 && text.length < 7000; i++) {
      const node = walker.nextNode()
      if (!node) break
      const parent = node.parentElement
      if (!node.textContent?.trim() || !parent || parent.closest('script,style,textarea,input,[contenteditable]') ||
        !parent.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue
      range.selectNodeContents(node)
      const box = range.getBoundingClientRect()
      if (box.width && box.height && box.top < innerHeight && box.bottom > 0 && box.right > 0 && box.left < innerWidth) {
        text += node.textContent.trim().slice(0, 7000) + '\n'
      }
    }
    return { text: text.slice(0, 7000), controls }
  }
  if (command.action === 'scroll') {
    window.scrollBy({ top: command.dy, behavior: 'instant' })
    return { scrolled: true }
  }
  const entry = scope.targets?.get(command.ref)
  if (!entry || !entry.node.isConnected || !visible(entry.node) || !allowed(entry.node) ||
    entry.label !== label(entry.node) || entry.href !== href(entry.node) || entry.node.matches(':disabled, [aria-disabled=true]')) {
    throw new Error('控件已变化，请重新读取页面')
  }
  const el = entry.node
  if (command.action === 'click') {
    el.click()
    return { clicked: true }
  }
  if (!(el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement && ['text', 'search', 'url'].includes(el.type)) || el.readOnly) {
    throw new Error('只能填写普通文本输入框')
  }
  el.focus()
  el.value = command.text
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return { filled: true }
}

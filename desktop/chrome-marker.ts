// Runs in Chrome's isolated world on the one CDP target owned by this session.
// Keep the marker out of the page body, snapshot text, controls and network.
export function markControlledTab() {
  if (window !== window.top || (location.href !== 'about:blank' && !/^https?:$/.test(location.protocol))) return
  function start() {
    if (!document.head) return
    const prefix = '🔵 Kraken · '
    const label = () => {
      if (document.title.startsWith(prefix)) return
      document.title = prefix + (document.title || location.hostname || '受控标签页')
    }
    // Coalesce title updates from SPAs. Avoid an unbounded microtask loop when a
    // page observes its title and immediately rewrites it in response.
    let pending = false
    const observer = new MutationObserver(() => {
      if (pending || document.title.startsWith(prefix)) return
      pending = true
      setTimeout(() => { pending = false; label() }, 100)
    })
    const watchHead = () => {
      observer.disconnect()
      if (document.head) observer.observe(document.head, { childList: true, subtree: true, characterData: true })
      label()
    }
    watchHead()
    new MutationObserver(watchHead).observe(document.documentElement, { childList: true })
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true })
  else start()
}

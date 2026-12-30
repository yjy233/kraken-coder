// @ts-check

/** @typedef {{title:string,format:'html'|'svg'|'markdown'|'code',content:string,language?:string}} CanvasSpec */

/** Treat both replayed arguments and code fences as untrusted input.
 * @param {unknown} args
 * @returns {CanvasSpec | undefined}
 */
export function parseCanvas(args) {
  try {
    const card = typeof args === 'string' ? JSON.parse(args) : args;
    if (!card || !['html', 'svg', 'markdown', 'code'].includes(card.format) ||
        typeof card.title !== 'string' || !card.title.trim() || card.title.length > 120 ||
        typeof card.content !== 'string' || !card.content.trim() || card.content.length > 60_000 ||
        (card.language != null && (typeof card.language !== 'string' || card.language.length > 32))) return;
    return { title: card.title, format: card.format, content: card.content, language: card.language };
  } catch { return; }
}

/** Convert markup ONLY to an <img> source. SVG image mode disables scripts, navigation,
 * and external resources. Never insert this markup into a live document or frame.
 * @param {CanvasSpec} card
 * @returns {string | undefined}
 */
export function canvasImage(card) {
  if (card.format !== 'html' && card.format !== 'svg') return;
  // Template contents have an inert owner document: even parsing untrusted <img> or
  // <iframe> tags here cannot start a network request. Do not attach the template.
  const template = document.implementation.createHTMLDocument().createElement('template');
  template.innerHTML = card.content;
  const tree = template.content;
  const elements = tree.querySelectorAll('*');
  if (elements.length > 3000) return;
  for (const element of elements) {
    if (/^(script|iframe|object|embed|base|link|meta|audio|video|img|image|source|picture|track|template|animate.*|set|discard)$/i.test(element.localName)) {
      element.remove();
      continue;
    }
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.localName.toLowerCase();
      if (name.startsWith('on') || ['src', 'srcset', 'action', 'formaction', 'ping', 'target', 'download'].includes(name) ||
          (name === 'href' && !attribute.value.startsWith('#'))) element.removeAttributeNode(attribute);
    }
  }
  const xml = new XMLSerializer();
  let svg;
  if (card.format === 'svg') {
    const root = tree.firstElementChild;
    if (root?.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') return;
    svg = xml.serializeToString(root);
  } else {
    if (!tree.firstElementChild && !tree.textContent?.trim()) return;
    svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 640">' +
      '<foreignObject width="960" height="640"><body xmlns="http://www.w3.org/1999/xhtml">' +
      '<style>body{margin:0;font:18px/1.55 system-ui,sans-serif;color:#20232a}*{box-sizing:border-box}</style>' +
      xml.serializeToString(tree) + '</body></foreignObject></svg>';
  }
  try { return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg); }
  catch { return; }
}

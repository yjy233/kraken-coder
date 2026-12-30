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

/** Only this empty shell can host linked cards. No card content is interpolated
 * into the response. The host owns all interactions and external navigation. */
export const canvasFrame = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:18px/1.55 system-ui,sans-serif;color:#20232a}*{box-sizing:border-box}</style></head><body></body></html>';
export const canvasPolicy = "sandbox allow-same-origin; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

/** @param {unknown} value */
export function canvasUrl(value) {
  if (typeof value !== 'string' || value.length > 4096 || !/^https?:\/\/[^/]/i.test(value) ||
      /[\s\p{Cc}\p{Cf}\\]/u.test(value)) return;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password && url.href.length <= 4096) return url.href;
  } catch { /* Invalid or relative link. */ }
}

/** Parse into an inert template. Never adopt or attach any nodes from it.
 * @param {CanvasSpec} card
 * @returns {DocumentFragment | undefined}
 */
export function canvasLinks(card) {
  if (card.format !== 'html' || !/<a\b/i.test(card.content)) return;
  const template = document.implementation.createHTMLDocument().createElement('template');
  template.innerHTML = card.content;
  const tree = template.content;
  if (tree.querySelectorAll('*').length <= 3000 &&
      Array.from(tree.querySelectorAll('a[href]')).some(a => canvasUrl(a.getAttribute('href')))) return tree;
}

const layoutTags = new Set(('a abbr article aside b bdi bdo blockquote br caption cite code col colgroup dd del div dl dt em ' +
  'figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark nav ol p pre q s samp section small span ' +
  'strong style sub sup table tbody td tfoot th thead time tr u ul var wbr').split(' '));

/** Reconstruct only inert layout nodes in a scriptless, network-isolated
 * document. Real destinations stay in parent-side closures, never hrefs.
 * @param {HTMLIFrameElement} frame
 * @param {DocumentFragment} tree
 * @param {(url: string) => void} openUrl
 * @param {(url: string) => void} hint
 */
export function mountCanvas(frame, tree, openUrl, hint) {
  const doc = frame.contentDocument, view = frame.contentWindow;
  if (!doc || !view || frame.getAttribute('sandbox') !== 'allow-same-origin' ||
      doc.URL !== new URL('/canvas-frame.html', document.baseURI).href) return false;
  const body = doc.body;
  const rules = doc.createElement('style');
  rules.textContent = 'a[role=link]{cursor:pointer!important}a[role=link]:is(:hover,:focus-visible){outline:2px solid #629aff!important;outline-offset:-2px}';
  doc.head.append(rules);

  /** @param {Node} node @param {HTMLElement} parent @param {number} depth */
  function copy(node, parent, depth) {
    if (depth > 80) return;
    if (node.nodeType === Node.TEXT_NODE) { parent.append(node.textContent || ''); return; }
    if (!(node instanceof Element) || node.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !layoutTags.has(node.localName)) return;
    const el = body.ownerDocument.createElement(node.localName);
    for (const key of ['id', 'class', 'style', 'dir', 'lang', 'colspan', 'rowspan', 'width', 'height', 'alt', 'aria-label']) {
      const value = node.getAttribute(key);
      if (value !== null) el.setAttribute(key, value);
    }
    if (node.localName === 'img') {
      const src = node.getAttribute('src');
      if (!src || !/^data:image\/(?:png|webp|jpe?g|gif|avif);base64,[a-z0-9+/]+={0,2}$/i.test(src)) return;
      el.setAttribute('src', src);
    }
    const url = node.localName === 'a' && canvasUrl(node.getAttribute('href'));
    if (url) {
      el.setAttribute('role', 'link');
      el.tabIndex = 0;
      el.title = url;
      el.addEventListener('mouseenter', () => hint(url));
      el.addEventListener('focus', () => hint(url));
      el.addEventListener('mouseleave', () => hint(''));
      el.addEventListener('blur', () => hint(''));
      el.addEventListener('click', event => {
        if (event.isTrusted && event.button === 0 && !view?.getSelection()?.toString()) openUrl(url);
      });
      el.addEventListener('keydown', event => {
        if (event.isTrusted && event.key === 'Enter' && !event.repeat) { event.preventDefault(); openUrl(url); }
      });
    }
    for (const child of node.childNodes) copy(child, el, depth + 1);
    parent.append(el);
  }
  body.replaceChildren();
  for (const child of tree.childNodes) copy(child, body, 0);
  // Preserve the 960px design surface used by the original static previews.
  const fit = () => {
    if (frame.clientWidth) doc.documentElement.style.zoom = String(frame.clientWidth / 960);
  };
  fit();
  view.addEventListener('resize', fit);
  return true;
}

// @ts-check
import { canvasUrl } from './canvas.js';
import { classifyImage } from './images.js';

// JSON Canvas 1.0 (https://jsoncanvas.org/spec/1.0/). The host owns navigation,
// Markdown and all image access, including node backgrounds and file previews.
/** @typedef {{openUrl:(url:string)=>void,image:(path:string,alt:string)=>HTMLElement,markdown:(text:string)=>HTMLElement}} GraphHost */
/** @typedef {{id:string,type:string,x:number,y:number,width:number,height:number,color:string,raw:Record<string,any>}} Box */
/** @typedef {{id:string,from:Box,to:Box,start:number,end:number,arrowStart:boolean,arrowEnd:boolean,color:string,label:string}} Edge */
/** @typedef {[number,number]} Point */
const sides = ['top', 'right', 'bottom', 'left'];
const palette = ['#d44d52', '#e48934', '#cc9b1f', '#209368', '#218da6', '#935ccf'];

/** @param {any} value */
function color(value) {
  if (value === undefined) return '';
  if (['string', 'number'].includes(typeof value) && /^[1-6]$/.test(String(value))) return palette[Number(value) - 1];
  if (typeof value === 'string' && /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(value)) return value;
}

/** @param {unknown} value */
function idOf(value) {
  if (typeof value === 'string' && value.length <= 1024) return value;
  return Number.isSafeInteger(value) ? String(value) : '';
}

/** @param {unknown} value */
function record(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** @param {any} data */
function graph(data) {
  if (!record(data)) return;
  const nodes = data.nodes === undefined ? [] : data.nodes;
  const connections = data.edges === undefined ? data.links ?? data.connections ?? [] : data.edges;
  if (!Array.isArray(nodes) || nodes.length > 1000 || !Array.isArray(connections) || connections.length > 2000) return;
  /** @type {Map<string, Box>} */
  const boxes = new Map();
  for (const raw of nodes) {
    if (!record(raw)) return;
    const id = idOf(raw.id);
    const tint = color(raw.color);
    const type = raw.type ?? (raw.url ? 'link' : raw.file ? 'file' : 'text');
    if (!id || boxes.has(id) || tint === undefined || !['text','file','link','group','image'].includes(type)) return;
    if ([raw.label, raw.title, raw.text, raw.background, raw.subpath, raw.url, raw.file, raw.src, raw.alt].some(v =>
      v !== undefined && typeof v !== 'string')) return;
    if ((type === 'file' && !raw.file) || (type === 'image' && !raw.src && !raw.url && !raw.file) ||
        (type === 'link' && !raw.url) || (type === 'text' && (raw.text ?? raw.label ?? raw.title) === undefined) ||
        (raw.subpath !== undefined && !raw.subpath.startsWith('#')) ||
        (raw.backgroundStyle !== undefined && !['cover', 'ratio', 'repeat'].includes(raw.backgroundStyle))) return;
    const { x, y, width = 200, height = type === 'image' ? 140 : 88 } = raw;
    if ([x, y, width, height].some(v => v !== undefined && (!Number.isSafeInteger(v) || Math.abs(v) > 16_000_000)) ||
        width < 1 || height < 1) return;
    boxes.set(id, { id, type, x, y, width, height, color: tint, raw });
  }
  /** @type {Edge[]} */
  const edges = [];
  const ids = new Set();
  for (const raw of connections) {
    if (!record(raw)) return;
    const id = raw.id === undefined ? 'edge-' + edges.length : idOf(raw.id);
    const from = boxes.get(idOf(raw.fromNode ?? raw.source ?? raw.from));
    const to = boxes.get(idOf(raw.toNode ?? raw.target ?? raw.to));
    const tint = color(raw.color);
    if (!id || ids.has(id) || !from || !to || tint === undefined ||
        [raw.fromSide, raw.toSide].some(side => side !== undefined && !sides.includes(side)) ||
        [raw.fromEnd, raw.toEnd].some(end => end !== undefined && end !== 'none' && end !== 'arrow') ||
        (raw.label !== undefined && typeof raw.label !== 'string')) return;
    ids.add(id);
    edges.push({ id, from, to, start: sides.indexOf(raw.fromSide), end: sides.indexOf(raw.toSide),
      arrowStart: raw.fromEnd === 'arrow', arrowEnd: raw.toEnd !== 'none', color: tint || '#75869f', label: raw.label ?? '' });
  }
  return { boxes: [...boxes.values()], edges };
}

/** @param {unknown} data */
export function validGraph(data) {
  return graph(data) !== undefined;
}

// Keep explicit coordinates and stacking order intact. Lay out shorthand flowcharts
// in breadth-first columns, seeding another component when all roots are cyclic.
/** @param {Box[]} boxes @param {Edge[]} edges */
function layout(boxes, edges) {
  const free = boxes.filter(b => b.x === undefined || b.y === undefined);
  if (!free.length) return;
  const fixed = boxes.filter(b => b.x !== undefined && b.y !== undefined);
  const left = fixed.length ? Math.max(...fixed.map(b => b.x + b.width)) + 80 : 0;
  const width = Math.max(...free.map(b => b.width)) + 80, height = Math.max(...free.map(b => b.height)) + 48;
  /** @type {Map<Box, Box[]>} */
  const next = new Map(free.map(b => [b, []]));
  const incoming = new Set();
  for (const { from, to } of edges) {
    if (from === to || !next.has(from) || !next.has(to)) continue;
    next.get(from)?.push(to);
    incoming.add(to);
  }
  const queue = free.filter(b => !incoming.has(b));
  const level = new Map(queue.map(b => [b, 0]));
  /** @type {number[]} */
  const rows = [];
  let i = 0;
  for (const first of free) {
    if (i === queue.length && !level.has(first)) { queue.push(first); level.set(first, 0); }
    while (i < queue.length) {
      const box = /** @type {Box} */ (queue[i++]);
      const column = incoming.size ? level.get(box) ?? 0 : (i - 1) % Math.ceil(Math.sqrt(free.length));
      const row = rows[column] ?? 0;
      box.x ??= left + column * width;
      box.y ??= row * height;
      rows[column] = row + 1;
      for (const child of next.get(box) ?? []) {
        if (level.has(child)) continue;
        level.set(child, column + 1);
        queue.push(child);
      }
    }
  }
  const depth = Math.max(...rows);
  for (const box of free) {
    const count = rows[level.get(box) ?? 0] ?? 0;
    if (incoming.size && box.raw.y === undefined) box.y += (depth - count) * height / 2;
  }
}

/** @template {keyof SVGElementTagNameMap} T @param {T} tag @param {Record<string,string|number>} attrs */
function svg(tag, attrs) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  return el;
}

/** @param {string} name @param {string} [text] */
function div(name, text = '') {
  const element = document.createElement('div');
  element.className = 'kc-graph-' + name;
  element.textContent = text;
  return element;
}

/** Reuse only an image already decoded by the host. A CSS background URL would
 * initiate a second request and bypass the host's credential/referrer policy.
 * @param {HTMLElement} holder @param {Box} box @param {number} maxSize */
function tile(holder, box, maxSize) {
  const observer = new MutationObserver(draw);
  function draw() {
    const img = holder.querySelector('img');
    if (!img?.naturalWidth || !img.naturalHeight) return;
    observer.disconnect();
    holder.removeEventListener('load', draw, true);
    const layer = document.createElement('canvas');
    const scale = Math.min(1, maxSize / Math.max(box.width, box.height));
    layer.width = Math.max(1, Math.round(scale * box.width));
    layer.height = Math.max(1, Math.round(scale * box.height));
    const ctx = layer.getContext('2d'), pattern = ctx?.createPattern(img, 'repeat');
    if (!ctx || !pattern) return;
    ctx.scale(scale, scale);
    ctx.fillStyle = pattern;
    ctx.fillRect(0, 0, box.width, box.height);
    holder.append(layer);
  }
  holder.addEventListener('load', draw, true);
  observer.observe(holder, { childList: true, subtree: true });
  draw();
}

/** @param {Box} box @param {GraphHost} host @param {number} tileSize */
function renderBox(box, host, tileSize) {
  const { id, type, x, y, width, height, raw, color } = box;
  const layer = svg('g', { class: 'kc-graph-node', 'data-id': id, 'data-type': type });
  const group = type === 'group';
  const rect = { x, y, width, height, rx: 10 };
  const body = div('body');
  layer.append(svg('rect', { ...rect, fill: group ? '#f2f5fa' : '#fff' }));
  if (color) layer.append(svg('rect', { ...rect, fill: color, 'fill-opacity': group ? .13 : .065 }));
  if (group) {
    if (raw.background && classifyImage(raw.background)) {
      const bg = div('bg');
      bg.dataset.style = raw.backgroundStyle || 'cover';
      bg.append(host.image(raw.background, raw.label || '分组背景'));
      body.append(bg);
      if (bg.dataset.style === 'repeat') tile(bg, box, tileSize);
    }
    if (raw.label) {
      const label = svg('foreignObject', { x, y: y - 29, width, height: 28 });
      label.append(div('group-label', raw.label));
      layer.append(label);
    }
  } else if (type === 'text') {
    const text = raw.text ?? raw.label ?? raw.title;
    body.append(host.markdown(text));
  } else if (type === 'link') {
    const url = canvasUrl(raw.url);
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'kc-graph-link';
    link.disabled = !url;
    link.title = url || '不支持该链接';
    link.append(div('name', (raw.label || raw.title || (url && new URL(url).host) || '链接') + (url ? ' ↗' : '')),
      div('detail', url || raw.url));
    link.addEventListener('click', e => { if (url && e.isTrusted && e.button === 0) host.openUrl(url); });
    body.append(link);
  } else {
    const path = type === 'file' ? raw.file : raw.src || raw.url || raw.file;
    const title = raw.label || raw.title || (path.startsWith('data:') ? '图片' : path.split('/').pop());
    if ((type === 'image' || /\.(?:png|jpe?g|gif|webp|bmp|avif)(?:[?#]|$)/i.test(path)) && classifyImage(path)) {
      const media = div('media');
      media.append(host.image(path, raw.alt || title));
      body.append(media);
    } else body.append(div('name', title), div('detail', path + (raw.subpath || '')));
  }
  const content = svg('foreignObject', { x, y, width, height });
  content.append(body);
  layer.append(content, svg('rect', { ...rect, fill: 'none', stroke: color || '#c3cedf', 'stroke-width': color ? 2 : 1.4,
    'pointer-events': 'none' }));
  return layer;
}

/** @param {Box} box @param {number} side @param {number} [out] @param {number} [shift] @returns {Point} */
function port({ x, y, width: w, height: h }, side, out = 0, shift = 0) {
  if (side === 0) return [x + w/2 + shift, y - out];
  if (side === 1) return [x + w + out, y + h/2 + shift];
  if (side === 2) return [x + w/2 + shift, y + h + out];
  return [x - out, y + h/2 + shift];
}

/** @param {Edge} edge @param {(point:Point)=>void} extend */
function renderEdge(edge, extend) {
  const { from, to, color, label } = edge;
  const dx = to.x + to.width/2 - from.x - from.width/2;
  const dy = to.y + to.height/2 - from.y - from.height/2;
  const side = Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 1 : 3) : (dy >= 0 ? 2 : 0);
  const start = edge.start >= 0 ? edge.start : side;
  const end = edge.end >= 0 ? edge.end : from === to ? start : (side + 2) % 4;
  const shift = from === to && start === end ? Math.min(22, (start % 2 ? from.height : from.width) / 4) : 0;
  const a = port(from, start, 0, -shift), b = port(to, end, 0, shift);
  const reach = shift ? 88 : Math.min(200, Math.max(36, Math.hypot(a[0]-b[0], a[1]-b[1]) * .45));
  const c = port(from, start, reach, -shift), d = port(to, end, reach, shift);
  let path = 'M' + a + ' C' + c + ' ' + d + ' ' + b;
  /** @type {Point} */
  let mid = [(a[0]+3*c[0]+3*d[0]+b[0])/8, (a[1]+3*c[1]+3*d[1]+b[1])/8];
  if (from === to && start !== end) {
    // Connect through the outer corners rather than cutting through the node.
    const { x, y, width, height } = from;
    const direction = (start + 3) % 4 === end ? -1 : 1;
    const corners = [[x+width+reach, y-reach], [x+width+reach, y+height+reach], [x-reach, y+height+reach], [x-reach, y-reach]];
    let i = start;
    path = 'M' + a + ' L' + c;
    while (i !== end) {
      const corner = /** @type {Point} */ (corners[direction > 0 ? i : (i+3) % 4]);
      mid = corner; extend(corner);
      path += ' L' + corner;
      i = (i + direction + 4) % 4;
    }
    path += ' L' + d + ' L' + b;
  }
  extend(c); extend(d);
  const layer = svg('g', { class: 'kc-graph-edge', 'data-id': edge.id });
  layer.append(svg('path', { d: path, stroke: color, fill: 'none', 'stroke-width': 2, 'stroke-linejoin': 'round' }));
  /** @param {Point} point @param {number} at */
  function arrow([x, y], at) {
    return svg('path', { d: 'M0 0 L-5 -11 L5 -11 Z', transform: 'translate(' + x + ' ' + y + ') rotate(' + at * 90 + ')', fill: color });
  }
  if (edge.arrowStart) layer.append(arrow(a, start));
  if (edge.arrowEnd) layer.append(arrow(b, end));
  if (label) {
    const text = svg('text', { x: mid[0], y: mid[1], class: 'kc-graph-edge-label' });
    const title = svg('title', {});
    title.textContent = label;
    text.textContent = label.length <= 40 ? label : label.slice(0, 39) + '…';
    layer.append(title, text);
    const half = text.textContent.length * 7;
    extend([mid[0]-half, mid[1]-12]); extend([mid[0]+half, mid[1]+12]);
  }
  return layer;
}

/** @param {SVGSVGElement} view @param {HTMLElement} bar @param {number} cx @param {number} cy @param {number} w @param {number} h */
function controls(view, bar, cx, cy, w, h) {
  let x = cx, y = cy, zoom = 1;
  const percent = document.createElement('output');
  function update() {
    view.setAttribute('viewBox', [x-w/(2*zoom), y-h/(2*zoom), w/zoom, h/zoom].join(' '));
    percent.textContent = Math.round(zoom * 100) + '%';
  }
  /** @param {number} factor */
  function scale(factor) {
    zoom = Math.max(.2, Math.min(32, zoom * factor));
    update();
  }
  function fit() { x = cx; y = cy; zoom = 1; update(); }
  /** @param {string} name @param {string} label @param {string} action @param {()=>void} fn */
  function button(name, label, action, fn) {
    const el = document.createElement('button');
    el.type = 'button'; el.textContent = label; el.title = name;
    el.setAttribute('aria-label', name); el.dataset.graphAction = action;
    el.addEventListener('click', fn);
    return el;
  }
  bar.append(button('缩小图谱', '−', 'out', () => scale(.8)), percent, button('放大图谱', '+', 'in', () => scale(1.25)),
    button('适应画布', '适应', 'fit', fit));
  /** @type {{id:number,x:number,y:number}|undefined} */
  let drag;
  view.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !(e.target instanceof Element) || e.target.closest('button, a, .kc-graph-node[data-type="text"]')) return;
    view.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
  });
  view.addEventListener('pointermove', e => {
    const ratio = view.getScreenCTM()?.a;
    if (!drag || drag.id !== e.pointerId || !ratio) return;
    x -= (e.clientX - drag.x) / ratio;
    y -= (e.clientY - drag.y) / ratio;
    drag.x = e.clientX; drag.y = e.clientY;
    update();
  });
  view.addEventListener('lostpointercapture', () => { drag = undefined; });
  view.addEventListener('wheel', e => {
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); scale(e.deltaY > 0 ? .8 : 1.25); }
  }, { passive: false });
  view.addEventListener('keydown', e => {
    if (e.target !== view) return;
    if (e.key === '+' || e.key === '=') scale(1.25);
    else if (e.key === '-') scale(.8);
    else if (e.key === '0') fit();
    else if (e.key === 'ArrowLeft') x -= w / (10 * zoom);
    else if (e.key === 'ArrowRight') x += w / (10 * zoom);
    else if (e.key === 'ArrowUp') y -= h / (10 * zoom);
    else if (e.key === 'ArrowDown') y += h / (10 * zoom);
    else return;
    e.preventDefault(); update();
  });
  fit();
}

/** @param {unknown} data @param {GraphHost} host @returns {HTMLElement} */
export function renderGraph(data, host) {
  const scene = graph(data);
  const root = document.createElement('div');
  root.className = 'kc-graph';
  if (!scene || !scene.boxes.length) {
    root.append(div('empty', scene ? '空白画布' : '画布结构无效'));
    return root;
  }
  const { boxes, edges } = scene;
  layout(boxes, edges);
  // Cap the combined backing stores of tiled backgrounds at four megapixels.
  const tiled = boxes.filter(b => b.type === 'group' && b.raw.backgroundStyle === 'repeat').length;
  const tileSize = Math.floor(2048 / Math.sqrt(Math.max(4, tiled)));
  const bar = div('controls');
  const view = svg('svg', { class: 'kc-graph-view', tabindex: 0, role: 'group', 'aria-label': '拖动画布或用方向键平移，使用加减键缩放' });
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  /** @param {Point} point */
  function extend([x,y]) {
    left = Math.min(left, x); top = Math.min(top, y);
    right = Math.max(right, x); bottom = Math.max(bottom, y);
  }
  for (const box of boxes) {
    extend([box.x, box.y - (box.type === 'group' && box.raw.label ? 30 : 0)]);
    extend([box.x + box.width, box.y + box.height]);
    view.append(renderBox(box, host, tileSize));
  }
  for (const edge of edges) view.append(renderEdge(edge, extend));
  controls(view, bar, (left+right)/2, (top+bottom)/2, Math.max(340, right-left+52), Math.max(160, bottom-top+52));
  root.append(view, bar);
  return root;
}

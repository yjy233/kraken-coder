// @ts-check
import { canvasUrl } from './canvas.js';
import { land } from './canvas-world.js';

/** @typedef {[number, number]} XY Longitude, latitude in degrees. */
/** @typedef {Record<string, unknown>} Row */
/** @typedef {{position: XY, name: string, notes: string, image: string, link?: string}} Place */
/** @typedef {{places: Place[], shapes: {rings: XY[][], area: boolean}[], center?: XY, zoom?: number}} Scene */

/** @param {unknown} value @returns {Row} */
function row(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? /** @type {Row} */ (value) : {};
}
/** @param {...unknown} values */
function text(...values) {
  for (const value of values) if (typeof value === 'string' && value.trim()) return value.trim();
  return '';
}
/** @param {unknown} value */
function numeric(value) {
  return typeof value === 'number' ? value :
    typeof value === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value.trim()) ? Number(value) : NaN;
}
/** @param {unknown} raw @returns {XY | undefined} */
function position(raw) {
  const object = row(raw);
  const value = object.coordinates ?? object.position ?? (typeof object.location === 'object' ? object.location : raw);
  // Only infer latitude-first for named marker positions when the second
  // component cannot be a latitude. GeoJSON coordinates stay strictly lon/lat.
  if (Array.isArray(value) && (value === object.position || value === object.location) &&
      Math.abs(numeric(value[1])) > 90 && Math.abs(numeric(value[1])) <= 180 && Math.abs(numeric(value[0])) <= 90) {
    return [numeric(value[1]), numeric(value[0])];
  }
  const point = row(value);
  const x = numeric(Array.isArray(value) ? value[0] : point.lng ?? point.lon ?? point.longitude ?? point.long);
  const y = numeric(Array.isArray(value) ? value[1] : point.lat ?? point.latitude);
  if (Math.abs(x) <= 180 && Math.abs(y) <= 90) return [x, y];
}

/** All geometry is converted to finite coordinates before any SVG is built.
 * @param {unknown} input @returns {Scene | undefined}
 */
function decode(input) {
  /** @type {Scene} */
  const scene = { places: [], shapes: [] };
  let count = 0;
  /** @param {unknown} raw */
  function vertex(raw) {
    const xy = position(raw);
    if (!xy || ++count > 8000) throw new Error('Invalid geometry');
    return xy;
  }
  /** @param {unknown} v @param {number} min */
  function array(v, min) {
    if (!Array.isArray(v) || v.length < min || v.length > 8000) throw new Error('Invalid coordinates');
    return v;
  }
  /** @param {unknown} raw @param {Row} props */
  function mark(raw, props) {
    if (scene.places.length >= 256) throw new Error('Too many markers');
    const picture = props.image ?? props.thumbnail ?? props.imageUrl ?? props.image_url ?? props.photo;
    scene.places.push({
      position: vertex(raw),
      name: text(props.name, props.label, props.title, props.address).slice(0, 160) || '地点 ' + (scene.places.length + 1),
      notes: text(props.description, props.summary, props.subtitle, props.note, props.address).slice(0, 1000),
      image: text(picture, row(picture).src, row(picture).url, row(picture).path),
      link: canvasUrl(text(props.url, props.href, props.link, row(props.link).url)),
    });
  }
  /** @param {unknown} raw @param {boolean} area */
  function shape(raw, area) {
    const data = row(raw);
    const values = array(data.coordinates ?? data.points ?? data.path ?? raw, 1);
    const lines = area && !position(values[0]) ? values : [values];
    scene.shapes.push({ area, rings: lines.map(line => array(line, area ? 3 : 2).map(vertex)) });
  }
  /** @param {unknown} raw @param {number} depth @param {Row} [meta] */
  function visit(raw, depth, meta) {
    if (depth > 10 || ++count > 8000) throw new Error('Geometry too complex');
    if (typeof raw === 'string') return visit(JSON.parse(raw), depth + 1);
    if (Array.isArray(raw)) {
      if (position(raw)) mark(raw, meta ?? {});
      else for (const item of array(raw, 1)) visit(item, depth + 1);
      return;
    }
    const item = row(raw), coords = item.coordinates;
    const kind = text(item.type, item.format).toLowerCase();
    if (item.center !== undefined) {
      // Some map libraries use [lat, lng]. Only infer it for unambiguous centers.
      const center = item.center;
      scene.center = vertex(Array.isArray(center) && Math.abs(numeric(center[1])) > 90 ? [center[1], center[0]] : center);
    }
    if (item.zoom !== undefined) {
      const n = numeric(item.zoom);
      if (!(n >= 0 && n <= 24)) throw new Error('Invalid map zoom');
      scene.zoom = n;
    }
    switch (kind) {
      case 'featurecollection':
        for (const feature of array(item.features, 1)) visit(feature, depth + 1);
        return;
      case 'geometrycollection':
        for (const geometry of array(item.geometries, 1)) visit(geometry, depth + 1, meta);
        return;
      case 'feature': return visit(item.geometry, depth + 1, row(item.properties));
      case 'point': return mark(item, meta ?? item);
      case 'multipoint':
        for (const point of array(coords, 1)) mark(point, meta ?? {});
        return;
      case 'linestring': return shape(coords, false);
      case 'polygon': return shape(coords, true);
      case 'multilinestring':
      case 'multipolygon':
        for (const part of array(coords, 1)) shape(part, kind === 'multipolygon');
        return;
    }
    const start = scene.places.length;
    if (position(item)) mark(item, meta ?? item);
    else if (coords !== undefined) visit(coords, depth + 1);
    const nested = item.geojson ?? item.geoJson ?? item.geoJSON ?? item.geometry ?? item.features ?? item.data ?? item.content;
    if (nested != null && (typeof nested !== 'string' || /^\s*[[{]/.test(nested))) visit(nested, depth + 1);
    for (const key of ['markers', 'points', 'locations', 'places', 'items', 'pins', 'waypoints']) {
      if (item[key] !== undefined) for (const marker of array(item[key], 0)) mark(marker, row(marker));
    }
    for (const key of ['route', 'line', 'path', 'polyline', 'polygon']) {
      if (item[key] !== undefined && item[key] !== true && item[key] !== false) shape(item[key], key === 'polygon');
    }
    for (const key of ['routes', 'lines', 'polylines', 'polygons']) {
      if (item[key] !== undefined) for (const part of array(item[key], 0)) shape(part, key === 'polygons');
    }
    if ((kind === 'route' || item.route === true || item.connect === true) && scene.places.length > start + 1) {
      scene.shapes.push({ area: false, rings: [scene.places.slice(start).map(p => p.position)] });
    }
  }
  try {
    visit(input, 0);
    if (scene.center && !scene.places.length && !scene.shapes.length) mark(scene.center, row(input));
    if (scene.places.length || scene.shapes.length) return scene;
  } catch { /* Invalid cards are rejected at both creation and replay. */ }
}

/** @param {unknown} input */
export function validGeo(input) { return !!decode(input); }

const W = 680, H = 340;
/** @param {number} value @param {number} min @param {number} max */
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
/** @param {number} x */
const wrap = x => x - Math.floor((x + 180) / 360) * 360;
/** @param {number} n */
const coord = n => Number(n.toFixed(6));

/** Fit the smallest longitude arc, including routes crossing the date line.
 * @param {Scene} scene
 */
function fit(scene) {
  const points = scene.places.map(p => p.position).concat(scene.shapes.flatMap(shape => shape.rings.flat()));
  if (scene.center) points.push(scene.center);
  const xs = points.map(p => p[0]).sort((a, b) => a - b);
  let west = xs[0] ?? 0, gap = 0;
  for (const [i, x] of xs.entries()) {
    const next = xs[i + 1] ?? (xs[0] ?? 0) + 360;
    if (next - x > gap) { gap = next - x; west = next; }
  }
  const ys = points.map(p => p[1]);
  const x = scene.center?.[0] ?? wrap(west + (360 - gap) / 2);
  const y = scene.center?.[1] ?? (Math.min(...ys) + Math.max(...ys)) / 2;
  const radius = Math.max(...points.map(p => Math.max(Math.abs(wrap(p[0] - x)), 2 * Math.abs(p[1] - y))));
  const span = scene.zoom === undefined ? (radius ? 2.7 * radius : 32) : 360 / 2 ** scene.zoom;
  return { x, y, span: clamp(span, 0.0001, 360) };
}

/** @template {keyof HTMLElementTagNameMap} K @param {K} tag @param {string} name @param {string} [label] */
function el(tag, name, label) {
  const node = document.createElement(tag);
  node.className = 'kc-geo' + (name ? '-' + name : '');
  if (label) node.textContent = label;
  return node;
}
/** @template {keyof SVGElementTagNameMap} K @param {K} tag @param {Record<string, number | string>} props */
function svg(tag, props) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(props)) node.setAttribute(key, String(value));
  return node;
}
/** @param {string} name @param {string} label @param {(event: MouseEvent) => void} click */
function button(name, label, click) {
  const node = el('button', name, label);
  node.type = 'button';
  node.addEventListener('click', click);
  return node;
}

/** @param {unknown} data @param {(url: string) => void} openUrl
 * @param {(src: string, alt: string) => HTMLElement} [image]
 */
export function renderGeo(data, openUrl, image) {
  const scene = decode(data);
  if (!scene) return el('div', 'error', '无有效的地理数据');
  const { places, shapes } = scene;
  const initial = fit(scene);
  let { x, y, span } = initial;
  let active = 0;
  const root = el('div', ''), stage = el('div', 'stage'), detail = el('div', 'detail'), list = el('div', 'places');
  const map = svg('svg', { class: 'kc-geo-map', viewBox: '0 0 680 340', tabindex: 0, role: 'group',
    'aria-label': '离线地图，方向键平移，按加减号缩放，Home 复位' });
  const ground = svg('g', { class: 'kc-geo-ground' });
  const grid = svg('g', { class: 'kc-geo-grid' });
  const overlay = svg('g', {});
  const pins = svg('g', {});
  const status = el('span', 'status');
  for (const shift of [-36000, 0, 36000]) {
    ground.append(svg('path', { d: land, transform: 'translate(' + shift + ' 0)', 'fill-rule': 'evenodd' }));
  }
  map.append(ground, grid, overlay, pins);
  stage.append(map, status, el('span', 'credit', 'Natural Earth · 离线示意'));
  root.append(stage);
  if (places.length) {
    if (places.length > 1) root.append(list);
    root.append(detail);
  }
  const placesUI = places.map((place, i) => {
    const control = button('place', (i + 1) + '  ' + place.name, () => select(i));
    control.title = place.name;
    list.append(control);
    const marker = svg('g', { class: 'kc-geo-marker', role: 'button', 'aria-label': place.name, tabindex: 0 });
    const title = svg('title', {});
    title.textContent = place.name;
    const n = svg('text', { x: 0, y: 5, 'text-anchor': 'middle' });
    n.textContent = String(i + 1);
    marker.append(title, svg('circle', { r: 14 }), n);
    marker.addEventListener('click', () => select(i));
    marker.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(i); }
    });
    pins.append(marker);
    return { control, marker };
  });

  /** @param {number} i */
  function select(i, recenter = true) {
    const place = places[i];
    if (!place) return;
    active = i;
    const [lon, lat] = place.position;
    if (recenter && (Math.abs(wrap(lon - x)) > span * .46 || Math.abs(lat - y) > span * .22)) { x = lon; y = lat; }
    detail.replaceChildren();
    if (place.image && image) {
      const photo = el('div', 'photo');
      photo.append(image(place.image, place.name));
      detail.append(photo);
    }
    const caption = el('div', 'caption');
    caption.append(el('strong', 'name', place.name));
    if (place.notes && place.notes !== place.name) caption.append(el('span', 'description', place.notes));
    caption.append(el('span', 'coord', Math.abs(coord(lat)) + (lat < 0 ? '° S · ' : '° N · ') +
      Math.abs(coord(lon)) + (lon < 0 ? '° W' : '° E')));
    detail.append(caption);
    const url = place.link ?? canvasUrl('https://www.openstreetmap.org/?mlat=' + coord(lat) + '&mlon=' + coord(lon) +
      '#map=14/' + coord(lat) + '/' + coord(lon));
    if (!url) return;
    const link = button('link', place.link ? '查看详情 ↗' : '在地图中打开 ↗', event => {
      if (event.isTrusted) openUrl(url);
    });
    link.title = url;
    detail.append(link);
    for (const [idx, { control, marker }] of placesUI.entries()) {
      control.setAttribute('aria-pressed', String(idx === i));
      marker.setAttribute('aria-pressed', String(idx === i));
    }
    draw();
  }

  function draw() {
    x = wrap(x); y = clamp(y, -90 + span / 4, 90 - span / 4);
    const scale = W / span;
    const px = /** @param {number} lon */ lon => W / 2 + wrap(lon - x) * scale;
    const py = /** @param {number} lat */ lat => H / 2 - (lat - y) * scale;
    ground.setAttribute('transform', 'translate(' + (W / 2 - x * scale) + ' ' + (H / 2 + y * scale) + ') scale(' + scale / 100 + ')');
    const step = 10 ** Math.floor(Math.log10(span / 5));
    const delta = ([1, 2, 5].find(n => n * step >= span / 7) ?? 10) * step;
    status.textContent = coord(y) + '°, ' + coord(x) + '°';
    grid.replaceChildren();
    for (let lon = Math.ceil((x - span / 2) / delta) * delta; lon < x + span / 2; lon += delta) {
      const tx = px(lon);
      grid.append(svg('line', { x1: tx, y1: 0, x2: tx, y2: H }));
      const label = svg('text', { x: tx + 4, y: 17 });
      label.textContent = coord(wrap(lon)) + '°';
      grid.append(label);
    }
    for (let lat = Math.ceil((y - span / 4) / delta) * delta; lat < y + span / 4; lat += delta) {
      const ty = py(lat);
      grid.append(svg('line', { x1: 0, y1: ty, x2: W, y2: ty }));
      const label = svg('text', { x: 6, y: ty - 5 });
      label.textContent = coord(lat) + '°';
      grid.append(label);
    }
    overlay.replaceChildren();
    for (const { area, rings } of shapes) {
      const d = rings.map(line => {
        let previous = x;
        return line.map(([lon, lat], i) => {
          previous += wrap(lon - previous);
          return (i ? 'L' : 'M') + coord(W / 2 + (previous - x) * scale) + ' ' + coord(py(lat));
        }).join('') + (area ? 'Z' : '');
      }).join('');
      overlay.append(svg('path', { d, class: area ? 'kc-geo-area' : 'kc-geo-route', 'fill-rule': 'evenodd' }));
    }
    for (const [i, place] of places.entries()) {
      const lon = px(place.position[0]), lat = py(place.position[1]);
      const marker = placesUI[i]?.marker;
      marker?.setAttribute('transform', 'translate(' + lon + ' ' + lat + ')');
    }
    const current = places[active];
    if (current) {
      const tx = px(current.position[0]), ty = py(current.position[1]);
      if (tx > 0 && tx < W && ty > 0 && ty < H) {
        const label = svg('text', { x: clamp(tx, 75, W - 75), y: ty < 42 ? ty + 34 : ty - 23,
          class: 'kc-geo-selected', 'text-anchor': 'middle' });
        const letters = Array.from(current.name);
        label.textContent = letters.length > 10 ? letters.slice(0, 9).join('') + '…' : current.name;
        overlay.append(label);
      }
    }
  }

  /** @param {number} factor */
  function zoom(factor) { span = clamp(span * factor, .0001, 360); draw(); }
  const minus = button('zoom-out', '−', () => zoom(2));
  const plus = button('zoom-in', '+', () => zoom(.5));
  const reset = button('reset', '复位', () => { ({ x, y, span } = initial); draw(); });
  plus.setAttribute('aria-label', '放大地图');
  minus.setAttribute('aria-label', '缩小地图');
  const controls = el('div', 'controls');
  controls.append(plus, minus, reset);
  stage.append(controls);
  map.addEventListener('keydown', event => {
    if (event.key === 'ArrowLeft') x -= span / 8;
    else if (event.key === 'ArrowRight') x += span / 8;
    else if (event.key === 'ArrowUp') y += span / 8;
    else if (event.key === 'ArrowDown') y -= span / 8;
    else if (event.key === '+' || event.key === '=') zoom(.5);
    else if (event.key === '-') zoom(2);
    else if (event.key === 'Home') reset.click();
    else return;
    event.preventDefault(); event.stopPropagation();
    draw();
  });
  /** @type {{x:number,y:number,lon:number,lat:number,id:number} | undefined} */
  let drag;
  map.addEventListener('pointerdown', event => {
    if (event.button !== 0 || (event.target instanceof Element && event.target.closest('.kc-geo-marker'))) return;
    drag = { x: event.clientX, y: event.clientY, lon: x, lat: y, id: event.pointerId };
    map.setPointerCapture(event.pointerId);
  });
  map.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id || !map.clientWidth) return;
    x = drag.lon - (event.clientX - drag.x) * span / map.clientWidth;
    y = drag.lat + (event.clientY - drag.y) * span / map.clientWidth;
    draw();
  });
  map.addEventListener('lostpointercapture', () => { drag = undefined; });
  if (places.length) select(0, false);
  else draw();
  return root;
}

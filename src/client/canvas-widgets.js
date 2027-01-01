// @ts-check
import { canvasUrl } from './canvas.js';
import { imageSource, label, record } from './canvas-model.js';
import { renderGeo } from './canvas-geo.js';
import { renderChart } from './canvas-chart.js';
import { renderGraph } from './canvas-graph.js';

/** @typedef {import('./canvas-model.js').Data} Data */
/** @typedef {import('./canvas-model.js').CanvasSpec} CanvasSpec */
/** @typedef {{openUrl:(url:string)=>void, image:(src:string, alt:string)=>HTMLElement, markdown:(text:string)=>HTMLElement, embed:(card:CanvasSpec)=>HTMLElement}} Host */

/** @param {string} tag @param {string} [cls] @param {string} [text] */
function el(tag, cls = '', text = '') {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}
/** @param {string} title @param {()=>void} run */
function button(title, run) {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = title;
  node.addEventListener('click', run);
  return node;
}
/** @param {Data} d */
function destination(d) {
  return canvasUrl(label(d.href, d.link, d.url, d.sourceUrl, d.source_url, d.action?.url));
}
/** @param {string} text @param {string|undefined} url @param {Host} host */
function link(text, url, host) {
  if (!url) return el('span', '', text);
  const b = document.createElement('button');
  b.type = 'button';
  b.title = url;
  b.className = 'kc-open';
  b.textContent = text || url;
  b.addEventListener('click', e => {
    if (e.isTrusted && !window.getSelection()?.toString()) host.openUrl(url);
  });
  return b;
}
/** @param {unknown} value @returns {Data} */
function row(value) { return record(value) ? value : { title: label(value) }; }

/** @param {Data} d @param {Host} host @param {string} kind @param {number} index @param {boolean} ordered */
function entry(d, host, kind, index, ordered) {
  const item = el('div', 'kc-entry');
  const name = label(d.title, d.headline, d.label, d.name, d.heading, d.text, d.key);
  const url = destination(d) ?? canvasUrl(name);
  const desc = label(d.description, d.summary, d.body, d.content, d.detail, d.snippet, d.note, !name ? '' : d.text);
  const src = imageSource(d.image ?? d.image_url ?? d.imageUrl ?? d.thumbnail ?? d.cover ?? d.photo ?? d.src);
  const stamp = label(d.date, d.time, d.timestamp, d.meta, d.source, d.subtitle);
  const right = label(d.value, d.price, d.amount);
  if (kind === 'checklist') {
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = !!(d.done ?? d.checked ?? d.completed);
    check.setAttribute('aria-label', name || desc);
    item.append(check);
  } else if (ordered || kind === 'steps') item.append(el('span', 'kc-number', String(index + 1)));
  else if (d.icon || d.emoji) item.append(el('span', 'kc-icon', label(d.icon,d.emoji).slice(0,10)));
  if (src) item.append(host.image(src, label(d.alt, name)));
  const body = el('div','kc-entry-main');
  const tags = [d.badge, d.tag, d.category, d.status, ...(Array.isArray(d.tags) ? d.tags : [])].map(x => label(x)).filter(Boolean);
  if (tags.length || stamp) {
    const meta = el('div','kc-meta');
    for (const tag of tags.slice(0,8)) meta.append(el('span','kc-badge',tag));
    if (stamp) meta.append(el('span','',stamp));
    body.append(meta);
  }
  const title = name || desc || right || url || '';
  if (title) body.append(link(title, url, host));
  if (desc && desc !== title) body.append(el('div','kc-desc',desc));
  if (Array.isArray(d.actions)) {
    const actions = el('div','kc-actions');
    for (const a of d.actions.slice(0,12)) if (record(a) && destination(a)) actions.append(link(label(a.label,a.title), destination(a), host));
    body.append(actions);
  }
  item.append(body);
  if (right && right !== title) item.append(el('strong','kc-value',right + label(d.unit)));
  if (url) item.append(el('span','kc-arrow','↗'));
  return item;
}

/** @param {Data} d @param {string} kind @param {Host} host */
function collection(d, kind, host) {
  const view = el('div', 'kc-entries');
  if (kind === 'card') {
    view.append(entry(d, host, kind, 0, false));
    return view;
  }
  const rows = /** @type {unknown[]} */ (d.items);
  const ordered = !!d.ordered || d.style === 'numbered';
  for (const [i, value] of rows.entries()) {
    const r = row(value);
    if (kind === 'metrics') {
      const part = el('div', 'kc-metric');
      const change = label(r.change, r.delta, r.trend);
      part.append(el('span', '', label(r.label, r.name, r.title)), el('strong', '', label(r.value, r.amount, r.text) + label(r.unit)));
      if (change) part.append(el('small', change.startsWith('-') ? 'kc-drop' : '', change));
      view.append(part);
    } else view.append(entry(r, host, kind, i, ordered));
  }
  if (rows.length < 9 && !d.searchable) return view;
  const wrapper = el('div'), filter = document.createElement('input');
  filter.type = 'search';
  filter.placeholder = '搜索 ' + rows.length + ' 项';
  filter.setAttribute('aria-label', '筛选列表');
  const noResults = el('div','kc-empty','没有匹配的内容');
  noResults.hidden = true;
  filter.addEventListener('input', () => {
    const term = filter.value.trim().toLowerCase();
    let found = false;
    for (const child of view.children) {
      const item = /** @type {HTMLElement} */(child);
      item.hidden = !item.textContent?.toLowerCase().includes(term);
      if (!item.hidden) found = true;
    }
    noResults.hidden = found;
  });
  wrapper.append(filter, view, noResults);
  return wrapper;
}

/** @param {Data} d @param {Host} host */
function table(d, host) {
  const frame = el('div','kc-table-scroll'), table = el('table'), head = el('thead'), top = el('tr'), body = el('tbody');
  const columns = /** @type {any[]} */ (d.columns);
  let selected = -1, direction = 1;
  const collate = new Intl.Collator(undefined, { numeric:true });
  const rows = /** @type {any[]} */ (d.rows).map((r, i) => {
    const tr = el('tr');
    const values = columns.map((col, j) => {
      const key = record(col) ? label(col.key, col.field, col.id, col.dataIndex, col.name, col.label) : label(col);
      const value = Array.isArray(r) ? r[j] : Object.hasOwn(r, key) ? r[key] : '';
      const cell = el('td');
      const text = record(value) ? label(value.label,value.text,value.title,value.value,value.url) :
        typeof value === 'boolean' ? String(value) : label(value);
      if (record(value) && (value.image || value.src)) cell.append(host.image(imageSource(value), text));
      else cell.append(link(text, record(value) ? destination(value) : canvasUrl(text), host));
      tr.append(cell);
      return text;
    });
    body.append(tr);
    return { tr, values, i };
  });
  columns.forEach((col, index) => {
    const th = el('th');
    th.setAttribute('scope','col');
    const name = record(col) ? label(col.label,col.title,col.name,col.key,col.field) : label(col);
    th.append(button(name, () => {
      direction = selected === index ? -direction : 1;
      selected = index;
      for (const other of top.children) other.removeAttribute('aria-sort');
      th.setAttribute('aria-sort', direction === 1 ? 'ascending' : 'descending');
      rows.sort((a,b) => direction * collate.compare(a.values[index] || '',b.values[index] || '') || a.i-b.i);
      body.replaceChildren(...rows.map(r => r.tr));
    }));
    top.append(th);
  });
  head.append(top); table.append(head,body); frame.append(table);
  return frame;
}

/** @param {Data} d @param {Host} host @param {boolean} slides */
function gallery(d, host, slides) {
  const box = el('div','kc-photos');
  const photos = /** @type {any[]} */ (d.images).map(value => {
    const item = record(value) ? value : { src: value };
    const photo = el('figure');
    const title = label(item.alt, item.title, item.name, item.caption, d.title);
    const src = imageSource(item);
    photo.append(host.image(src, title));
    const caption = label(item.caption, item.description, item.subtitle, item.title !== d.title ? item.title : '');
    const url = destination(item);
    if (caption || url && url !== src) {
      const fig = el('figcaption');
      fig.append(link(caption || '查看来源', url === src ? undefined : url, host));
      photo.append(fig);
    }
    return photo;
  });
  box.append(...photos);
  if (!slides || photos.length < 2) return box;
  let index = 0;
  const count = el('span');
  /** @param {number} next */
  function select(next) {
    index = (next + photos.length) % photos.length;
    photos.forEach((p, i) => { p.hidden = index !== i; });
    count.textContent = (index + 1) + ' / ' + photos.length;
  }
  const bar = el('div','kc-switch');
  bar.append(button('上一张', () => select(index-1)), count, button('下一张', () => select(index+1)));
  box.append(bar);
  select(0);
  return box;
}

/** Render rich data using trusted UI elements only. Never interpret model data as styles or markup.
 * @param {CanvasSpec} spec @param {Host} host @returns {HTMLElement} */
export function renderWidget(spec, host) {
  const { widget:d, children, format } = spec;
  if (!d) return host.embed(spec);
  const root = el('div', 'kc-widget');
  root.dataset.kind = format;
  if (d.subtitle && !['card','text','heading'].includes(format)) root.append(el('p','kc-subtitle',label(d.subtitle)));
  if (children) {
    const group = el('div','kc-group');
    const bar = el('div','kc-switch');
    const tabs = format === 'tabs';
    if (tabs) root.append(bar);
    for (const [i, child] of children.entries()) {
      const body = renderWidget(child,host);
      if (format === 'accordion') {
        const details = document.createElement('details');
        details.append(el('summary','',child.title),body);
        group.append(details);
      } else {
        const item = el('div','kc-block');
        if (tabs) {
          const select = button(child.title, () => {
            for (const other of bar.children) other.setAttribute('aria-pressed',String(other === select));
            for (const panel of group.children) panel.toggleAttribute('hidden',panel !== item);
          });
          select.setAttribute('aria-pressed',String(i === 0));
          bar.append(select);
          item.hidden = i !== 0;
        } else if (child.widget?.title && !['heading','text','card'].includes(child.format)) {
          item.append(el('div','kc-block-title',child.title));
        }
        item.append(body);
        group.append(item);
      }
    }
    if (format === 'grid') group.dataset.cols = String([2,3,4].includes(d.columns) ? d.columns : 2);
    root.append(group);
  } else if (format === 'map') root.append(renderGeo(d,host.openUrl,host.image));
  else if (format === 'graph') root.append(renderGraph(d,host));
  else if (format === 'chart') root.append(renderChart(d));
  else if (format === 'table') root.append(table(d,host));
  else if (['gallery','image','carousel'].includes(format)) root.append(gallery(d,host,format === 'carousel'));
  else if (['list','card','cards','steps','timeline','metrics','checklist'].includes(format)) root.append(collection(d,format,host));
  else if (format === 'progress') {
    const meter = document.createElement('progress');
    meter.max = d.max ?? 100; meter.value = d.value;
    const caption = label(d.label, d.title, '进度');
    meter.setAttribute('aria-label', caption);
    root.append(el('div','kc-progress',caption + ' · ' + d.value + ' / ' + meter.max),meter);
  } else if (format === 'divider') root.append(el('hr'));
  else {
    const value = label(d.text,d.content,d.body,d.description,d.label,d.data,d.title,d.name,d.url,d.href,d.link,d.value);
    if (format === 'link') root.append(link(value,destination(d) ?? canvasUrl(label(d.data,d.content,value)),host));
    else root.append(el('div','kc-prose',value));
    if (d.author) root.append(el('div','kc-desc','— ' + label(d.author)));
  }
  if (label(d.footer,d.footnote)) root.append(el('div','kc-footnote',label(d.footer,d.footnote)));
  return root;
}

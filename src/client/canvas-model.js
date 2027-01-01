// @ts-check
import { classifyImage } from './images.js';
import { validGeo } from './canvas-geo.js';
import { kindOf, validChart } from './canvas-chart.js';
import { validGraph } from './canvas-graph.js';

/** @typedef {Record<string, any>} Data */
/** @typedef {{title:string,format:string,content:string,language?:string,widget?:Data,children?:CanvasSpec[]}} CanvasSpec */

const legacy = new Set(['html', 'svg', 'markdown', 'code']);
const names = new Map([
  ['list','列表'], ['checklist','清单'], ['steps','步骤'], ['timeline','时间线'], ['cards','卡片'],
  ['card','卡片'], ['image','图片'], ['gallery','图集'], ['carousel','轮播'], ['map','地图'],
  ['table','表格'], ['chart','图表'], ['graph','关系图'], ['metrics','指标'], ['progress','进度'],
  ['text','文本'], ['heading','标题'], ['quote','引用'], ['callout','提示'], ['link','链接'],
  ['stack','画布'], ['grid','网格'], ['tabs','标签页'], ['accordion','折叠面板'], ['divider','分隔线'],
  ['html','网页预览'], ['svg','矢量图'], ['markdown','文档'], ['code','代码'],
]);
const aliases = new Map([
  ['md','markdown'], ['document','markdown'], ['markdowntext','markdown'], ['snippet','code'],
  ['orderedlist','list'], ['unorderedlist','list'], ['bulletlist','list'], ['numberedlist','list'],
  ['news','list'], ['links','list'], ['items','list'], ['results','list'], ['feed','list'],
  ['todo','checklist'], ['tasks','checklist'], ['tasklist','checklist'], ['stepper','steps'],
  ['img','image'], ['photo','image'], ['picture','image'], ['images','gallery'], ['imagelist','gallery'],
  ['imagegroup','gallery'], ['imagegallery','gallery'], ['imagegrid','gallery'], ['photos','gallery'],
  ['slideshow','carousel'], ['imagecarousel','carousel'], ['pictures','gallery'],
  ['geo','map'], ['location','map'], ['locations','map'], ['place','map'], ['places','map'],
  ['geographic','map'], ['geography','map'], ['geomap','map'], ['geojson','map'], ['route','map'],
  ['point','map'], ['feature','map'], ['featurecollection','map'], ['linestring','map'], ['polygon','map'],
  ['multilinestring','map'], ['multipoint','map'], ['multipolygon','map'], ['geometrycollection','map'],
  ['datatable','table'], ['spreadsheet','table'], ['jsoncanvas','graph'], ['obsidian','graph'],
  ['obsidiancanvas','graph'], ['diagram','graph'], ['flowchart','graph'], ['mindmap','graph'],
  ['stats','metrics'], ['stat','metrics'], ['metric','metrics'], ['kpi','metrics'], ['progressbar','progress'],
  ['alert','callout'], ['notice','callout'], ['banner','callout'], ['button','link'], ['url','link'],
  ['paragraph','text'], ['title','heading'], ['separator','divider'], ['blockquote','quote'],
  ['canvas','stack'], ['cavas','stack'], ['container','stack'], ['section','stack'], ['layout','stack'],
  ['column','stack'], ['vertical','stack'], ['dashboard','stack'], ['group','stack'], ['blocks','stack'],
  ['row','grid'], ['horizontal','grid'], ['columns','grid'], ['cardgrid','cards'], ['cardlist','cards'],
  ['collapse','accordion'], ['tab','tabs'], ['composite','stack'], ['mixed','stack'],
]);
const groups = new Set(['stack', 'grid', 'tabs', 'accordion']);
const collections = new Set(['list', 'cards', 'timeline', 'steps', 'checklist', 'metrics']);

/** @param {unknown} v @returns {v is Data} */
export function record(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

/** @param {...unknown} values */
export function label(...values) {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/** @param {unknown} input */
export function imageSource(input) {
  if (!record(input)) return label(input);
  const image = input.image ?? input.thumbnail ?? input.image_url ?? input.imageUrl ?? input.cover ?? input.photo;
  if (record(image)) return label(image.src, image.url, image.path, image.href);
  const direct = label(image, input.src, input.path, input.uri, input.url, input.source, input.content, input.data);
  if (direct) return direct;
  return input.base64 ? 'data:' + label(input.mimeType, input.mime, 'image/png') + ';base64,' + input.base64 : '';
}

/** @param {unknown} value */
function compact(value) { return label(value).toLowerCase().replace(/[\s_-]/g, ''); }

/** Validate before normalizing. Includes unknown fields because the raw source is copyable.
 * @param {unknown} value @param {number} depth @param {{nodes:number}} budget */
function bounded(value, depth, budget) {
  if (depth > 32 || ++budget.nodes > 30000) throw new Error('Canvas data exceeds structural limits');
  if (value && typeof value === 'object') {
    for (const [k, child] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') throw new Error('Unsafe key');
      bounded(child, depth + 1, budget);
    }
  }
}

/** @param {any} value */
function decode(value) {
  if (typeof value === 'string' && /^\s*[[{]/.test(value)) {
    try {
      const data = JSON.parse(value);
      bounded(data, 0, { nodes: 0 });
      return data;
    } catch { return value; }
  }
  return value;
}

/** @param {Data} d */
function listItems(d) {
  const entries = d.items ?? d.list ?? d.cards ?? d.steps ?? d.events ?? d.metrics ?? d.results ??
    d.entries ?? d.links ?? d.children ?? d.values ?? d.data ?? d.content;
  if (Array.isArray(entries)) return entries;
  if (typeof entries === 'string') return entries.split(/\r?\n/).filter(s => s.trim()).map(s => s.replace(/^\s*(?:[-*+]|\d+\.)\s+/, ''));
  if (record(entries)) return Object.entries(entries).map(([label, value]) => ({ label, value }));
  return [];
}

/** @param {Data} data */
function rowLabel(data) {
  return label(data.title, data.label, data.name, data.heading, data.text, data.headline,
    data.description, data.summary, data.body, data.content, data.value, data.url, data.href, data.link, data.image, data.src);
}

/** @param {any} raw @param {number} depth @param {{blocks:number}} budget @returns {CanvasSpec | undefined} */
function normalize(raw, depth, budget) {
  if (depth > 10 || ++budget.blocks > 256) return;
  if (Array.isArray(raw)) raw = { type: raw.every(v => record(v) && (v.type || v.format)) ? 'stack' : 'list', items: raw };
  if (typeof raw === 'string' && depth) raw = { type: 'text', text: raw };
  if (!record(raw)) return;
  if (raw.title !== undefined && (typeof raw.title !== 'string' || !raw.title.trim() || raw.title.length > 120)) return;
  if (raw.language != null && (typeof raw.language !== 'string' || raw.language.length > 32)) return;
  const type = compact(raw.type), format = compact(raw.format);
  const tag = ((!type || ['canvas','cavas','json'].includes(type)) && format ? format : type) || format;
  let kind = aliases.get(tag) ?? tag;
  const chart = kindOf(tag) && (!['column','mixed'].includes(tag) || raw.series || raw.datasets ||
    raw.labels || raw.data || raw.xAxis);
  if (chart) kind = 'chart';
  if (legacy.has(kind)) {
    const source = raw.content ?? raw.text ?? raw.code ?? raw.data;
    if (typeof source !== 'string' || !source.trim() || source.length > 60_000) return;
    return { title: label(raw.title, names.get(kind)), format: kind, content: source, language: raw.language };
  }
  const payload = decode(raw.data ?? raw.content ?? raw.payload ?? raw.canvas ?? raw.spec);
  const d = record(payload) ? { ...payload, ...raw } : { ...raw };
  if (Array.isArray(payload)) d.data = payload;
  if (record(payload) && payload.data !== undefined) d.data = payload.data;
  const wrapper = !tag || ['json','canvas','cavas','jsoncanvas','obsidian','obsidiancanvas'].includes(tag);
  if (wrapper && (Array.isArray(d.nodes) || Array.isArray(d.edges))) kind = 'graph';
  else if (wrapper && record(payload) && (payload.type || payload.format)) {
    return normalize({ ...payload, title: raw.title ?? payload.title }, depth + 1, budget);
  } else if (wrapper && (d.blocks || d.children || d.elements || d.components || d.sections || Array.isArray(payload))) {
    kind = 'stack';
  } else if (!tag && depth && rowLabel(d)) kind = d.image || d.url || d.description ? 'card' : 'text';
  if (!names.has(kind)) return;
  const title = label(d.title, d.name, names.get(kind));
  if (title.length > 120) return;
  /** @type {CanvasSpec} */
  const spec = { title, format: kind, content: '', widget: d };
  if (groups.has(kind)) {
    const items = d.blocks ?? d.children ?? d.elements ?? d.components ?? d.sections ?? d.tabs ?? d.items ??
      (Array.isArray(d.columns) ? d.columns : payload);
    if (!Array.isArray(items) || !items.length || items.length > 100) return;
    spec.children = [];
    for (const item of items) {
      let child = item;
      if (record(item) && !item.type && !item.format) {
        const contents = item.content ?? item.children ?? item.blocks ?? item.items;
        const title = label(item.title, item.label, item.name) || undefined;
        if (Array.isArray(contents)) child = { type: 'stack', title, blocks: contents };
        else if (record(contents)) child = { ...contents, title: title ?? contents.title };
        else if (typeof contents === 'string') child = { type: 'markdown', title, content: contents };
      }
      const parsed = normalize(child, depth + 1, budget);
      if (!parsed) return;
      spec.children.push(parsed);
    }
  } else if (collections.has(kind)) {
    const entries = kind === 'metrics' && d.value != null ? [{ ...d }] : listItems(d);
    if (!entries.length || entries.length > 500 || entries.some(v => !(record(v) ? rowLabel(v) : label(v)))) return;
    d.items = entries;
    if (['orderedlist','numberedlist'].includes(tag)) d.ordered = true;
  } else if (kind === 'image' || kind === 'gallery' || kind === 'carousel') {
    const images = d.images ?? d.photos ?? d.slides ?? d.items ?? (Array.isArray(payload) ? payload : [{ ...d }]);
    if (!Array.isArray(images) || !images.length || images.length > 100 ||
        images.some(v => !classifyImage(imageSource(v)))) return;
    d.images = images;
  } else if (kind === 'table') {
    const rows = d.rows ?? d.records ?? d.values ?? d.items ?? d.data;
    if (!Array.isArray(rows) || rows.length > 500 || rows.some(r => !Array.isArray(r) && !record(r))) return;
    const columns = d.columns ?? d.headers ?? d.head ?? (record(rows[0]) ? Object.keys(rows[0]) :
      Array.isArray(rows[0]) ? rows[0].map((_, i) => '列 ' + (i + 1)) : []);
    if (!Array.isArray(columns) || !columns.length || columns.length > 64 || rows.length * columns.length > 5000) return;
    d.columns = columns;
    d.rows = rows;
  } else if (kind === 'map') {
    spec.widget = payload !== undefined ? { ...raw, data: payload } : raw;
    if (!validGeo(spec.widget)) return;
  } else if (kind === 'graph') {
    if (!validGraph(d)) return;
  } else if (kind === 'chart') {
    if (!d.chartType && chart) d.chartType = tag.replace(/chart$/, '');
    if (!d.chartType && record(payload) && payload.type) d.chartType = payload.type;
    if (!validChart(d)) return;
  } else if (kind === 'progress') {
    const n = d.value ?? d.progress ?? d.percent ?? payload;
    if (typeof n !== 'number' || !Number.isFinite(n) || (d.max != null && !(Number.isFinite(d.max) && d.max > 0))) return;
    d.value = n;
  } else if (kind !== 'divider' && !rowLabel(d) && !label(payload)) return;
  return spec;
}

/** Shared validation for tool calls, imported files, assistant fences and journal replay.
 * @param {unknown} args @param {boolean} [file] @returns {CanvasSpec | undefined} */
export function parseCanvas(args, file = false) {
  try {
    const limit = file ? 4_000_000 : 100_000;
    if (typeof args === 'string' && args.length > limit) return;
    const raw = typeof args === 'string' ? JSON.parse(args.replace(/^\uFEFF/, '')) : args;
    bounded(raw, 0, { nodes: 0 });
    const source = JSON.stringify(raw);
    if (source.length > limit) return;
    const emptyCanvas = file && record(raw) && !Object.keys(raw).length;
    const card = normalize(emptyCanvas ? { nodes: [] } : raw, 0, { blocks: 0 });
    if (card?.widget) card.content = typeof args === 'string' ? args : JSON.stringify(raw, null, 2);
    return card;
  } catch { return; }
}

/** @param {string} language @param {string} content */
export function canvasFence(language, content) {
  const lang = compact(language);
  if (['jsoncanvas','obsidian','obsidiancanvas'].includes(lang) && /^\s*\{\s*\}\s*$/.test(content)) return parseCanvas(content, true);
  if (['canvas','cavas','jsoncanvas','obsidian','obsidiancanvas','geojson','canvasjson'].includes(lang)) return parseCanvas(content);
  if (lang === 'json' && /"(?:nodes|edges)"\s*:/.test(content)) {
    const card = parseCanvas(content);
    if (card?.format === 'graph') return card;
  }
  if ((lang === 'html' || lang === 'svg') && content.trimStart().startsWith('<')) return parseCanvas({ format: lang, content });
  if (lang.startsWith('canvas:') || lang.startsWith('canvas.')) {
    try { return parseCanvas({ type: lang.slice(7), data: JSON.parse(content) }); } catch { return; }
  }
}

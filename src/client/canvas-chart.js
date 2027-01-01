// @ts-check

/**
 * Normalize the JSON used by both Canvas clients. No chart-library options,
 * arbitrary styles, callbacks, or SVG from the model reach the DOM.
 * @typedef {Record<string, unknown>} Dict
 * @typedef {{ x: number, label: string, y: number | null }} Point
 * @typedef {{ name: string, kind: string, points: Point[], index: number }} Series
 * @typedef {{ kind: string, series: Series[], unit: string, stacked: boolean, horizontal: boolean, circular: boolean, xLabel: string, yLabel: string }} Chart
 */
const colors = ['#3668d8', '#098778', '#dc8237', '#905ac8', '#dc5673', '#318cb3', '#829039', '#846351', '#526093', '#3ca96e', '#d5a11c', '#c679af'];
/** @param {number} i */
const color = i => colors[i % colors.length] ?? '#3668d8';
/** @param {unknown} value @returns {value is Dict} */
const isRow = value => !!value && typeof value === 'object' && !Array.isArray(value);
/** @param {unknown} value @returns {Dict} */
const row = value => isRow(value) ? value : {};
/** @param {unknown} value */
const name = value => typeof value === 'string' || typeof value === 'number' ? String(value).trim().slice(0, 120) : '';
/** @param {unknown} value */
function numeric(value) {
  const n = typeof value === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()) ? Number(value) : value;
  return typeof n === 'number' && (n === 0 || (Math.abs(n) >= 1e-100 && Math.abs(n) <= 1e100)) ? n : undefined;
}

/** @param {unknown} raw */
export function kindOf(raw) {
  const kind = name(raw).toLowerCase().replace(/[\s_-]/g, '').replace(/chart$/, '');
  switch (kind) {
    case 'bar': case 'column': case 'stacked': case 'stackedbar': case 'stackedcolumn':
    case 'horizontalbar': case 'barhorizontal': case 'verticalbar': case 'histogram': case '柱状图': case '条形图': return 'bar';
    case 'line': case 'trend': case '折线图': return 'line';
    case 'area': case '面积图': return 'area';
    case 'pie': case '饼图': return 'pie';
    case 'donut': case 'doughnut': case 'ring': case '环形图': return 'donut';
    case 'scatter': case 'scatterplot': case '散点图': return 'scatter';
    case 'radar': case 'spider': case '雷达图': return 'radar';
    case 'combo': case 'mixed': case '组合图': return 'combo';
  }
}

/** @param {unknown} input @returns {Chart | undefined} */
function normalize(input) {
  if (!isRow(input)) return;
  const data = row(input.data);
  const spec = { ...row(input.option), ...row(input.chart), ...input };
  const explicit = spec.chartType ?? spec.chart_type ?? spec.subtype ?? spec.variant ?? (typeof spec.chart === 'string' ? spec.chart : row(spec.chart).type);
  const xAxis = row(spec.xAxis), yAxis = row(spec.yAxis);
  const radar = row(spec.radar).indicator;
  const horizontal = spec.horizontal === true || spec.orientation === 'horizontal' || spec.indexAxis === 'y' ||
    row(spec.options).indexAxis === 'y' || /horizontal|条形图/i.test(name(explicit ?? spec.type)) || yAxis.type === 'category';
  const axis = horizontal ? spec.yAxis : spec.xAxis;
  const labels = spec.labels ?? data.labels ?? spec.categories ?? data.categories ?? (Array.isArray(radar) ? radar.map(item => row(item).name) : undefined)
    ?? (Array.isArray(axis) ? axis : row(axis).data ?? row(axis).categories);
  if (labels != null && (!Array.isArray(labels) || labels.length > 500)) return;
  let groups = spec.series ?? spec.datasets ?? data.series ?? data.datasets;
  let values = spec.values ?? spec.points ?? spec.slices ?? spec.items ?? data.values ?? data.points ?? spec.data;
  if (isRow(groups)) groups = Array.isArray(groups.data) || Array.isArray(groups.values) ? [groups] :
    Object.entries(groups).map(([name, data]) => ({ name, data }));
  if (Array.isArray(groups) && groups.length && !isRow(groups[0])) { values = groups; groups = undefined; }
  if (!groups && Array.isArray(values) && isRow(values[0]) && (Array.isArray(values[0].data) || Array.isArray(values[0].values))) groups = values;
  const first = Array.isArray(groups) ? row(groups[0]) : {};
  const requested = kindOf(spec.type) ?? kindOf(spec.format) ?? kindOf(spec.kind) ?? kindOf(data.type);
  const kind = explicit == null ? requested ?? kindOf(first.type) ?? 'bar' : kindOf(explicit);
  if (!kind) return;
  const circular = kind === 'pie' || kind === 'donut';
  if (kind === 'radar' && Array.isArray(first.data) && Array.isArray(row(first.data[0]).value)) {
    groups = first.data.map(item => ({ name: row(item).name, data: row(item).value }));
  }
  if (groups === undefined) {
    if (isRow(values)) values = Object.entries(values).map(([label, value]) => ({ label, value }));
    if (!Array.isArray(values) || !values.length || values.length > 500) return;
    // Row data can have either one value column or a set of named series.
    const head = row(values[0]);
    const xKey = name(spec.xKey ?? spec.labelKey ?? spec.x) || (kind === 'scatter' && Object.hasOwn(head, 'x') ? 'x' : '') ||
      ['label', 'name', 'x', 'category', 'date', 'time', 'key'].find(key => Object.hasOwn(head, key)) ||
      Object.keys(head).find(key => typeof head[key] === 'string' && numeric(head[key]) === undefined);
    const columns = spec.yKeys ?? spec.yKey ?? spec.valueKey ?? spec.y;
    const yKeys = columns != null ? (Array.isArray(columns) ? columns : [columns]).map(name) :
      ['y', 'value', 'count', 'amount'].filter(key => Object.hasOwn(head, key)).slice(0, 1);
    if (isRow(values[0]) && !yKeys.length) yKeys.push(...Object.keys(head).filter(key => key !== xKey && numeric(head[key]) !== undefined));
    if (yKeys.length > 12) return;
    groups = yKeys.length ? yKeys.map(key => ({ name: yKeys.length > 1 ? key : spec.seriesName ?? spec.label ?? key,
      key, xKey, data: values })) : [{ name: spec.seriesName ?? spec.label, data: values }];
  }
  if (!Array.isArray(groups) || !groups.length || groups.length > 12 || circular && groups.length > 1) return;

  /** @type {Series[]} */
  const series = [];
  let total = 0;
  for (const [index, group] of groups.entries()) {
    const s = row(group), list = s.data ?? s.values ?? s.points;
    if (!Array.isArray(list) || !list.length || list.length > 500 || (total += list.length) > 1500) return;
    if (Array.isArray(labels) && kind !== 'scatter' && labels.length !== list.length) return;
    /** @type {string | undefined} */
    const style = s.type == null ? (kind === 'combo' ? index ? 'line' : 'bar' : kind) : kindOf(s.type);
    if (!style || (style !== kind && !(['combo', 'line', 'bar', 'area'].includes(kind) && ['line', 'bar', 'area'].includes(style)))) return;
    /** @type {Point[]} */
    const points = [];
    for (const [i, item] of list.entries()) {
      const point = row(item);
      const tuple = Array.isArray(item) ? item : Array.isArray(point.value) ? point.value : undefined;
      const rawX = tuple ? tuple[0] : typeof s.xKey === 'string' ? point[s.xKey] : point.x ?? point.label ?? point.name ?? point.category;
      const rawY = tuple ? tuple[1] : typeof s.key === 'string' ? point[s.key] : isRow(item) ? (Object.hasOwn(item, 'y') ? item.y : item.value) : item;
      const x = kind === 'scatter' ? numeric(rawX ?? labels?.[i]) : i;
      const y = numeric(rawY);
      if (x === undefined || y === undefined && !(rawY === null && ['line', 'bar', 'area'].includes(style))) return;
      if ((circular || kind === 'radar') && (y ?? -1) < 0) return;
      points.push({ label: name(labels?.[i] ?? rawX) || String(i + 1), x, y: y ?? null });
    }
    if (!points.some(p => p.y !== null) || circular && (!points.some(p => p.y) || points.length > 100)) return;
    if (kind === 'radar' && (points.length < 3 || points.length > 40)) return;
    if (series[0] && kind !== 'scatter' && series[0].points.length !== points.length) return;
    let label = name(s.name ?? s.label);
    if (!label || label === 'value' || label === 'y') label = groups.length > 1 ? '系列 ' + (index + 1) : name(spec.yLabel ?? yAxis.name) || '数值';
    series.push({ name: label, kind: style, points, index });
  }
  return { kind, series, circular, horizontal: horizontal && series.every(s => s.kind === 'bar'),
    stacked: spec.stacked === true || /stacked/i.test(name(explicit ?? spec.type)) || !!first.stack,
    unit: name(spec.unit ?? spec.suffix).slice(0, 16), xLabel: name(spec.xLabel ?? xAxis.name), yLabel: name(spec.yLabel ?? yAxis.name) };
}

/** @param {unknown} data */
export function validChart(data) { return !!normalize(data); }

/** @template {keyof SVGElementTagNameMap} Tag
 * @param {Tag} tag @param {Record<string, string | number>} attrs @param {string} [text] */
function svg(tag, attrs, text) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  if (text !== undefined) el.textContent = text;
  return el;
}

/** @param {number} value */
function tick(value) {
  if (Math.abs(value) >= 1e6 || (value && Math.abs(value) < 0.001)) return value.toExponential(1);
  return String(+value.toPrecision(4));
}
/** @param {string} value @param {number} size */
function truncate(value, size) {
  const chars = Array.from(value);
  return chars.length > size ? chars.slice(0, size - 1).join('') + '…' : value;
}
/** @param {number[]} values @param {boolean} baseline */
function domain(values, baseline) {
  const low = Math.min(...values), high = Math.max(...values);
  const start = baseline ? Math.min(0, low) : low;
  const end = baseline ? Math.max(0, high) : high;
  if (start === end) return { start: start ? start - Math.abs(start) / 2 : 0, range: Math.abs(start) || 1 };
  return { start, range: end - start };
}

/** @typedef {(shape: SVGElement, description: string) => void} Mark */
/** @param {Chart} chart @param {Series[]} visible @param {SVGSVGElement} plot @param {Mark} mark */
function cartesian(chart, visible, plot, mark) {
  const { horizontal, stacked, kind, unit } = chart, scatter = kind === 'scatter';
  const bars = visible.filter(s => s.kind === 'bar');
  const categories = visible[0]?.points ?? [];
  const width = 580, left = horizontal ? 112 : 76, right = 34, top = 20;
  const w = width - left - right, h = horizontal ? Math.max(202, categories.length * (stacked ? 20 : 14 + 6 * bars.length)) : 234;
  plot.setAttribute('viewBox', '0 0 ' + width + ' ' + (top + h + 38));
  const points = visible.flatMap(s => s.points);
  const xs = domain(points.map(p => p.x), false);
  const positive = Array(categories.length).fill(0), negative = Array(categories.length).fill(0);
  const ys = domain(visible.flatMap(s => s.points.flatMap(p => {
    if (p.y === null) return [];
    if (stacked && s.kind === 'bar') {
      const ends = p.y < 0 ? negative : positive;
      ends[p.x] += p.y;
      return [ends[p.x]];
    }
    return [p.y];
  })), !scatter);
  positive.fill(0); negative.fill(0);
  const slot = (horizontal ? h : w) / categories.length;
  /** @param {number} x */
  const xAt = x => left + (scatter ? (x - xs.start) * w / xs.range : slot * (x + .5));
  /** @param {number} y */
  const yAt = y => horizontal ? left + (y - ys.start) / ys.range * w : top + (1 - (y - ys.start) / ys.range) * h;
  for (let i = 0; i <= 4; i++) {
    const value = ys.start + ys.range * i / 4;
    const xy = yAt(value);
    plot.append(svg('line', { class: 'kc-chart-grid', ...(horizontal ?
      { x1: xy, x2: xy, y1: top, y2: top + h } : { x1: left, x2: left + w, y1: xy, y2: xy }) }));
    plot.append(svg('text', horizontal ? { x: xy, y: top + h + 23, 'text-anchor': 'middle' } :
      { x: left - 10, y: xy + 4, 'text-anchor': 'end' }, tick(value)));
    if (scatter) plot.append(svg('text', { x: left + w * i / 4, y: top + h + 23, 'text-anchor': 'middle' }, tick(xs.start + xs.range * i / 4)));
  }
  if (!scatter) {
    const zero = yAt(0);
    plot.append(svg('line', { stroke: '#b4bfd2', ...(horizontal ?
      { x1: zero, x2: zero, y1: top, y2: top + h } : { x1: left, x2: left + w, y1: zero, y2: zero }) }));
    const step = horizontal ? 1 : Math.max(1, Math.ceil(categories.length / 7));
    categories.forEach((p, i) => {
      if (i % step) return;
      const label = svg('text', horizontal ? { x: left - 10, y: top + slot * (i + .5) + 4, 'text-anchor': 'end' } :
        { x: xAt(i), y: top + h + 23, 'text-anchor': 'middle' }, truncate(p.label, horizontal ? 8 : Math.floor(Math.min(slot * step, 148) / 13)));
      label.append(svg('title', {}, p.label));
      plot.append(label);
    });
  }
  const breadth = Math.min(42, slot * .74 / (stacked ? 1 : bars.length || 1));
  for (const s of [...bars, ...visible.filter(s => s.kind !== 'bar')]) {
    const fill = color(s.index), offset = stacked ? 0 : breadth * (bars.indexOf(s) - (bars.length - 1) / 2);
    if (s.kind === 'line' || s.kind === 'area') {
      let d = '', start = 0;
      for (const [i, p] of s.points.entries()) {
        if (p.y === null) continue;
        if (!d) start = xAt(p.x);
        d += (d ? 'L' : 'M') + xAt(p.x) + ' ' + yAt(p.y);
        if (s.points[i + 1]?.y == null) {
          if (s.kind === 'area') {
            const area = d + 'L' + xAt(p.x) + ' ' + yAt(0) + 'L' + start + ' ' + yAt(0) + 'Z';
            plot.append(svg('path', { d: area, fill, opacity: .16 }));
          }
          plot.append(svg('path', { d, stroke: fill, 'stroke-width': 2.6, fill: 'none', 'stroke-linejoin': 'round' }));
          d = '';
        }
      }
    }
    for (const p of s.points) {
      if (p.y === null) continue;
      const text = s.name + ' · ' + p.label + '  ' + p.y + unit;
      if (s.kind === 'bar') {
        const ends = p.y < 0 ? negative : positive;
        const base = stacked ? ends[p.x] : 0;
        ends[p.x] += p.y;
        const a = yAt(base), b = yAt(base + p.y);
        const length = Math.max(1, Math.abs(b - a)), across = Math.max(.1, breadth * .9), start = Math.min(a, b);
        const at = slot * (p.x + .5) + offset - across / 2;
        mark(svg('rect', { fill, rx: stacked ? 0 : Math.min(4, across / 5, length / 4), ...(horizontal ?
          { x: start, y: top + at, width: length, height: across } : { x: left + at, y: start, width: across, height: length }) }), text);
      } else {
        const r = scatter ? 5.5 : Math.max(2.3, Math.min(4.5, slot / 3));
        mark(svg('circle', { cx: xAt(p.x), cy: yAt(p.y), r, fill, stroke: 'white', 'stroke-width': 1.4 }), text);
      }
    }
  }
}

/** @param {Chart} chart @param {Series[]} visible @param {SVGSVGElement} plot @param {Mark} mark */
function radial(chart, visible, plot, mark) {
  const { circular, kind, unit } = chart;
  const points = visible[0]?.points ?? [];
  const cx = 244, cy = 144, radius = circular ? 123 : 105, turn = 2 * Math.PI;
  plot.setAttribute('viewBox', '0 0 488 288');
  /** @param {number} angle @param {number} r */
  const xy = (angle, r) => ({ x: cx + r * Math.sin(angle), y: cy - r * Math.cos(angle) });
  /** @param {number} angle @param {number} r */
  const pos = (angle, r) => { const p = xy(angle, r); return p.x + ',' + p.y; };
  if (circular) {
    const sum = points.reduce((total, p) => total + Number(p.y), 0);
    let angle = 0;
    const inner = kind === 'donut' ? 78 : 0;
    for (const p of points) {
      if (!p.y) continue;
      const share = p.y / sum, percent = +(share * 100).toFixed(1) + '%', next = angle + turn * Math.min(.9999999, share);
      const arc = share > .5 ? ' 0 1 ' : ' 0 0 ';
      const d = 'M' + pos(angle, radius) + 'A' + radius + ' ' + radius + arc + '1 ' + pos(next, radius) +
        (inner ? 'L' + pos(next, inner) + 'A' + inner + ' ' + inner + arc + '0 ' + pos(angle, inner) : 'L' + cx + ',' + cy) + 'Z';
      mark(svg('path', { d, fill: color(p.x), stroke: 'white', 'stroke-width': 2 }), p.label + '  ' + p.y + unit + ' · ' + percent);
      if (share > .075) plot.append(svg('text', { ...xy((angle + next) / 2, inner ? 101 : 76), class: 'kc-chart-percent' }, percent));
      angle = next;
    }
    if (inner) {
      plot.append(svg('text', { x: cx, y: cy - 11, 'text-anchor': 'middle' }, '合计'));
      plot.append(svg('text', { x: cx, y: cy + 17, class: 'kc-chart-sum' }, tick(sum) + truncate(unit, 3)));
    }
    return;
  }
  const step = turn / points.length;
  const max = Math.max(...visible.flatMap(s => s.points.map(p => Number(p.y)))) || 1;
  for (let i = 1; i <= 4; i++) plot.append(svg('polygon', {
    points: points.map(p => pos(step * p.x, radius * i / 4)).join(' '), fill: 'none', class: 'kc-chart-grid',
  }));
  for (const p of points) {
    const end = xy(step * p.x, radius);
    plot.append(svg('line', { x1: cx, y1: cy, x2: end.x, y2: end.y, class: 'kc-chart-grid' }));
    const {x, y} = xy(step * p.x, radius + 15);
    if (p.x % Math.ceil(points.length / 12) === 0) plot.append(svg('text', { x, y: y + 4,
      'text-anchor': Math.abs(x - cx) < 1 ? 'middle' : x > cx ? 'start' : 'end' }, truncate(p.label, 8)));
  }
  for (const s of visible) {
    const fill = color(s.index);
    const path = s.points.map(p => pos(step * p.x, radius * Number(p.y) / max)).join(' ');
    plot.append(svg('polygon', { points: path, fill, 'fill-opacity': .12, stroke: fill, 'stroke-width': 2 }));
    for (const p of s.points) {
      const { x, y } = xy(step * p.x, radius * Number(p.y) / max);
      mark(svg('circle', { cx: x, cy: y, r: 4, fill, stroke: 'white' }), s.name + ' · ' + p.label + '  ' + p.y + unit);
    }
  }
}

/** @param {Chart} chart */
function table(chart) {
  const details = document.createElement('details'), summary = document.createElement('summary');
  const grid = document.createElement('table');
  const heading = grid.createTHead().insertRow();
  for (const value of ['系列', chart.xLabel || '类别', chart.yLabel || '数值']) {
    const th = document.createElement('th'); th.scope = 'col'; th.textContent = value; heading.append(th);
  }
  const body = grid.createTBody();
  for (const s of chart.series) for (const p of s.points) {
    const tr = body.insertRow();
    for (const cell of [s.name, p.label, p.y === null ? '—' : p.y + chart.unit]) tr.insertCell().textContent = cell;
  }
  summary.textContent = '查看数据 · ' + body.rows.length;
  details.append(summary, grid);
  return details;
}

/** @param {unknown} input @returns {HTMLElement} */
export function renderChart(input) {
  const chart = normalize(input);
  const root = document.createElement('div');
  root.className = 'kc-chart';
  if (!chart) { root.textContent = '图表数据无效'; return root; }
  root.dataset.kind = chart.kind;
  const legend = document.createElement('div'), viewport = document.createElement('div'), detail = document.createElement('output');
  legend.className = 'kc-chart-legend'; viewport.className = 'kc-chart-plot'; detail.className = 'kc-chart-detail';
  const first = chart.series[0];
  if (!first) return root;
  const labels = chart.circular ? first.points.map(p => p.label + ' · ' + p.y + chart.unit) : chart.series.map(s => s.name);
  const enabled = labels.map(() => true);
  const draw = () => {
    const visible = chart.circular ? [{ ...first, points: first.points.filter(p => enabled[p.x]) }] :
      chart.series.filter(s => enabled[s.index]);
    const plot = svg('svg', { role: 'group', 'aria-label': [chart.xLabel, chart.yLabel, chart.unit].filter(Boolean).join(' · ') || '数据图表' });
    /** @type {SVGElement[]} */
    const marks = [];
    /** @type {Mark} */
    const mark = (shape, description) => {
      const i = marks.length;
      marks.push(shape);
      shape.setAttribute('class', 'kc-chart-mark');
      shape.setAttribute('aria-label', description);
      shape.setAttribute('role', 'img');
      shape.tabIndex = i ? -1 : 0;
      shape.append(svg('title', {}, description));
      const show = () => { detail.textContent = description; };
      shape.addEventListener('pointerenter', show);
      shape.addEventListener('focus', show);
      shape.addEventListener('keydown', event => {
        const step = ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        event.stopPropagation();
        const next = marks[(i + marks.length + step) % marks.length];
        if (next) { shape.tabIndex = -1; next.tabIndex = 0; next.focus(); }
      });
      plot.append(shape);
    };
    if (chart.circular || chart.kind === 'radar') radial(chart, visible, plot, mark);
    else cartesian(chart, visible, plot, mark);
    viewport.replaceChildren(plot);
    detail.textContent = [chart.xLabel, chart.yLabel, chart.unit].filter(Boolean).join(' · ') || '悬停或聚焦数据点，方向键切换';
  };
  labels.forEach((label, i) => {
    const button = document.createElement('button');
    button.type = 'button'; button.setAttribute('aria-pressed', 'true');
    button.disabled = labels.length === 1;
    const dot = svg('svg', { width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true' });
    dot.append(svg('circle', { cx: 6, cy: 6, r: 5, fill: color(i) }));
    button.append(dot, label);
    button.addEventListener('click', () => {
      if (enabled[i] && !enabled.some((active, n) => n !== i && active && (!chart.circular || first.points[n]?.y))) return;
      enabled[i] = !enabled[i];
      button.setAttribute('aria-pressed', String(enabled[i]));
      draw();
    });
    legend.append(button);
  });
  root.append(legend, viewport, detail, table(chart));
  draw();
  return root;
}

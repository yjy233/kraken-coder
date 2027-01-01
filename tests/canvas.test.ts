import assert from 'node:assert/strict';
import test from 'node:test';
import { canvasFence, canvasUrl, parseCanvas } from '../src/client/canvas.js';
import { canvasTool } from '../src/tools/canvas.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { reference } from '../src/learning/reference.js';

const valid = { title: '架构图', format: 'svg', content: '<svg viewBox="0 0 40 20"><text>Kraken</text></svg>' };

test('Canvas links accept only absolute HTTP(S) URLs without credentials or ambiguous characters', () => {
  assert.equal(canvasUrl('https://example.org/新闻?q=a&tag=1#test'), 'https://example.org/%E6%96%B0%E9%97%BB?q=a&tag=1#test');
  assert.equal(canvasUrl('http://localhost:9876'), 'http://localhost:9876/');
  for (const value of [null, 12, '/relative', '//example.org', 'news.html', '#id', 'http:///foo', 'javascript:alert(1)',
    'file:///etc/hosts', 'data:text/plain,open', 'kraken://app/index.html', 'https://user:secret@example.org',
    'https://example.org/\n', 'https://example.org/\u202eevil', 'https://example.org\\evil', 'https://example.org/' + 'a'.repeat(4096)]) {
    assert.equal(canvasUrl(value), undefined);
  }
});

function executeCanvas(args: unknown) {
  const registry = new ToolRegistry({ algorithms: reference, policy: 'read-only', shellEnabled: false,
    approve: async () => assert.fail('Canvas does not require write permission'), emit: () => {} });
  registry.register(canvasTool);
  return registry.execute({ id: 'card', name: 'render_canvas', arguments: JSON.stringify(args) }, new AbortController().signal);
}

test('render_canvas produces a compact receipt, preserving the source only in the call', async () => {
  for (const format of ['html', 'svg', 'markdown', 'code']) {
    const card = { ...valid, format, language: 'example' };
    assert.deepEqual(parseCanvas(JSON.stringify(card)), card);
    const message = await executeCanvas(card);
    assert.equal(message.toolCallId, 'card');
    assert.deepEqual(JSON.parse(message.content), { ok: true, result: { rendered: true, format } });
  }
});

test('malformed, blank and oversized canvas cards do not render', async () => {
  assert.equal(parseCanvas('{'), undefined);
  for (const bad of [{ title: '  ' }, { title: 'X'.repeat(121) }, { content: '  ' }, { content: 'X'.repeat(60001) },
    { format: 'javascript' }, { format: null }, { language: 'x'.repeat(33) }, { content: ['foo'] }]) {
    const card = { ...valid, ...bad };
    assert.equal(parseCanvas(card), undefined);
    assert.equal(JSON.parse((await executeCanvas(card)).content).ok, false);
  }
  assert.equal(JSON.parse((await executeCanvas({ ...valid, file: '/tmp/private' })).content).ok, false);
});

test('Canvas tools, assistant fences and replay accept structured widgets without duplicating their data in receipts', async () => {
  const graph = { nodes: [{ id: 'n', type: 'text', x: -80, y: 10, width: 200, height: 80, text: '**笔记**' }], edges: [] };
  const rows = [{ title: '上海', description: '外滩', url: 'https://example.com', image: 'photo.png' }];
  const samples: [string, unknown][] = [
    ['list', { type: 'list', items: rows }], ['list', { format: 'list', content: JSON.stringify(rows) }],
    ['list', { type: 'canvas', data: { type: 'ordered-list', items: ['甲', '乙'] } }],
    ['list', { type: 'list', content: { items: rows } }],
    ['cards', { type: 'cards', data: rows }], ['checklist', { type: 'tasks', items: [{ text: '更新', done: true }] }],
    ['timeline', { type: 'timeline', events: rows }], ['steps', { type: 'steps', steps: ['准备', '测试'] }],
    ['metrics', { type: 'metrics', items: [{ label: '成功率', value: 98, unit: '%' }] }],
    ['map', { type: 'geo', markers: [{ lat: 31, lng: 121, image: 'photo.jpg' }] }],
    ['map', { type: 'Feature', geometry: { type: 'Point', coordinates: [121, 31] }, properties: { name: '上海' } }],
    ['image', { type: 'image', url: 'https://example.org/a.png' }], ['image', { type: 'img', data: { src: 'photo.jpg' } }],
    ['gallery', { type: 'images', images: ['photo.jpg', { url: 'photo2.png' }] }],
    ['carousel', { type: 'carousel', data: ['photo.jpg', 'photo2.png'] }],
    ['chart', { type: 'line-chart', labels: ['A', 'B'], data: [1, 2] }],
    ['chart', { type: 'column', labels: ['A', 'B'], data: [1, 2] }],
    ['table', { type: 'table', rows }], ['graph', graph], ['graph', { format: 'json-canvas', content: JSON.stringify(graph) }],
    ['grid', { type: 'grid', columns: 2, items: [{ type: 'list', items: rows }, graph, { type: 'progress', value: 40 }] }],
    ['tabs', { type: 'tabs', tabs: [{ label: '清单', content: { type: 'list', items: rows } }, { title: '说明', content: '详情' }] }],
    ['accordion', { type: 'accordion', children: [valid, { type: 'markdown', content: '# 标题' }] }],
    ['stack', { blocks: [{ type: 'quote', text: '内容' }, { type: 'divider' }, { type: 'link', url: 'https://example.org' }] }],
  ];
  for (const [format, value] of samples) {
    const raw = JSON.stringify(value);
    const card = parseCanvas(raw);
    assert.equal(card?.format, format, raw);
    assert.equal(card?.content, raw);
    assert.deepEqual(canvasFence('canvas', raw), card);
    assert.deepEqual(JSON.parse((await executeCanvas(value)).content), { ok: true, result: { rendered: true, format } }, raw);
  }
  assert.equal(canvasFence('canvas:list', JSON.stringify(rows))?.format, 'list');
  assert.equal(parseCanvas({ type: 'metric', data: { label: '访问', value: 20 } })?.widget?.items[0].value, 20);
  assert.equal(canvasFence('json', JSON.stringify(rows)), undefined);
  assert.equal(canvasFence('json', JSON.stringify(graph))?.format, 'graph');
  assert.equal(canvasFence('jsoncanvas', '{}')?.format, 'graph');
  assert.equal(canvasFence('cavas', JSON.stringify(graph))?.format, 'graph');
  assert.equal(parseCanvas('\uFEFF' + JSON.stringify(graph), true)?.format, 'graph');
});

test('reject unsafe, malformed or unbounded Canvas data at the shared parser boundary', () => {
  let nested: unknown = valid;
  for (let i = 0; i < 12; i++) nested = { type: 'grid', blocks: [nested] };
  for (const raw of [
    nested, { type: 'image', src: 'javascript:alert(1)' }, { type: 'list', items: [false] },
    { type: 'gallery', images: ['../secret.png'] }, { type: 'map', lat: 95, lng: 121 },
    { type: 'list', items: Array(501).fill('X') }, { type: 'table', rows: [null] },
    { type: 'grid', items: [{ type: 'script', content: 'alert(1)' }] },
    { type: 'list', items: [null] }, { type: 'unknown', content: 'hello' },
    { type: 'progress', max: 0, value: 10 }, { nodes: [], edges: [{ fromNode: 'no', toNode: 'way' }] },
    '{"type":"list","items":["ok"],"__proto__":{"bad":1}}',
  ]) assert.equal(parseCanvas(raw), undefined);
  const large = JSON.stringify({ nodes: [{ id: 'n', type: 'text', text: 'a'.repeat(100_000) }] });
  assert.equal(parseCanvas(large), undefined);
  assert.equal(parseCanvas(large, true)?.format, 'graph');
});

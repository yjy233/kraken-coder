import assert from 'node:assert/strict';
import test from 'node:test';
import { canvasUrl, parseCanvas } from '../src/client/canvas.js';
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

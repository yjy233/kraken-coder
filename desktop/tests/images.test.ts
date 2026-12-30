import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyImage } from '../../src/client/images.js'

test('local image paths stay local, with percent decoding only for Markdown', () => {
  assert.deepEqual(classifyImage('images/a%20b.png', true), { kind: 'local', path: 'images/a b.png' })
  assert.deepEqual(classifyImage('images/a%20b.png'), { kind: 'local', path: 'images/a%20b.png' })
  assert.deepEqual(classifyImage('/tmp/图片.jpg'), { kind: 'local', path: '/tmp/图片.jpg' })
  assert.deepEqual(classifyImage('file:///tmp/a%20b.png', true), { kind: 'local', path: 'file:///tmp/a%20b.png' })
})

test('remote images require a credential-free HTTPS URL and disclose the host', () => {
  const url = 'https://example.org:8080/image.jpg?size=100'
  assert.deepEqual(classifyImage(url), { kind: 'remote', url, host: 'example.org:8080' })
  for (const input of [null, 42, '', '//origin.test', 'https://x@y.test', 'http://example.org', 'blob:file:///x',
    'javascript:foo', 'javascript%3Afoo', 'file://origin.test/img', '\\server', '../img', '%2e%2e/img', 'a%0ab.png']) {
    assert.equal(classifyImage(input, true), undefined)
  }
})

test('only bounded base64 raster images can be embedded inline', () => {
  for (const ext of ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif']) {
    const url = 'data:image/' + ext + ';base64,QQ=='
    assert.deepEqual(classifyImage(url), { kind: 'inline', url })
  }
  for (const input of ['data:text/html;base64,QQ==', 'data:image/svg+xml;base64,QQ==',
    'data:image/png,abc', 'data:image/png;base64,***', 'data:image/png;base64,' + 'x'.repeat(14_000_000)]) {
    assert.equal(classifyImage(input), undefined)
  }
})

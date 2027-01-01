import assert from 'node:assert/strict';
import test from 'node:test';
import { validGraph } from '../src/client/canvas-graph.js';

const box = { x: -175, y: 60, width: 240, height: 140 };
const nodes = [
  { ...box, id: 'group', type: 'group', background: 'images/cover.jpg', label: '阅读', color: '5' },
  { ...box, id: 'note', type: 'text', text: '**JSON Canvas**\n- 任务', color: '#ac6283' },
  { ...box, id: 'file', type: 'file', file: 'docs/notes.md', subpath: '#^task-1' },
  { ...box, id: 'page', type: 'link', url: 'https://example.org' },
];
const edge = { id: 'a', fromNode: 'note', toNode: 'page', label: '参阅' };

test('JSON Canvas 1.0 accepts empty boards, ordered mixed nodes, backgrounds and edge ends', () => {
  for (const empty of [{}, { nodes: [] }, { edges: [] }, { nodes: [], edges: [] }]) assert.ok(validGraph(empty));
  const before = structuredClone(nodes);
  for (const backgroundStyle of ['cover', 'ratio', 'repeat']) {
    for (const fromSide of ['top', 'bottom', 'left', 'right']) {
      for (const toEnd of ['none', 'arrow']) {
        const data = { nodes: [{ ...nodes[0], backgroundStyle }, ...nodes.slice(1)], edges: [
          { ...edge, fromSide, toSide: 'right', fromEnd: 'arrow', toEnd, color: '#a6f' },
          { ...edge, id: 'self', toNode: 'note', fromSide, toSide: 'left' },
        ] };
        assert.ok(validGraph(data));
      }
    }
  }
  assert.deepEqual(nodes, before);
  for (const color of ['1','2','3','4','5','6','#ABCDEF']) assert.ok(validGraph({ nodes, edges: [{ ...edge, color }] }));
});

test('shorthand flowcharts accept labelled nodes, source/target pairs, cycles and missing coordinates', () => {
  const a = { id: 1, label: '起点' }, b = { id: 'b', label: '终点' };
  assert.ok(validGraph({ type: 'flowchart', nodes: [a, b], edges: [{ source: 1, target: 'b' }, { from: 'b', to: 1 }] }));
  assert.ok(validGraph({ nodes: [a, b], links: [{ source: 1, target: 'b' }] }));
});

test('graph validation rejects malformed geometry, unsafe colors, invalid fields and dangling edges', () => {
  for (const invalid of [null, [], { nodes: {} }, { edges: null }, { nodes: [nodes[1], nodes[1]] },
    { nodes: [{}] }, { nodes: [true] }, { nodes: Array(1001).fill(nodes[0]) }, { nodes, edges: [edge, edge] }]) {
    assert.equal(validGraph(invalid), false);
  }
  for (const fields of [{ id: '' }, { type: 'script' }, { x: Infinity }, { y: 1.1 }, { height: 0 }, { width: -1 },
    { color: 'url(https://example.org/x)' }, { color: { toString: 1 } }, { text: null }, { type: 'link' },
    { type: 'file', file: 'x', subpath: 'bad' }, { type: 'group', backgroundStyle: 'auto' }]) {
    assert.equal(validGraph({ nodes: [{ ...nodes[1], ...fields }] }), false);
  }
  for (const fields of [{ toNode: 'absent' }, { fromNode: undefined }, { toEnd: 'circle' }, { fromEnd: true },
    { fromSide: 'north' }, { toSide: 1 }, { color: '#fff;bad' }, { label: {} }]) {
    assert.equal(validGraph({ nodes, edges: [{ ...edge, ...fields }] }), false);
  }
});

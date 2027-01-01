import assert from 'node:assert/strict';
import test from 'node:test';
import { validChart } from '../src/client/canvas-chart.js';

test('Canvas chart accepts common category, row, dataset and series dialects', () => {
  const labels = ['周一', '周二', '周三'];
  const series = [{ name: '访问量', data: [2, 1, 3] }, { name: '收藏量', data: [1, 0, 1] }];
  for (const input of [
    { type: 'chart', chartType: 'line', labels, series },
    { type: 'bar', labels, series: { active: [1, -2, 7], total: [2, 4, 8] } },
    { type: 'chart', chartType: 'horizontalBar', labels, values: ['1.5', '2', '-0.2'] },
    { type: 'area', data: { labels, datasets: [{ label: '甲', data: [10, null, 2] }] } },
    { type: 'combo', data: [{ month: '一月', visits: 25, ctr: .5 }, { month: '二月', visits: 30, ctr: .3 }], xKey: 'month', yKeys: ['visits', 'ctr'] },
    { type: 'chart', xAxis: { data: labels }, series: [{ type: 'bar', data: [1, 2, 3] }, { type: 'line', data: [6, 2, 4] }] },
    { type: 'stacked-bar', series, labels },
    { type: 'pie', data: [{ label: '东京', value: 4 }, { label: '首尔', value: 1 }] },
    { type: 'doughnut', values: { A: 1, B: 2 } },
    { type: 'donut', labels: ['全部'], data: [4] },
    { type: 'chart', chart: { type: 'line', xAxis: labels, values: [1, 2, 3] } },
    { type: 'scatter', data: [{ name: '甲', x: 2, y: 5 }] },
    { type: 'scatter', points: [[-1, 8], [4, -1]] },
    { type: 'scatter', datasets: [{ data: [{ x: 10, y: 2 }, { x: 5, y: 3 }] }] },
    { type: 'radar', labels, series },
    { type: 'chart', radar: { indicator: labels.map(name => ({ name })) }, series: [{ type: 'radar', data: [{ name: '实测', value: [1, 2, 3] }] }] },
  ]) assert.ok(validChart(input), JSON.stringify(input));
});

test('Canvas chart rejects incomplete data, impossible geometry and unbounded inputs', () => {
  for (const invalid of [
    undefined, [], { type: 'bar', data: [] }, { chartType: 'unknown', values: [1, 2] },
    { type: 'area', values: [null, null] }, { type: 'line', values: [0, true] },
    { type: 'pie', data: [-2, 1] }, { type: 'pie', data: [0, 0] },
    { type: 'bar', labels: ['a', 'b'], data: [1] },
    { type: 'chart', chart: { type: 'pie', data: [-1, 2] } },
    { type: 'bar', xAxis: ['a'], data: [1, 2] },
    { type: 'bar', series: [{ data: [1] }, { data: [1, 2] }] },
    { type: 'line', values: [1, Number.NaN] }, { type: 'line', values: [Number.MAX_VALUE] },
    { type: 'scatter', data: [['unreadable', 2]] }, { type: 'scatter', data: [[2, 1], [3, null]] },
    { type: 'radar', data: [1, 2] }, { type: 'radar', data: [1, 2, -3] },
    { type: 'bar', values: Array(501).fill(0) },
    { type: 'line', series: Array(13).fill({ data: [1] }) },
    { type: 'line', series: Array(4).fill({ data: Array(500).fill(2) }) },
  ]) assert.equal(validChart(invalid), false, JSON.stringify(invalid)?.slice(0, 90));
});

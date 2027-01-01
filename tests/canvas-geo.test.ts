import test from 'node:test';
import assert from 'node:assert/strict';
import { validGeo } from '../src/client/canvas-geo.js';

test('geo accepts map cards, common place records, explicit center and connected routes', () => {
  const places = [{ name: '北京', lat: 39.9, lng: 116.4, image: { url: 'https://example.org/a.jpg' } },
    { name: 'Tokyo', latitude: '35.7', longitude: '139.7' }];
  for (const value of [
    { type: 'map', data: places }, { type: 'location', lat: 0, lon: 0 },
    { type: 'geo', location: { latitude: -30, longitude: -178 } }, { locations: places },
    { markers: places, center: [116.4, 39.9], zoom: 5 }, { center: [39.9, 116.4] },
    { markers: [{ name: '上海', position: [31.23, 121.47] }] },
    { type: 'route', points: places }, { route: [[179, 37], [-179, 37]] },
    { routes: [{ path: places }] }, { polygons: [[[0, 0], [1, 2], [2, 0]]] },
    { data: JSON.stringify({ markers: places }) }, { data: { points: places } },
  ]) assert.ok(validGeo(value), JSON.stringify(value));
});

test('geo accepts individual GeoJSON features, all geometry types and mixed collections', () => {
  const a = [116, 39], b = [117, 40], c = [118, 39], ring = [a, b, c, a];
  const geometries = [
    { type: 'Point', coordinates: a }, { type: 'MultiPoint', coordinates: [a, b] },
    { type: 'LineString', coordinates: [a, b] }, { type: 'MultiLineString', coordinates: [[a, b], [b, c]] },
    { type: 'Polygon', coordinates: [ring] }, { type: 'MultiPolygon', coordinates: [[ring]] },
  ];
  for (const geometry of geometries) assert.ok(validGeo(geometry), geometry.type);
  const feature = { type: 'Feature', geometry: { type: 'GeometryCollection', geometries }, properties: { name: '地标' } };
  assert.ok(validGeo(feature));
  assert.ok(validGeo({ type: 'map', data: { type: 'FeatureCollection', features: [feature] } }));
});

test('malformed or excessive geodata never enters the map renderer', () => {
  for (const value of [
    null, {}, [], 'bad', { markers: [] }, { data: { lat: 91, lon: 90 } },
    { center: [191, 45] }, { center: [0, 0], zoom: -1 }, { center: [0, 0], zoom: 1e100 },
    { points: [{ lat: '  ', lng: 0 }] }, { points: [{ lat: true, lng: false }] },
    { type: 'Point', coordinates: ['0" onload="alert(1)', 2] }, { type: 'Point', coordinates: [4, 140] },
    { type: 'LineString', coordinates: [[1, 2]] }, { type: 'Polygon', coordinates: [[[1, 2]]] },
    { markers: Array(257).fill({ lat: 0, lng: 0 }) }, { path: Array(8001).fill([0, 0]) },
  ]) assert.equal(validGeo(value), false, JSON.stringify(value).slice(0, 100));
  const cycle: { data?: object } = {};
  cycle.data = cycle;
  assert.equal(validGeo(cycle), false);
});

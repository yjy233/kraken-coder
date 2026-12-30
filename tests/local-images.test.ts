import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { link, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { imagePath, imageTool, localImage } from '../src/tools/images.js';
import { createAgentService } from '../src/server/agent-service.js';
import { defaults } from '../src/config.js';

const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const png = Buffer.from(base64, 'base64');

test('preview resolves workspace images and requires separate consent before probing any outside path', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'kr-image-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'workspace'), external = join(parent, 'outside.png');
  await mkdir(root);
  const file = join(root, '示例 1.png');
  await writeFile(file, png);
  for (const name of [file, '示例 1.png', pathToFileURL(file).href]) {
    assert.deepEqual(await localImage(root, name), { data: 'data:image/png;base64,' + base64 });
  }
  assert.deepEqual(await localImage(root, external), { outside: true });
  await writeFile(external, png);
  assert.deepEqual(await localImage(root, external), { outside: true });
  assert.equal((await localImage(root, external, true)).data, 'data:image/png;base64,' + base64);
  for (const invalid of ['../outside.png', '.git/config', 'file:///bad/%00', '.env', 'https://example.com/a.png', '//example.com', 'data:text/html,a']) {
    assert.throws(() => imagePath(invalid));
  }
  await symlink(external, join(root, 'alias.png'));
  await assert.rejects(localImage(root, 'alias.png'));
  await link(external, join(root, 'linked.png'));
  await assert.rejects(localImage(root, 'linked.png'));
  await writeFile(file, '<svg onload="alert(1)"/>');
  await assert.rejects(localImage(root, file));
  await truncate(file, 10 * 1024 * 1024 + 1);
  await assert.rejects(localImage(root, file));
});

test('show_image sends only an image reference through service events and model history', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kr-image-')));
  const workspace = join(root, 'project');
  await mkdir(workspace);
  await writeFile(join(workspace, 'demo.png'), png);
  const tool = await imageTool.prepare({ path: 'demo.png', title: 'Example' });
  assert.deepEqual(await tool.run(new AbortController().signal), { path: 'demo.png', title: 'Example' });
  const service = await createAgentService({ workspace, home: join(root, 'data'), config: { ...defaults, approval: 'read-only' } });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const { id } = await service.createSession();
  const done = new Promise<void>((resolve, reject) => {
    service.subscribe(id, frame => {
      if (frame.type !== 'state' || !frame.turn || frame.turn.status === 'running') return;
      if (frame.turn.status === 'completed') resolve();
      else reject(new Error(frame.turn.error));
    });
  });
  await service.startTurn(id, '/image demo.png');
  await done;
  const snapshot = JSON.stringify(await service.session(id));
  assert.match(snapshot, /show_image/);
  assert.match(snapshot, /demo\.png/);
  assert.ok(!snapshot.includes(base64));
});

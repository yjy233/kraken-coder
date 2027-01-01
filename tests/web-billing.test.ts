import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { usageSummary } from '../src/client/billing.js';
import { defaults } from '../src/config.js';
import { startAgentServer } from '../src/server/server.js';
import { projectAgents } from '../web/agents.js';

test('web: subagent charges contribute to billing without creating collaboration cards', () => {
  const usage = { type: 'agent.usage', source: 'api', agentId: 'child', turnId: 'sub',
    inputTokens: 10, outputTokens: 1, totalTokens: 11, cost: 0.02, currency: 'USD' };
  const events = [{ type: 'turn.started', turnId: 'root-turn' }, usage];
  assert.equal(usageSummary(events).turn.agentRequests, 1);
  assert.equal(projectAgents(events, null).shortcuts.size, 0);
  const activity = { type: 'agent.state', agent: { id: 'child', parentId: 'root', turnId: 'sub', status: 'completed' } };
  const view = projectAgents([...events, activity, usage], null);
  assert.equal(view.lastEvent, activity);
  assert.deepEqual([...view.shortcuts.keys()], [2]);
});

test('web: the server delivers the billing module and all three inspector scopes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kraken-web-billing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = await startAgentServer({ config: { ...defaults }, workspace: root, home: join(root, 'state'), port: 0 });
  t.after(() => server.close());
  const [html, app, billing] = await Promise.all(['/', '/app.js', '/billing.js'].map(async path => {
    const response = await fetch(server.url + path);
    assert.equal(response.status, 200, path);
    return response.text();
  }));
  assert.match(app!, /from '\/billing\.js'/);
  assert.match(billing!, /export function usageSummary/);
  assert.match(html!, /id="billing-summary"/);
  for (const scope of Object.keys(usageSummary([]))) assert.ok(html!.includes(`data-scope="${scope}"`));
});

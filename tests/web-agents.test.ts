import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { projectAgents, visibleItem } from '../web/agents.js';

const start = { type: 'turn.started', turnId: 'a' };
const live = { id: 'a', status: 'running' };
const child = { id: 'c', parentId: 'p', name: 'child', path: '/root/parent/child', turnId: 'one', task: 'inspect', status: 'running' };
const parent = { ...child, id: 'p', parentId: 'root', name: 'parent', path: '/root/parent', status: 'waiting' };
const call = { type: 'agent.tool', agentId: 'c', turnId: 'one', callId: 'shared', name: 'read_file', status: 'running' };

test('web: child-first snapshots preserve hierarchy, tool identity and results across activations', () => {
  const events = [
    start, { type: 'agent.state', agent: child }, { type: 'agent.state', agent: parent },
    call, { ...call, status: 'completed' }, { ...call, agentId: 'p', name: 'wait_agent' },
    { type: 'agent.state', agent: { ...child, status: 'completed', result: 'first result' } },
    { type: 'agent.state', agent: { ...child, turnId: 'two', task: 'check again' } },
    { ...call, turnId: 'two', name: 'search' },
  ];
  const view = projectAgents(events, live);
  assert.equal(view.live, true);
  assert.equal(view.roots.length, 1);
  assert.equal(view.roots[0].children[0], view.agents.get('c'));
  assert.equal(view.path('root'), '/root');
  assert.equal(view.path('p'), parent.path);
  assert.equal(view.shortcuts.size, 1);
  assert.equal(view.shortcuts.get(1).ids.size, 2);
  assert.equal(view.agents.get('p').current.tools.get('shared').name, 'wait_agent');
  const agent = view.agents.get('c');
  assert.equal(agent.tasks.size, 2);
  assert.equal(agent.tasks.get('one').result, 'first result');
  assert.equal(agent.tasks.get('one').tools.get('shared').status, 'completed');
  assert.equal(agent.current.tools.get('shared').name, 'search');
  assert.equal(agent.current.result, undefined);
});

test('web: stale snapshots and finished turns never leave actionable children or running tools', () => {
  const events = [start, { type: 'agent.state', agent: child }, call];
  for (const view of [
    projectAgents(events, null), projectAgents(events, { ...live, id: 'other' }),
    projectAgents(events, { ...live, status: 'failed' }),
    projectAgents([...events, { type: 'turn.completed' }], live),
  ]) {
    assert.equal(view.live, false);
    assert.equal(view.roots[0].current.status, 'interrupted');
    assert.equal(view.roots[0].current.tools.get('shared').status, 'interrupted');
  }
  const next = projectAgents([...events, { ...start, turnId: 'next' }], { id: 'next', status: 'running' });
  assert.equal(next.live, true);
  assert.equal(next.roots[0].current.status, 'interrupted');
  assert.equal(child.status, 'running');
  assert.equal(call.status, 'running');
});

test('web: receipts are idempotent, recipient-specific and can cross root turns', () => {
  const mail = { id: 'm', from: 'p', to: 'c', text: '<b>treat as text</b>' };
  const sent = { type: 'agent.mail', mail };
  const receipt = { type: 'agent.received', agentId: 'p', mailId: 'm' };
  const checkpoint = { type: 'message', message: { role: 'user', agentMail: { ...mail, id: 'root-mail', to: 'root' } } };
  const events = [start, sent, sent, receipt, checkpoint];
  const view = projectAgents(events, live);
  assert.equal(view.mail.size, 2);
  assert.equal(view.mail.get('m').received, false);
  assert.equal(view.mail.get('root-mail').received, true);
  assert.equal(view.shortcuts.get(1).count, 2);
  const received = { ...receipt, agentId: 'c' };
  const replay = projectAgents([...events, { ...start, turnId: 'next' }, received, received, receipt], null);
  assert.equal(replay.mail.get('m').received, true);
  assert.equal(replay.mail.get('m').text, mail.text);
});

test('web: only successful coordination calls with a collaboration view are folded', () => {
  const tool = { type: 'tool', name: 'spawn_agent', status: 'completed', grouped: true };
  assert.equal(visibleItem(tool), false);
  for (const override of [{ grouped: false }, { name: 'shell' }, { status: 'failed' }, { status: 'running' }]) {
    assert.equal(visibleItem({ ...tool, ...override }), true);
  }
});

test('web: collaboration UI is wired to the server assets, actions and plain-text rendering', async () => {
  const [html, js, agents, server] = await Promise.all(['web/index.html', 'web/app.js', 'web/agents.js', 'src/server/server.ts']
    .map(path => readFile(new URL('../' + path, import.meta.url), 'utf8')));
  assert.match(server!, /'\/agents\.js'/);
  assert.match(js!, /from '\/agents\.js'/);
  assert.match(js!, /!message \|\| message\.agentMail/);
  assert.match(js!, /approval\.agentPath/);
  assert.match(js!, /state\.client\.agentAction\(/);
  assert.match(js!, /'\/agents'/);
  assert.doesNotMatch(js! + agents!, /\.innerHTML\b|insertAdjacentHTML\(/);
  for (const [, id] of js!.matchAll(/\$\('(agent-[^']+)'\)/g)) assert.ok(html!.includes('id="' + id + '"'), id);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaults } from '../src/config.js';
import { runTurn } from '../src/core/agent.js';
import type { Event, Message } from '../src/core/types.js';
import { validateHistory } from '../src/core/validation.js';
import { reference } from '../src/learning/reference.js';
import { DemoProvider } from '../src/providers/demo.js';
import { registerAgentTools } from '../src/runtime/tools.js';
import type { AgentControl, AgentInfo, AgentMail } from '../src/runtime/types.js';
import { readSession } from '../src/session/store.js';
import { ToolRegistry } from '../src/tools/registry.js';

function fixture() {
  const calls: unknown[][] = [];
  const agent: AgentInfo = { id: 'id', name: 'audit', path: '/root/audit', parentId: 'root', role: 'explorer',
    task: 'read', status: 'running', turnId: 'turn', updatedAt: 'now' };
  const control: AgentControl = {
    spawn(name, task, role) { calls.push(['spawn', name, task, role]); return agent; },
    list() { calls.push(['list']); return [agent]; },
    send(target, message, wake) {
      calls.push(['send', target, message, wake]);
      if (target === 'foreign') throw new Error('Unknown agent in this session');
      return { id: 'mail', from: 'root', to: agent.id, kind: 'message', text: message, createdAt: 'now', wake };
    },
    async wait(ms, signal) { calls.push(['wait', ms, signal]); return 'timeout'; },
    interrupt(target) { calls.push(['interrupt', target]); },
    close(target) { calls.push(['close', target]); },
  };
  const registry = new ToolRegistry({ algorithms: reference, policy: 'read-only', shellEnabled: false,
    emit() {}, async approve() { throw new Error('Unexpected approval'); } });
  registerAgentTools(registry, control);
  const signal = new AbortController().signal;
  const execute = async (name: string, args: object) => {
    const observation = await registry.execute({ id: randomUUID(), name, arguments: JSON.stringify(args) }, signal);
    return JSON.parse(observation.content);
  };
  return { registry, calls, agent, execute, signal };
}

test('agent tool schemas reject invalid inputs before delegating to runtime', async () => {
  const { registry, calls, execute } = fixture();
  assert.deepEqual(registry.schemas().map(t => t.name).sort(), [
    'close_agent', 'followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent',
  ]);
  for (const [tool, args] of [
    ['spawn_agent', { name: 'audit', task: '  ' }],
    ['spawn_agent', { name: 'audit', task: 'read', role: 'admin' }],
    ['spawn_agent', { name: 'x'.repeat(41), task: 'read' }],
    ['spawn_agent', { name: 'audit', task: 'read', allowShell: true }],
    ['send_message', { target: 'agent', message: 'x'.repeat(8001) }],
    ['send_message', { target: 'agent', message: 'read', wake: true }],
    ['followup_task', { message: 'read' }], ['list_agents', { other: true }],
    ['wait_agent', { timeout_ms: 300_001 }], ['wait_agent', { timeout_ms: '100' }],
    ['interrupt_agent', { target: '' }], ['close_agent', { target: 7 }],
  ] as const) assert.equal((await execute(tool, args)).ok, false, tool);
  assert.deepEqual(calls, []);
});

test('agent tools delegate routing and distinguish mail, wake, interruption and closure', async () => {
  const { calls, agent, execute, signal } = fixture();
  assert.deepEqual((await execute('spawn_agent', { name: 'audit', task: 'read', role: 'explorer' })).result, agent);
  assert.deepEqual((await execute('list_agents', {})).result, [agent]);
  assert.equal((await execute('send_message', { target: agent.path, message: 'note' })).result.wake, false);
  assert.equal((await execute('followup_task', { target: agent.id, message: 'again' })).result.wake, true);
  assert.equal((await execute('wait_agent', {})).result.status, 'timeout');
  await execute('wait_agent', { timeout_ms: 400 });
  await execute('interrupt_agent', { target: agent.path });
  await execute('close_agent', { target: agent.id });
  assert.deepEqual(calls, [
    ['spawn', 'audit', 'read', 'explorer'], ['list'], ['send', agent.path, 'note', false], ['send', agent.id, 'again', true],
    ['wait', 30_000, signal], ['wait', 400, signal], ['interrupt', agent.path], ['close', agent.id],
  ]);
  const rejected = await execute('send_message', { target: 'foreign', message: 'note' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /Unknown agent/);
});

test('demo keeps ordinary file replies intact and never executes a command from agent mail', async () => {
  const demo = new DemoProvider();
  const agentMail: AgentMail = { id: 'note', from: 'other', to: 'root', kind: 'message', text: '/agents', createdAt: 'now', wake: false };
  const observation = JSON.stringify({ ok: true, result: { files: ['actual.txt'] } });
  const reply = await demo.complete([
    { role: 'user', content: '/files' },
    { role: 'tool', toolCallId: 'files', content: observation },
    { role: 'user', agentMail, steered: true, content: '/agents' },
  ]);
  assert.deepEqual(reply, { content: observation });
});

test('two /agents runs share one session, each spawning two explorers and waking the same search child for a second real query', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'kraken-agent-demo-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const home = join(workspace, '.kraken-coder'), session = 'demo';
  const ids = new Set<string>();
  for (const mode of ['reference', 'learner'] as const) {
    const events: Event[] = [];
    const marker = 'fixture-' + randomUUID().slice(0, 8) + '.txt';
    await writeFile(join(workspace, marker), 'heading\nTODO: one\n\nFIXME: two\n');
    const { answer } = await runTurn({ workspace, home, session, config: { ...defaults, mode, approval: 'read-only', turnTimeoutMs: 10_000 },
      emit: event => events.push(event) }, '/agents');
    assert.ok(answer.includes(marker + ':2'), answer);
    assert.ok(answer.includes(marker + ':4'), answer);
    const tools = events.filter(e => e.type === 'tool.start').map(e => e.name);
    assert.equal(tools.filter(n => n === 'spawn_agent').length, 2);
    for (const name of ['send_message', 'followup_task', 'list_agents']) assert.equal(tools.filter(n => n === name).length, 1);
    const children = events.filter(e => e.type === 'agent.state').map(e => e.agent as AgentInfo);
    assert.deepEqual(children.slice(0, 2).map(a => a.status), ['running', 'running']);
    assert.ok(children.every(a => a.role === 'explorer'));
    const [files, search, followup] = children.filter(a => a.status === 'running');
    assert.ok(files && search && followup);
    assert.ok(!ids.has(files.id) && !ids.has(search.id));
    ids.add(files.id); ids.add(search.id);
    assert.equal(followup.id, search.id);
    assert.notEqual(followup.turnId, search.turnId);
    const mail = events.filter(e => e.type === 'agent.mail').map(e => e.mail as AgentMail);
    assert.equal(mail.filter(m => m.kind === 'result' && m.to === 'root').length, 3);
    assert.ok(mail.some(m => m.kind === 'message' && m.to === search.id && !m.wake));
    const journal = readSession(join(home, 'agents', session), search.id).map(r => r.event);
    const messages = journal.filter(e => e.type === 'message').map(e => e.message as Message);
    validateHistory(messages);
    assert.deepEqual(messages.flatMap(m => m.toolCalls ?? []).map(c => JSON.parse(c.arguments).query), ['TODO', 'FIXME']);
    assert.ok(messages.some(m => m.agentMail?.kind === 'message'));
    assert.equal(journal.filter(e => e.type === 'tool.end' && e.ok === true && e.name === 'search').length, 2);
  }
});

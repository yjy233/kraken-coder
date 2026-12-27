import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentClient } from '../src/client/client.js';
import { defaults } from '../src/config.js';
import type { Message, Provider } from '../src/core/types.js';
import { validateHistory } from '../src/core/validation.js';
import type { AgentInfo, AgentMail } from '../src/runtime/types.js';
import type { SessionSnapshot } from '../src/server/protocol.js';
import { startAgentServer } from '../src/server/server.js';

const tool = (name: string, args: object) => ({ id: randomUUID(), name, arguments: JSON.stringify(args) });
const wait = (timeout_ms = 30_000) => tool('wait_agent', { timeout_ms });
const agents = (snapshot: SessionSnapshot) => snapshot.events.flatMap(e => e.type === 'agent.state' ? [e.agent as AgentInfo] : []);
const mail = (snapshot: SessionSnapshot) => snapshot.events.flatMap(e => e.type === 'agent.mail' ? [e.mail as AgentMail] : []);
const messages = (snapshot: SessionSnapshot) => snapshot.events.flatMap(e => e.type === 'message' ? [e.message as Message] : []);

async function fixture(t: TestContext, complete: Provider['complete']) {
  const workspace = await mkdtemp(join(tmpdir(), 'kraken-controls-'));
  const server = await startAgentServer({
    config: { ...defaults }, workspace, home: join(workspace, '.kraken-coder'), port: 0,
    provider: { name: 'test:agent-controls', complete },
  });
  t.after(async () => { await server.close(); await rm(workspace, { recursive: true, force: true }); });
  const client = new AgentClient(server.url);
  // Observe a durable condition before each command. Never infer readiness from elapsed time.
  async function until(id: string, ready: (s: SessionSnapshot) => boolean) {
    for (let attempt = 0; attempt < 500; attempt++) {
      const s = await client.session(id);
      if (ready(s)) return s;
      assert.equal(s.turn?.status, 'running', s.turn?.error ?? 'Turn ended before the expected event');
      await delay(10);
    }
    throw new Error('Timed out waiting for agent control state');
  }
  const settled = (id: string) => until(id, s => !!s.turn && s.turn.status !== 'running');
  return { client, other: new AgentClient(server.url), workspace, until, settled };
}

const coordinate: Provider['complete'] = async history => {
  validateHistory(history);
  const last = history.at(-1)!;
  if (last.agentMail) {
    const note = last.agentMail;
    if (note.to === 'root') return { content: note.kind + '/' + note.text };
    const task = history.findLast(m => m.agentInputId)!;
    return { content: task.content + '/' + note.text };
  }
  if (last.agentInputId) {
    if (last.content === 'request patch') return { content: '', toolCalls: [tool('apply_patch', {
      patch: '*** Begin Patch\n*** Add File: blocked.txt\n+must never be written\n*** End Patch',
    })] };
    return { content: '', toolCalls: [wait()] };
  }
  if (last.content === 'listen again') return { content: '', toolCalls: [wait()] };
  if (last.role !== 'user') throw new Error('Expected child mail or a new task');
  const role = last.content === 'request patch' ? 'worker' : 'explorer';
  return { content: '', toolCalls: [tool('spawn_agent', { name: 'helper', role, task: last.content }), wait()] };
};

test('HTTP agent controls address the current turn and session, wake a waiting explorer and resume an idle one only on followup', async t => {
  const { client, other, until, settled } = await fixture(t, coordinate);
  const { id } = await client.createSession(), second = await client.createSession();
  const first = await client.startTurn(id, 'wait for note');
  const waiting = await until(id, s => agents(s).at(-1)?.status === 'waiting');
  const child = agents(waiting).at(-1)!;
  await assert.rejects(other.agentAction(second.id, first.id, child.id, 'send', 'wrong session'), { status: 409, code: 'stale_turn' });
  await assert.rejects(other.agentAction(id, child.turnId, child.id, 'interrupt'), { status: 409, code: 'stale_turn' });
  await assert.rejects(other.agentAction(id, first.id, child.path, 'interrupt'), { status: 409, code: 'stale_agent' });
  await assert.rejects(other.agentAction(id, first.id, child.id, 'send', ' '), { status: 400, code: 'invalid_message' });
  await assert.rejects(other.request('/sessions/' + id + '/agents/actions', { turnId: first.id, agentId: child.id, action: 'close' }),
    { status: 400, code: 'invalid_action' });
  await other.agentAction(id, first.id, child.id, 'send', 'live note');
  const done = await settled(id);
  assert.equal(done.turn?.status, 'completed');
  assert.equal(messages(done).at(-1)?.content, 'result/wait for note/live note');
  assert.deepEqual(mail(done).filter(m => m.kind === 'message').map(m => m.text), ['live note']);
  assert.equal(agents(done).at(-1)?.turnId, child.turnId);
  await assert.rejects(client.agentAction(id, first.id, child.id, 'followup', 'too late'), { code: 'stale_turn' });

  // An agent id remains stable across root turns, but an old UI action must not affect a new turn.
  const next = await client.startTurn(id, 'listen again');
  await until(id, s => s.events.filter(e => e.type === 'tool.start' && e.name === 'wait_agent').length === 2);
  await assert.rejects(other.agentAction(id, first.id, child.id, 'followup', 'old command'), { code: 'stale_turn' });
  await assert.rejects(other.agentAction(id, next.id, child.id, 'interrupt'), { status: 409, code: 'agent_conflict' });
  await other.agentAction(id, next.id, child.id, 'send', 'queued note');
  const queued = await client.session(id);
  assert.equal(agents(queued).at(-1)?.status, 'completed');
  assert.equal(mail(queued).at(-1)?.wake, false);
  await other.agentAction(id, next.id, child.id, 'followup', 'resume');
  const resumed = await settled(id);
  assert.equal(resumed.turn?.status, 'completed');
  assert.equal(messages(resumed).at(-1)?.content, 'result/resume/queued note');
  assert.equal(agents(resumed).at(-1)?.id, child.id);
  assert.notEqual(agents(resumed).at(-1)?.turnId, child.turnId);
  assert.equal(mail(resumed).filter(m => m.kind === 'result').length, 2);

  // The same path in a second live session does not confer authority over the first session's id.
  const secondTurn = await client.startTurn(second.id, 'another note');
  const active = await until(second.id, s => agents(s).at(-1)?.status === 'waiting');
  const sibling = agents(active).at(-1)!;
  assert.equal(sibling.path, child.path);
  assert.notEqual(sibling.id, child.id);
  await assert.rejects(other.agentAction(second.id, secondTurn.id, child.id, 'send', 'foreign'), { status: 409, code: 'stale_agent' });
  await other.agentAction(second.id, secondTurn.id, sibling.id, 'interrupt');
  const interrupted = await settled(second.id);
  assert.equal(interrupted.turn?.status, 'completed');
  assert.equal(agents(interrupted).at(-1)?.status, 'cancelled');
  assert.equal(mail(interrupted).at(-1)?.kind, 'cancelled');
  assert.equal(mail(interrupted).some(m => m.text === 'foreign'), false);
});

for (const stop of ['child', 'root'] as const) {
  test('stopping the ' + stop + ' revokes a pending child patch approval and prevents stale writes', async t => {
    const { client, other, workspace, until, settled } = await fixture(t, coordinate);
    const { id } = await client.createSession();
    const turn = await client.startTurn(id, 'request patch');
    const pending = await until(id, s => s.approvals.length === 1);
    const request = pending.approvals[0]!, child = agents(pending).at(-1)!;
    assert.equal(request.agentPath, child.path);
    assert.equal(request.turnId, turn.id);
    assert.equal(request.commandPrefix, undefined);
    assert.match(request.preview, /blocked\.txt/);
    if (stop === 'child') await other.agentAction(id, turn.id, child.id, 'interrupt');
    else await other.cancelTurn(id, turn.id);
    const final = await settled(id);
    assert.deepEqual(final.approvals, []);
    assert.equal(final.turn?.status, stop === 'child' ? 'completed' : 'cancelled');
    assert.equal(agents(final).at(-1)?.status, 'cancelled');
    await assert.rejects(client.approve(id, request.id, true), { status: 409, code: 'stale_approval' });
    assert.equal(final.events.some(e => e.type === 'files.changed'), false);
    await assert.rejects(readFile(join(workspace, 'blocked.txt')), { code: 'ENOENT' });
  });
}

for (const timing of ['before', 'during'] as const) {
  test('a steer queued ' + timing + ' wait_agent interrupts the wait and is consumed exactly once', async t => {
    let enteredModel = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { client, until, settled } = await fixture(t, async history => {
      validateHistory(history);
      const last = history.at(-1)!;
      if (last.content === 'first') {
        enteredModel = true;
        if (timing === 'before') await gate;
        return { content: '', toolCalls: [wait(timing === 'before' ? 300 : 30_000)] };
      }
      return { content: last.content };
    });
    const { id } = await client.createSession();
    const turn = await client.startTurn(id, 'first');
    try {
      if (timing === 'before') await until(id, () => enteredModel);
      else await until(id, s => s.events.some(e => e.type === 'tool.start' && e.name === 'wait_agent'));
      await client.queueInput(id, turn.id, 'steer', 'revised');
    } finally { release(); }
    const done = await settled(id);
    assert.deepEqual(done.turn, { id: turn.id, status: 'completed' });
    assert.deepEqual(done.inputs, []);
    const log = messages(done);
    assert.equal(JSON.parse(log.find(m => m.role === 'tool')!.content).result.status, 'interrupted');
    assert.deepEqual(log.filter(m => m.steered).map(m => m.content), ['revised']);
    assert.equal(log.at(-1)?.content, 'revised');
  });
}

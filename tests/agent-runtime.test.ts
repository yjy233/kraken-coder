import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { defaults } from '../src/config.js';
import { runTurn } from '../src/core/agent.js';
import type { Event, Message, ModelReply, Provider } from '../src/core/types.js';
import { validateHistory } from '../src/core/validation.js';
import { AgentRuntime, type ChildRun } from '../src/runtime/runtime.js';
import type { AgentInfo, AgentMail } from '../src/runtime/types.js';
import { readSession } from '../src/session/store.js';
import type { ApprovalRequest } from '../src/tools/registry.js';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function runtime(t: TestContext, runChild: (run: ChildRun) => Promise<string>, history: Event[] = []) {
  const events: Event[] = [];
  const tree = new AgentRuntime({ history, allowWrite: true, emit: event => events.push(event),
    runChild, signal: AbortSignal.timeout(5000) });
  t.after(() => tree.shutdown());
  return { tree, control: tree.control(), events };
}
function block({ signal }: ChildRun): Promise<string> {
  signal.throwIfAborted();
  return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
}
function tool(name: string, args: object): ModelReply {
  return { content: '', toolCalls: [{ id: randomUUID(), name, arguments: JSON.stringify(args) }] };
}
async function setup(t: TestContext, complete: Provider['complete']) {
  const home = await mkdtemp(join(tmpdir(), 'kraken-agent-tree-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const workspace = join(home, 'example');
  await mkdir(workspace);
  const events: Event[] = [];
  const options = { workspace, home, session: 'root-thread', config: { ...defaults, turnTimeoutMs: 5000 },
    provider: { name: 'test:tree', complete }, emit: (event: Event) => events.push(event) };
  return { options, events };
}

test('reservations are synchronous, descendants cannot escalate or stop siblings and closure retires a whole subtree', async t => {
  const { tree, control } = runtime(t, block);
  const a = control.spawn('a', 'one'), b = control.spawn('b', 'two');
  const child = tree.control(a.id);
  assert.throws(() => control.spawn('a', 'duplicate'), /name in use/);
  assert.throws(() => child.spawn('write', 'escalate', 'worker'), /read-only/);
  assert.throws(() => child.interrupt(b.id), /ancestor/);
  assert.throws(() => child.send('/root/b', 'wake', true), /parent/);
  assert.equal(child.send('/root/b', 'note', false).to, b.id);
  const aa = child.spawn('a', 'nested');
  assert.throws(() => tree.control(aa.id).spawn('deep', 'more'), /depth/);
  control.spawn('c', 'three');
  assert.throws(() => child.spawn('d', 'four'), /concurrency/);
  control.close(a.id);
  control.interrupt(b.id);
  control.interrupt('c');
  await tree.join('root');
  assert.deepEqual(control.list().map(a => a.status), ['cancelled', 'cancelled']);
  assert.throws(() => control.send(aa.id, 'late', false), /Unknown/);
  assert.notEqual(control.spawn('a', 'new').id, a.id);
});

test('a queued note survives restart, a late followup wakes exactly once and a plain note never wakes', async t => {
  const first = runtime(t, async run => {
    run.runtime.received(run.agent.id, run.input.id);
    return 'first result';
  });
  const node = first.control.spawn('search', 'first task');
  await first.tree.join('root');
  const note = first.control.send(node.id, 'for next time', false);
  assert.equal(first.control.list()[0]?.status, 'completed');
  await first.tree.shutdown();
  const tasks: string[] = [];
  const second = runtime(t, async ({ runtime: tree, agent, input }) => {
    tree.received(agent.id, input.id);
    tasks.push(input.text);
    if (tasks.length === 1) {
      assert.deepEqual(tree.observations(agent.id).map(m => m.agentMail?.id), [note.id]);
      tree.received(agent.id, note.id);
      tree.control().send(agent.id, 'last task', true);
    }
    return 'done';
  }, first.events);
  second.control.send(node.id, 'resume', true);
  await second.tree.join('root');
  assert.deepEqual(tasks, ['resume', 'last task']);
  assert.equal(second.tree.observations(node.id).length, 0);
  assert.equal(second.events.filter(e => e.type === 'agent.received' && e.mailId === note.id).length, 1);
  assert.equal(second.control.list()[0]?.id, node.id);
  assert.notEqual(second.control.list()[0]?.turnId, node.turnId);
});

test('crash recovery marks unfinished activations interrupted and does not re-execute them', async t => {
  const first = runtime(t, block);
  const a = first.control.spawn('a', 'investigate');
  const restored = runtime(t, async () => { throw new Error('Unexpected replay'); }, first.events);
  assert.equal(restored.control.list()[0]?.status, 'cancelled');
  assert.equal(restored.events[0]?.interrupted, true);
  assert.equal(restored.events.length, 1);
  assert.throws(() => restored.control.interrupt(a.id), /already idle/);
});

test('a cancelled writer leaves the queue immediately without unlocking an earlier pending approval', async t => {
  const { tree } = runtime(t, block);
  const first = gate(), entered = gate();
  const normal = AbortSignal.timeout(5000), controller = new AbortController();
  const one = tree.exclusive(normal, async () => { entered.resolve(); await first.promise; });
  await entered.promise;
  const two = tree.exclusive(controller.signal, async () => assert.fail('cancelled waiter ran'));
  let ran = false;
  const three = tree.exclusive(normal, async () => { ran = true; });
  controller.abort(new Error('withdraw'));
  await assert.rejects(two, /withdraw/);
  assert.equal(ran, false);
  first.resolve();
  await Promise.all([one, three]);
  assert.equal(ran, true);
});

test('a parent that tries to finish can answer a child question without deadlocking or losing its final result', async t => {
  const parentFinished = gate();
  const { options, events } = await setup(t, async messages => {
    const last = messages.at(-1)!;
    if (messages.some(m => m.agentInputId)) {
      if (last.agentInputId) {
        await parentFinished.promise;
        return tool('send_message', { target: '/root', message: 'which file?' });
      }
      if (last.agentMail?.text === 'a.ts') return { content: 'checked a.ts' };
      return tool('wait_agent', { timeout_ms: 4000 });
    }
    if (last.content === 'inspect') return tool('spawn_agent', { name: 'inspect', task: 'read' });
    if (last.agentMail?.kind === 'message') return tool('send_message', { target: 'inspect', message: 'a.ts' });
    if (last.agentMail?.kind === 'result') return { content: 'verified ' + last.agentMail.text };
    parentFinished.resolve();
    return { content: 'premature' };
  });
  assert.equal((await runTurn(options, 'inspect')).answer, 'verified checked a.ts');
  const journal = readSession(options.home, options.session).map(r => r.event);
  validateHistory(journal.filter(e => e.type === 'message').map(e => e.message as Message));
  assert.equal(events.filter(e => e.type === 'agent.received').length, 4);
  assert.equal(journal.filter(e => e.type === 'turn.completed').length, 1);
});

test('an explorer cannot write, a worker under full-auto still asks, and resuming a worker honors a new read-only policy', async t => {
  const approvals: ApprovalRequest[] = [];
  const { options, events } = await setup(t, async messages => {
    const last = messages.at(-1)!;
    if (messages.some(m => m.agentInputId)) {
      if (last.role === 'tool') return { content: last.content };
      return tool('apply_patch', { patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-before\n+after\n*** End Patch' });
    }
    if (last.agentMail) return { content: last.agentMail.text };
    if (last.role === 'user') return last.content === 'resume'
      ? tool('followup_task', { target: 'worker', message: 'try again' })
      : tool('spawn_agent', { name: last.content, task: 'change a.txt', role: last.content });
    return { content: 'waiting' };
  });
  const run = (name: string, readOnly = false) => runTurn({
    ...options, config: { ...options.config, approval: readOnly ? 'read-only' : 'full-auto' },
    approve: async request => { approvals.push(request); return true; },
  }, name);
  const file = join(options.workspace, 'a.txt');
  await writeFile(file, 'before\n');
  assert.match((await run('explorer')).answer, /Policy denied/);
  assert.equal(await readFile(file, 'utf8'), 'before\n');
  assert.equal(JSON.parse((await run('worker')).answer).ok, true);
  assert.equal(await readFile(file, 'utf8'), 'after\n');
  assert.equal(approvals[0]?.agentPath, '/root/worker');
  assert.ok(events.some(e => e.type === 'files.changed' && e.agentPath === '/root/worker'));
  await writeFile(file, 'before\n');
  assert.match((await run('resume', true)).answer, /Policy denied/);
  assert.equal(await readFile(file, 'utf8'), 'before\n');
  assert.equal(approvals.length, 1);
  const worker = events.find(e => e.type === 'agent.state' && (e.agent as AgentInfo).role === 'worker')!.agent as AgentInfo;
  const child = readSession(join(options.home, 'agents', options.session), worker.id).map(r => r.event);
  assert.equal(child.filter(e => e.type === 'turn.completed').length, 2);
  const ids = events.filter(e => e.type === 'agent.mail').map(e => (e.mail as AgentMail).id);
  assert.ok(ids.every(id => events.filter(e => e.type === 'agent.received' && e.mailId === id).length === 1));
});

test('a missing root receipt is repaired from the private child checkpoint without reinjecting the task', async t => {
  const childInputs: string[][] = [];
  const { options } = await setup(t, async messages => {
    const last = messages.at(-1)!;
    if (messages.some(m => m.agentInputId)) {
      childInputs.push(messages.filter(m => m.role === 'user').map(m => m.content));
      return { content: 'child finished' };
    }
    if (last.content === 'start') return tool('spawn_agent', { name: 'review', task: 'investigate' });
    if (last.content === 'resume') return tool('followup_task', { target: 'review', message: 'verify' });
    return { content: last.agentMail ? 'reported' : 'pending' };
  });
  const { journal } = await runTurn(options, 'start');
  const root = readSession(options.home, options.session);
  const task = root.find(r => r.event.type === 'agent.mail')!.event.mail as AgentMail;
  const childHome = join(options.home, 'agents', options.session);
  const child = readSession(childHome, task.to);
  const checkpoint = child.findIndex(r => r.event.type === 'message' && (r.event.message as Message).agentInputId === task.id);
  const receipt = root.findIndex(r => r.event.type === 'agent.received' && r.event.mailId === task.id);
  assert.ok(checkpoint > 0 && receipt > 0);
  // Recreate the two durable prefixes just before the root received the acknowledgement.
  const prefix = (records: typeof root, length: number) => records.slice(0, length).map(r => JSON.stringify(r) + '\n').join('');
  await writeFile(journal, prefix(root, receipt));
  await writeFile(join(childHome, 'sessions', task.to + '.jsonl'), prefix(child, checkpoint + 1));
  assert.equal((await runTurn(options, 'resume')).answer, 'reported');
  assert.deepEqual(childInputs, [['investigate'], ['investigate', 'verify']]);
  const recovered = readSession(options.home, options.session);
  assert.equal(recovered.filter(r => r.event.type === 'agent.received' && r.event.mailId === task.id).length, 1);
  assert.ok(recovered.some(r => r.event.type === 'agent.state' && r.event.interrupted));
});

test('repeated activations and model steps share a finite budget even when nodes are closed', async t => {
  const { tree, control } = runtime(t, async run => {
    run.runtime.received(run.agent.id, run.input.id);
    return 'ok';
  });
  for (let i = 0; i < 12; i++) {
    const child = control.spawn('explore', 'find relevant files');
    await tree.join('root');
    control.close(child.id);
  }
  assert.throws(() => control.spawn('explore', 'again'), /budget/);
  for (let i = 0; i < 48; i++) tree.claimModelStep();
  assert.throws(() => tree.claimModelStep(), /model budget/);
});

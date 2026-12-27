import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Event } from '../src/core/types.js';
import { Mailbox } from '../src/runtime/mailbox.js';
import { SessionStore, readSession } from '../src/session/store.js';

const signal = new AbortController().signal;

test('mailbox: FIFO is per recipient and only that recipient can acknowledge a message', async () => {
  const events: Event[] = [];
  const box = new Mailbox(event => events.push(event));
  const a = box.send('root', 'alice', 'task', 'read foo', true);
  const b = box.send('alice', 'bob', 'message', 'ask about bar');
  const c = box.send('bob', 'alice', 'message', 'bar is ready');
  assert.deepEqual(box.pending('alice'), [a, c]);
  assert.deepEqual(box.pending('bob'), [b]);
  assert.equal(await box.wait('alice', 0, signal), 'message');
  assert.equal(await box.wait('alice', 0, signal), 'message');
  assert.equal(box.ack('bob', a.id), false);
  assert.equal(box.ack('alice', b.id), false);
  assert.equal(box.ack('alice', a.id), true);
  assert.equal(box.ack('alice', a.id), false);
  assert.deepEqual(box.pending('alice'), [c]);
  assert.deepEqual(box.pending('bob'), [b]);
  assert.deepEqual(events.filter(e => e.type === 'agent.received'), [{ type: 'agent.received', agentId: 'alice', mailId: a.id }]);
  assert.equal(await box.wait('root', 0, signal), 'timeout');
});

test('mailbox: all concurrent watchers wake even if another observer acknowledges immediately', async () => {
  const box = new Mailbox(() => {});
  const observer = new AbortController();
  const first = box.wait('alice', 5_000, observer.signal);
  const second = box.wait('alice', 5_000, observer.signal);
  const unrelated = box.wait('bob', 5_000, observer.signal);
  assert.equal(getEventListeners(observer.signal, 'abort').length, 3);
  const mail = box.send('bob', 'alice', 'message', 'a queued note');
  box.ack('alice', mail.id);
  assert.deepEqual(await Promise.all([first, second]), ['message', 'message']);
  assert.equal(getEventListeners(observer.signal, 'abort').length, 1);
  box.interrupt('bob');
  assert.equal(await unrelated, 'interrupted');
  assert.equal(getEventListeners(observer.signal, 'abort').length, 0);
  assert.equal(await box.wait('alice', 0, signal), 'timeout');
});

test('mailbox: timeout, abort, explicit interrupt and shutdown release every pending wait', async () => {
  const box = new Mailbox(() => {});
  const observer = new AbortController();
  assert.equal(await box.wait('a', 1, observer.signal), 'timeout');
  assert.equal(getEventListeners(observer.signal, 'abort').length, 0);
  await assert.rejects(box.wait('a', -1, signal), /timeout/);
  await assert.rejects(box.wait('a', NaN, signal), /timeout/);
  const pending = box.wait('a', 10_000, observer.signal);
  observer.abort(new Error('turn cancelled'));
  await assert.rejects(pending, /turn cancelled/);
  await assert.rejects(box.wait('a', 0, observer.signal), /turn cancelled/);
  assert.equal(getEventListeners(observer.signal, 'abort').length, 0);
  const waiting = ['a', 'b', 'b'].map(id => box.wait(id, 10_000, signal));
  box.close();
  box.close();
  assert.deepEqual(await Promise.all(waiting), Array(3).fill('interrupted'));
  assert.equal(await box.wait('a', 10_000, signal), 'interrupted');
  assert.throws(() => box.send('a', 'b', 'task', 'too late'), /closed/);
});

test('mailbox: pending delivery and acknowledgements survive SessionStore reopen without re-emitting', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kraken-mail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const meta = { workspace: dir, provider: 'test', id: 'root-session' };
  const store = SessionStore.open(dir, meta);
  const box = new Mailbox(event => store.append(event));
  const first = box.send('a', 'root', 'result', 'one');
  const second = box.send('b', 'root', 'result', 'two');
  const third = box.send('root', 'b', 'message', 'queued until a later turn');
  const fourth = box.send('a', 'root', 'result', 'four');
  box.ack('root', first.id);
  // A persisted incoming root message is proof of delivery even if the process died before ack.
  store.append({ type: 'message', message: { role: 'user', steered: true, content: 'two', agentMail: second } });
  // A stale receipt and a misdirected receipt cannot remove another agent's unread message.
  store.append({ type: 'agent.received', agentId: 'root', mailId: first.id });
  store.append({ type: 'agent.received', agentId: 'root', mailId: third.id });
  store.append({ type: 'agent.mail', mail: first });
  store.close();
  const events = readSession(dir, meta.id).map(record => record.event);
  const restored = new Mailbox(() => assert.fail('replay must not produce new events'), events);
  assert.deepEqual(restored.pending('b'), [third]);
  assert.deepEqual(restored.pending('root'), [fourth]);
  assert.equal(await restored.wait('root', 0, signal), 'message');
});

test('mailbox: invalid input is rejected before logging and capacity leaves room to wake or finish', () => {
  const events: Event[] = [];
  const box = new Mailbox(e => events.push(e));
  for (const text of ['', '   ', 'x'.repeat(8001)]) assert.throws(() => box.send('a', 'b', 'message', text), /characters/);
  assert.throws(() => box.send('', 'b', 'result', 'ok'), /metadata/);
  assert.throws(() => box.send('a', ' ', 'message', 'hello'), /metadata/);
  assert.equal(events.length, 0);
  const full = Array.from({ length: 32 }, (_, i) => box.send('root', 'a', 'message', 'message-' + i));
  assert.throws(() => box.send('root', 'a', 'message', 'overflow'), /full/);
  assert.equal(events.length, 32);
  assert.equal(box.send('root', 'b', 'message', 'x'.repeat(8000)).text.length, 8000);
  for (const kind of ['task', 'result', 'error', 'cancelled'] as const) box.send('b', 'a', kind, 'must get through', kind === 'task');
  assert.equal(box.pending('a').length, 36);
  assert.equal(box.ack('a', full[0]!.id), true);
  box.send('root', 'a', 'message', 'back under limit');
});

test('mailbox: callers, event listeners and historical references cannot rewrite deliveries', () => {
  const events: Event[] = [];
  const box = new Mailbox(event => {
    events.push(event);
    assert.equal(Object.isFrozen(event), true);
    if (event.type === 'agent.mail') assert.equal(Object.isFrozen(event.mail), true);
  });
  const mail = box.send('root', 'child', 'message', 'original');
  assert.throws(() => { mail.text = 'changed'; }, TypeError);
  const snapshot = box.pending('child');
  assert.throws(() => { snapshot[0]!.to = 'other'; }, TypeError);
  snapshot.length = 0;
  assert.deepEqual(box.pending('child'), [mail]);
  const old = structuredClone(events);
  const restored = new Mailbox(() => {}, old);
  (old[0]!.mail as { text: string }).text = 'changed';
  assert.equal(restored.pending('child')[0]?.text, 'original');
  box.ack('child', mail.id);
});

test('mailbox: a failed journal write never advertises delivery or drops a pending message', async () => {
  let fail = true;
  const box = new Mailbox(() => { if (fail) throw new Error('disk full'); });
  const waiting = box.wait('child', 5000, signal);
  assert.throws(() => box.send('root', 'child', 'message', 'lost'), /disk full/);
  assert.equal(box.pending('child').length, 0);
  assert.equal(await box.wait('child', 0, signal), 'timeout');
  fail = false;
  const persisted = box.send('root', 'child', 'message', 'persisted');
  assert.equal(await waiting, 'message');
  fail = true;
  assert.throws(() => box.ack('child', persisted.id), /disk full/);
  assert.deepEqual(box.pending('child'), [persisted]);
  fail = false;
  assert.equal(box.ack('child', persisted.id), true);
});

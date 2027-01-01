import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentTrace, appendAgentDelta } from '../src/client/agent-trace.js';
import { defaults } from '../src/config.js';
import type { Event } from '../src/core/types.js';
import { modelProfiles } from '../src/providers/profiles.js';
import { createAgentService } from '../src/server/agent-service.js';
import type { ServerFrame } from '../src/server/protocol.js';
import { readSession } from '../src/session/store.js';

function project(events: Event[]) {
  const trace = new AgentTrace();
  for (const e of events) trace.consume(e);
  return trace;
}

test('interleaved child channels coalesce per activation and step without mutating prior snapshots', () => {
  const delta = { type: 'agent.delta', agentId: 'a', turnId: 'one', channel: 'assistant', text: 'A', step: 1 };
  const events = [delta, { ...delta, agentId: 'b' }, { ...delta, step: 2 }, { ...delta, turnId: 'two' },
    { ...delta, channel: 'reasoning' }];
  const next = appendAgentDelta(events, { ...delta, text: 'B' });
  assert.equal(delta.text, 'A');
  assert.deepEqual(next.map(e => e.text), ['AB', 'A', 'A', 'A', 'A']);
  const trace = project([next[0]!, next[4]!]);
  assert.equal(trace.items.length, 2);
  trace.consume({ type: 'agent.progress', kind: 'assistant', step: 1, text: 'authoritative',
    calls: [{ name: 'read_file', id: 'one', arguments: '{}' }] });
  trace.consume({ type: 'agent.tool', name: 'read_file', callId: 'one', status: 'running' });
  trace.finish();
  assert.deepEqual(trace.items, [{ kind: 'assistant', text: 'authoritative', streaming: false },
    { kind: 'tool', name: 'read_file', callId: 'one', args: '{}', status: 'interrupted' }]);
  const cancelled = project([delta]);
  cancelled.finish();
  assert.deepEqual(cancelled.items, [], 'unfinished output must not become a completed answer');
  const legacy = project([{ type: 'agent.tool', name: 'search', callId: 'a', status: 'completed' }]);
  assert.deepEqual(legacy.items, [{ kind: 'tool', name: 'search', callId: 'a', status: 'completed', args: '' }]);
});

const tool = (id: string, name: string, args: object) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = (content: string, calls: ReturnType<typeof tool>[] = []) => Response.json({
  choices: [{ finish_reason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content, tool_calls: calls } }],
});
const frame = (delta: object, finish_reason: string | null = null) =>
  Buffer.from('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n');

async function until(condition: () => boolean) {
  const end = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() >= end) throw new Error('Timed out waiting for child stream');
    await delay(5);
  }
}

test('child SSE progress reattaches mid-step, preserves tool outcomes and replays without crossing model histories', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'kraken-trace-'));
  const home = join(workspace, '.kraken-coder');
  await writeFile(join(workspace, 'note.txt'), 'file-marker');
  const options = { workspace, home, isolated: true, apiKey: 'fixture-key',
    config: { ...defaults, provider: 'compatible' as const, model: 'trace-model',
      baseUrl: modelProfiles.openrouter.baseUrl, contextWindowTokens: 0 } };
  const parentRequests: string[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = String(init.body);
    const { messages } = JSON.parse(body);
    if (!messages[0].content.includes('[Kraken subagent /root/helper]')) {
      parentRequests.push(body);
      if (parentRequests.length > 1) return reply('parent finished');
      return reply('', [tool('spawn', 'spawn_agent', { name: 'helper', task: 'inspect' }), tool('wait', 'wait_agent', {})]);
    }
    if (messages.at(-1).role === 'tool') return reply('child finished');
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true });
        controller.enqueue(frame({ reasoning: '进', reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque-marker' }] }));
        controller.enqueue(frame({ reasoning: '度', content: '检' }));
        controller.enqueue(frame({ content: '查' }));
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const service = await createAgentService(options);
  t.after(async () => { await service.close(); await rm(workspace, { recursive: true, force: true }); });
  const { id } = await service.createSession();
  const frames: ServerFrame[] = [], events: Event[] = [];
  service.subscribe(id, f => { frames.push(f); if (f.type === 'event') events.push(f.event); });
  const parent = await service.startTurn(id, 'coordinate');
  await until(() => events.filter(e => e.type === 'agent.delta').length === 4);
  assert.equal(events.some(e => e.type === 'model.delta'), false);
  const delta = events.find(e => e.type === 'agent.delta')!;
  assert.notEqual(delta.turnId, parent.id);
  assert.equal(typeof delta.agentId, 'string');
  assert.ok(frames.some(f => f.type === 'event' && f.event === delta && f.turnId === parent.id));
  const partial = project(events);
  assert.equal(partial.step, 1);
  assert.deepEqual(partial.items, [
    { kind: 'reasoning', text: '进度', streaming: true }, { kind: 'assistant', text: '检查', streaming: true },
  ]);
  const reconnect: ServerFrame[] = [];
  service.subscribe(id, f => reconnect.push(f));
  const snapshot = reconnect[0]!;
  assert.equal(snapshot.type, 'snapshot');
  assert.deepEqual(project(snapshot.snapshot.events).items, partial.items);
  assert.equal(snapshot.snapshot.events.filter(e => e.type === 'agent.delta').length, 2);
  assert.doesNotMatch(JSON.stringify(readSession(home, id)), /agent\.delta|opaque-marker/);
  stream!.enqueue(frame({ tool_calls: [
    { index: 0, ...tool('read', 'read_file', { path: 'note.txt' }) },
    { index: 1, ...tool('write', 'apply_patch', { patch: 'never authorized' }) },
  ] }, 'tool_calls'));
  stream!.enqueue(Buffer.from('data: [DONE]\n\n'));
  stream!.close();
  await until(() => frames.some(f => f.type === 'state' && f.turn?.status === 'completed'));
  const final = await service.session(id);
  const trace = project(events);
  assert.equal(trace.step, 2);
  assert.deepEqual(trace.items.slice(0, 2), [
    { kind: 'reasoning', text: '进度', streaming: false }, { kind: 'assistant', text: '检查', streaming: false },
  ]);
  const read = trace.items[2]!, write = trace.items[3]!;
  assert.equal(read.kind, 'tool');
  assert.equal(read.status, 'completed');
  assert.equal(read.args, '{"path":"note.txt"}');
  assert.match(read.result!, /file-marker/);
  assert.equal(write.kind, 'tool');
  assert.equal(write.status, 'failed');
  assert.match(write.result!, /Policy denied/);
  assert.equal(trace.items.length, 5);
  assert.deepEqual(trace.items.at(-1), { kind: 'assistant', text: 'child finished', streaming: false });
  assert.deepEqual(project(final.events).items, trace.items);
  assert.equal(final.events.some(e => e.type === 'agent.delta'), false);
  assert.match(parentRequests.at(-1)!, /child finished/);
  assert.doesNotMatch(JSON.stringify(parentRequests), /进度|检查|file-marker|opaque-marker|never authorized/);
  assert.doesNotMatch(JSON.stringify([frames, reconnect, final]), /opaque-marker|fixture-key|instructions\.snapshot/);
  assert.match(await readFile(join(home, 'agents', id, 'sessions', delta.agentId + '.jsonl'), 'utf8'), /opaque-marker/);
  await service.close();
  const reopened = await createAgentService(options);
  try { assert.deepEqual(project((await reopened.session(id)).events).items, trace.items); }
  finally { await reopened.close(); }
});

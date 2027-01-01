import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import os, { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { request as httpRequest } from 'node:http';
import { startAgentServer, type AgentServer, type AgentServerOptions } from '../src/server/server.js';
import { defaults } from '../src/config.js';
import type { Event, Message, Provider } from '../src/core/types.js';
import { validateHistory } from '../src/core/validation.js';
import { AgentClient } from '../src/client/client.js';
import type { ServerFrame, SessionSnapshot } from '../src/server/protocol.js';
import { SessionStore } from '../src/session/store.js';

async function until<T>(read: () => Promise<T> | T, predicate: (value: T) => boolean, timeout = 5000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) { const result = await read(); if (predicate(result)) return result; if (Date.now() >= deadline) throw new Error('Timed out waiting for test condition'); await delay(10); }
}
async function fixture(t: TestContext, overrides: Partial<AgentServerOptions> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kraken-server-')));
  const options: AgentServerOptions = { workspace: root, home: join(root, '.kraken-coder'), config: { ...defaults }, port: 0, ...overrides };
  let server = await startAgentServer(options);
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const request = async (path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(server.url + '/api/v1' + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const create = async () => { const response = await request('/sessions', {}); assert.equal(response.status, 201); return (await response.json()).session.id as string; };
  const snapshot = async (id: string): Promise<SessionSnapshot> => { const response = await request(`/sessions/${id}`); assert.equal(response.status, 200); return response.json(); };
  const start = async (id: string, message: string) => { const response = await request(`/sessions/${id}/turns`, { message }); assert.equal(response.status, 202); return (await response.json()).turn; };
  const settled = async (id: string) => until(() => snapshot(id), s => !!s.turn && s.turn.status !== 'running');
  return { root, options, request, create, snapshot, start, settled, get server() { return server; }, async restart() { await server.close(); server = await startAgentServer(options); } };
}
async function watch(server: AgentServer, id: string) {
  const controller = new AbortController(), frames: ServerFrame[] = [];
  const response = await fetch(`${server.url}/api/v1/sessions/${id}/events`, { signal: controller.signal });
  assert.equal(response.status, 200); assert.match(response.headers.get('content-type')!, /text\/event-stream/);
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  const done = (async () => {
    let buffer = '';
    try {
      for (;;) {
        const chunk = await reader.read(); if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let at: number;
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          const line = buffer.slice(0, at); buffer = buffer.slice(at + 2);
          if (line.startsWith('data: ')) frames.push(JSON.parse(line.slice(6)));
        }
      }
    } catch (error) { if (!controller.signal.aborted) throw error; }
    finally { reader.releaseLock(); }
  })();
  await until(() => frames, value => value.length > 0);
  return { frames, async close() { controller.abort(); await done; } };
}
function patchProvider(): Provider {
  let calls = 0;
  return { name: 'test:patch', async complete(messages) {
    const last = messages.at(-1)!;
    if (last.role === 'tool') return { content: last.content };
    return { content: '', toolCalls: [{ id: `patch-${++calls}`, name: 'apply_patch', arguments: JSON.stringify({ patch: '*** Begin Patch\n*** Add File: created.txt\n+approved\n*** End Patch' }) }] };
  } };
}
const eventMessages = (events: Event[]) => events.filter(e => e.type === 'message').map(e => e.message as { role: string; content: string });

for (const mode of ['reference', 'learner'] as const) test(`agent-server (${mode}): steering follows the full tool group and follow-ups start in order`, async t => {
  let releaseDraft!: () => void;
  const draft = new Promise<void>(resolve => { releaseDraft = resolve; });
  const requests: Message[][] = [];
  const provider: Provider = { name: 'test:queued-input', async complete(messages, _tools, signal) {
    validateHistory(messages);
    requests.push([...messages]);
    const user = messages.findLast(message => message.role === 'user')!;
    if (user.content === 'original task') return { content: '', toolCalls: [
      { id: 'write', name: 'apply_patch', arguments: JSON.stringify({ patch: '*** Begin Patch\n*** Add File: created.txt\n+test\n*** End Patch' }) },
      { id: 'read', name: 'read_file', arguments: '{"path":"hello.txt"}' },
    ] };
    if (user.content === 'change scope') {
      await Promise.race([draft, delay(5000, undefined, { signal, ref: false })]);
      return { content: 'draft before revision' };
    }
    return { content: `answer: ${user.content}` };
  } };
  const f = await fixture(t, { provider, config: { ...defaults, mode } });
  t.after(releaseDraft);
  await writeFile(join(f.root, 'hello.txt'), 'hello');
  const client = new AgentClient(f.server.url);
  const id = await f.create(), stream = await watch(f.server, id);
  t.after(() => stream.close());
  const turn = await client.startTurn(id, 'original task');
  const waiting = await until(() => client.session(id), snapshot => snapshot.approvals.length === 1);
  const steer = await client.queueInput(id, turn.id, 'steer', 'change scope');
  const first = await client.queueInput(id, turn.id, 'follow_up', 'first follow-up');
  const removed = await client.queueInput(id, turn.id, 'follow_up', 'remove this');
  const second = await client.queueInput(id, turn.id, 'follow_up', 'second follow-up');
  await client.removeInput(id, removed.id);
  await assert.rejects(client.startTurn(id, 'duplicate'), { status: 409, code: 'turn_busy' });
  assert.equal((await client.session(id)).events.some(event => event.type === 'message' && (event.message as Message).steered), false);
  const reconnect = await watch(f.server, id);
  try {
    const frame = reconnect.frames[0];
    assert.equal(frame?.type, 'snapshot');
    assert.deepEqual(frame.snapshot.inputs, [steer, first, second]);
  } finally { await reconnect.close(); }
  await client.approve(id, waiting.approvals[0]!.id, false);
  await until(() => requests.length, count => count === 2);
  assert.deepEqual(requests[1]!.slice(-3).map(message => message.toolCallId ?? message.content), ['write', 'read', 'change scope']);
  await client.queueInput(id, turn.id, 'steer', 'late revision');
  releaseDraft();
  const result = await until(() => client.session(id), snapshot =>
    snapshot.turn?.status === 'completed' && snapshot.events.filter(event => event.type === 'turn.completed').length === 3);
  assert.deepEqual(result.inputs, []);
  assert.deepEqual(result.events.filter(event => event.type === 'turn.completed').map(event => event.answer),
    ['answer: late revision', 'answer: first follow-up', 'answer: second follow-up']);
  const messages = result.events.filter(event => event.type === 'message').map(event => event.message as Message);
  assert.deepEqual(messages.filter(message => message.steered).map(message => message.content), ['change scope', 'late revision']);
  assert.deepEqual(messages.filter(message => message.role === 'user' && !message.steered).map(message => message.content),
    ['original task', 'first follow-up', 'second follow-up']);
  const completed = await until(() => stream.frames.flatMap(frame =>
    frame.type === 'event' && frame.event.type === 'turn.completed' ? [frame.turnId] : []), ids => ids.length === 3);
  assert.equal(new Set(completed).size, 3);
  assert.equal(completed[0], turn.id);
  await assert.rejects(client.queueInput(id, turn.id, 'steer', 'stale'), { status: 409, code: 'stale_turn' });
});

test('agent-server: stopped follow-ups stay paused across an explicit queue handover', async t => {
  const requests: string[] = [];
  const provider: Provider = { name: 'test:pause-input', async complete(messages, _tools, signal) {
    const input = messages.at(-1)!.content;
    requests.push(input);
    if (input === 'wait') await delay(5000, undefined, { signal, ref: false });
    return { content: input };
  } };
  const f = await fixture(t, { provider }), id = await f.create();
  let client = new AgentClient(f.server.url);
  const { id: turnId } = await client.startTurn(id, 'wait');
  await until(() => requests.length, count => count === 1);
  const followUp = await client.queueInput(id, turnId, 'follow_up', 'after cancellation');
  await client.cancelTurn(id, turnId);
  const stopped = await f.settled(id);
  assert.equal(stopped.turn?.status, 'cancelled');
  assert.deepEqual(stopped.inputs, [followUp]);
  f.options.pausedQueues = [{ session: stopped.session, inputs: stopped.inputs }];
  await f.restart();
  client = new AgentClient(f.server.url);
  assert.deepEqual((await client.session(id)).inputs, [followUp]);
  await client.startTurn(id, 'unrelated task');
  const unrelated = await f.settled(id);
  assert.deepEqual(unrelated.inputs, [followUp]);
  assert.deepEqual(requests, ['wait', 'unrelated task']);
  await client.resumeFollowUps(id);
  const resumed = await f.settled(id);
  assert.equal(resumed.turn?.status, 'completed');
  assert.deepEqual(resumed.inputs, []);
  assert.deepEqual(requests, ['wait', 'unrelated task', 'after cancellation']);
});

test('agent-server: questions survive SSE reconnect, accept answers once and can be skipped', async t => {
  const f = await fixture(t), client = new AgentClient(f.server.url);
  const id = await f.create(), other = await f.create(), stream = await watch(f.server, id);
  t.after(() => stream.close());
  const turn = await client.startTurn(id, '/ask');
  const pending = await until(() => stream.frames.flatMap(frame => frame.type === 'state' ? frame.questions ?? [] : []),
    requests => requests.length > 0);
  const question = pending[0]!;
  assert.equal(question.turnId, turn.id);
  assert.deepEqual(question.questions.map(q => q.header), ['界面语言', '交付内容', '补充说明']);
  const reconnect = await watch(f.server, id);
  try {
    const frame = reconnect.frames[0];
    assert.equal(frame?.type, 'snapshot');
    assert.deepEqual(frame.snapshot.questions, [question]);
    assert.deepEqual(frame.snapshot.approvals, []);
  } finally { await reconnect.close(); }
  const path = `/sessions/${id}/questions/${question.id}`;
  for (const body of [{}, { approved: true }, { answers: null, remember: true }, { answers: [] }]) {
    assert.equal((await f.request(path, body)).status, 400);
  }
  await assert.rejects(client.answerQuestion(other, question.id, null), { status: 409, code: 'stale_question' });
  assert.deepEqual((await client.session(id)).questions, [question]);
  const answers = [{ selected: ['中文'] }, { selected: ['代码', '文档'], text: '截图' }, { selected: [], text: '保留 <标签>' }];
  assert.deepEqual(await client.answerQuestion(id, question.id, answers), { ok: true });
  await assert.rejects(client.answerQuestion(id, question.id, null), { status: 409, code: 'stale_question' });
  const result = await f.settled(id);
  assert.equal(result.turn?.id, turn.id);
  assert.equal(result.turn?.status, 'completed');
  assert.deepEqual(result.questions ?? [], []);
  assert.match(eventMessages(result.events).at(-1)!.content, /中文.*代码.*文档.*截图.*保留 <标签>/);
  await until(() => stream.frames, frames => frames.some(frame =>
    frame.type === 'state' && frame.turn?.status === 'completed' && !frame.questions?.length));
  await client.startTurn(id, '/ask');
  const again = await until(() => client.session(id), s => !!s.questions?.length);
  await client.answerQuestion(id, again.questions![0]!.id, null);
  const skipped = await f.settled(id);
  assert.equal(skipped.turn?.status, 'completed');
  assert.match(eventMessages(skipped.events).at(-1)!.content, /已跳过提问/);
});

test('agent-server: real Demo read, live events, reconnect, persistence and multi-turn history', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'hello.txt'), 'hello-server');
  const id = await f.create(), stream = await watch(f.server, id);
  t.after(() => stream.close());
  assert.equal(stream.frames[0]?.type, 'snapshot');
  const ownTurn = await f.start(id, '/read hello.txt');
  const first = await f.settled(id);
  assert.equal(first.turn?.status, 'completed');
  assert.match(eventMessages(first.events).at(-1)!.content, /hello-server/);
  assert.ok(stream.frames.some(frame => frame.type === 'event' && frame.event.type === 'tool.end' && frame.turnId === ownTurn.id));
  assert.ok(stream.frames.filter(frame => frame.type === 'event').every(frame => frame.turnId === ownTurn.id));
  await f.start(id, '/files');
  const second = await f.settled(id);
  assert.equal(eventMessages(second.events).filter(m => m.role === 'user').length, 2);
  await stream.close();
  await f.restart();
  const restored = await f.snapshot(id);
  assert.equal(restored.turn?.status, 'completed');
  assert.deepEqual(eventMessages(restored.events), eventMessages(second.events));
  const reconnect = await watch(f.server, id);
  assert.equal(reconnect.frames[0]?.type, 'snapshot');
  assert.deepEqual((reconnect.frames[0] as Extract<ServerFrame, { type: 'snapshot' }>).snapshot.events, restored.events);
  await reconnect.close();
  const sessions = (await (await f.request('/sessions')).json()).sessions;
  assert.equal(sessions.length, 1); assert.equal(sessions[0].title, '/read hello.txt');
});

test('agent-server: approving a disconnected pending write resumes exactly once', async t => {
  const f = await fixture(t, { provider: patchProvider() }), id = await f.create();
  let stream = await watch(f.server, id);
  const turn = await f.start(id, 'create');
  const awaiting = await until(() => f.snapshot(id), s => s.approvals.length === 1);
  await assert.rejects(readFile(join(f.root, 'created.txt')), /ENOENT/);
  assert.equal(awaiting.approvals[0]!.turnId, turn.id);
  await stream.close();
  stream = await watch(f.server, id);
  const reconnect = (stream.frames[0] as Extract<ServerFrame, { type: 'snapshot' }>).snapshot;
  assert.equal(reconnect.approvals[0]!.id, awaiting.approvals[0]!.id);
  const approvalPath = `/sessions/${id}/approvals/${awaiting.approvals[0]!.id}`;
  assert.equal(awaiting.approvals[0]!.commandPrefix, undefined);
  for (const input of [{ approved: true, remember: true }, { approved: true, remember: 'true' }, { approved: true, commandPrefix: 'pwd' }]) {
    assert.equal((await f.request(approvalPath, input)).status, 400);
  }
  assert.equal((await f.request(approvalPath, { approved: true })).status, 200);
  assert.equal((await f.request(approvalPath, { approved: true })).status, 409);
  const result = await f.settled(id);
  assert.equal(result.turn?.status, 'completed'); assert.deepEqual(result.approvals, []);
  assert.equal(await readFile(join(f.root, 'created.txt'), 'utf8'), 'approved\n');
  assert.equal(result.events.filter(e => e.type === 'files.changed').length, 1);
  await stream.close();
});

test('agent-server: only an offered shell command can be remembered and reused after restart', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kraken-rule-home-'));
  const user = { ...os.userInfo(), homedir: home };
  const userInfo = t.mock.method(os, 'userInfo', () => user);
  syncBuiltinESMExports();
  t.after(async () => {
    userInfo.mock.restore();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  });
  let call = 0;
  const provider: Provider = { name: 'test:command', async complete(messages) {
    const last = messages.at(-1)!;
    return last.role === 'tool' ? { content: last.content } : { content: '', toolCalls: [
      { id: `cmd-${++call}`, name: 'shell', arguments: JSON.stringify({ command: last.content }) },
    ] };
  } };
  const f = await fixture(t, { provider, allowShell: true }), id = await f.create();
  await f.start(id, 'pwd');
  const pending = (await until(() => f.snapshot(id), s => s.approvals.length === 1)).approvals[0]!;
  assert.equal(pending.commandPrefix, 'pwd');
  const client = new AgentClient(f.server.url);
  await assert.rejects(client.approve(id, pending.id, false, true), /Only an approved command/);
  await client.approve(id, pending.id, true, true);
  assert.equal((await f.settled(id)).events.findLast(e => e.type === 'approval.result')?.source, 'user');
  await f.restart();
  await f.start(id, 'pwd -P');
  const result = await f.settled(id);
  assert.equal(result.events.findLast(e => e.type === 'approval.result')?.source, 'rule');
  assert.equal(result.events.findLast(e => e.type === 'tool.end')?.ok, true);
});

test('agent-server: denial returns a tool error to the model without mutating the file', async t => {
  const f = await fixture(t, { provider: patchProvider() }), id = await f.create();
  await f.start(id, 'create');
  const awaiting = await until(() => f.snapshot(id), s => s.approvals.length === 1);
  assert.equal((await f.request(`/sessions/${id}/approvals/${awaiting.approvals[0]!.id}`, { approved: false })).status, 200);
  const result = await f.settled(id);
  assert.equal(result.turn?.status, 'completed');
  assert.match(eventMessages(result.events).at(-1)!.content, /User denied/);
  await assert.rejects(readFile(join(f.root, 'created.txt')), /ENOENT/);
});

test('agent-server: parallel approvals, cancellations and writes are routed by session', async t => {
  const f = await fixture(t, { provider: patchProvider() }), id = await f.create(), second = await f.create();
  const client = new AgentClient(f.server.url);
  const waiting = (sessionId: string) => ({ sessionId, running: true, approvals: 1, inputs: 0, jobs: 0, wakePending: false });
  const turn = await f.start(id, 'create');
  const awaiting = await until(() => f.snapshot(id), s => s.approvals.length === 1);
  assert.equal((await f.request(`/sessions/${id}/turns`, { message: 'duplicate' })).status, 409);
  const next = await f.start(second, 'other workspace edit');
  const parallel = await until(() => f.snapshot(second), s => s.approvals.length === 1);
  assert.deepEqual(await client.activity(), [waiting(id), waiting(second)]);
  const pending = parallel.approvals[0]!;
  assert.equal(pending.turnId, next.id);
  assert.equal((await f.request(`/sessions/${id}/approvals/${pending.id}`, { approved: true })).status, 409);
  assert.equal((await f.request(`/sessions/${second}/turns/${turn.id}/cancel`, {})).status, 409);
  assert.equal((await f.request(`/sessions/${id}/turns/not-the-current-turn/cancel`, {})).status, 409);
  assert.equal((await f.request(`/sessions/${id}/turns/${turn.id}/cancel`, {})).status, 200);
  const result = await f.settled(id); assert.equal(result.turn?.status, 'cancelled'); assert.deepEqual(result.approvals, []);
  assert.equal((await f.request(`/sessions/${id}/approvals/${awaiting.approvals[0]!.id}`, { approved: true })).status, 409);
  await assert.rejects(readFile(join(f.root, 'created.txt')), /ENOENT/);
  assert.deepEqual((await f.snapshot(second)).approvals, [pending]);
  assert.deepEqual(await client.activity(), [waiting(second)]);
  assert.equal((await f.request(`/sessions/${second}/approvals/${pending.id}`, { approved: true })).status, 200);
  const done = await f.settled(second);
  assert.deepEqual(await client.activity(), []);
  assert.equal(done.turn?.status, 'completed');
  assert.deepEqual(eventMessages(done.events).filter(m => m.role === 'user').map(m => m.content), ['other workspace edit']);
  assert.equal(await readFile(join(f.root, 'created.txt'), 'utf8'), 'approved\n');
});

test('agent-server: reconnect restores only the current session’s streaming prefix and drops unfinished output', async t => {
  const baseUrl = 'https://draft-fixture.invalid/v1';
  const f = await fixture(t, { config: { ...defaults, provider: 'compatible', model: 'draft', baseUrl, contextWindowTokens: 64_000 } });
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const frame = (delta: object, finish_reason: string | null = null) =>
    Buffer.from('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n');
  const fetchReal = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith(f.server.url + '/')) return fetchReal(input, init);
    assert.equal(String(input), baseUrl + '/chat/completions');
    const prompt = JSON.parse(String(init?.body)).messages.at(-1).content;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        streams.set(prompt, controller);
        init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true });
        controller.enqueue(frame({ reasoning_content: '思考' }));
        controller.enqueue(frame({ reasoning_content: prompt, content: '答' }));
        controller.enqueue(frame({ content: '复' + prompt }));
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const a = await f.create(), b = await f.create();
  const [, second] = await Promise.all([f.start(a, '甲'), f.start(b, '乙')]);
  await Promise.all([a, b].map(id => until(() => f.snapshot(id), s => s.draft?.answer.length === 3)));
  const reconnect = await watch(f.server, a);
  try {
    const first = reconnect.frames[0]!;
    assert.equal(first.type, 'snapshot');
    assert.deepEqual(first.snapshot.draft, { answer: '答复甲', reasoning: '思考甲' });
    assert.deepEqual((await f.snapshot(b)).draft, { answer: '答复乙', reasoning: '思考乙' });
    assert.doesNotMatch(JSON.stringify(first.snapshot.events), /model\.delta|答复|思考/);
    await new AgentClient(f.server.url).cancelTurn(b, second.id);
    const cancelled = await f.settled(b);
    assert.equal(cancelled.turn?.status, 'cancelled');
    assert.equal(cancelled.draft, undefined);
    assert.doesNotMatch(JSON.stringify(cancelled), /答复乙|思考乙/);
    const stream = streams.get('甲')!;
    stream.enqueue(frame({ content: '完成' }, 'stop'));
    stream.enqueue(Buffer.from('data: [DONE]\n\n'));
    stream.close();
    const done = await f.settled(a);
    assert.equal(done.draft, undefined);
    assert.equal(eventMessages(done.events).at(-1)?.content, '答复甲完成');
    await until(() => reconnect.frames, frames => frames.some(f => f.type === 'state' && f.turn?.status === 'completed'));
    assert.deepEqual(reconnect.frames.flatMap(f => f.type === 'event' && f.event.type === 'model.delta' ? [f.event.text] : []), ['完成']);
  } finally { await reconnect.close(); }
  await f.start(b, '丙');
  await until(() => f.snapshot(b), s => s.draft?.reasoning === '思考丙');
  await f.restart();
  assert.doesNotMatch(JSON.stringify(await f.snapshot(b)), /答复[乙丙]|思考[乙丙]/);
});

test('agent-server: a failed model leaves a recoverable session and reports failure', async t => {
  let first = true;
  const provider: Provider = { name: 'test:fail', async complete() { if (first) { first = false; throw new Error('fixture failure'); } return { content: 'recovered', reasoningContent: 'returned reasoning text', responseItems: [{ encrypted_content: 'private encrypted item' }] }; } };
  const f = await fixture(t, { provider }), id = await f.create();
  await f.start(id, 'start');
  const failed = await f.settled(id); assert.equal(failed.turn?.status, 'failed'); assert.match(failed.turn?.error ?? '', /fixture failure/);
  await f.start(id, 'continue');
  const result = await f.settled(id); assert.equal(result.turn?.status, 'completed');
  const wire = JSON.stringify(result);
  assert.match(wire, /returned reasoning text/);
  assert.doesNotMatch(wire, /private encrypted item|responseItems|instructions\.snapshot/);
});

test('agent-server: returned reasoning accompanies tool calls and survives SSE reconnect and restart', async t => {
  const reasoning = '<script>fixture</script>\nRead the file before answering.';
  const provider: Provider = { name: 'test:reasoning', async complete(messages) {
    if (messages.at(-1)?.role === 'tool') return { content: 'done', reasoningContent: '   ' };
    return { content: '', reasoningContent: reasoning, responseItems: [{ type: 'reasoning', encrypted_content: 'opaque-state' }],
      toolCalls: [{ id: 'reasoning-read', name: 'read_file', arguments: '{"path":"hello.txt"}' }] };
  } };
  const f = await fixture(t, { provider }), id = await f.create();
  await writeFile(join(f.root, 'hello.txt'), 'hello');
  const stream = await watch(f.server, id);
  t.after(() => stream.close());
  await f.start(id, 'read');
  const result = await f.settled(id);
  assert.equal(result.turn?.status, 'completed');
  const thinking = result.events.filter(e => e.type === 'message' && (e.message as { reasoningContent?: string }).reasoningContent);
  assert.equal(thinking.length, 1);
  assert.deepEqual((thinking[0]!.message as { content: string; reasoningContent: string }).reasoningContent, reasoning);
  await until(() => stream.frames, frames => frames.some(frame => frame.type === 'event' && frame.event.type === 'message' && (frame.event.message as { reasoningContent?: string }).reasoningContent === reasoning));
  assert.doesNotMatch(JSON.stringify(result), /opaque-state|responseItems|instructions\.snapshot/);
  await stream.close();
  await f.restart();
  const restored = await f.snapshot(id);
  assert.deepEqual(restored.events, result.events);
  const reconnect = await watch(f.server, id);
  try {
    assert.deepEqual((reconnect.frames[0] as Extract<ServerFrame, { type: 'snapshot' }>).snapshot.events, restored.events);
  } finally { await reconnect.close(); }
});

test('agent-server: failures before runTurn emits are observable and do not leave a busy owner', async t => {
  const f = await fixture(t), id = await f.create();
  const lock = SessionStore.open(f.options.home, { id, workspace: f.root, provider: 'demo:v1' });
  t.after(() => lock.close());
  await f.start(id, '/files');
  const result = await f.settled(id); assert.equal(result.turn?.status, 'failed'); assert.match(result.turn?.error ?? '', /locked/);
  lock.close();
  await f.start(id, '/files');
  assert.equal((await f.settled(id)).turn?.status, 'completed');
});

test('agent-server: disconnect never cancels, but closing the server cancels its model request', async t => {
  let aborted = false;
  const provider: Provider = { name: 'test:wait', async complete(_m, _t, signal) { return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true }); }); } };
  const f = await fixture(t, { provider }), id = await f.create(), stream = await watch(f.server, id);
  await f.start(id, 'wait');
  await until(() => f.snapshot(id), s => s.events.some(e => e.type === 'model.start'));
  await stream.close(); assert.equal(aborted, false); assert.equal((await f.snapshot(id)).turn?.status, 'running');
  await f.server.close(); assert.equal(aborted, true);
});

test('agent-server: local clients connect directly, cross-origin API access is denied and inputs are validated', async t => {
  const f = await fixture(t), id = await f.create();
  assert.equal((await fetch(f.server.url + '/api/v1/info')).status, 200);
  assert.equal(await new Promise<number | undefined>((resolve, reject) => { const req = httpRequest(f.server.url + '/api/v1/info', { headers: { Host: 'attacker.example' } }, res => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); req.end(); }), 403);
  assert.equal((await f.request('/info', undefined, { Origin: 'https://attacker.example' })).status, 403);
  assert.equal((await f.request('/info', undefined, { Origin: f.server.url, 'Sec-Fetch-Site': 'same-origin' })).status, 200);
  assert.equal((await f.request('/sessions', {}, { Origin: 'null' })).status, 403);
  assert.equal((await f.request('/sessions', {}, { 'Sec-Fetch-Site': 'same-site' })).status, 403);
  assert.equal((await f.request(`/sessions/${id}/events`, undefined, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await (await f.request('/sessions')).json()).sessions.length, 1);
  assert.equal((await f.request('/sessions', {}, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await f.request('/sessions', { config: { approval: 'full-auto' } })).status, 400);
  assert.equal((await f.request(`/sessions/${id}/turns`, { message: '' })).status, 400);
  assert.equal((await f.request(`/sessions/${id}/turns`, { message: 'a'.repeat(32_001) })).status, 400);
  assert.equal((await f.request(`/sessions/${id}/turns`, { message: 'a'.repeat(128_001) })).status, 413);
  assert.equal((await f.request('/sessions/missing')).status, 404);
  assert.equal((await f.request('/sessions/%2f')).status, 400);
  assert.equal((await fetch(f.server.url + '/.env')).status, 404);
  assert.equal((await fetch(f.server.url + '/src/server/server.ts')).status, 404);
  const info = await (await f.request('/info')).json();
  assert.deepEqual(Object.keys(info).sort(), ['approval', 'mode', 'model', 'provider', 'requestTimeoutMs', 'shellEnabled', 'turnTimeoutMs', 'version', 'workspace']);
});

test('agent-server: sessions from another workspace/provider are not exposed', async t => {
  const f = await fixture(t), id = await f.create();
  const other = SessionStore.open(f.options.home, { id: 'other', workspace: f.root, provider: 'different-model' }); other.close();
  assert.equal((await f.request('/sessions/other')).status, 409);
  assert.deepEqual((await (await f.request('/sessions')).json()).sessions.map((s: { id: string }) => s.id), [id]);
});

test('agent-server: timeout settings persist only allowed fields without exposing credentials', async t => {
  const f = await fixture(t), path = join(f.root, '.env');
  await writeFile(path, '# Keep provider settings\nKRAKEN_API_KEY=fixture-secret\nKRAKEN_MODEL=example\n');
  const limits = { requestTimeoutMs: 180_000, turnTimeoutMs: 10_800_000 };
  const fallback = { ...limits, approval: 'ask', reasoningEffort: 'auto', contextCompactRatio: 0.8, contextWindowTokens: null,
    contextBudget: { source: 'fallback', thresholdChars: defaults.contextChars } };
  assert.deepEqual(await (await f.request('/settings', limits)).json(), fallback);
  const saved = await readFile(path, 'utf8');
  assert.match(saved, /# Keep provider settings\nKRAKEN_API_KEY=fixture-secret\nKRAKEN_MODEL=example\n/);
  assert.match(saved, /KRAKEN_TURN_TIMEOUT_MS=10800000/);
  assert.deepEqual(await (await f.request('/settings')).json(), fallback);
  assert.equal((await (await f.request('/info')).json()).turnTimeoutMs, limits.turnTimeoutMs);
  assert.doesNotMatch(JSON.stringify(await (await f.request('/settings')).json()), /fixture-secret|KRAKEN_API_KEY/);
  for (const input of [{ ...limits, turnTimeoutMs: 10_800_001 }, { ...limits, requestTimeoutMs: '180000' }, { ...limits, apiKey: 'forbidden' }, { requestTimeoutMs: 1 }, { approval: 'unknown' }, {}]) {
    assert.equal((await f.request('/settings', input)).status, 400);
  }
  assert.equal(await readFile(path, 'utf8'), saved);
  const manual = { ...limits, contextWindowTokens: 32_000, contextCompactRatio: 0.7 };
  assert.deepEqual(await (await f.request('/settings', manual)).json(), {
    ...manual, approval: 'ask', reasoningEffort: 'auto', contextBudget: { source: 'manual', windowTokens: 32_000, thresholdTokens: 22_400 },
  });
  assert.equal((await f.request('/settings', { ...manual, contextCompactRatio: 1 })).status, 400);
  assert.match(await readFile(path, 'utf8'), /KRAKEN_CONTEXT_COMPACT_RATIO=0\.7/);
  const client = new AgentClient(f.server.url);
  const tuned = await client.updateSettings({ reasoningEffort: 'high', contextWindowTokens: 1_000_001, contextCompactRatio: 0.8 });
  assert.deepEqual(tuned.contextBudget, { source: 'manual', windowTokens: 1_000_001, thresholdTokens: 800_000 });
  assert.equal((await client.settings()).reasoningEffort, 'high');
  assert.match(await readFile(path, 'utf8'), /KRAKEN_REASONING_EFFORT=high/);
  assert.equal((await f.request('/settings', { reasoningEffort: 'ultra' })).status, 400);
  await client.updateSettings(manual);
  const reviewed = await client.updateSettings({ approval: 'auto-review' });
  assert.equal(reviewed.approval, 'auto-review');
  assert.equal(reviewed.contextWindowTokens, 32_000);
  assert.equal((await client.info()).approval, 'auto-review');
  assert.match(await readFile(path, 'utf8'), /KRAKEN_APPROVAL=auto-review/);
  assert.equal((await client.updateSettings({ ...manual, contextWindowTokens: null })).approval, 'auto-review');
  assert.match(await readFile(path, 'utf8'), /KRAKEN_CONTEXT_WINDOW_TOKENS=auto/);
});

test('agent-server: changing approval while a turn waits affects the next turn', async t => {
  const f = await fixture(t, { provider: patchProvider() }), id = await f.create();
  const client = new AgentClient(f.server.url);
  await f.start(id, 'first patch');
  const pending = (await until(() => f.snapshot(id), s => s.approvals.length === 1)).approvals[0]!;
  await client.updateSettings({ approval: 'full-auto' });
  assert.deepEqual((await f.snapshot(id)).approvals, [pending]);
  await client.approve(id, pending.id, false);
  assert.match(eventMessages((await f.settled(id)).events).at(-1)!.content, /User denied/);
  await f.start(id, 'second patch');
  const result = await f.settled(id);
  assert.equal(result.turn?.status, 'completed');
  assert.deepEqual(result.events.filter(e => e.type === 'turn.started').map(e => e.approval), ['ask', 'full-auto']);
  assert.equal(await readFile(join(f.root, 'created.txt'), 'utf8'), 'approved\n');
});

test('agent-server: new timeout settings apply to the next turn, not an active one', async t => {
  const provider: Provider = { name: 'test:settings', complete(_m, _t, signal) {
    return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
  } };
  const f = await fixture(t, { config: { ...defaults, turnTimeoutMs: 5000 }, provider }), id = await f.create();
  const first = await f.start(id, 'wait');
  await until(() => f.snapshot(id), snapshot => snapshot.events.some(event => event.type === 'model.start'));
  assert.equal((await f.request('/settings', { requestTimeoutMs: 180_000, turnTimeoutMs: 30 })).status, 200);
  await delay(60);
  assert.equal((await f.snapshot(id)).turn?.status, 'running');
  await f.request(`/sessions/${id}/turns/${first.id}/cancel`, {});
  assert.equal((await f.settled(id)).turn?.status, 'cancelled');
  await f.start(id, 'next');
  const result = await f.settled(id);
  assert.equal(result.turn?.status, 'failed');
  assert.match(result.turn?.error ?? '', /整轮任务超时/);
});

// The test controls the real child with a file latch. Its output can only reach the
// model after the latch is released; watching the job must never launch the command again.
function startLatchedJob(onExit: 'resume' | 'record' = 'resume') {
  const command = 'echo launch >> launches; while [ ! -f release ]; do sleep 0.03; done; cat release; exit 7';
  return { content: '', toolCalls: [{ id: 'launch-job', name: 'shell',
    arguments: JSON.stringify({ command, yield_ms: 0, timeout_ms: 20_000, on_exit: onExit }) }] };
}
function completionMessages(snapshot: SessionSnapshot): Message[] {
  return snapshot.events.filter(event => event.type === 'message').map(event => event.message as Message).filter(message => !!message.jobResult);
}
function gate() {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { release, wait: (signal: AbortSignal) => Promise.race([waiting, delay(5000, undefined, { signal, ref: false })]) };
}

for (const mode of ['reference', 'learner'] as const) {
  for (const explicitWait of [false, true]) {
    test(`agent-server (${mode}): background completion reaches active model exactly once (wait_job=${explicitWait})`, async t => {
      const draft = gate(), requests: Message[][] = [];
      const provider: Provider = { name: 'test:job-active', async complete(messages, _tools, signal) {
        validateHistory(messages);
        requests.push([...messages]);
        const last = messages.at(-1)!;
        if (last.jobResult) return { content: 'processed the exit' };
        if (last.role === 'user') return startLatchedJob();
        assert.equal(last.role, 'tool');
        const result = JSON.parse(last.content).result;
        assert.equal(result.status, 'running');
        if (explicitWait) return { content: '', toolCalls: [{ id: 'poll', name: 'wait_job',
          arguments: JSON.stringify({ job_id: result.job_id, wait_ms: 10_000 }) }] };
        await draft.wait(signal);
        return { content: 'draft before completion' };
      } };
      const f = await fixture(t, { provider, allowShell: true, config: { ...defaults, mode, approval: 'full-auto' } });
      const id = await f.create(), first = await f.start(id, 'launch and inspect the result');
      await until(() => f.snapshot(id), snapshot => explicitWait
        ? snapshot.events.some(event => event.type === 'tool.start' && event.name === 'wait_job')
        : requests.length === 2);
      await writeFile(join(f.root, 'release'), 'stderr-or-stdout-marker');
      await until(() => f.snapshot(id), snapshot => snapshot.jobs?.[0]?.status === 'failed');
      draft.release();
      const settled = await f.settled(id), results = completionMessages(settled);
      assert.equal(settled.turn?.status, 'completed');
      assert.equal(settled.turn.id, first.id);
      assert.equal(requests.length, 3);
      assert.equal(settled.events.filter(event => event.type === 'turn.started').length, 1);
      assert.equal(results.length, 1);
      assert.equal(results[0]!.role, explicitWait ? 'tool' : 'user');
      assert.equal(results[0]!.jobResult, settled.jobs![0]!.job_id);
      assert.match(requests[2]!.at(-1)!.content, /stderr-or-stdout-marker/);
      assert.equal(settled.jobs![0]!.exit_code, 7);
      assert.equal(await readFile(join(f.root, 'launches'), 'utf8'), 'launch\n');
    });
  }
}

test('agent-server: a disconnected session wakes while another session is still running', async t => {
  const otherTurn = gate(), wake = gate(), requests: Message[][] = [];
  const provider: Provider = { name: 'test:job-idle', async complete(messages, _tools, signal) {
    validateHistory(messages);
    requests.push([...messages]);
    const last = messages.at(-1)!;
    if (last.content === 'other work') { await otherTurn.wait(signal); return { content: 'other done' }; }
    if (last.jobResult) {
      await wake.wait(signal);
      return { content: 'inspected the completed job' };
    }
    return last.role === 'tool' ? { content: 'waiting for the job' } : startLatchedJob();
  } };
  const f = await fixture(t, { provider, allowShell: true, config: { ...defaults, approval: 'full-auto' } });
  const owner = await f.create(), other = await f.create();
  const stream = await watch(f.server, owner);
  try {
    await f.start(owner, 'inspect this job when it finishes');
    await until(() => stream.frames, frames => frames.some(frame => frame.type === 'jobs' && frame.jobs.some(job => job.status === 'running')));
  } finally { await stream.close(); }
  const original = await f.settled(owner);
  await f.start(other, 'other work');
  await until(() => requests.length, count => count === 3);
  await writeFile(join(f.root, 'release'), 'terminal-payload');
  await until(() => requests.length, count => count === 4);
  const waiting = await f.snapshot(owner);
  assert.equal(waiting.jobs?.[0]?.status, 'failed');
  assert.equal(waiting.turn?.status, 'running');
  assert.notEqual(waiting.turn?.id, original.turn!.id);
  const tooLate = await f.request(`/sessions/${owner}/jobs/${waiting.jobs![0]!.job_id}/cancel`, {});
  assert.equal(tooLate.status, 409);
  assert.equal((await tooLate.json()).error.code, 'wake_started');
  wake.release();
  const woke = await until(() => f.snapshot(owner), snapshot => snapshot.turn?.status === 'completed' && snapshot.turn.id !== original.turn!.id);
  assert.equal((await f.snapshot(other)).turn?.status, 'running');
  otherTurn.release();
  assert.equal((await f.settled(other)).turn?.status, 'completed');
  const starts = woke.events.filter(event => event.type === 'turn.started');
  assert.equal(starts.length, 2);
  assert.equal(starts[1]!.trigger, 'job');
  assert.equal(starts[1]!.originTurnId, original.turn!.id);
  assert.equal(completionMessages(woke).length, 1);
  assert.equal(requests.length, 4);
  assert.match(requests[3]!.at(-1)!.content, /terminal-payload/);
  assert.ok(requests[3]!.some(message => message.content === 'inspect this job when it finishes'));
  assert.ok(requests[3]!.every(message => message.content !== 'other work'));
  const reconnected = await watch(f.server, owner);
  try {
    const frame = reconnected.frames[0];
    assert.ok(frame?.type === 'snapshot');
    assert.deepEqual(frame.snapshot.jobs, woke.jobs);
  } finally { await reconnected.close(); }
  await f.restart();
  assert.equal((await f.snapshot(owner)).turn?.id, woke.turn!.id);
  assert.equal(requests.length, 4);
  assert.equal(await readFile(join(f.root, 'launches'), 'utf8'), 'launch\n');
});

for (const disposition of ['record', 'cancel job', 'cancel turn', 'shutdown'] as const) {
  test(`agent-server: ${disposition} leaves a queryable job and no automatic follow-up`, async t => {
    const hold = gate();
    let requests = 0;
    const provider: Provider = { name: 'test:job-terminal', async complete(messages, _tools, signal) {
      ++requests;
      const last = messages.at(-1)!;
      if (last.role === 'tool') {
        if (disposition === 'cancel turn') await hold.wait(signal);
        return { content: 'job submitted' };
      }
      return startLatchedJob(disposition === 'record' ? 'record' : 'resume');
    } };
    const f = await fixture(t, { provider, allowShell: true, config: { ...defaults, approval: 'full-auto' } });
    const id = await f.create(), turn = await f.start(id, 'start background work');
    await until(() => requests, count => count === 2);
    if (disposition !== 'cancel turn') await f.settled(id);
    const job = (await f.snapshot(id)).jobs![0]!;
    if (disposition === 'cancel turn') assert.equal((await f.request(`/sessions/${id}/turns/${turn.id}/cancel`, {})).status, 200);
    if (disposition === 'cancel job') {
      const other = await f.create();
      assert.equal((await f.request(`/sessions/${other}/jobs/${job.job_id}/cancel`, {})).status, 409);
      assert.equal((await f.request(`/sessions/${id}/jobs/${job.job_id}/cancel`, {})).status, 200);
    }
    if (disposition === 'shutdown') await f.restart();
    await writeFile(join(f.root, 'release'), 'exit-data');
    await until(() => f.snapshot(id), snapshot => snapshot.jobs?.[0]?.status === (disposition === 'record' ? 'failed' : 'cancelled'));
    if (disposition !== 'shutdown') await f.restart();
    const end = await f.snapshot(id);
    assert.equal(end.jobs![0]!.job_id, job.job_id);
    assert.equal(end.jobs![0]!.status, disposition === 'record' ? 'failed' : 'cancelled');
    assert.equal(end.events.filter(event => event.type === 'turn.started').length, 1);
    assert.equal(completionMessages(end).length, 0);
    assert.equal(requests, 2);
  });
}

test('Web session management archives, reconnects, restores and requires explicit permanent deletion', async t => {
  const f = await fixture(t);
  const client = new AgentClient(f.server.url);
  const id = await f.create(), other = await f.create();
  await client.startTurn(id, '/ask');
  const waiting = await until(() => client.session(id), session => !!session.questions?.length);
  await assert.rejects(client.archiveSession(id), { status: 409, code: 'session_busy' });
  await assert.rejects(client.deleteSession(id), { status: 409, code: 'session_busy' });
  await client.answerQuestion(id, waiting.questions![0]!.id, null);
  const original = await f.settled(id);
  const stream = await fetch(f.server.url + '/api/v1/sessions/' + id + '/events', { signal: AbortSignal.timeout(5000) });
  const ended = stream.text();
  await client.archiveSession(id);
  assert.match(await ended, /"type":"snapshot"/); // Other tabs must not retain an orphaned SSE connection.
  assert.deepEqual((await client.sessions()).map(s => s.id), [other]);
  assert.deepEqual(await client.archives(), [original.session]);
  await assert.rejects(client.session(id), { status: 404 });
  await client.restoreSession(id);
  assert.deepEqual(await client.session(id), original);
  assert.deepEqual(await client.archives(), []);
  for (const body of [{}, { confirm: 'yes' }, { confirm: true, id: other }]) {
    assert.equal((await f.request('/sessions/' + id + '/delete', body)).status, 400);
  }
  await client.archiveSession(id);
  await client.deleteSession(id);
  assert.deepEqual(await client.archives(), []);
  assert.deepEqual((await client.sessions()).map(s => s.id), [other]);
  await client.deleteSession(other);
  assert.deepEqual(await client.sessions(), []);
});

test('Web previews only project images with validated bytes and same-origin JSON requests', async t => {
  const f = await fixture(t);
  const module = await fetch(f.server.url + '/images.js');
  assert.equal(module.status, 200);
  assert.match(module.headers.get('content-type')!, /javascript/);
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const file = 'sample image.png';
  await writeFile(join(f.root, file), bytes);
  await writeFile(join(f.root, '.env'), bytes);
  await writeFile(join(f.root, 'fake.png'), 'not-an-image');
  for (const path of [file, join(f.root, file)]) {
    const result = await f.request('/images', { path });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await result.json(), { data: 'data:image/png;base64,' + bytes.toString('base64') });
  }
  assert.equal((await f.request('/images', { path: file }, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await f.request('/images', { path: file, outsideApproved: true })).status, 400);
  assert.equal((await f.request('/images', { path: 42 })).status, 400);
  assert.equal((await f.request('/images', { path: join(tmpdir(), 'not-in-workspace.png') })).status, 403);
  for (const path of ['../outside.jpg', '.env', 'fake.png', 'https://other.example/logo.jpg']) {
    const result = await f.request('/images', { path });
    assert.equal(result.status, 404);
    assert.ok(!(await result.text()).includes(f.root));
  }
  const id = await f.create();
  await f.start(id, '/image ' + file);
  const snapshot = await f.settled(id);
  assert.equal(snapshot.turn?.status, 'completed');
  assert.match(JSON.stringify(snapshot.events), /show_image/);
  assert.doesNotMatch(JSON.stringify(snapshot.events), /data:image/);
});

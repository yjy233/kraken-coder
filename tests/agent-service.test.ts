import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { Server } from 'node:net';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { defaults } from '../src/config.js';
import type { Message, Provider } from '../src/core/types.js';
import { SessionStore } from '../src/session/store.js';
import { ShellJobs } from '../src/tools/jobs.js';
import { rememberCommandRule } from '../src/permissions/command-rules.js';
import { createAgentService, type AgentService, type AgentServiceOptions, type SessionActivity } from '../src/server/agent-service.js';
import type { ServerFrame } from '../src/server/protocol.js';

async function setup(t: TestContext, overrides: Partial<AgentServiceOptions> = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'kraken-service-')));
  const workspace = join(dir, 'project'), home = join(dir, 'data');
  await mkdir(workspace);
  const activity: SessionActivity[][] = [];
  const options: AgentServiceOptions = {
    workspace, home, config: { ...defaults }, isolated: true,
    onActivity() { activity.push(service.activity()); }, ...overrides,
  };
  const service = await createAgentService(options);
  t.after(async () => { await service.close(); await rm(dir, { recursive: true, force: true }); });
  const { id } = await service.createSession();
  return { service, id, dir, workspace, options, activity };
}
async function until(condition: () => boolean) {
  const end = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() >= end) throw new Error('Timed out waiting for agent activity');
    await delay(10);
  }
}
async function approval(service: AgentService, id: string) {
  await until(() => service.activity().some(item => item.sessionId === id && item.approvals === 1));
  return (await service.session(id)).approvals[0]!;
}
const patch = '*** Begin Patch\n*** Update File: note.txt\n@@\n-before\n+after\n*** End Patch';
function singleTool(name: string, args: object): Provider {
  let next = 0;
  return { name: 'test:service', async complete(messages) {
    const last = messages.at(-1)!;
    return last.role === 'tool' ? { content: last.content } : {
      content: '', responseItems: [{ private: 'internal-provider-data' }],
      toolCalls: [{ id: 'call-' + ++next, name, arguments: JSON.stringify(args) }],
    };
  } };
}

test('agent service reads a file and recovers history without a listening socket or fetch', async t => {
  const listen = t.mock.method(Server.prototype, 'listen', () => { throw new Error('Unexpected TCP listener'); });
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });
  const { service, id, workspace, options } = await setup(t);
  await writeFile(join(workspace, 'hello.txt'), 'local-marker');
  assert.equal((await service.info()).workspace, workspace);
  assert.equal((await service.sessions())[0]?.id, id);
  const frames: ServerFrame[] = [];
  const unsubscribe = service.subscribe(id, frame => frames.push(frame));
  assert.equal(frames[0]?.type, 'snapshot');
  const { id: turnId } = await service.startTurn(id, '/read hello.txt');
  await until(() => !service.activity().length);
  assert.ok(frames.some(f => f.type === 'event' && f.turnId === turnId && f.event.type === 'turn.completed'
    && String(f.event.answer).includes('local-marker')));
  assert.doesNotMatch(JSON.stringify(frames), /instructions\.snapshot/);
  unsubscribe();
  await Promise.all([service.close(), service.close()]);
  await assert.rejects(service.startTurn(id, 'more'), { status: 503, code: 'stopping' });
  const reopened = await createAgentService(options);
  try {
    const snapshot = await reopened.session(id);
    assert.deepEqual(snapshot.turn, { id: turnId, status: 'completed' });
    assert.match(JSON.stringify(snapshot.events), /local-marker/);
    assert.equal(listen.mock.callCount(), 0);
    assert.equal(fetch.mock.callCount(), 0);
  } finally { await reopened.close(); }
});

for (const outcome of ['approve', 'deny', 'conflict'] as const) {
  test('agent service: disconnected patch review, ' + outcome, async t => {
    const { service, id, workspace, activity } = await setup(t, { provider: singleTool('apply_patch', { patch }) });
    const file = join(workspace, 'note.txt');
    await writeFile(file, 'before\n');
    const frames: ServerFrame[] = [];
    const off = service.subscribe(id, frame => frames.push(frame));
    const accepted = await service.startTurn(id, 'update note');
    off();
    const count = frames.length;
    const request = await approval(service, id);
    assert.equal(request.preview, patch);
    assert.equal(request.turnId, accepted.id);
    assert.equal(frames.length, count);
    assert.equal(await readFile(file, 'utf8'), 'before\n');
    const resumed: ServerFrame[] = [];
    service.subscribe(id, frame => resumed.push(frame));
    const first = resumed[0];
    assert.equal(first?.type, 'snapshot');
    assert.deepEqual(first.snapshot.approvals, [request]);
    // A view cannot forge approval metadata, bypass the workspace owner or corrupt other subscriptions.
    first.snapshot.approvals[0]!.commandPrefix = 'pwd';
    first.snapshot.turn!.status = 'cancelled';
    await assert.rejects(service.approve(id, request.id, true, true), { code: 'invalid_approval' });
    assert.equal((await service.session(id)).turn?.status, 'running');
    if (outcome === 'conflict') await writeFile(file, 'external edit\n');
    await service.approve(id, request.id, outcome !== 'deny');
    await assert.rejects(service.approve(id, request.id, true), { status: 409, code: 'stale_approval' });
    await until(() => !service.activity().length);
    const { events } = await service.session(id);
    assert.doesNotMatch(JSON.stringify(events), /instructions\.snapshot|internal-provider-data/);
    assert.equal(events.filter(e => e.type === 'files.changed').length, outcome === 'approve' ? 1 : 0);
    if (outcome === 'conflict') assert.match(JSON.stringify(events), /File changed since patch preview/);
    assert.equal(await readFile(file, 'utf8'), outcome === 'approve' ? 'after\n' : outcome === 'deny' ? 'before\n' : 'external edit\n');
    assert.ok(activity.some(items => items[0]?.approvals === 1));
    assert.deepEqual(activity.at(-1), []);
  });
}

test('isolated sessions ignore stored command grants, offer no prefix and cannot change the project environment', async t => {
  const { service, id, workspace, dir } = await setup(t, { provider: singleTool('shell', { command: 'pwd' }), allowShell: true });
  const user = { ...os.userInfo(), homedir: dir };
  const mock = t.mock.method(os, 'userInfo', () => user);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  await rememberCommandRule(workspace, 'pwd');
  await writeFile(join(workspace, '.env'), 'KRAKEN_APPROVAL=ask\n');
  await assert.rejects(service.updateSettings({ approval: 'full-auto' }), { code: 'settings_managed' });
  await assert.rejects(service.saveModelSelection({ provider: 'openrouter', model: 'fake' }), { code: 'settings_managed' });
  assert.equal(await readFile(join(workspace, '.env'), 'utf8'), 'KRAKEN_APPROVAL=ask\n');
  await service.startTurn(id, 'run pwd');
  const pending = await approval(service, id);
  assert.equal(pending.commandPrefix, undefined);
  await assert.rejects(service.approve(id, pending.id, true, true), { code: 'invalid_approval' });
  await service.approve(id, pending.id, false);
  await until(() => !service.activity().length);
  const snapshot = await service.session(id);
  assert.doesNotMatch(JSON.stringify(snapshot), /commandPrefix/);
  assert.equal(snapshot.events.findLast(e => e.type === 'approval.result')?.source, 'user');
});

test('parallel sessions own their approvals and follow-ups independently, shutdown releases both', async t => {
  const { service, id, options } = await setup(t, { provider: singleTool('shell', { command: 'pwd' }), allowShell: true });
  const other = await service.createSession();
  const [accepted, second] = await Promise.all([service.startTurn(id, 'wait'), service.startTurn(other.id, 'also wait')]);
  const [request, pending] = await Promise.all([approval(service, id), approval(service, other.id)]);
  assert.notEqual(accepted.id, second.id);
  assert.equal(service.activity().filter(a => a.running && a.approvals === 1).length, 2);
  await assert.rejects(service.startTurn(id, 'duplicate'), { status: 409, code: 'turn_busy' });
  await assert.rejects(service.approve(other.id, request.id, true), { code: 'stale_approval' });
  await assert.rejects(service.cancelTurn(other.id, accepted.id), { code: 'stale_turn' });
  await assert.rejects(service.queueInput(id, second.id, 'steer', 'wrong session'), { code: 'stale_turn' });
  await assert.rejects(service.queueInput(id, accepted.id, 'unknown', 'hello'), { code: 'invalid_input_kind' });
  await assert.rejects(service.archiveSession(id), { code: 'session_busy' });
  await assert.rejects(service.deleteSession(id), { code: 'session_busy' });
  const queued = await service.queueInput(id, accepted.id, 'follow_up', 'next');
  await assert.rejects(service.resumeFollowUps(id), { code: 'turn_busy' });
  await service.cancelTurn(id, accepted.id);
  await until(() => service.activity().some(a => a.sessionId === id && !a.running));
  assert.deepEqual(service.activity(), [
    { sessionId: id, running: false, approvals: 0, inputs: 1, jobs: 0, wakePending: false },
    { sessionId: other.id, running: true, approvals: 1, inputs: 0, jobs: 0, wakePending: false },
  ]);
  assert.deepEqual((await service.session(other.id)).approvals, [pending]);
  assert.deepEqual((await service.session(id)).inputs, [queued]);
  await assert.rejects(service.archiveSession(id), { code: 'session_busy' });
  await assert.rejects(service.deleteSession(id), { code: 'session_busy' });
  await assert.rejects(service.approve(id, request.id, true), { code: 'stale_approval' });
  const next = await service.resumeFollowUps(id);
  assert.notEqual(next.id, accepted.id);
  await approval(service, id);
  const frames: ServerFrame[] = [];
  service.subscribe(id, value => frames.push(value));
  service.subscribe(other.id, value => frames.push(value));
  await Promise.all([service.close(), service.close()]);
  assert.deepEqual(service.activity(), []);
  for (const session of [id, other.id]) {
    assert.ok(frames.some(f => f.type === 'state' && f.sessionId === session && f.turn?.status === 'cancelled' && !f.approvals.length));
    SessionStore.open(options.home, { id: session, workspace: options.workspace, provider: 'test:service' }).close();
  }
});

test('simultaneous approvals recheck the patch against the latest workspace contents', async t => {
  const { service, id, workspace } = await setup(t, { provider: singleTool('apply_patch', { patch }) });
  const file = join(workspace, 'note.txt');
  await writeFile(file, 'before\n');
  const ids = [id, (await service.createSession()).id];
  await Promise.all(ids.map(session => service.startTurn(session, 'update note')));
  const pending = await Promise.all(ids.map(session => approval(service, session)));
  await Promise.all(ids.map((session, i) => service.approve(session, pending[i]!.id, true)));
  await until(() => !service.activity().length);
  const snapshots = await Promise.all(ids.map(session => service.session(session)));
  assert.equal(snapshots.flatMap(s => s.events).filter(e => e.type === 'files.changed').length, 1);
  assert.equal(snapshots.filter(s => JSON.stringify(s.events).includes('File changed since patch preview')).length, 1);
  assert.equal(await readFile(file, 'utf8'), 'after\n');
});

test('activity tracks running commands and pending wakes without any session subscription', async t => {
  const provider: Provider = { name: 'test:job', async complete(messages, _, signal) {
    const last = messages.at(-1)!;
    if (last.content === 'hold workspace') await delay(20_000, undefined, { signal });
    if (last.role === 'tool' || last.jobResult) return { content: last.jobResult ? 'resumed' : 'background' };
    const command = 'while [ ! -f release ]; do sleep 0.03; done; echo done';
    return { content: '', toolCalls: [{ id: 'job', name: 'shell',
      arguments: JSON.stringify({ command, yield_ms: 0, timeout_ms: 20_000, on_exit: 'resume' }) }] };
  } };
  const { service, workspace, id, activity, options } = await setup(t, { provider, config: { ...defaults, approval: 'full-auto' }, allowShell: true });
  const other = await service.createSession();
  await service.startTurn(id, 'start');
  await until(() => service.activity()[0]?.jobs === 1 && !service.activity()[0]?.running);
  await assert.rejects(service.deleteSession(id), { code: 'session_busy' });
  const held = await service.startTurn(other.id, 'hold workspace');
  await writeFile(join(workspace, 'release'), '');
  await until(() => !service.activity().some(row => row.sessionId === id));
  assert.ok(activity.some(rows => rows.some(row => row.sessionId === id && row.wakePending)));
  assert.deepEqual((await service.session(other.id)).turn, held);
  const finished = await service.session(id);
  assert.equal(finished.jobs?.[0]?.status, 'succeeded');
  assert.equal(finished.events.filter(e => e.type === 'turn.started' && e.trigger === 'job').length, 1);
  assert.equal(finished.events.findLast(e => e.type === 'turn.completed')?.answer, 'resumed');
  await service.archiveSession(id);
  await service.restoreSession(id);
  assert.deepEqual((await service.session(id)).jobs, finished.jobs);
  const history = new ShellJobs(workspace, options.home, () => {});
  assert.equal(history.list(id).length, 1);
  await service.deleteSession(id);
  assert.deepEqual(history.list(id), []);
  await service.cancelTurn(other.id, held.id);
  await until(() => !service.activity().length);
  assert.deepEqual(activity.at(-1), []);
});

test('isolated budget discovery, model calls and auto-review use only the endpoint credential supplied by the host', async t => {
  const previous = process.env.KRAKEN_API_KEY;
  process.env.KRAKEN_API_KEY = 'ambient-key';
  t.after(() => {
    if (previous === undefined) delete process.env.KRAKEN_API_KEY;
    else process.env.KRAKEN_API_KEY = previous;
  });
  const headers: [string, string | null][] = [];
  const model = 'mock-chat';
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization');
    if (String(url).endsWith('/models')) {
      headers.push(['models', auth]);
      return Response.json({ data: [{ id: model, context_length: 100_000 }] });
    }
    const body = JSON.parse(String(init?.body));
    const review = !body.tools;
    headers.push([review ? 'review' : 'chat', auth]);
    if (!review && body.messages.at(-1).role === 'user') {
      return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '', tool_calls: [
        { id: 'edit', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ patch }) } },
      ] } }] });
    }
    const content = review ? '{"decision":"deny"}' : 'finished';
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] });
  });
  for (const [index, apiKey] of ['host-key', null, undefined].entries()) {
    const config = { ...defaults, provider: 'compatible' as const, model, approval: 'auto-review' as const,
      baseUrl: 'https://desktop-agent.invalid/v' + index };
    const { service, id, workspace, options } = await setup(t, { config, apiKey });
    await writeFile(join(workspace, 'note.txt'), 'before\n');
    const frames: ServerFrame[] = [];
    service.subscribe(id, frame => frames.push(frame));
    assert.equal((await service.settings()).contextBudget.source, 'api');
    await service.startTurn(id, 'update note');
    await until(() => !service.activity().length);
    const expected = apiKey ? 'Bearer ' + apiKey : null;
    assert.deepEqual(headers.splice(0), [['models', expected], ['chat', expected], ['review', expected], ['chat', expected]]);
    const snapshot = await service.session(id);
    assert.equal(snapshot.turn?.status, 'completed');
    assert.equal(snapshot.events.findLast(e => e.type === 'approval.result')?.source, 'reviewer');
    const journal = await readFile(join(options.home, 'sessions', id + '.jsonl'), 'utf8');
    assert.doesNotMatch(JSON.stringify([frames, snapshot, journal]), /ambient-key|host-key/);
    assert.equal(await readFile(join(workspace, 'note.txt'), 'utf8'), 'before\n');
  }
});

test('archive survives restart, excludes stale sends and restores the exact journal; deletion removes only owned data', async t => {
  const { service, id, workspace, options } = await setup(t);
  const second = await service.createSession();
  await writeFile(join(workspace, 'notes.md'), 'TODO check this');
  await service.startTurn(id, '/agents');
  await until(() => !service.activity().length);
  const before = await service.session(id);
  assert.equal(before.turn?.status, 'completed');
  const children = join(options.home, 'agents', id);
  await access(children);
  const goal = join(options.home, 'goals', id + '.json');
  await mkdir(join(options.home, 'goals'), { recursive: true });
  await writeFile(goal, '{}');
  await service.archiveSession(id);
  assert.deepEqual(await service.sessions(), [second]);
  assert.deepEqual(await service.archives(), [before.session]);
  await assert.rejects(service.startTurn(id, 'stale client'), { code: 'unknown_session' });
  assert.throws(() => SessionStore.open(options.home, { id, workspace, provider: 'demo:v1' }), /archived/);
  await service.close();

  const next = await createAgentService(options);
  t.after(() => next.close());
  assert.deepEqual(await next.archives(), [before.session]);
  await next.restoreSession(id);
  assert.deepEqual(await next.session(id), before);
  assert.deepEqual(await next.archives(), []);
  await next.archiveSession(id);
  await next.deleteSession(id);
  await assert.rejects(access(children), { code: 'ENOENT' });
  await assert.rejects(access(goal), { code: 'ENOENT' });
  await assert.rejects(next.restoreSession(id));
  assert.deepEqual(await next.archives(), []);
  assert.deepEqual(await next.sessions(), [second]);
  await next.deleteSession(second.id);
  assert.deepEqual(await next.sessions(), []);
  assert.equal(await readFile(join(workspace, 'notes.md'), 'utf8'), 'TODO check this');
});

test('session mutations respect writer locks, ownership, journal identity and storage boundaries', async t => {
  const { service, id, workspace, options: { home } } = await setup(t);
  const lock = SessionStore.open(home, { id, workspace, provider: 'demo:v1' });
  try {
    await assert.rejects(service.archiveSession(id), /locked/);
    await assert.rejects(service.deleteSession(id), /locked/);
  } finally { lock.close(); }
  for (const invalid of ['..', '../sessions', 'x/y', '', 'x'.repeat(81)]) {
    await assert.rejects(service.deleteSession(invalid), { code: 'invalid_session' });
  }
  SessionStore.open(home, { id: 'other', workspace, provider: 'foreign-provider' }).close();
  SessionStore.open(home, { id: 'foreign', workspace: workspace + '-other', provider: 'demo:v1' }).close();
  const journal = await readFile(join(home, 'sessions', id + '.jsonl'));
  await writeFile(join(home, 'sessions', 'alias.jsonl'), journal);
  for (const target of ['other', 'foreign', 'alias']) {
    await assert.rejects(service.deleteSession(target), /different workspace/);
    await assert.rejects(service.archiveSession(target), /different workspace/);
  }
  const sentinel = join(workspace, id);
  await mkdir(sentinel);
  await writeFile(join(sentinel, 'keep'), 'untouched');
  await symlink(workspace, join(home, 'agents'), 'dir');
  await assert.rejects(service.deleteSession(id), /Invalid session storage/);
  assert.equal(await readFile(join(sentinel, 'keep'), 'utf8'), 'untouched');
  assert.equal((await service.session(id)).session.id, id);
});

test('parallel questions survive reconnect and resume only their own session with validated answers', async t => {
  const { service, id } = await setup(t, { config: { ...defaults, approval: 'read-only' } });
  const other = await service.createSession();
  const [turn, parallel] = await Promise.all([service.startTurn(id, '/ask'), service.startTurn(other.id, '/ask')]);
  await until(() => service.activity().filter(item => item.questions === 1).length === 2);
  const request = (await service.session(id)).questions![0]!;
  const secondRequest = (await service.session(other.id)).questions![0]!;
  assert.equal(request.turnId, turn.id);
  assert.equal(service.activity()[0]?.approvals, 0);
  request.questions[0]!.options![0]!.label = 'tampered';
  const frames: ServerFrame[] = [];
  const unsubscribe = service.subscribe(id, f => frames.push(f));
  const first = frames[0]!;
  assert.ok(first.type === 'snapshot');
  assert.equal(first.snapshot.questions![0]!.questions[0]!.options![0]!.label, '中文');
  await assert.rejects(service.approve(id, request.id, true), { code: 'stale_approval' });
  await assert.rejects(service.answerQuestion(other.id, request.id, null), { code: 'stale_question' });
  const multi = { selected: ['代码', '文档'], text: '说明' }, free = { selected: [], text: '自定义内容' };
  for (const bad of [undefined, [], {}, [free], ...[
    { selected: ['tampered'] }, { selected: ['中文', 'English'] }, { selected: ['中文'], text: 'extra' },
    { selected: [] }, { selected: [], text: '  ' }, { selected: [], text: 'x'.repeat(1001) }, { selected: ['中文'], approved: true },
  ].map(a => [a, multi, free]), [free, { selected: ['代码', '代码'] }, free], [free, multi, { selected: ['foo'] }]]) {
    await assert.rejects(service.answerQuestion(id, request.id, bad), { status: 400, code: 'invalid_answer' });
  }
  const answers = [{ selected: ['中文'] }, multi, free];
  await service.answerQuestion(id, request.id, answers);
  await assert.rejects(service.answerQuestion(id, request.id, null), { status: 409, code: 'stale_question' });
  await until(() => !service.activity().some(item => item.sessionId === id));
  unsubscribe();
  assert.deepEqual((await service.session(other.id)).turn, parallel);
  assert.deepEqual((await service.session(other.id)).questions, [secondRequest]);
  await service.answerQuestion(other.id, secondRequest.id, null);
  await until(() => !service.activity().length);
  assert.doesNotMatch(JSON.stringify((await service.session(other.id)).events), /自定义内容/);
  const snapshot = await service.session(id);
  assert.deepEqual(snapshot.turn, { id: turn.id, status: 'completed' });
  assert.ok(frames.some(f => f.type === 'state' && !f.questions?.length));
  assert.ok(snapshot.events.some(e => e.type === 'turn.completed' && String(e.answer).includes('中文；代码、文档、说明；自定义内容')));
  assert.ok(snapshot.events.some(e => e.type === 'message' && (e.message as Message).role === 'tool'
    && JSON.stringify(JSON.parse((e.message as Message).content).result.answers) === JSON.stringify(answers)));
});

for (const action of ['decline', 'cancel', 'close'] as const) {
  test(`question wait is released on ${action}`, async t => {
    const { service, id } = await setup(t);
    const turn = await service.startTurn(id, '/ask');
    await until(() => service.activity()[0]?.questions === 1);
    const request = (await service.session(id)).questions![0]!;
    if (action === 'close') return service.close();
    if (action === 'decline') await service.answerQuestion(id, request.id, null);
    else await service.cancelTurn(id, turn.id);
    await until(() => !service.activity().length);
    const snapshot = await service.session(id);
    assert.equal(snapshot.turn?.status, action === 'decline' ? 'completed' : 'cancelled');
    assert.ok(!snapshot.questions?.length);
    if (action === 'decline') assert.match(JSON.stringify(snapshot.events), /已跳过提问/);
    await assert.rejects(service.answerQuestion(id, request.id, null), { code: 'stale_question' });
  });
}

test('malformed question tools return errors without waiting for a human', async t => {
  const provider = singleTool('ask_user_question', { questions: [{ question: 'Which?', options: [{ label: 'a' }, { label: ' a ' }] }] });
  const { service, id } = await setup(t, { provider });
  await service.startTurn(id, 'test');
  await until(() => !service.activity().length);
  assert.match(JSON.stringify((await service.session(id)).events), /distinct nonempty/);
});

test('turn deadline withdraws pending questions and rejects late answers', async t => {
  const { service, id } = await setup(t, { config: { ...defaults, turnTimeoutMs: 1000 } });
  await service.startTurn(id, '/ask');
  await until(() => service.activity()[0]?.questions === 1);
  const request = (await service.session(id)).questions![0]!;
  await until(() => !service.activity().length);
  const snapshot = await service.session(id);
  assert.match(snapshot.turn?.error ?? '', /整轮任务超时/);
  assert.ok(!snapshot.questions?.length);
  await assert.rejects(service.answerQuestion(id, request.id, null), { code: 'stale_question' });
});

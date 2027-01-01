import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { defaults } from '../../src/config.js';
import type { Event } from '../../src/core/types.js';
import type { AgentInfo, AgentMail } from '../../src/runtime/types.js';
import { createAgentService } from '../../src/server/agent-service.js';
import type { ServerFrame } from '../../src/server/protocol.js';
import { ContextUsage } from '../renderer/ContextUsage.js';
import type { Settings } from '../shared.js';
import { AgentCard, AgentDetails } from '../renderer/AgentCard.js';
import { projectTimeline, receive, type Conversation, type Timeline } from '../renderer/session.js';
import type { Workspace } from '../renderer/useWorkspace.js';

const start = { type: 'turn.started', turnId: 'parent-turn' };
const agent: AgentInfo = {
  id: 'a', path: '/root/review', parentId: 'root', name: 'review', role: 'explorer',
  task: 'Review the files', status: 'running', turnId: 'review-turn', updatedAt: '2026-01-01',
};
const mail: AgentMail = {
  id: 'message-id', from: 'a', to: 'root', kind: 'result', text: 'Report', createdAt: agent.updatedAt, wake: false,
};
const tool = { type: 'agent.tool', agentId: agent.id, turnId: agent.turnId, name: 'search', callId: 'call', status: 'running' };
const state = (patch: Partial<AgentInfo> = {}) => ({ type: 'agent.state', agent: { ...agent, ...patch } });
const checkpoint = (agentMail: AgentMail) => ({ type: 'message', message: { role: 'user', content: agentMail.text, agentMail } });

function onlyCard(timeline: Timeline) {
  const cards = timeline.items.filter(item => item.kind === 'agents');
  assert.equal(cards.length, 1);
  return cards[0]!;
}

test('collaboration groups tools and mail, keeps errors and leaves all root tool receipts in the inspector', () => {
  const timeline = projectTimeline([
    start, { type: 'turn.input', content: '/agents' },
    { type: 'message', message: { role: 'user', content: '/agents' } },
    { type: 'tool.start', callId: 'spawn', name: 'spawn_agent' }, state(),
    { type: 'tool.end', callId: 'spawn', name: 'spawn_agent', ok: true },
    { type: 'tool.end', callId: 'failed', name: 'wait_agent', ok: false },
    { type: 'tool.end', callId: 'ordinary', name: 'read_file', ok: true },
    { type: 'agent.mail', mail }, checkpoint(mail), state({ status: 'completed', result: 'Report' }),
    { type: 'turn.completed' },
  ]);
  assert.deepEqual(timeline.items.map(row => row.kind), ['user', 'agents', 'tool', 'tool']);
  assert.deepEqual(timeline.tools.map(row => row.name), ['spawn_agent', 'wait_agent', 'read_file']);
  const run = onlyCard(timeline);
  assert.equal(run.agents.get('a')?.result, 'Report');
  assert.equal(run.mail.size, 1);
  assert.equal(run.path(mail.from), '/root/review');
  assert.equal(run.path(mail.to), '/root');
  assert.equal(run.received(mail), true);
});

test('delivery can cross root turns and never creates an empty task card or a human message', () => {
  const outgoing: AgentMail = { ...mail, id: 'out', from: 'root', to: 'a', kind: 'message' };
  const history: Event[] = [start, state({ status: 'completed' }), { type: 'agent.mail', mail },
    { type: 'agent.mail', mail: outgoing }, { type: 'turn.completed' }, { ...start, turnId: 'next' },
    checkpoint(outgoing), { type: 'agent.received', agentId: 'other', mailId: outgoing.id }];
  const queued = onlyCard(projectTimeline(history, 'next'));
  assert.equal(queued.received(outgoing), false);
  assert.equal(queued.received(mail), false);
  const timeline = projectTimeline([...history, checkpoint(mail),
    { type: 'agent.received', agentId: 'a', mailId: outgoing.id }], 'next');
  assert.equal(timeline.items.length, 1);
  const delivered = onlyCard(timeline);
  assert.equal(delivered.received(mail), true);
  assert.equal(delivered.received(outgoing), true);
  assert.equal(delivered.live, false);
});

test('a follow-up reuses the agent but keeps tools from separate child turns distinct', () => {
  const child = state({ id: 'b', name: 'nested', parentId: 'a', path: '/root/review/nested', status: 'completed' });
  const run = onlyCard(projectTimeline([start, child, state(), tool, { ...tool, status: 'failed' },
    state({ status: 'failed', result: 'No access' }), state({ turnId: 'next', task: 'Retry' }),
    { ...tool, turnId: 'next', status: 'completed' },
  ], start.turnId));
  const tree = run.tree();
  assert.equal(tree.length, 1);
  assert.equal(tree[0]?.agent.task, 'Retry');
  assert.equal(tree[0]?.children[0]?.agent.path, '/root/review/nested');
  assert.deepEqual([...run.tools.values()].map(row => row.status), ['failed', 'completed']);
  const [first, second] = run.executions('a');
  assert.equal(first?.agent.result, 'No access');
  assert.equal(first?.tools[0]?.status, 'failed');
  assert.equal(second?.agent.task, 'Retry');
  assert.equal(second?.agent.result, undefined);
  assert.equal(second?.tools[0]?.status, 'completed');
});

test('an interrupted activation retains its original task and cannot inherit the follow-up result', () => {
  const followup = { turnId: 'second-activation', task: 'Follow up' };
  const run = onlyCard(projectTimeline([start, state(), tool, state({ status: 'waiting' }),
    state(followup), state({ ...followup, status: 'completed', result: 'Done' })]));
  const turns = run.executions(agent.id);
  assert.deepEqual(turns.map(entry => entry.agent.status), ['interrupted', 'completed']);
  assert.equal(turns[0]?.agent.task, agent.task);
  assert.equal(turns[0]?.agent.result, undefined);
  assert.equal(turns[0]?.tools[0]?.status, 'interrupted');
  assert.equal(turns[1]?.tools.length, 0);
  assert.equal(turns[1]?.agent.result, 'Done');
});

test('running and waiting agents lose controls and become interrupted after a crash or terminal frame', () => {
  const events = [start, state({ status: 'waiting' }), tool, state({ id: 'b', name: 'idle', status: 'completed' }),
    state({ id: 'c', name: 'closed', status: 'closed' }), state({ id: 'd', name: 'running' })];
  function render(timeline: Timeline, offline = false) {
    return renderToStaticMarkup(createElement(AgentCard, {
      run: onlyCard(timeline), workspace: { busy: [], offline, opening: false } as unknown as Workspace,
    }));
  }
  const current = projectTimeline(events, start.turnId);
  const markup = render(current);
  assert.match(markup, /等消息/);
  assert.equal(markup.match(/发消息/g)?.length, 2);
  assert.equal(markup.match(/唤醒/g)?.length, 1);
  assert.equal(markup.match(/停止/g)?.length, 2);
  assert.doesNotMatch(render(current, true), /发消息|唤醒|停止/);
  for (const timeline of [projectTimeline(events), projectTimeline([...events, { type: 'turn.failed' }], start.turnId),
    projectTimeline([...events, { ...start, turnId: 'another' }], 'another')]) {
    const run = onlyCard(timeline);
    assert.equal(run.live, false);
    assert.equal(run.agents.get('a')?.status, 'interrupted');
    assert.equal(run.agents.get('d')?.status, 'interrupted');
    assert.equal(run.agents.get('b')?.status, 'completed');
    assert.equal([...run.tools.values()][0]?.status, 'interrupted');
    assert.doesNotMatch(render(timeline), /发消息|唤醒|停止/);
  }
  assert.equal(onlyCard(projectTimeline(events, start.turnId)).agents.get('a')?.status, 'waiting');
  const recovered = projectTimeline([...events, { ...state({ status: 'cancelled' }), interrupted: true },
    { ...start, turnId: 'next' }], 'next');
  assert.equal(onlyCard(recovered).agents.get('a')?.status, 'interrupted');
});

test('offline /agents gives the same task tree in a live subscription and a reopened session', { timeout: 10_000 }, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'kraken-render-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, 'note.txt'), 'TODO first\nFIXME second\n');
  const options = { workspace, home: join(dir, 'home'), isolated: true, config: { ...defaults, provider: 'demo' as const } };
  const service = await createAgentService(options);
  t.after(() => service.close());
  const { id } = await service.createSession();
  const frames: ServerFrame[] = [];
  let unsubscribe: () => void;
  const done = new Promise<void>(resolve => {
    unsubscribe = service.subscribe(id, frame => {
      frames.push(frame);
      if (frame.type === 'state' && frame.turn && frame.turn.status !== 'running') resolve();
    });
  });
  await service.startTurn(id, '/agents');
  await done;
  unsubscribe!();
  const live = frames.reduce<Conversation | null>((current, frame) => receive(current, id, frame), null);
  assert.equal(live?.turn?.status, 'completed');
  const timeline = projectTimeline(live.events);
  const run = onlyCard(timeline);
  assert.deepEqual([...run.agents.values()].map(node => node.status), ['completed', 'completed']);
  assert.deepEqual([...run.tools.values()].map(tool => tool.name).sort(), ['list_files', 'search', 'search']);
  const search = [...run.agents.values()].find(node => node.task === '/search FIXME');
  assert.ok(search);
  const turns = run.executions(search.id);
  assert.deepEqual(turns.map(turn => turn.agent.task), ['/search TODO', '/search FIXME']);
  assert.deepEqual(turns.map(turn => turn.tools.map(tool => tool.name)), [['search'], ['search']]);
  assert.match(turns[0]?.agent.result ?? '', /note\.txt:1/);
  assert.match(turns[1]?.agent.result ?? '', /note\.txt:2/);
  const details = renderToStaticMarkup(createElement(AgentDetails, { agent: search, run }));
  assert.match(details, /\/search TODO.*note\.txt:1.*\/search FIXME.*note\.txt:2/s);
  assert.equal(details.match(/class="agent-tools"/g)?.length, 2);
  assert.equal(details.match(/class="agent-turn-result/g)?.length, 2);
  const collapsed = renderToStaticMarkup(createElement(AgentCard, {
    run, workspace: { busy: [], offline: false, opening: false } as unknown as Workspace,
  }));
  assert.match(collapsed, /\/search FIXME/);
  assert.doesNotMatch(collapsed, /\/search TODO|agent-turn-result/);
  assert.ok([...run.mail.values()].some(item => item.kind === 'message'));
  assert.equal([...run.mail.values()].filter(item => item.kind === 'result' && run.received(item)).length, 3);
  assert.deepEqual(timeline.items.filter(row => row.kind === 'user'), [{ kind: 'user', text: '/agents' }]);
  assert.ok(timeline.items.every(item => item.kind !== 'tool'));
  assert.ok(timeline.items.some(item => item.kind === 'assistant' && item.text.includes('note.txt:2')));
  await service.close();
  const reopened = await createAgentService(options);
  t.after(() => reopened.close());
  const snapshot = await reopened.session(id);
  const restored = receive(live, id, { type: 'snapshot', snapshot });
  assert.ok(restored);
  assert.deepEqual(onlyCard(projectTimeline(restored.events)), run);
  assert.equal(receive(restored, 'other', { type: 'snapshot', snapshot }), restored);
});

test('extension warnings, MCP diagnostics and hook outcomes remain visible after replay', () => {
  const timeline = projectTimeline([
    start,
    { type: 'extension.warning', message: 'Malformed skill' },
    { type: 'extension.diagnostic', plugin: 'local', server: 'test', message: 'Invalid configuration' },
    { type: 'hook.end', source: 'local', event: 'SessionStart', status: 'ok' },
    { type: 'hook.end', source: 'local', event: 'UserPromptSubmit', status: 'error', message: 'Bad input' },
  ]);
  assert.deepEqual(timeline.items, [
    { kind: 'notice', text: '扩展提示 · Malformed skill' },
    { kind: 'notice', text: '扩展提示 · local · test · Invalid configuration' },
    { kind: 'notice', text: 'Hook · local · SessionStart · 已完成' },
    { kind: 'error', text: 'Hook · local · UserPromptSubmit · 执行失败 · Bad input' },
  ]);
});

test('a reconnect replaces the root draft and only the matching turn extends it before checkpoint', () => {
  const turn = { id: 'turn', status: 'running' as const };
  const draft = { answer: '前缀', reasoning: '分析' };
  const snapshot = { session: { id: 'session', title: '', updatedAt: '' }, turn, events: [], inputs: [], approvals: [], draft };
  const initial = receive(null, 'session', { type: 'snapshot', snapshot });
  assert.equal(initial?.answer, '前缀');
  assert.equal(initial?.reasoning, '分析');
  const delta = { type: 'event' as const, sessionId: 'session', turnId: turn.id, event: { type: 'model.delta', text: '完成' } };
  assert.equal(receive(initial, 'session', { ...delta, turnId: 'old' }), initial);
  assert.equal(receive(initial, 'session', { ...delta, sessionId: 'other' }), initial);
  const continued = receive(initial, 'session', delta);
  assert.equal(continued?.answer, '前缀完成');
  assert.equal(continued?.reasoning, '分析');
  assert.deepEqual(receive(continued, 'session', { type: 'snapshot', snapshot }), initial);
  const reply = { type: 'message', message: { role: 'assistant', content: '前缀完成', reasoningContent: '分析' } };
  const settled = receive(continued, 'session', { ...delta, event: reply });
  assert.equal(settled?.answer, '');
  assert.equal(settled?.reasoning, '');
  assert.deepEqual(settled?.events, [reply]);
  const stopped = receive(continued, 'session', { type: 'state', sessionId: 'session', inputs: [], approvals: [],
    turn: { id: turn.id, status: 'cancelled' } });
  assert.equal(stopped?.answer, '');
  assert.equal(stopped?.reasoning, '');
  assert.equal(receive(stopped, 'session', delta), stopped);
});

test('question requests follow live state and snapshots without crossing sessions or surviving a cleared frame', () => {
  const turn = { id: 'turn', status: 'running' as const };
  const questions = [{ id: 'request', turnId: turn.id, questions: [{ question: '请选择' }] }];
  const snapshot = { session: { id: 'session', title: '', updatedAt: '' }, turn, events: [], inputs: [], approvals: [] };
  const first = receive(null, 'session', { type: 'snapshot', snapshot });
  const frame = { type: 'state' as const, sessionId: 'session', turn, inputs: [], approvals: [] };
  const pending = receive(first, 'session', { ...frame, questions });
  assert.deepEqual(pending?.questions, questions);
  assert.equal(receive(pending, 'session', { ...frame, sessionId: 'other' }), pending);
  assert.deepEqual(receive(null, 'session', { type: 'snapshot', snapshot: { ...snapshot, questions } }), pending);
  assert.equal(receive(pending, 'session', frame)?.questions, undefined);
});


test('one compaction notice per turn distinguishes history removal from shortened tool results', () => {
  const trim = { type: 'context.trimmed', beforeMessages: 30, afterMessages: 30, toolResults: 1 };
  const { items } = projectTimeline([start, trim, { ...trim, toolResults: 3 },
    { ...start, turnId: 'next' }, { ...trim, afterMessages: 14, toolResults: 0 }]);
  const notes = items.filter(row => row.kind === 'compact');
  assert.deepEqual(notes.map(note => note.count), [2, 1]);
  assert.match(notes[0].text, /精简了 3 条工具结果/);
  assert.match(notes[1].text, /省略了较早的对话.*30 条减少到 14 条/);
  assert.doesNotMatch(notes[1].text, /0 条工具结果/);
});


test('context meter uses the latest request, distinguishes provider usage from estimates and handles model changes', () => {
  const config: Settings = { model: 'test', provider: 'compatible', baseUrl: 'http://localhost', allowShell: false, approval: 'ask',
    contextWindowTokens: null, contextChars: 120000, reasoningEffort: 'high', contextCompactRatio: 0.8 };
  const budget = { source: 'profile', windowTokens: 1_048_576, thresholdTokens: 838_860 };
  const request = { type: 'context.usage', source: 'estimate', inputTokens: 150_000, outputTokens: 0, totalTokens: 150_000, budget };
  const complete = { ...request, source: 'api', inputTokens: 130_000, outputTokens: 1_072, totalTokens: 131_072 };
  const render = (events: Event[], model = config.model) => renderToStaticMarkup(createElement(ContextUsage,
    { config: { ...config, model }, open() {}, events: [{ ...start, model: config.model }, ...events] }));
  assert.match(render([request]), /约 150,000 \/ 1M tokens .*14%.*模型预设.*本地估算/);
  const html = render([request, complete]);
  assert.match(html, /131,072 \/ 1M tokens .*13%.*接口返回.*130,000 \/ 1,072/);
  assert.doesNotMatch(html, /150,000/);
  assert.doesNotMatch(render([request, complete], 'changed-model'), /131,072/);
  assert.doesNotMatch(render([request, complete, { ...start, model: 'test' }]), /131,072/);
});

test('an older session labels the previous step limit without applying it to a new turn', () => {
  const { items } = projectTimeline([start, { type: 'model.start', step: 15 },
    { type: 'turn.failed', error: 'Step limit reached before executing tools' },
    { ...start, turnId: 'new', maxSteps: 2000 }]);
  assert.equal(items[0]?.kind, 'error');
  assert.match((items[0] as { text: string }).text, /16 步上限.*最后一组工具未执行/);
});

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { usageSummary } from '../src/client/billing.js';
import { defaults } from '../src/config.js';
import { runTurn } from '../src/core/agent.js';
import type { Event, Provider } from '../src/core/types.js';
import { modelProfiles } from '../src/providers/profiles.js';
import type { AgentInfo } from '../src/runtime/types.js';
import { readSession } from '../src/session/store.js';

const rootUsage = { inputTokens: 20, outputTokens: 3, totalTokens: 23 };
const call = (id: string, name: string, args: object) => ({ id, name, arguments: JSON.stringify(args) });
const patch = (file: string) => call(file, 'apply_patch', { patch: '*** Begin Patch\n*** Add File: ' + file + '\n+blocked\n*** End Patch' });

async function setup(t: TestContext, complete: Provider['complete']) {
  const home = await mkdtemp(join(tmpdir(), 'kraken-billing-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const workspace = join(home, 'project');
  await mkdir(workspace);
  const events: Event[] = [];
  const options = {
    workspace, home, session: 'billing', provider: { name: 'fixture', complete }, apiKey: 'fixture-key',
    config: { ...defaults, provider: 'compatible' as const, model: 'fixture', baseUrl: modelProfiles.openrouter.baseUrl,
      approval: 'auto-review' as const, contextWindowTokens: 0, turnTimeoutMs: 5000 },
    emit: (event: Event) => events.push(event),
  };
  return { events, options, history: () => readSession(home, options.session).map(line => line.event) };
}

test('worker usage joins the root bill once, including estimates and resumed turns, without changing its window', async t => {
  const usage = { inputTokens: 100, outputTokens: 5, totalTokens: 105, cachedInputTokens: 75,
    cacheWriteTokens: 10, reasoningTokens: 2, cost: 0.25, currency: 'USD', extra: 'private-marker' };
  const { options, events, history } = await setup(t, async messages => {
    const last = messages.at(-1)!;
    if (messages.some(m => m.agentInputId)) {
      if (last.role === 'tool') return { content: 'checked' };
      if (last.content === 'inspect') return { content: '', toolCalls: [patch('worker.txt')], usage };
      return { content: 'finished', usage };
    }
    if (last.content === 'start' || last.content === 'resume') {
      const action = last.content === 'start'
        ? call('spawn', 'spawn_agent', { name: 'worker', role: 'worker', task: 'inspect' })
        : call('follow', 'followup_task', { target: 'worker', message: 'continue' });
      return { content: '', toolCalls: [action, call(last.content + '-wait', 'wait_agent', { timeout_ms: 2000 })], usage: rootUsage };
    }
    return { content: 'done', usage: rootUsage };
  });
  const approvals: (string | undefined)[] = [];
  await runTurn({ ...options, approve: async request => { approvals.push(request.agentPath); return false; } }, 'start');
  assert.deepEqual(approvals, ['/root/worker']);
  await assert.rejects(readFile(join(options.workspace, 'worker.txt')), { code: 'ENOENT' });
  const worker = events.find(event => event.type === 'agent.state')!.agent as AgentInfo;
  const nested = () => events.filter(event => event.type === 'agent.usage');
  assert.deepEqual(nested().map(event => event.source), ['api', 'estimate']);
  assert.ok(nested().every(event => event.agentId === worker.id && event.turnId === worker.turnId && event.final === true));
  assert.equal(nested()[0]!.cacheWriteTokens, 10);
  assert.equal(nested()[0]!.reasoningTokens, 2);
  assert.equal(nested()[0]!.budget, undefined);
  await runTurn(options, 'resume');
  assert.equal(nested().length, 3);
  assert.notEqual(nested()[2]!.turnId, worker.turnId);
  const root = events.filter(event => event.type === 'context.usage' && event.final);
  assert.ok(root.every(event => event.totalTokens === rootUsage.totalTokens));
  const { session, turn } = usageSummary(events);
  assert.equal(session.requests, root.length + 3);
  assert.equal(session.estimatedRequests, 1);
  assert.equal(session.agentRequests, 3);
  assert.equal(turn.agentRequests, 1);
  assert.equal(session.cachedInputTokens, 150);
  assert.deepEqual(session.costs, [{ currency: 'USD', amount: 0.5 }]);
  assert.deepEqual(usageSummary(history()), usageSummary(events));
  const child = readSession(join(options.home, 'agents', options.session), worker.id);
  assert.doesNotMatch(JSON.stringify([history(), child]), /private-marker/);
  assert.equal(usageSummary(child.map(line => line.event)).session.requests, 0);
});

test('private review requests are billed even if the verdict needs manual fallback', async t => {
  let reviews = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    const content = ++reviews === 1 ? '{"decision":"deny"}' : 'invalid verdict';
    const usage = reviews === 1 ? { prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 25 }, cost: 0.125 } : undefined;
    const delta = { role: 'assistant', content, reasoning_content: 'private reviewer reasoning' };
    const chunk = { choices: [{ index: 0, delta, finish_reason: 'stop' }], usage };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const { options, events, history } = await setup(t, async messages => messages.at(-1)!.role === 'tool'
    ? { content: 'done', usage: rootUsage }
    : { content: '', toolCalls: [patch('first.txt'), patch('second.txt')], usage: rootUsage });
  const prompts: string[] = [];
  await runTurn({ ...options, approve: async request => { prompts.push(request.preview); return false; } }, 'create files');
  assert.equal(reviews, 2);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /second.txt/);
  for (const file of ['first.txt', 'second.txt']) await assert.rejects(readFile(join(options.workspace, file)), { code: 'ENOENT' });
  const nested = events.filter(event => event.type === 'review.usage');
  assert.deepEqual(nested.map(event => event.source), ['api', 'estimate']);
  assert.ok(nested.every(event => event.final === true && event.budget === undefined));
  assert.equal(events.some(event => event.type === 'model.delta'), false);
  assert.doesNotMatch(JSON.stringify(history()), /private reviewer reasoning|invalid verdict|fixture-key/);
  const { session } = usageSummary(history());
  assert.equal(session.requests, 4);
  assert.equal(session.estimatedRequests, 1);
  assert.equal(session.reviewRequests, 2);
  assert.equal(session.cachedInputTokens, 25);
  assert.deepEqual(session.costs, [{ currency: 'USD', amount: 0.125 }]);
});

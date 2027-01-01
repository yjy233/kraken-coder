import assert from 'node:assert/strict';
import test from 'node:test';
import { cacheRate, formatCost, lastBillingEvent, usageRows, usageSummary } from '../src/client/billing.js';
import type { Event } from '../src/core/types.js';
import { trackContext } from '../src/context/usage.js';

const turn = { type: 'turn.started', turnId: 'a' };
const usage = { type: 'context.usage', source: 'api', inputTokens: 10, outputTokens: 4, totalTokens: 14,
  cachedInputTokens: 10, reasoningTokens: 3, cost: 0.000019, currency: 'USD' };
const estimate = { type: 'context.usage', source: 'estimate', inputTokens: 99, outputTokens: 0, totalTokens: 99 };

test('streaming child text and provisional estimates do not invalidate usage totals', () => {
  const events = [turn, usage, { type: 'agent.delta' }, { ...estimate, final: false }];
  assert.equal(lastBillingEvent(events), usage);
  assert.equal(lastBillingEvent([...events, turn]), turn);
  for (const type of ['agent.usage', 'review.usage', 'context.usage']) {
    const next = { ...usage, type, final: true };
    assert.equal(lastBillingEvent([...events, next]), next);
  }
});

test('each successful model call contributes once, including an estimate, and a failed preflight contributes nothing', async () => {
  const events: Event[] = [turn];
  let calls = 0;
  const provider = trackContext({ name: 'fixture', async complete() {
    if (++calls === 1) return { content: 'ok', usage: { inputTokens: 60, outputTokens: 1, totalTokens: 61 } };
    if (calls === 2) return { content: 'estimated' };
    throw new Error('failed request');
  } }, { source: 'fallback', thresholdChars: 120_000 }, event => events.push(event));
  const call = () => provider.complete([], [], new AbortController().signal);
  await call(); await call();
  await assert.rejects(call(), /failed request/);
  assert.deepEqual(events.slice(1).map(e => e.final), [false, true, false, true, false]);
  const { session, latest } = usageSummary(events);
  assert.equal(session.requests, 2);
  assert.equal(session.estimatedRequests, 1);
  assert.equal(session.totalTokens, 61 + latest.totalTokens);
  assert.equal(formatCost(session), '未返回');
  assert.equal(cacheRate(session), '未返回');
});

test('historical token-only entries remain useful without fabricating zero billing or cache misses', () => {
  const { session, turn: current, latest } = usageSummary([
    turn, estimate, { ...estimate, outputTokens: 8, totalTokens: 107 },
    { ...turn, turnId: 'b' }, estimate, usage, { ...estimate, final: false },
  ]);
  assert.equal(session.requests, 2);
  assert.equal(current.requests, 1);
  assert.equal(session.totalTokens, 121);
  assert.equal(formatCost(session), '$0.000019（部分）');
  assert.equal(cacheRate(session), '100%（部分）');
  assert.equal(cacheRate(current), '100%');
  assert.equal(latest.totalTokens, 14);
  assert.deepEqual(usageRows(session).find(([name]) => name === '返回费用的请求'), ['返回费用的请求', '1 / 2 次']);
});

test('cache hits are weighted by eligible input and child and reviewer costs stay inside the parent turn', () => {
  const events = [turn, usage, { type: 'agent.state' },
    { ...usage, type: 'agent.usage', agentId: 'c', turnId: 'child', inputTokens: 90, totalTokens: 94,
      cachedInputTokens: 0, cacheWriteTokens: 15, cost: 0.002 },
    { ...usage, type: 'review.usage', cachedInputTokens: 1, cost: 0 }];
  const { session, turn: current, latest } = usageSummary(events);
  assert.deepEqual(session, current);
  assert.equal(current.agentRequests, 1);
  assert.equal(current.reviewRequests, 1);
  assert.equal(current.requests, 3);
  assert.equal(current.totalTokens, 122);
  assert.equal(current.inputTokens, 110);
  assert.equal(current.cachedInputTokens, 11);
  assert.equal(current.cacheWriteTokens, 15);
  assert.equal(current.reasoningTokens, 9);
  assert.equal(cacheRate(current), '10%');
  assert.equal(formatCost(current), '$0.002019');
  assert.equal(formatCost(latest), '$0.00');
  assert.equal(latest.reviewRequests, 1);
  assert.equal(usageSummary([...events, turn]).turn.requests, 0);
  assert.deepEqual(usageSummary(JSON.parse(JSON.stringify(events))).session, session);
});

test('never add different currencies or invalid samples, and keep tiny costs distinct from zero', () => {
  const { session, latest } = usageSummary([
    { ...usage, cost: 1 }, { ...usage, cost: 0.05, currency: 'CNY' },
    { ...usage, currency: undefined, cost: 0.3 },
    { ...usage, cachedInputTokens: 999, cost: -1 },
    { ...usage, inputTokens: 0, cachedInputTokens: 0, cost: 1e-10 },
  ]);
  assert.equal(session.costRequests, 4);
  assert.equal(session.cacheRequests, 4);
  assert.equal(formatCost(session), '$1.00 + CNY 0.05 + 0.30（币种未知）（部分）');
  assert.equal(formatCost(latest), '<$0.00000001');
  assert.equal(cacheRate(latest), '无输入');
  assert.equal(cacheRate(usageSummary([{ ...usage, cachedInputTokens: 0 }]).session), '0%');
});

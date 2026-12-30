import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { defaults } from '../src/config.js';
import { measuredTarget, trackContext, tokenUsage } from '../src/context/usage.js';
import type { Event, Message } from '../src/core/types.js';
import { reference } from '../src/learning/reference.js';
import { CompatibleProvider } from '../src/providers/compatible.js';
import { modelProfiles } from '../src/providers/profiles.js';
import { ResponsesProvider } from '../src/providers/responses.js';

const options = { baseUrl: 'http://127.0.0.1/v1', model: 'fixture', timeoutMs: defaults.requestTimeoutMs };
const signal = () => new AbortController().signal;
const choice = (delta: object, finish_reason: string | null = null) => ({ choices: [{ delta, finish_reason }] });
const completed = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }],
  usage: { input_tokens: 83, output_tokens: 17, output_tokens_details: { reasoning_tokens: 12 } } };

// Node's mock timers implement Timeout.refresh() as a no-op. Advance just the model's
// idle timer between consumed SSE frames, without sleeping or issuing a network request.
function stream(t: TestContext, frames: [elapsedMs: number, data: object | string][]) {
  let remaining = 0, expire: () => void;
  const timer = { refresh() { remaining = options.timeoutMs; return timer; } };
  t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number) => {
    assert.equal(ms, 600_000);
    expire = fn;
    return timer.refresh();
  });
  t.mock.method(globalThis, 'clearTimeout', (handle: unknown) => assert.equal(handle, timer));
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = frames.shift();
        if (!next) return controller.close();
        const [elapsed, data] = next;
        remaining -= elapsed;
        if (remaining <= 0) expire();
        init.signal!.throwIfAborted();
        const frame = typeof data === 'string' ? data : 'data: ' + JSON.stringify(data);
        controller.enqueue(Buffer.from(frame + '\n\n'));
      },
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } }));
}

test('Chat stays active beyond ten minutes with reasoning, text and tool argument deltas', async t => {
  stream(t, [
    [500_000, choice({ reasoning_content: 'thinking' })],
    [500_000, choice({ content: 'checking' })],
    [500_000, choice({ tool_calls: [{ index: 0, type: 'function', id: '1', function: { name: 'read_file' } }] })],
    [500_000, choice({ tool_calls: [{ index: 0, function: { arguments: '{"path":"file"}' } }] }, 'tool_calls')],
    [499_999, { choices: [], usage: { prompt_tokens: 100, completion_tokens: 11, total_tokens: 111 } }],
    [1, 'data: [DONE]'],
  ]);
  const reply = await new CompatibleProvider(options, reference.decodeChat).complete([], [], signal());
  assert.equal(reply.toolCalls?.[0]?.arguments, '{"path":"file"}');
  assert.deepEqual(reply.usage, { inputTokens: 100, outputTokens: 11, totalTokens: 111 });
});

test('OpenRouter reasoning details renew the idle timer before visible output', async t => {
  stream(t, [
    [599_999, choice({ reasoning_details: [{ type: 'reasoning.text', text: 'thought' }] })],
    [599_999, choice({ content: 'done' }, 'stop')],
    [0, 'data: [DONE]'],
  ]);
  const provider = new CompatibleProvider({ ...options, baseUrl: modelProfiles.openrouter.baseUrl }, reference.decodeChat);
  assert.equal((await provider.complete([], [], signal())).content, 'done');
});

test('Responses progress includes hidden tool arguments, reasoning summaries and visible deltas', async t => {
  stream(t, [
    [500_000, { type: 'response.reasoning_summary_text.delta', delta: 'thinking' }],
    [500_000, { type: 'response.function_call_arguments.delta', delta: '{}' }],
    [500_000, { type: 'response.output_text.delta', delta: 'done' }],
    [500_000, { type: 'response.completed', response: completed }],
  ]);
  const reply = await new ResponsesProvider(options).complete([], [], signal());
  assert.deepEqual(reply.usage, { inputTokens: 83, outputTokens: 17, totalTokens: 100 });
});

test('heartbeats, empty deltas and usage cannot postpone a ten-minute model stall', async t => {
  stream(t, [
    [400_000, choice({ content: 'partial' })],
    [100_000, ': keep-alive'],
    [100_000, choice({ role: 'assistant', content: '', reasoning_content: '' })],
    [100_000, { choices: [], usage: { total_tokens: 1 } }],
    [300_000, choice({ content: 'too late' }, 'stop')],
    [0, 'data: [DONE]'],
  ]);
  await assert.rejects(new CompatibleProvider(options, reference.decodeChat).complete([], [], signal()), /连续 600 秒没有新输出/);
});

test('only model POSTs disable the transport’s shorter header and body deadlines', async t => {
  const srv = createServer((_req, res) => res.end(JSON.stringify(completed)));
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const baseUrl = 'http://127.0.0.1:' + (srv.address() as AddressInfo).port;
  const timers: unknown[] = [];
  const requests = channel('undici:request:create');
  const inspect = (event: unknown) => {
    const { request } = event as { request: { origin: string; headersTimeout?: number; bodyTimeout?: number } };
    if (request.origin === baseUrl) timers.push([request.headersTimeout, request.bodyTimeout]);
  };
  requests.subscribe(inspect);
  t.after(() => { requests.unsubscribe(inspect); });
  await new ResponsesProvider({ ...options, baseUrl }).complete([], [], signal());
  await (await fetch(baseUrl)).text();
  assert.equal(timers.length, 2);
  assert.deepEqual(timers[0], [0, 0]);
  assert.notDeepEqual(timers[1], [0, 0]);
});

for (const kind of ['compatible', 'openrouter', 'responses'] as const) {
  test(kind + ' sends explicit effort in the provider format and omits auto', async t => {
    const requests: Record<string, unknown>[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)));
      return Response.json(kind === 'responses' ? completed : {
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }],
        usage: { prompt_tokens: 83, completion_tokens: 17, prompt_tokens_details: { cached_tokens: 65 } },
      });
    });
    for (const reasoningEffort of ['high', 'auto'] as const) {
      const config = { ...options, reasoningEffort, baseUrl: kind === 'openrouter' ? modelProfiles.openrouter.baseUrl : options.baseUrl };
      const provider = kind === 'responses' ? new ResponsesProvider(config) : new CompatibleProvider(config, reference.decodeChat);
      assert.equal((await provider.complete([], [], signal())).usage?.totalTokens, 100);
    }
    const explicit = requests[0]!, auto = requests[1]!;
    assert.deepEqual(explicit.reasoning, kind === 'compatible' ? undefined : { effort: 'high' });
    assert.equal(explicit.reasoning_effort, kind === 'compatible' ? 'high' : undefined);
    assert.ok(!('reasoning' in auto || 'reasoning_effort' in auto));
    if (kind !== 'responses') assert.deepEqual(auto.stream_options, { include_usage: true });
  });
}

test('context reports each request separately, strips usage from replay and estimates only when needed', async () => {
  const events: Event[] = [], history: Message[] = [{ role: 'user', content: '你好' }];
  const totals = [120, 170, undefined];
  const provider = trackContext({ name: 'usage-fixture', async complete(messages) {
    assert.ok(messages.every(m => !('usage' in m)));
    const total = totals.shift();
    return { content: 'answer', usage: total ? { inputTokens: total - 20, outputTokens: 20, totalTokens: total } : undefined };
  } }, { source: 'fallback', thresholdChars: 120_000 }, e => events.push(e));
  for (const expected of [120, 170, undefined]) {
    const chars = JSON.stringify(history).length + JSON.stringify([]).length;
    const reply = await provider.complete(history, [], signal());
    const [before, after] = events.splice(0);
    assert.equal(before!.source, 'estimate');
    assert.equal(before!.usedChars, chars);
    assert.equal(before!.outputTokens, 0);
    assert.equal(after!.source, expected ? 'api' : 'estimate');
    if (expected) assert.equal(after!.totalTokens, expected);
    else assert.ok(Number(after!.totalTokens) > Number(before!.totalTokens));
    history.push({ role: 'assistant', ...reply });
  }
  for (const raw of [null, { input_tokens: 10 }, { prompt_tokens: '10', completion_tokens: 8 },
    { input_tokens: 10, output_tokens: -1 }, { prompt_tokens: 100, completion_tokens: 2, total_tokens: 1 }]) {
    assert.equal(tokenUsage(raw), undefined);
  }
});

test('measured compaction ignores estimates, other models, below-threshold requests and character budgets', () => {
  const budget = { source: 'manual' as const, thresholdTokens: 8000, windowTokens: 10000 };
  const event = { type: 'context.usage', provider: 'a', source: 'api', estimatedInputTokens: 6900, totalTokens: 8000 };
  assert.equal(measuredTarget(budget, event, 'a'), 6899);
  assert.equal(measuredTarget(budget, { ...event, source: 'estimate' }, 'a'), undefined);
  assert.equal(measuredTarget(budget, event, 'b'), undefined);
  assert.equal(measuredTarget(budget, { ...event, totalTokens: 7999 }, 'a'), undefined);
  assert.equal(measuredTarget({ source: 'fallback', thresholdChars: 8000 }, event, 'a'), undefined);
});

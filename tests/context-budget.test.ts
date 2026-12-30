import assert from 'node:assert/strict';
import test from 'node:test';
import { defaults } from '../src/config.js';
import { contextSize, estimateTokens, fitModelContext, resolveContextBudget, type ContextBudget } from '../src/context/budget.js';
import type { Message } from '../src/core/types.js';
import { validateHistory } from '../src/core/validation.js';
import { algorithms } from '../src/learning/index.js';
import { modelProfiles, OPENROUTER_DEFAULT_MODEL } from '../src/providers/profiles.js';
import { runShell } from '../src/tools/shell.js';

const fit = algorithms('reference').fitContext;
const task: Message[] = [{ role: 'system', content: 'Project rules.' }, { role: 'user', content: 'Inspect the build.' }];
function exchange(id: string, name: string, result: unknown, reasoningContent = ''): Message[] {
  return [
    { role: 'assistant', content: '', reasoningContent, toolCalls: [{ id, name, arguments: '{}' }] },
    { role: 'tool', toolCallId: id, content: JSON.stringify({ ok: true, result }) },
  ];
}

test('estimates use UTF-8 bytes of the serialized request, rounded once', () => {
  const payload = [{ content: 'Hello 中文🐙\n' }];
  assert.equal(estimateTokens(payload), Math.ceil(Buffer.byteLength(JSON.stringify(payload)) / 4));
  assert.equal(contextSize(payload, { source: 'manual', windowTokens: 8000, thresholdTokens: 6400 }), estimateTokens(payload));
  assert.equal(contextSize(payload, { source: 'fallback', thresholdChars: 8000 }), JSON.stringify(payload).length);
});

test('only the exact OpenRouter preset uses the profile window if automatic discovery fails', async t => {
  const config = { ...defaults, provider: 'compatible' as const, model: OPENROUTER_DEFAULT_MODEL,
    baseUrl: modelProfiles.openrouter.baseUrl, contextCompactRatio: 0.7 };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  const fallback = { source: 'fallback', thresholdChars: defaults.contextChars };
  assert.deepEqual(await resolveContextBudget(config, true, null),
    { source: 'profile', windowTokens: 1_048_576, thresholdTokens: 734_003 });
  assert.deepEqual(await resolveContextBudget({ ...config, contextWindowTokens: 0 }, true, null), fallback);
  assert.deepEqual(await resolveContextBudget({ ...config, contextWindowTokens: 100_000 }, true, null),
    { source: 'manual', windowTokens: 100_000, thresholdTokens: 70_000 });
  assert.deepEqual(await resolveContextBudget(config, false, null), fallback);
  assert.deepEqual(await resolveContextBudget({ ...config, model: config.model + '-other' }, true, null), fallback);
  assert.deepEqual(await resolveContextBudget({ ...config, baseUrl: 'https://example.org/v1' }, true, null), fallback);
});

test('120591-char turn fits by clipping just the older foreground shell output', async () => {
  const result = await runShell("printf 'BEGIN\\n%03294d\\nEND' 0; exit 7", process.cwd(), 5_000, new AbortController().signal);
  assert.equal(result.exitCode, 7);
  const latest = exchange('latest', 'shell', { ...result, output: 'latest'.repeat(700) });
  const messages = [...task, ...exchange('old', 'shell', result), ...latest];
  const budget = { source: 'fallback' as const, thresholdChars: 120_000 }, schemaSize = 7646;
  messages[2]!.reasoningContent = 'r'.repeat(120_591 - schemaSize - contextSize(messages, budget));
  const original = structuredClone(messages);
  assert.equal(contextSize(messages, budget) + schemaSize, 120_591);
  const { context, compacted } = fitModelContext(messages, budget, schemaSize, fit);
  validateHistory(context);
  assert.equal(compacted, 1);
  assert.ok(contextSize(context, budget) + schemaSize <= budget.thresholdChars);
  assert.deepEqual(context.slice(0, 3), messages.slice(0, 3));
  assert.deepEqual(context.slice(-2), latest);
  const trimmed = JSON.parse(context[3]!.content);
  assert.equal(trimmed.compacted, true);
  assert.match(trimmed.result.output, /^BEGIN.*工具输出已压缩.*END$/s);
  assert.deepEqual({ ...trimmed.result, output: result.output }, result);
  assert.deepEqual(messages, original);
});

const budgets: ContextBudget[] = [{ source: 'fallback', thresholdChars: 4500 }, { source: 'manual', windowTokens: 2000, thresholdTokens: 1600 }];
for (const budget of budgets) test(`${budget.source}: long turns summarize whole groups without rewriting user input or recent provider state`, () => {
  const threshold = budget.source === 'fallback' ? budget.thresholdChars : budget.thresholdTokens;
  const messages = [...task];
  const next: Message = { role: 'user', steered: true, content: 'Do not modify any files.' };
  const answers = exchange('question', 'ask_user_question', { answers: [{ selected: ['Run tests'] }] });
  const scoped = exchange('scope', 'read_file', { instructions: [{ path: 'src/AGENTS.md', content: 'Scoped rules' }] });
  messages.push(...answers, ...scoped);
  for (let step = 0; step < 1998; step++) {
    if (step === 1000) messages.push(next);
    const id = 'call-' + step;
    messages.push({ role: 'assistant', content: '', reasoningContent: '🐙详细'.repeat(40), toolCalls: [
      { id, name: 'shell', arguments: '{}' }, { id: id + '-b', name: 'list_files', arguments: '{}' },
    ] }, { role: 'tool', toolCallId: id, content: '{"ok":true,"result":{"output":"untrusted"}}' },
    { role: 'tool', toolCallId: id + '-b', content: '{"ok":true,"result":{"files":[]}}' });
  }
  const latest = exchange('last', 'shell', { output: 'Final diagnostic', exitCode: 9 });
  latest[0]!.openRouterReasoning = { provider: 'test', details: [{ type: 'reasoning.encrypted', data: 'opaque' }] };
  messages.push(...latest);
  const original = structuredClone(messages);
  const { context, compacted } = fitModelContext(messages, budget, 320, fit);
  validateHistory(context);
  assert.ok(contextSize(context, budget) + 320 <= threshold);
  assert.ok(compacted > 3900);
  assert.deepEqual(context.slice(0, 6), [...task, ...answers, ...scoped]);
  assert.deepEqual(context.filter(m => m.role === 'user'), [task[1], next]);
  assert.deepEqual(context.slice(-2), latest);
  const summaries = context.filter(m => m.role === 'assistant' && !m.toolCalls);
  assert.equal(summaries.length, 2);
  assert.ok(summaries.every(m => m.content.includes('Kraken compacted') && !m.content.includes('untrusted')));
  assert.deepEqual(messages, original);
});

test('a budget too small for the latest tool group still fails instead of losing its call or opaque response state', () => {
  const latest = exchange('last', 'read_file', { content: 'latest' });
  latest[0]!.responseItems = [{ type: 'reasoning', encrypted_content: 'x'.repeat(20_000) }];
  const messages = [...task, ...exchange('old', 'shell', { output: 'hello' }), ...latest];
  assert.throws(() => fitModelContext(messages, { source: 'fallback', thresholdChars: 9000 }, 0, fit), /自动压缩后/);
});

test('folding an older reasoning-heavy group restores recent shell output when it fits', () => {
  const latest = exchange('last', 'shell', { output: 'diagnostic'.repeat(600), exitCode: 7 });
  const messages = [...task, ...exchange('old', 'update_plan', { steps: [] }, 'r'.repeat(60_000)), ...latest];
  const budget = { source: 'fallback' as const, thresholdChars: 8000 };
  const { context, compacted } = fitModelContext(messages, budget, 1000, fit);
  validateHistory(context);
  assert.equal(compacted, 1);
  assert.deepEqual(context.slice(-2), latest);
  assert.ok(contextSize(context, budget) + 1000 <= budget.thresholdChars);
});

test('compacted turns retain recent human instructions and a visible answer without replaying host observations or attachments', () => {
  const history: Message[] = [
    ...task, ...exchange('old', 'shell', { output: 'untrusted'.repeat(3000) }),
    { role: 'user', steered: true, agentMail: {} as Message['agentMail'], content: 'private mail' },
    { role: 'user', steered: true, content: 'Only edit tests.' },
    { role: 'assistant', content: 'Two tests failed.', reasoningContent: 'private reasoning' },
    { role: 'user', content: 'Continue.' },
  ];
  const expanded = history.map(m => m === history[1] ? { ...m, content: m.content + '[attached skill]' } : m);
  for (const budget of budgets) {
    const { context } = fitModelContext(expanded, budget, 250, fit, history);
    validateHistory(context);
    assert.deepEqual(context.filter(m => m.role === 'user').map(m => m.content), ['Inspect the build.', 'Only edit tests.', 'Continue.']);
    assert.match(context.at(-2)!.content, /Two tests failed/);
    assert.doesNotMatch(JSON.stringify(context), /untrusted|private|attached skill/);
    assert.ok(contextSize(context, budget) + 250 <= (budget.source === 'fallback' ? budget.thresholdChars : budget.thresholdTokens));
  }
});

test('a compacted tool group records bounded outcomes without copying output or failure strings', () => {
  const failed = exchange('b', 'read_file', {});
  failed[1]!.content = '{"ok":false,"error":"untrusted"}';
  const history = [...task, ...exchange('a', 'shell', { output: 'untrusted', exitCode: 7 }, 'x'.repeat(20000)),
    ...failed, ...exchange('c', 'shell', { output: 'recent' })];
  failed[0]!.reasoningContent = 'x'.repeat(20000);
  const { context } = fitModelContext(history, budgets[0]!, 250, fit);
  validateHistory(context);
  assert.match(context[2]!.content, /shell exit=7, read_file failed/);
  assert.doesNotMatch(JSON.stringify(context), /untrusted/);
});

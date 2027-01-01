import type { ModelReply, Provider, Emit, Event, TokenUsage } from '../core/types.js';
import { estimateTokens, type ContextBudget } from './budget.js';

function count(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

function fields(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

/** Stream trailers can extend or repeat the preceding usage snapshot. Replace
 * counts by field instead of summing them, including nested cache details. */
export function mergeUsage(previous: unknown, next: unknown): Record<string, unknown> {
  const before = fields(previous), after = fields(next);
  const merged = { ...before, ...after };
  for (const key of ['input_tokens_details', 'prompt_tokens_details', 'output_tokens_details', 'completion_tokens_details']) {
    if (before[key] && key in after) merged[key] = { ...fields(before[key]), ...fields(after[key]) };
  }
  return merged;
}

/** Cached input and reasoning are subsets of the parent counts. Only expose
 * validated numbers to the journal, never the provider's raw accounting object. */
export function tokenUsage(raw: unknown, defaultCurrency?: 'USD'): TokenUsage | undefined {
  const value = fields(raw);
  const inputTokens = value.input_tokens ?? value.prompt_tokens;
  const outputTokens = value.output_tokens ?? value.completion_tokens;
  if (!count(inputTokens) || !count(outputTokens)) return;
  const totalTokens = value.total_tokens ?? inputTokens + outputTokens;
  if (!count(totalTokens) || totalTokens < inputTokens || totalTokens < outputTokens || !totalTokens) return;
  const usage: TokenUsage = { inputTokens, outputTokens, totalTokens };
  const input = fields(value.input_tokens_details ?? value.prompt_tokens_details);
  const output = fields(value.output_tokens_details ?? value.completion_tokens_details);
  // DeepSeek can return both an OpenAI-style breakdown and explicit hit/miss counts.
  const miss = value.prompt_cache_miss_tokens;
  const hit = input.cached_tokens ?? value.prompt_cache_hit_tokens ?? (count(miss) ? inputTokens - miss : undefined);
  if (count(hit) && hit <= inputTokens && (miss == null || (count(miss) && hit + miss === inputTokens))) {
    usage.cachedInputTokens = hit;
  }
  const writes = input.cache_write_tokens ?? value.cache_write_tokens;
  if (count(writes) && writes <= inputTokens - (usage.cachedInputTokens ?? 0)) usage.cacheWriteTokens = writes;
  const reasoning = output.reasoning_tokens ?? value.reasoning_tokens;
  if (count(reasoning) && reasoning <= outputTokens) usage.reasoningTokens = reasoning;

  // OpenRouter's cost is the amount charged, even with BYOK. Upstream charges
  // in cost_details are a separate breakdown and must not be added to cost.
  const cost = value.cost ?? value.cost_usd;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && cost <= Number.MAX_SAFE_INTEGER) {
    usage.cost = cost;
    const currency = defaultCurrency ?? (value.cost == null ? 'USD' : value.currency ?? value.cost_currency);
    if (typeof currency === 'string' && /^[a-z]{3}$/i.test(currency)) usage.currency = currency.toUpperCase();
  }
  return usage;
}

/** When the last measured request filled the window earlier than our estimator
 * predicted, aim below that prompt's local size on the next request. This is a
 * soft target: a large generated answer must not make the next input impossible. */
export function measuredTarget(budget: ContextBudget, last: Event | undefined, provider: string): number | undefined {
  if (budget.source === 'fallback' || last?.source !== 'api' || last.provider !== provider ||
      !count(last.totalTokens) || !last.totalTokens || last.totalTokens < budget.thresholdTokens ||
      !count(last.estimatedInputTokens) || !last.estimatedInputTokens) return;
  return Math.max(0, Math.floor(last.estimatedInputTokens * budget.thresholdTokens / last.totalTokens) - 1);
}

/** Context occupancy uses the newest observation. Billing only counts final
 * observations, never the provisional input estimate emitted before a call. */
export function trackContext(provider: Provider, budget: ContextBudget, emit?: Emit): Provider {
  return {
    name: provider.name,
    async complete(messages, tools, signal): Promise<ModelReply> {
      if (!emit) {
        const { usage: _usage, ...reply } = await provider.complete(messages, tools, signal);
        return reply;
      }
      const inputTokens = estimateTokens(messages) + estimateTokens(tools);
      const base = { type: 'context.usage', budget, ...(budget.source === 'fallback'
        ? { usedChars: JSON.stringify(messages).length + JSON.stringify(tools).length } : {}) };
      emit({ ...base, final: false, source: 'estimate', inputTokens, outputTokens: 0, totalTokens: inputTokens });
      const { usage, ...reply } = await provider.complete(messages, tools, signal);
      signal.throwIfAborted();
      if (usage) emit({ ...base, final: true, source: 'api', provider: provider.name, estimatedInputTokens: inputTokens, ...usage });
      else {
        const outputTokens = estimateTokens({ content: reply.content, toolCalls: reply.toolCalls, reasoning: reply.reasoningContent });
        emit({ ...base, final: true, source: 'estimate', inputTokens, outputTokens, totalTokens: inputTokens + outputTokens });
      }
      return reply;
    },
  };
}

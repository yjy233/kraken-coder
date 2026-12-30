import type { ModelReply, Provider, Emit, Event, TokenUsage } from '../core/types.js';
import { estimateTokens, type ContextBudget } from './budget.js';

function count(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

/** Normalise only the counts needed for context occupancy. Cached input and reasoning
 * are already included in the parent counts, so never add them a second time. */
export function tokenUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return;
  const value = raw as Record<string, unknown>;
  const inputTokens = value.input_tokens ?? value.prompt_tokens;
  const outputTokens = value.output_tokens ?? value.completion_tokens;
  if (!count(inputTokens) || !count(outputTokens)) return;
  const totalTokens = value.total_tokens ?? inputTokens + outputTokens;
  if (!count(totalTokens) || totalTokens < inputTokens || totalTokens < outputTokens || !totalTokens) return;
  return { inputTokens, outputTokens, totalTokens };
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

/** Show the most recent request, never the sum of overlapping prompts from every step.
 * Usage metadata is an observation for clients and must not inflate the next prompt. */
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
      emit({ ...base, source: 'estimate', inputTokens, outputTokens: 0, totalTokens: inputTokens });
      const { usage, ...reply } = await provider.complete(messages, tools, signal);
      signal.throwIfAborted();
      if (usage) emit({ ...base, source: 'api', provider: provider.name, estimatedInputTokens: inputTokens, ...usage });
      else {
        const outputTokens = estimateTokens({ content: reply.content, toolCalls: reply.toolCalls, reasoning: reply.reasoningContent });
        emit({ ...base, source: 'estimate', inputTokens, outputTokens, totalTokens: inputTokens + outputTokens });
      }
      return reply;
    },
  };
}

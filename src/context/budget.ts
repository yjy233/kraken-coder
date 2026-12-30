import type { Config } from '../config.js';
import type { Algorithms, Message } from '../core/types.js';
import { validateHistory } from '../core/validation.js';
import { apiKeyForConfig, OPENROUTER_DEFAULT_MODEL, profileForBaseUrl } from '../providers/profiles.js';
import { discoverModelWindow } from '../providers/models.js';

export type ContextBudget =
  | { source: 'api' | 'manual' | 'profile'; windowTokens: number; thresholdTokens: number }
  | { source: 'fallback'; thresholdChars: number };

export async function resolveContextBudget(config: Config, discover = true, apiKey: string | null = apiKeyForConfig(config) ?? null): Promise<ContextBudget> {
  if (config.contextWindowTokens) {
    return { source: 'manual', windowTokens: config.contextWindowTokens, thresholdTokens: Math.floor(config.contextWindowTokens * config.contextCompactRatio) };
  }
  if (config.contextWindowTokens === null && discover && config.provider !== 'demo') {
    const detected = await discoverModelWindow(config.baseUrl, config.model, apiKey ?? undefined);
    if (detected) {
      const threshold = Math.floor(detected.windowTokens * config.contextCompactRatio);
      return { source: 'api', windowTokens: detected.windowTokens, thresholdTokens: Math.min(threshold, detected.maxInputTokens ?? threshold) };
    }
    if (profileForBaseUrl(config.baseUrl) === 'openrouter' && config.model === OPENROUTER_DEFAULT_MODEL) {
      const windowTokens = 1_048_576;
      return { source: 'profile', windowTokens, thresholdTokens: Math.floor(windowTokens * config.contextCompactRatio) };
    }
  }
  return { source: 'fallback', thresholdChars: config.contextChars };
}

const BYTES_PER_TOKEN = 4;

// Keep estimates in chars or bytes until the whole request has been measured.
// Rounding each individual message to tokens would accumulate errors on long turns.
function serializedSize(value: unknown, budget: ContextBudget): number {
  const json = JSON.stringify(value);
  return budget.source === 'fallback' ? json.length : Buffer.byteLength(json, 'utf8');
}

export function estimateTokens(value: unknown): number {
  return Math.ceil(Buffer.byteLength(JSON.stringify(value), 'utf8') / BYTES_PER_TOKEN);
}

export function contextSize(value: unknown, budget: ContextBudget): number {
  return budget.source === 'fallback' ? JSON.stringify(value).length : estimateTokens(value);
}

function shorten(text: string, limit: number, label = '工具输出已压缩'): string {
  if (text.length <= limit) return text;
  const tail = Math.floor(limit / 4);
  return text.slice(0, limit - tail) + '\n… [' + label + '] …\n' + text.slice(-tail);
}

/** Shorten known text fields and keep instructions, exit status, paths and call IDs. */
function compactTool(message: Message, name: string | undefined, limit: number): Message {
  const hostResult = message.role === 'user' && !!message.jobResult;
  if (!hostResult && name !== 'shell' && name !== 'wait_job' && name !== 'read_file' && name !== 'search') return message;
  try {
    // Host observations carry a source label followed by a structured job result.
    const prefix = hostResult ? message.content.slice(0, message.content.indexOf('\n') + 1) : '';
    const value = JSON.parse(message.content.slice(prefix.length));
    const result = hostResult ? value : value?.result;
    if (!result || typeof result !== 'object' || Array.isArray(result)) return message;
    let changed = false;
    const keys = (hostResult || name === 'wait_job') ? ['output']
      : name === 'shell' ? ['output', 'stdout', 'stderr', 'text'] : name === 'read_file' ? ['content', 'text'] : ['text'];
    for (const key of keys) {
      if (typeof result[key] !== 'string') continue;
      const clipped = shorten(result[key], limit);
      if (clipped === result[key]) continue;
      result[key] = clipped;
      changed = true;
    }
    if (name === 'search' && Array.isArray(result.matches) && result.matches.length > 8) {
      result.matches = [...result.matches.slice(0, 6), ...result.matches.slice(-2)];
      result.truncated = true;
      changed = true;
    }
    return changed ? { ...message, content: prefix + JSON.stringify({ ...value, compacted: true }) } : message;
  } catch {
    return message;
  }
}

// Keep the latest copy of every scoped instruction, even if the same chain
// has been delivered repeatedly by read_file. Never fold user answers into a summary.
function protectedCalls(messages: Message[], names: Map<string, string>) {
  const keep = new Set<string>(), scopes = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!, id = m.toolCallId;
    if (!id) continue;
    const name = names.get(id);
    if (m.jobStarted || name === 'ask_user_question' || name === 'read_skill') keep.add(id);
    if (name !== 'project_instructions' && name !== 'read_file') continue;
    try {
      const result = JSON.parse(m.content).result;
      const files = name === 'read_file' ? result?.instructions : result;
      for (const file of files ?? []) {
        if (!scopes.has(file.path)) keep.add(id);
        scopes.add(file.path);
      }
    } catch { keep.add(id); }
  }
  return keep;
}

// Only carry typed outcomes across a tool boundary. Output, error strings and
// commands may contain untrusted instructions, so never quote them as assistant text.
function outcome(receipt: Message, names: Map<string, string>): string {
  const name = names.get(receipt.toolCallId!)!;
  try {
    const { ok, result } = JSON.parse(receipt.content);
    if (ok === false) return name + ' failed';
    if ((name === 'shell' || name === 'wait_job') && Number.isSafeInteger(result?.exitCode)) {
      return name + ' exit=' + result.exitCode;
    }
    if (ok === true) return name + ' ok';
  } catch { /* Unknown tool format. */ }
  return name;
}

/** A long turn can be dominated by old reasoning and tool arguments, not outputs.
 * Replace only whole exchanges. Keep the latest exchange and all user/steering
 * messages in place. No raw tool output is promoted to assistant instructions. */
function summarizeGroups(messages: Message[], names: Map<string, string>, compacted: Set<number>,
  measure: (m: Message) => number, excess: number): Message[] {
  validateHistory(messages);
  const last = messages.findLastIndex(m => m.role === 'assistant' && m.toolCalls?.length);
  if (last < 0) return messages;
  const keep = protectedCalls(messages, names);
  const context: Message[] = [];
  let summary: Message | undefined, count = 0;
  let recent: string[] = [];
  for (let i = 0; i < last;) {
    const message = messages[i]!, calls = message.toolCalls;
    if (message.role !== 'assistant' || !calls?.length || calls.some(call => keep.has(call.id))) {
      context.push(message);
      summary = undefined;
      i++;
      continue;
    }
    // validateHistory guarantees exactly one adjacent receipt for each call.
    // Each removed message also saves one JSON array separator.
    if (!summary) {
      summary = { role: 'assistant', content: '' };
      context.push(summary);
      count = 0;
      recent = [];
    } else excess -= measure(summary) + 1;
    count += calls.length;
    recent = recent.concat(messages.slice(i + 1, i + 1 + calls.length).map(m => outcome(m, names))).slice(-4);
    summary.content = `[Kraken compacted ${count} earlier tool calls and results. Last calls: ${recent.join(', ')}. Prior actions may have changed the workspace.]`;
    excess += measure(summary) + 1;
    const end = i + calls.length + 1;
    for (; i < end; i++) {
      excess -= measure(messages[i]!) + 1;
      if (messages[i]!.role === 'tool') compacted.add(i);
    }
    if (excess <= 0) return context.concat(messages.slice(i));
  }
  return context.concat(messages.slice(last));
}

// Like Codex's compacted history, keep recent human requests within a separate
// 20k-token allowance. Use spare space only, preserving all newer complete turns.
// Read from the journal view, before skill and hook attachments are expanded.
function recallRequests(history: Message[], start: number, end: number, context: Message[],
  budget: ContextBudget, capacity: number): Message[] {
  if (start >= end) return context;
  let spare = capacity - serializedSize(context, budget);
  let tokens = 20_000;
  const recap: Message = { role: 'assistant', content: '[Kraken compacted earlier turns. Check current workspace state before resuming.]' };
  spare -= serializedSize(recap, budget) + 1;
  const requests: Message[] = [];
  for (let i = end - 1; i >= start && spare > 0; i--) {
    const m = history[i]!;
    if (m.role !== 'user' || m.jobResult || m.agentMail || m.hookFeedback || m.agentInputId) continue;
    const request: Message = { role: 'user', content: m.content };
    const cost = serializedSize(request, budget) + 1;
    const tokenCost = estimateTokens(request);
    if (cost > spare || tokenCost > tokens) break;
    requests.push(request);
    spare -= cost;
    tokens -= tokenCost;
  }
  if (!requests.length) return context;
  // Retain a short visible conclusion if it fits. Exclude opaque provider state.
  const last = history[end - 1]!;
  if (last.role === 'assistant' && !last.toolCalls?.length && last.content.trim()) {
    const answer = { ...recap, content: recap.content + '\n' + shorten(last.content, 1200, '旧答复已压缩') };
    if (serializedSize(answer, budget) - serializedSize(recap, budget) <= spare) recap.content = answer.content;
  }
  return [...context.slice(0, start), ...requests.reverse(), recap, ...context.slice(start)];
}

/** Only the model request is compacted. The session journal retains the original messages. */
export function fitModelContext(messages: Message[], budget: ContextBudget, schemaSize: number,
  fitContext: Algorithms['fitContext'], history = messages, measuredTarget?: number) {
  const size = (value: Message[]) => contextSize(value, budget);
  const threshold = budget.source === 'fallback' ? budget.thresholdChars : budget.thresholdTokens;
  const maxSize = Math.min(threshold, measuredTarget ?? threshold) - schemaSize;
  const capacity = maxSize * (budget.source === 'fallback' ? 1 : BYTES_PER_TOKEN);
  const total = serializedSize(messages, budget);
  if (total <= capacity) return { context: messages, compacted: 0 };
  const firstTurn = messages.findIndex(message => message.role === 'user' && !message.steered);
  const lastTurn = messages.findLastIndex(message => message.role === 'user' && !message.steered);
  if (lastTurn < 0) return { context: fitContext(messages, maxSize, size), compacted: 0 };
  // If complete old turns can be dropped, do that before touching current observations.
  const current = [...messages.slice(0, firstTurn), ...messages.slice(lastTurn)];
  const measure = (message: Message) => serializedSize(message, budget);
  let excess = (firstTurn === lastTurn ? total : serializedSize(current, budget)) - capacity;
  const finish = (context: Message[], compacted: number, end = lastTurn) => ({
    context: recallRequests(history, firstTurn, end, context, budget, capacity), compacted,
  });
  if (excess <= 0) {
    const fitted = fitContext(messages, maxSize, size);
    return finish(fitted, 0, firstTurn + messages.length - fitted.length);
  }
  const names = new Map(current.flatMap(message => (message.toolCalls ?? []).map(call => [call.id, call.name])));
  const compacted = new Set<number>();
  const originals = new Map<Message, Message>();
  for (const limit of [1600, 256]) {
    for (const [index, message] of current.entries()) {
      if (message.role !== 'tool' && !message.jobResult) continue;
      const next = compactTool(message, names.get(message.toolCallId ?? ''), limit);
      if (next === message) continue;
      const saved = measure(message) - measure(next);
      if (saved <= 0) continue;
      originals.set(next, originals.get(message) ?? message);
      originals.delete(message);
      current[index] = next;
      compacted.add(index);
      excess -= saved;
      if (excess <= 0) return finish(current, compacted.size);
    }
  }
  const context = summarizeGroups(current, names, compacted, measure, excess);
  let room = capacity - serializedSize(context, budget);
  if (room >= 0) {
    // Folding a large reasoning block can free enough room for recent diagnostics.
    let restored = 0;
    for (let i = context.length - 1; i >= 0 && room > 0; i--) {
      const message = context[i]!, original = originals.get(message);
      if (!original) continue;
      const cost = measure(original) - measure(message);
      if (cost > room) continue;
      context[i] = original;
      room -= cost;
      restored++;
    }
    return finish(context, compacted.size - restored);
  }
  const required = size(context) + schemaSize;
  // The API can report a large output that never returns as visible text. Only
  // enforce the configured threshold when even the protected subset is too big.
  if (required <= threshold) {
    if (!compacted.size && current.length === messages.length) return { context: messages, compacted: 0 };
    return { context, compacted: compacted.size };
  }
  const unit = budget.source === 'fallback' ? '字符' : 'token（估算）';
  const setting = budget.source === 'fallback' ? '项目设置中的上下文窗口或本地字符预算（--context-chars）' : '运行设置中的模型窗口或压缩比例';
  throw new Error(`自动压缩后，本轮消息和工具定义仍需 ${required} ${unit}，超过阈值 ${threshold}。已缩短 ${compacted.size} 条工具结果。请拆分任务或调整${setting}。`);
}

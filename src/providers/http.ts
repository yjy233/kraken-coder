import { getGlobalDispatcher } from 'undici';
import type { ReasoningEffort } from '../config.js';

export interface HttpOptions { baseUrl: string; apiKey?: string; model: string; timeoutMs: number; reasoningEffort?: ReasoningEffort }

// Node's default five-minute header/body timers would pre-empt a longer model idle window.
// Keep TLS, connection policy and proxies on the caller's dispatcher. Scope this to model POSTs.
const modelDispatcher = getGlobalDispatcher().compose(dispatch => (opts, handler) =>
  dispatch({ ...opts, headersTimeout: 0, bodyTimeout: 0 }, handler));

/** Only actual model progress renews the idle timer. Parent cancellation and turn deadlines still win. */
export async function withRequestTimeout<T>(timeoutMs: number, signal: AbortSignal,
  request: (signal: AbortSignal, progress: () => void) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const idle = new AbortController(), active = AbortSignal.any([signal, idle.signal]);
  const deadline = setTimeout(() => idle.abort(), timeoutMs);
  try {
    const reply = await request(active, () => deadline.refresh());
    active.throwIfAborted();
    return reply;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (idle.signal.aborted) throw new Error(`模型连续 ${timeoutMs / 1000} 秒没有新输出，已超时。可在运行设置或 KRAKEN_REQUEST_TIMEOUT_MS 中调整。`, { cause: error });
    throw error;
  } finally { clearTimeout(deadline); }
}
export function apiUrl(base: string, endpoint: string): string {
  const url = new URL(base.replace(/\/$/, '') + '/' + endpoint);
  if (url.username || url.password || url.search || url.hash) throw new Error('API URL must not contain credentials, query, or fragment');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('Use HTTPS, or HTTP on loopback for a local provider');
  return url.toString();
}
export async function post(options: HttpOptions, endpoint: string, body: unknown, signal: AbortSignal): Promise<Response> {
  const init: RequestInit & { dispatcher: typeof modelDispatcher } = {
    dispatcher: modelDispatcher,
    method: 'POST', redirect: 'error',
    headers: { 'content-type': 'application/json', ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}) },
    body: JSON.stringify(body), signal,
  };
  const response = await fetch(apiUrl(options.baseUrl, endpoint), init);
  // 不把未知远端响应体直接打印：它可能回显 Authorization 或用户内容。
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Provider HTTP ${response.status}`); }
  return response;
}
export async function boundedText(response: Response, progress?: () => void): Promise<string> {
  let size = 0, text = ''; const decoder = new TextDecoder();
  if (!response.body) throw new Error('Empty HTTP body');
  for await (const chunk of response.body) {
    size += chunk.length; if (size > 4_000_000) throw new Error('Provider response exceeds 4 MB');
    const fragment = decoder.decode(chunk, { stream: true });
    if (fragment.trim()) progress?.();
    text += fragment;
  }
  return text + decoder.decode();
}

// @ts-check

/** @typedef {import('../core/types.js').Event} UsageEvent */
/** @typedef {{
 * requests: number, agentRequests: number, reviewRequests: number, estimatedRequests: number,
 * inputTokens: number, outputTokens: number, totalTokens: number,
 * cacheRequests: number, cachedInputTokens: number, cacheInputTokens: number,
 * cacheWriteTokens?: number, reasoningTokens?: number, writeRequests: number, reasoningRequests: number,
 * costRequests: number, costs: {currency:string, amount:number}[]
 * }} UsageTotals */

/** @returns {UsageTotals} */
function empty() {
  return {
    requests: 0, agentRequests: 0, reviewRequests: 0, estimatedRequests: 0,
    inputTokens: 0, outputTokens: 0, totalTokens: 0,
    cacheRequests: 0, cachedInputTokens: 0, cacheInputTokens: 0,
    writeRequests: 0, reasoningRequests: 0, costRequests: 0, costs: [],
  };
}

/** @param {unknown} n @returns {n is number} */
function count(n) { return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0; }

/** @param {UsageTotals} totals @param {UsageEvent} event */
function add(totals, event) {
  totals.requests++;
  if (event.type === 'agent.usage') totals.agentRequests++;
  if (event.type === 'review.usage') totals.reviewRequests++;
  totals.inputTokens += Number(event.inputTokens);
  totals.outputTokens += Number(event.outputTokens);
  totals.totalTokens += Number(event.totalTokens);
  if (event.source === 'estimate') {
    totals.estimatedRequests++;
    return;
  }

  // Missing cache telemetry is not a cache miss. Weight by the number of input
  // tokens in requests reporting hits, including explicitly reported zeros.
  if (count(event.cachedInputTokens) && event.cachedInputTokens <= Number(event.inputTokens)) {
    totals.cacheRequests++;
    totals.cacheInputTokens += Number(event.inputTokens);
    totals.cachedInputTokens += event.cachedInputTokens;
  }
  if (count(event.cacheWriteTokens) && event.cacheWriteTokens <= Number(event.inputTokens)) {
    totals.writeRequests++;
    totals.cacheWriteTokens = (totals.cacheWriteTokens ?? 0) + event.cacheWriteTokens;
  }
  if (count(event.reasoningTokens) && event.reasoningTokens <= Number(event.outputTokens)) {
    totals.reasoningRequests++;
    totals.reasoningTokens = (totals.reasoningTokens ?? 0) + event.reasoningTokens;
  }
  if (typeof event.cost === 'number' && Number.isFinite(event.cost) && event.cost >= 0) {
    const currency = typeof event.currency === 'string' && /^[A-Z]{3}$/.test(event.currency) ? event.currency : '';
    const existing = totals.costs.find(item => item.currency === currency);
    if (existing) existing.amount += event.cost;
    else totals.costs.push({ currency, amount: event.cost });
    totals.costRequests++;
  }
}

/** @param {UsageEvent} event */
function isUsage(event) {
  return event.type === 'context.usage' || event.type === 'agent.usage' || event.type === 'review.usage';
}

/** In an append-only journal only a new turn or a completed request can
 * change totals. Streaming text can update without replaying the ledger.
 * @param {readonly UsageEvent[]} events */
export function lastBillingEvent(events) {
  return events.findLast(e => e.type === 'turn.started' || (isUsage(e) && e.final !== false));
}

/** Replay just the usage events in this session's journal. A tool turn may
 * have many requests. A child turn must not reset its parent's turn totals.
 * @param {readonly UsageEvent[]} events */
export function usageSummary(events) {
  const session = empty(), latest = empty();
  let turn = empty(), last;
  for (const event of events) {
    if (event.type === 'turn.started') { turn = empty(); continue; }
    if (!isUsage(event)) continue;
    if ((event.source !== 'api' && event.source !== 'estimate') ||
        !count(event.inputTokens) || !count(event.outputTokens) || !count(event.totalTokens)) continue;
    // Legacy journals have no final flag: their preflight estimate has no output.
    if (event.final === false || (event.final !== true && event.source === 'estimate' && !event.outputTokens)) continue;
    last = event;
    add(session, event);
    add(turn, event);
  }
  if (last) add(latest, last);
  return { session, turn, latest };
}

const integer = new Intl.NumberFormat('en-US');
const money = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8 });

/** @param {UsageTotals} totals */
export function formatCost(totals) {
  if (!totals.costRequests) return '未返回';
  return totals.costs.map(({currency,amount}) => {
    const tiny = amount > 0 && amount < 0.00000001;
    const number = money.format(tiny ? 0.00000001 : amount);
    const label = currency === 'USD' ? '$' + number : currency ? currency + ' ' + number : number + '（币种未知）';
    return (tiny ? '<' : '') + label;
  }).join(' + ') + (totals.costRequests < totals.requests ? '（部分）' : '');
}

/** @param {UsageTotals} totals */
export function cacheRate(totals) {
  if (!totals.cacheRequests) return '未返回';
  if (!totals.cacheInputTokens) return '无输入';
  const rate = 100 * totals.cachedInputTokens / totals.cacheInputTokens;
  const label = rate > 0 && rate < 0.1 ? '<0.1%' : rate > 99.9 && rate < 100 ? '>99.9%' : Number(rate.toFixed(1)) + '%';
  return label + (totals.cacheRequests < totals.requests ? '（部分）' : '');
}

/** @param {UsageTotals} totals @returns {[string, string][]} */
export function usageRows(totals) {
  const t = totals, n = integer.format;
  if (!t.requests) return [['模型请求', '暂无已完成的请求']];
  const coverage = (/** @type {number} */ samples) => n(samples) + ' / ' + n(t.requests) + ' 次';
  const approx = t.estimatedRequests ? '约 ' : '';
  /** @type {[string,string][]} */
  const rows = [['费用', formatCost(t)], ['缓存命中率', cacheRate(t)], ['模型请求', n(t.requests) + ' 次']];
  if (t.agentRequests || t.reviewRequests) rows.push(['其中子 Agent / 自动审核', n(t.agentRequests) + ' / ' + n(t.reviewRequests) + ' 次']);
  rows.push(['总 tokens', approx + n(t.totalTokens)], ['输入 / 输出', approx + n(t.inputTokens) + ' / ' + n(t.outputTokens)]);
  if (t.estimatedRequests) rows.push(['本地估算用量', coverage(t.estimatedRequests)]);
  if (t.reasoningTokens !== undefined) rows.push(['其中推理 tokens', n(t.reasoningTokens) + (t.reasoningRequests < t.requests ? '（部分）' : '')]);
  if (t.cacheRequests) rows.push(['缓存命中 / 未命中', n(t.cachedInputTokens) + ' / ' + n(t.cacheInputTokens - t.cachedInputTokens)]);
  if (t.cacheWriteTokens !== undefined) rows.push(['缓存写入 tokens', n(t.cacheWriteTokens) + (t.writeRequests < t.requests ? '（部分）' : '')]);
  if (t.costRequests < t.requests) rows.push(['返回费用的请求', coverage(t.costRequests)]);
  if (t.cacheRequests < t.requests) rows.push(['返回缓存数据的请求', coverage(t.cacheRequests)]);
  return rows;
}

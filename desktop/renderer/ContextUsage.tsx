import { useMemo } from 'react';
import { ChevronDown } from 'lucide-react';
import type { ContextBudget } from '../../src/context/budget.js';
import type { Event, TokenUsage } from '../../src/core/types.js';
import type { Settings } from '../shared.js';

export const efforts: Record<Settings['reasoningEffort'], string> = {
  auto: '自动', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高',
};
export const windows = [32, 64, 128, 256, 512, 1024].map(size => size * 1024);
const number = (n: number) => n.toLocaleString('en-US');
export const windowLabel = (n: number) => n === 1_048_576 ? '1M' : n % 1024 === 0 ? n / 1024 + 'K' : number(n);

type Usage = TokenUsage & {
  budget: ContextBudget;
  source: 'api' | 'estimate';
  usedChars?: number;
};

// Only report the latest request for this model. Never add up several requests
// (each one includes context replayed from the preceding request).
function latestRequest(events: Event[], config: Settings): Usage | undefined {
  const index = events.findLastIndex(event => event.type === 'turn.started');
  if (index < 0 || events[index].model !== config.model) return;
  const usage = events.findLast(event => event.type === 'context.usage') as (Event & Usage) | undefined;
  if (!usage?.budget || events.lastIndexOf(usage) <= index) return;
  const budget = usage.budget;
  if (budget.source === 'fallback') {
    if (config.contextWindowTokens || config.contextChars !== budget.thresholdChars) return;
  } else if (budget.source === 'manual' ? config.contextWindowTokens !== budget.windowTokens : config.contextWindowTokens !== null) return;
  return usage;
}

export function ContextUsage({ events, config, open }: { events: Event[]; config: Settings; open(): void }) {
  const usage = useMemo(() => latestRequest(events, config), [events, config]);
  const steps = useMemo(() => {
    const start = events.findLastIndex(event => event.type === 'turn.started');
    const max = events[start]?.maxSteps;
    if (typeof max !== 'number') return;
    const latest = events.findLastIndex(event => event.type === 'model.start');
    const current = latest > start ? Number(events[latest].step) + 1 : 0;
    return number(current) + ' / ' + number(max);
  }, [events]);
  const { contextWindowTokens: size, contextChars, reasoningEffort } = config;
  const budget = usage?.budget;
  const fallback = budget?.source === 'fallback';
  const tokens = budget && !fallback ? budget.windowTokens : size;
  const ratio = usage && budget && (budget.source === 'fallback'
    ? (usage.usedChars ?? 0) / budget.thresholdChars : usage.totalTokens / budget.windowTokens);
  const percent = ratio !== undefined && ratio > 0 && ratio < 0.01 ? '<1%' : Math.round((ratio ?? 0) * 100) + '%';
  // API limits can cap the effective threshold below the configured percentage.
  const threshold = budget?.source === 'api' ? budget.thresholdTokens / budget.windowTokens
    : fallback ? 1 : config.contextCompactRatio;
  const source = fallback && size === null ? '未识别窗口，按字符压缩' : fallback ? '本地字符预算'
    : budget?.source === 'api' ? '自动识别' : budget?.source === 'profile' ? '模型预设' : '手动设置';
  const capacity = tokens ? windowLabel(tokens) : size === 0 ? number(contextChars) + ' 字符' : '自动';
  return <button className="context-meter" onClick={open} aria-label="设置上下文窗口" aria-haspopup="dialog" aria-describedby="context-details">
    <svg width="14" height="14" viewBox="0 0 18 18" fill="none" strokeWidth="2.5" aria-hidden="true">
      <circle cx="9" cy="9" r="7" stroke="#dce1ea" />
      {!!ratio && <circle cx="9" cy="9" r="7" pathLength="100" transform="rotate(-90 9 9)" stroke={ratio >= threshold ? '#ba772a' : '#486ddb'}
        strokeDasharray={Math.min(ratio * 100, 100) + ' 100'} />}
    </svg>
    <strong>上下文窗口{fallback && ' · ' + capacity}</strong>
    <span>{usage ? <>
      {usage.source === 'api' ? '' : '约 '}{number(usage.totalTokens)}{!fallback && ' / ' + capacity} tokens · {fallback && '字符 '}{percent}
    </> : capacity + (tokens ? ' tokens' : '')}</span>
    <ChevronDown size={12} aria-hidden="true" />
    <span id="context-details" role="tooltip">
      <strong>上下文窗口<span>{usage ? source : capacity}</span></strong>
      {usage && budget && <>
        <span>最近一次请求 · {usage.source === 'api' ? '接口返回' : '本地估算'}<b>{number(usage.totalTokens)} tokens</b></span>
        <span>输入 / 输出<b>{number(usage.inputTokens)} / {number(usage.outputTokens)}</b></span>
        {fallback ? <span>输入字符 / 预算<b>{number(usage.usedChars ?? 0)} / {number(budget.thresholdChars)}</b></span>
          : <><span>窗口大小<b>{number(budget.windowTokens)} tokens</b></span>
            <span>上次请求压缩阈值<b>{number(budget.thresholdTokens)} tokens</b></span>
            <span>当前压缩比例<b>{Math.round(config.contextCompactRatio * 100)}%</b></span></>}
      </>}
      {steps && <span>本轮模型步数<b>{steps}</b></span>}
      {config.provider !== 'demo' && <span>推理强度<b>{efforts[reasoningEffort]}</b></span>}
      <small>点击设置最大窗口和自动压缩阈值</small>
    </span>
  </button>;
}

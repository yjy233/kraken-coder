import { useMemo, useState } from 'react';
import { ChartNoAxesColumn, ReceiptText } from 'lucide-react';
import { cacheRate, formatCost, lastBillingEvent, usageRows, usageSummary } from '../../src/client/billing.js';
import type { Event } from '../../src/core/types.js';
import { Dialog } from './Settings.js';

const scopes = [['session', '整个会话'], ['turn', '本轮'], ['latest', '最近请求']] as const;
type Summary = ReturnType<typeof usageSummary>;

function BillingDetails({ summary, demo, close }: { summary: Summary; demo: boolean; close(): void }) {
  const [scope, select] = useState<keyof Summary>('session');
  const totals = summary[scope];
  const rows = usageRows(totals);
  return <Dialog title="用量与费用" close={close}>
    <div className="billing-panel">
      <div className="billing-scopes" role="group" aria-label="统计范围">
        {scopes.map(([key, label]) => <button key={key} aria-pressed={scope === key}
          onClick={() => select(key)}>{label}</button>)}
      </div>
      {totals.requests ? <>
        <div className="billing-metrics">
          <div><span><ReceiptText />{totals.costRequests && totals.costRequests < totals.requests ? '已知费用' : '费用'}</span>
            <strong>{demo ? '离线免费' : formatCost(totals)}</strong></div>
          <div><span><ChartNoAxesColumn />缓存命中率</span><strong>{cacheRate(totals)}</strong></div>
        </div>
        {totals.cacheInputTokens > 0 && <progress aria-label="缓存命中率" max={totals.cacheInputTokens} value={totals.cachedInputTokens} />}
        <dl>{rows.slice(2).map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
        {demo ? <p>离线 Demo 不调用付费服务，token 数为本地估算。</p> : <p>
          {totals.costRequests < totals.requests && '仅汇总接口返回的费用，未返回的金额不按零计算。'}
          命中率按提供缓存数据的请求计算，等于命中输入量除以对应的总输入量。缓存和推理 token 已含在输入或输出中。
        </p>}
      </> : <p className="billing-empty">当前范围还没有已完成的模型请求。</p>}
    </div>
  </Dialog>;
}

export function Billing({ events, demo, active, open, close }: {
  events: Event[]; demo: boolean; active: boolean; open(): void; close(): void;
}) {
  const last = lastBillingEvent(events);
  const summary = useMemo(() => usageSummary(events), [last]);
  const { session } = summary;
  const cost = session.costRequests ? '会话 ' + formatCost(session) : '会话用量';
  const hit = session.cacheRequests ? '命中 ' + cacheRate(session) : '';
  return <>
    {!demo && session.requests > 0 && <button className="billing-button" aria-label="查看用量与费用" aria-haspopup="dialog"
      title={[cost, hit, '查看用量与费用  /usage'].filter(Boolean).join(' · ')} onClick={open}>
      <ReceiptText /><span className="ellipsis">{cost}</span>
      {hit && <span className="billing-rate ellipsis">{hit}</span>}
    </button>}
    {active && <BillingDetails summary={summary} demo={demo} close={close} />}
  </>;
}

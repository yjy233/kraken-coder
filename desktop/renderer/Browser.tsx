import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ArrowUpRight, Bot, Globe, LoaderCircle, RotateCw, X } from 'lucide-react';
import type { BrowserControl, BrowserState, Target } from '../shared.js';
import { errorText, type Workspace } from './useWorkspace.js';
import { ApprovalCard } from './Conversation.js';
import './browser.css';

export function Browser({ target, workspace, hidden, close }: { target: Target; workspace: Workspace; hidden: boolean; close(): void }) {
  const slot = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<BrowserState>();
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState('');
  const [agent, setAgent] = useState('');
  const url = state?.url ?? '';
  const approval = !workspace.offline && workspace.current?.approvals.find(item => item.name === 'browser');

  function send(command: BrowserControl) {
    setError('');
    void window.kraken.browser(target, command).catch(e => setError(errorText(e)));
  }
  useEffect(() => {
    if (state?.agent) { setAgent(state.agent); return; }
    const timer = setTimeout(() => setAgent(''), 1800);
    return () => clearTimeout(timer);
  }, [state?.agent]);

  useLayoutEffect(() => {
    const stop = window.kraken.onHostEvent(event => {
      if (event.type === 'browser-open' && event.target.workspaceId === target.workspaceId &&
        event.target.sessionId === target.sessionId) { setDraft(undefined); setError(''); }
      if (event.type === 'browser-state' && event.target.workspaceId === target.workspaceId &&
        event.target.sessionId === target.sessionId) setState(event.state);
    });
    const el = slot.current!;
    function resize() {
      const { x, y, width, height } = el.getBoundingClientRect();
      const bounds = hidden || !width || !height ? null :
        { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
      void window.kraken.browser(target, { action: 'layout', bounds }).catch(e => setError(errorText(e)));
    }
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    window.addEventListener('resize', resize);
    resize();
    return () => {
      stop();
      observer.disconnect();
      window.removeEventListener('resize', resize);
      void window.kraken.browser(target, { action: 'layout', bounds: null }).catch(() => {});
    };
  }, [target, hidden]);

  const action = ({ navigate: '打开网页', snapshot: '读取页面', click: '点击控件', fill: '填写文本', scroll: '滚动页面' } as Record<string, string>)[agent];
  return <aside className="browser-pane" aria-label="侧边栏浏览器">
    <div className="pane-head">
      <Globe /><strong className="ellipsis" title={state?.title}>{state?.title || '浏览器'}</strong>
      {action && <span className="browser-activity" role="status"><Bot />{action}</span>}
      <button className="icon" aria-label="关闭浏览器" title="关闭浏览器并清除页面数据"
        onClick={() => { send({ action: 'clear' }); close(); }}><X /></button>
    </div>
    <form className="browser-toolbar" onSubmit={event => {
      event.preventDefault();
      const value = (draft ?? url).trim();
      if (!value) return;
      const local = /^(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(value);
      const address = local ? 'http://' + value : /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : 'https://' + value;
      send({ action: 'navigate', url: address });
      setDraft(undefined);
    }}>
      <button type="button" className="icon" aria-label="后退" disabled={!state?.canGoBack} onClick={() => send({ action: 'back' })}><ArrowLeft /></button>
      <button type="button" className="icon" aria-label="前进" disabled={!state?.canGoForward} onClick={() => send({ action: 'forward' })}><ArrowRight /></button>
      <button type="button" className="icon" aria-label={state?.loading ? '停止加载' : '刷新网页'} disabled={!url && !state?.loading}
        onClick={() => send({ action: state?.loading ? 'stop' : 'reload' })}>{state?.loading ? <X /> : <RotateCw />}</button>
      <div className="browser-address">
        <input aria-label="浏览器地址" placeholder="输入网址" type="text" spellCheck="false" autoComplete="off" value={draft ?? url} title={url}
          onFocus={e => e.currentTarget.select()} onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape') { setDraft(undefined); e.currentTarget.blur(); } }} />
        <button className="icon" type="submit" disabled={!(draft ?? url).trim()} aria-label="前往网址">
          {state?.loading ? <LoaderCircle className="spin" /> : <ArrowUpRight />}
        </button>
      </div>
    </form>
    {(error || state?.error) && <p className="browser-error" role="alert">{error || state?.error}</p>}
    <div className="browser-slot" ref={slot}>
      {!url && <div className="browser-empty">
        <Globe />
        <strong>在这里浏览网页</strong>
        <p>输入网址，或点击画布中的链接。
          {workspace.view?.project.settings.approval === 'read-only' ? '只读模式下 Agent 不能操作浏览器。'
            : workspace.view?.project.settings.approval === 'full-auto' ? '完全权限下 Agent 可直接操作浏览器。' : 'Agent 操作浏览器时会请求你批准。'}</p>
        <small>切换会话后清除浏览数据</small>
      </div>}
    </div>
    {approval && <ApprovalCard key={approval.id} workspace={workspace} approval={approval} />}
  </aside>;
}

import { memo, useCallback, useLayoutEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ArrowDown, Check, ChevronRight, CircleAlert, CircleDashed, Copy, FileCode2, FileText,
  FolderSearch, Globe, Image as ImageIcon, ListChecks, MessageCircleQuestion, Target, LoaderCircle, PencilLine, Search, TerminalSquare, Wrench, X,
} from 'lucide-react';
import { pretty, type Item, type Timeline, type ToolItem } from './session.js';
import type { Workspace } from './useWorkspace.js';
import type { SessionSnapshot } from '../../src/server/protocol.js';
import { safeMarkdown } from './SafeMarkdown.js';
import { AgentCard } from './AgentCard.js';
import { CanvasCard, CanvasFence, CanvasNavigation } from './CanvasCard.js';
import { ChatImage, ImageTarget, MarkdownImage, markdownUrl } from './ChatImage.js';
import { parseCanvas } from '../../src/client/canvas.js';

const toolLabels: Record<string, string> = {
  hook: '运行插件 Hook', mcp_list_tools: '列出 MCP 工具', mcp_call_tool: '调用 MCP 工具',
  ask_user_question: '向你提问', goal_report: '更新目标进度', browser: '操作浏览器', chrome: '操作外部 Chrome', render_canvas: '渲染画布', show_image: '查看图片',
  apply_patch: '应用补丁', read_file: '读取文件', search: '搜索代码', list_files: '查看文件列表',
  update_plan: '更新计划', read_skill: '读取技能', project_instructions: '读取项目指令',
  shell: '运行命令', cancel_job: '停止后台任务', wait_job: '查看后台任务',
  spawn_agent: '分派子任务', send_message: '发送消息', followup_task: '追加子任务', wait_agent: '等待代理消息',
  interrupt_agent: '停止子任务', close_agent: '关闭子任务', list_agents: '查看子任务',
};
const toolIcons = new Map([
  ['apply_patch', PencilLine], ['read_file', FileText], ['search', Search], ['list_files', FolderSearch],
  ['ask_user_question', MessageCircleQuestion], ['goal_report', Target], ['browser', Globe], ['chrome', Globe], ['render_canvas', FileCode2], ['show_image', ImageIcon], ['shell', TerminalSquare], ['update_plan', ListChecks],
]);
const jobStatus = {
  running: '运行中', succeeded: '已完成', failed: '失败', timed_out: '超时', cancelled: '已停止', unknown: '结果未知',
};
function toolDescription(item: ToolItem) {
  try {
    const args = JSON.parse(item.args);
    if (item.name === 'ask_user_question') {
      if (item.result) {
        const { result } = JSON.parse(item.result);
        if (result?.cancelled) return '已跳过';
        if (Array.isArray(result?.answers)) return '已回答 ' + result.answers.length + ' 个问题';
      }
      return Array.isArray(args.questions) ? args.questions.length + ' 个问题' : '';
    }
    if (item.name === 'mcp_list_tools' || item.name === 'mcp_call_tool') return [args.server, args.tool].filter(Boolean).join(' · ');
    if (item.name === 'goal_report') return String(args.reason ?? '');
    if (item.name === 'render_canvas') return String(args.title ?? '');
    if (item.name === 'browser' || item.name === 'chrome') {
      const label = ({ navigate: '打开网页', snapshot: '读取页面', fill: '填写文本', click: '点击控件', scroll: '滚动页面' } as Record<string, string>)[args.action];
      return label ?? '';
    }
    if (item.name === 'apply_patch') return String(args.patch).match(/\*\*\* (?:Update|Delete|Add) File: (.+)/)?.[1];
    return String(args.command ?? args.path ?? args.query ?? args.name ?? '');
  } catch { return ''; }
}
function Tool({ item }: { item: ToolItem }) {
  const Icon = toolIcons.get(item.name) ?? Wrench;
  const Status = { success: Check, running: LoaderCircle, pending: CircleDashed, error: CircleAlert, unknown: CircleAlert }[item.status];
  return <details className="tool">
    <summary><Icon /><span>{toolLabels[item.name] ?? item.name}</span>
      <code className="ellipsis">{toolDescription(item)}</code>
      <Status className={item.status === 'running' ? 'spin' : item.status} />
      <ChevronRight className="caret" />
    </summary>
    <div className="tool-detail">
      {item.args && item.args !== '{}' && <><h4>参数</h4><pre>{pretty(item.args)}</pre></>}
      <h4>结果</h4>
      <pre>{item.result ? pretty(item.result) : item.status === 'unknown' ? '结果未知' : '等待结果…'}</pre>
    </div>
  </details>;
}

function CopyText({ text }: { text: string }) {
  const [state, setState] = useState<'copy' | 'done' | 'error'>('copy');
  async function copy() {
    try { await navigator.clipboard.writeText(text); setState('done'); }
    catch { setState('error'); }
    setTimeout(() => setState('copy'), 2000);
  }
  return <button className="icon copy" title="复制回答" aria-label="复制回答" onClick={() => void copy()}>
    {state === 'done' ? <Check /> : state === 'error' ? <CircleAlert /> : <Copy />}
  </button>;
}

// Demo replies echo the structured tool result. Show files and line-numbered code as text,
// without treating project contents as Markdown or attempting to load any remote assets.
function demoResult(text: string) {
  if (!text.startsWith('{"ok":true,')) return;
  try {
    const { result } = JSON.parse(text);
    if (Array.isArray(result.files)) return <div className="demo-result">
      <strong>找到 {result.files.length} 个文件{result.truncated && '（已截断）'}</strong>
      <pre>{result.files.join('\n')}</pre>
    </div>;
    if (typeof result.content === 'string') return <div className="demo-result">
      <strong>{result.path || result.name}</strong>
      <pre>{result.content}</pre>
      {result.hasMore && <small>仅显示文件开头的内容。</small>}
    </div>;
    return <pre>{pretty(text)}</pre>;
  } catch { return; }
}
const Answer = memo(function Answer({ text, live, demo }: { text: string; live?: boolean; demo?: boolean }) {
  const result = demo && demoResult(text);
  return <article className="answer">
    {result || <Markdown remarkPlugins={[remarkGfm]} skipHtml
      urlTransform={live ? undefined : markdownUrl}
      components={live ? safeMarkdown : { ...safeMarkdown, pre: CanvasFence, img: MarkdownImage }}>{text}</Markdown>}
    {!live && <CopyText text={text} />}
  </article>;
});

const CanvasTool = memo(function CanvasTool({ item }: { item: ToolItem }) {
  const card = parseCanvas(item.args);
  return card ? <CanvasCard {...card} /> : <Tool item={item} />;
}, (a, b) => a.item.args === b.item.args && a.item.result === b.item.result);

function Row({ item, demo, workspace }: { item: Item; demo: boolean; workspace: Workspace }) {
  switch (item.kind) {
    case 'agents': return <AgentCard run={item} workspace={workspace} />;
    case 'tool': {
      if (item.name === 'show_image' && item.status === 'success' && item.result) {
        try {
          const { path, title } = JSON.parse(item.result).result;
          if (typeof path === 'string') return <ChatImage key={path} path={path} label={typeof title === 'string' ? title : undefined} />;
        } catch { /* A malformed receipt remains inspectable as a normal tool call. */ }
      }
      if (item.name === 'render_canvas' && item.status === 'success' && item.result) {
        return <CanvasTool item={item} />;
      }
      return <Tool item={item} />;
    }
    case 'compact': return <details className="reason compact-note"><summary><ChevronRight className="caret" />
      已自动压缩上下文{item.count > 1 && ' · 本轮 ' + item.count + ' 次'}</summary><div>{item.text}</div></details>;
    case 'user': return <div className="user-message">{item.text.includes('![')
      ? <Markdown urlTransform={markdownUrl} components={{ ...safeMarkdown, img: MarkdownImage }}>{item.text}</Markdown>
      : item.text}</div>;
    case 'assistant': return <Answer text={item.text} demo={demo} />;
    case 'reasoning':
    case 'receipt': return <details className="reason"><summary><ChevronRight className="caret" />
      {item.kind === 'reasoning' ? '模型思考' : '后台任务结果'}</summary><div>{item.text}</div></details>;
    default: return <div className={'notice-row ' + item.kind}>{item.text}</div>;
  }
}

export function Transcript({ workspace: w, timeline }: { workspace: Workspace; timeline: Timeline }) {
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [jump, setJump] = useState(false);
  const current = w.current!;
  const running = current.turn?.status === 'running';
  const demo = w.view?.project.settings.provider === 'demo';
  const openLink = useCallback((url: string) => {
    if (w.target) void window.kraken.browser(w.target, { action: 'open-link', url })
      .catch(() => w.setNotice('无法打开画布链接，请检查网址和当前会话。'));
  }, [w.target, w.setNotice]);
  function bottom() {
    const container = scroll.current;
    if (container) container.scrollTop = container.scrollHeight;
    follow.current = true; setJump(false);
  }
  useLayoutEffect(() => {
    if (follow.current || timeline.items.at(-1)?.kind === 'user') bottom();
  }, [current, timeline.items]);
  useLayoutEffect(() => {
    const content = scroll.current?.firstElementChild;
    if (!content) return;
    const resize = new ResizeObserver(() => { if (follow.current) bottom(); });
    resize.observe(content);
    return () => resize.disconnect();
  }, []);
  return <ImageTarget.Provider value={w.target}><CanvasNavigation.Provider value={openLink}><div className="transcript">
    <div className="scroll" ref={scroll} onScroll={e => {
      const el = e.currentTarget;
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 56;
      setJump(!follow.current);
    }}>
      <div className="column conversation">
        {timeline.items.map((item, index) => <Row key={item.kind === 'agents' ? 'agents-' + item.turnId : index}
          item={item} demo={demo} workspace={w} />)}
        {current.reasoning && <details className="reason" open><summary><ChevronRight className="caret" />模型思考</summary><div>{current.reasoning}</div></details>}
        {current.answer && <Answer text={current.answer} live />}
        {running && !w.offline && !current.answer && !current.reasoning && !current.questions?.length && <div className="working">
          {current.approvals.length ? <><CircleAlert />等待审批</> : <><LoaderCircle className="spin" />正在处理…</>}
        </div>}
        {current.turn?.status === 'failed' && current.turn.error && timeline.items.at(-1)?.kind !== 'error'
          && <div className="notice-row error">{current.turn.error}</div>}
      </div>
    </div>
    {jump && <button className="icon jump" onClick={bottom} aria-label="滚动到底部"><ArrowDown /></button>}
  </div></CanvasNavigation.Provider></ImageTarget.Provider>;
}

function Preview({ preview }: { preview: string }) {
  return <pre className="patch">{preview.split('\n').map((line, i) => <span key={i}
    className={line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : line.startsWith('*** ') ? 'header' : ''}>{line + '\n'}</span>)}</pre>;
}

export function ApprovalCard({ workspace: w, approval }: {
  workspace: Workspace; approval: SessionSnapshot['approvals'][number];
}) {
  const key = 'approve-' + approval.id;
  const prefix = approval.agentPath && '[' + approval.agentPath + ']\n';
  const preview = prefix && approval.preview.startsWith(prefix)
    ? approval.preview.slice(prefix.length) : approval.preview;
  const decide = (approved: boolean) => void w.act(key, target => window.kraken.approve(target, approval.id, approved));
  return <section className="approval">
    <h3><CircleAlert />需要批准 · {toolLabels[approval.name] ?? approval.name}</h3>
    {approval.agentPath && <code className="approval-agent">{approval.agentPath}</code>}
    {approval.name === 'apply_patch' ? <Preview preview={preview} /> : <pre>{preview}</pre>}
    {approval.effect === 'shell' && <p className="warning">请核对命令，它将在本机运行。</p>}
    <div className="approval-actions">
      <button className="secondary" disabled={w.busy.includes(key) || w.opening} onClick={() => decide(false)}>拒绝</button>
      <button className="primary" disabled={w.busy.includes(key) || w.opening} onClick={() => decide(true)}>批准本次</button>
    </div>
  </section>;
}

export function Inspector({ workspace: w, timeline, close }: {
  workspace: Workspace; timeline: Timeline; close: () => void;
}) {
  const current = w.current;
  const jobs = current?.jobs ?? [];
  return <aside className="inspector">
    <div className="pane-head"><strong>变更审阅</strong><button className="icon" aria-label="关闭审阅" onClick={close}><X /></button></div>
    <div className="inspect-scroll">
      {!w.offline && current?.approvals.map(approval => <ApprovalCard key={approval.id} workspace={w} approval={approval} />)}
      <section>
        <h3>本轮已写入<span>{timeline.paths.length}</span></h3>
        {timeline.paths.map(path => <div className="file-row" key={path}><FileCode2 />{path}</div>)}
        {!timeline.paths.length && <p>暂无已确认的文件变更</p>}
        {timeline.uncertainPatch && <p className="warning">补丁未正常完成，请核对工作区中的实际文件。</p>}
      </section>
      <section>
        <h3>后台任务<span>{jobs.length}</span></h3>
        {jobs.map(job => <div className="job" key={job.job_id}>
          <code>{job.command}</code>
          <div className="row">{job.wake_pending ? '等待续轮' : jobStatus[job.status]}
            {job.exit_code != null && ' · 退出码 ' + job.exit_code}
            {(job.status === 'running' || job.wake_pending) && <button className="small"
              disabled={w.offline || w.busy.includes(job.job_id)}
              onClick={() => void w.act(job.job_id, target => window.kraken.cancelJob(target, job.job_id))}>
              {job.wake_pending ? '撤销续轮' : '停止'}
            </button>}
          </div>
        </div>)}
        {!jobs.length && <p>暂无后台任务</p>}
      </section>
      <section>
        <h3>工具调用<span>{timeline.tools.length}</span></h3>
        {!timeline.tools.length && <p>本次会话还没有调用工具</p>}
        {timeline.tools.slice().reverse().map((item, index) => <Tool key={timeline.tools.length - index} item={item} />)}
      </section>
    </div>
  </aside>;
}

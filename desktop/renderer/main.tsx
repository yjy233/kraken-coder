import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Archive, ArrowUp, CalendarClock, Check, AppWindow, ChevronDown, ChevronRight, CircleAlert, CornerDownLeft, FileText, Folder, FolderOpen, FolderPlus,
  Globe, Keyboard, Layers3, ListEnd, LoaderCircle, MessageCircle, Monitor, PanelLeft, PanelRight, PanelsTopLeft,
  Plus, Puzzle, RotateCw, Search, Settings2, ShieldCheck, Slash, Sparkles, Square, SquarePen, Terminal, Workflow, X,
} from 'lucide-react';
import type { Activity, Project, SessionSummary } from '../shared.js';
import { useWorkspace, type Workspace } from './useWorkspace.js';
import { projectTimeline } from './session.js';
import { Inspector, Transcript } from './Conversation.js';
import { ContextUsage, efforts } from './ContextUsage.js';
import { Billing } from './Billing.js';
import { Dialog, permissions, SettingsDialog } from './Settings.js';
import { Browser } from './Browser.js';
import { CanvasViewer } from './CanvasCard.js';
import { AgentPane, AgentSelection } from './AgentCard.js';
import type { AgentRun } from './agents.js';
import { useCommandInput, type CommandActions } from './CommandInput.js';
import { commands } from './commands.js';
import { QuestionCard } from './QuestionCard.js';
import { GoalBar } from './GoalBar.js';
import { ArchivesDialog, DeleteDialog, SessionMenu } from './SessionActions.js';
import './main.css';
import './questions.css';
import { ExtensionsDialog } from './Extensions.js';
import { SchedulesDialog } from './Schedules.js';

function ActivityDot({ activity }: { activity?: Activity }) {
  if (!activity) return null;
  const status = activity.approvals ? '等待审批' : activity.questions ? '等待回答' : activity.running ? '运行中' : activity.jobs ? '后台任务运行中'
    : activity.wakePending ? '等待续轮' : activity.inputs ? '有待发消息' : '';
  return status ? <i className={'dot ' + (activity.approvals || activity.questions ? 'amber' : 'blue')} aria-label={status} title={status} /> : null;
}

function when(timestamp: string) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  const now = new Date();
  return now.toDateString() === date.toDateString()
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

type Modal = 'settings' | 'context' | 'usage' | 'schedules' | 'keys' | 'search' | 'forget' | 'archives' | 'delete' | 'help' | 'skills' | 'plugins' | 'canvas' | null;

function Sidebar({ workspace: w, hide, show, remove }: {
  remove: (session: SessionSummary) => void;
  workspace: Workspace; hide: () => void; show: (modal: Modal, project?: Project) => void;
}) {
  const [collapsed, setCollapsed] = useState('');
  const selected = w.view?.project.workspaceId;
  return <aside className="sidebar">
    <div className="titlebar"><button className="icon" onClick={hide} title="收起侧栏  ⌘B" aria-label="收起侧栏"><PanelLeft /></button></div>
    <nav>
      {selected && <button disabled={w.opening} onClick={() => void w.create()}><SquarePen />新建会话<kbd>⌘N</kbd></button>}
      <button disabled={w.opening} onClick={() => void w.choose()}><FolderOpen />打开项目<kbd>⌘O</kbd></button>
      {!!w.projects.length && <button onClick={() => show('search')}><Search />搜索<kbd>⌘K</kbd></button>}
      {selected && <button aria-label="定时任务" disabled={w.opening} onClick={() => show('schedules')}><CalendarClock />定时任务</button>}
      {selected && <button disabled={w.opening || w.offline} onClick={() => show('archives')}><Archive />已归档会话</button>}
    </nav>
    <div className="side-caption">最近项目{!!w.projects.length && <button className="icon" disabled={w.opening} aria-label="添加项目"
      onClick={() => void w.choose()}><FolderPlus /></button>}</div>
    <div className="project-list">
      {!w.projects.length && <p>打开的项目将显示在这里</p>}
      {w.projects.map(project => {
        const id = project.workspaceId, current = id === selected;
        const expanded = current && collapsed !== id;
        const activities = w.activity[id] ?? [];
        const activity = activities.find(item => item.approvals || item.questions) ?? activities.find(item => item.running || item.jobs || item.inputs);
        return <section key={id}>
          <div className="project-head">
            <button className="project" title={project.path} disabled={w.opening}
              onClick={() => {
                if (current && !w.offline) setCollapsed(expanded ? id : '');
                else { setCollapsed(''); void w.recent(id, activity?.sessionId); }
              }}>
              {expanded ? <ChevronDown /> : <ChevronRight />}<Folder /><strong className="ellipsis">{project.name}</strong>
              {!expanded && <ActivityDot activity={activity} />}
            </button>
            {current && <button className="icon project-add" title="新建会话" aria-label="在项目中新建会话"
              disabled={w.opening} onClick={() => { setCollapsed(''); void w.create(); }}><Plus /></button>}
            <button className="icon project-remove" title="从最近项目移除" aria-label={'移除 ' + project.name}
              disabled={w.opening} onClick={() => show('forget', project)}><X /></button>
          </div>
          {expanded && <div className="sessions">
            {w.view?.sessions.map(session => <div key={session.id} className="session-row"
              onContextMenu={event => { event.preventDefault(); event.currentTarget.querySelector<HTMLButtonElement>('.session-more')?.click(); }}>
              <button className="session-select" title={session.title} disabled={w.opening}
                aria-current={w.target?.sessionId === session.id ? 'page' : undefined} onClick={() => w.switchSession(session)}>
                <ActivityDot activity={activities.find(item => item.sessionId === session.id)} />
                <span className="ellipsis">{session.title}</span><time>{when(session.updatedAt)}</time>
              </button>
              <SessionMenu workspace={w} session={session} remove={remove} />
            </div>)}
          </div>}
        </section>;
      })}
    </div>
    <footer>
      <div className="wordmark"><span className="brand">k</span>Kraken</div>
      <button className="icon" title="快捷键" aria-label="快捷键" onClick={() => show('keys')}><Keyboard /></button>
      {selected && <button className="icon" title="项目设置  ⌘," aria-label="项目设置" onClick={() => show('settings')}><Settings2 /></button>}
    </footer>
  </aside>;
}

function Welcome({ workspace: w }: { workspace: Workspace }) {
  return <div className="welcome">
    <div className="welcome-art" aria-hidden="true">
      <svg viewBox="0 0 680 160" fill="none">
        <defs>
          <linearGradient id="tide" x1="0" y1="0" x2="1" y2="0">
            <stop stopColor="#adc7fe" stopOpacity="0" />
            <stop offset=".28" stopColor="#86aeff" />
            <stop offset=".68" stopColor="#8f9ff6" />
            <stop offset="1" stopColor="#c3d5ff" stopOpacity="0" />
          </linearGradient>
        </defs>
        {Array.from({length: 13}, (_, n) => <path key={n} stroke="url(#tide)" opacity={0.2 + n * .017} strokeWidth=".9"
          d={'M0 ' + (93 - n * 2) + ' C130 ' + (145 - n * 7) + ' 175 ' + (16 + n * 2) + ' 260 ' + (65 + n * 3.7) +
            ' S393 ' + (142 - n * 7) + ' 474 ' + (66 - n * 1.5) + ' S590 ' + (118 + n * 2) + ' 680 ' + (63 + n * 2)} />)}
      </svg>
      <img src="./avatar.jpg" alt="" />
    </div>
    <h1>欢迎使用 Kraken</h1>
    <p>选择一个本地项目，开始阅读、修改和验证代码。</p>
    <button className="primary open" disabled={w.opening} onClick={() => void w.choose()}><FolderOpen />打开本地项目<kbd>⌘O</kbd></button>
    <small><Monitor />新项目使用全局默认模型，首次配置前可体验离线 Demo</small>
  </div>;
}

function Composer({ workspace: w, empty, actions, modal, close }: {
  workspace: Workspace; empty: boolean; actions: CommandActions; modal: Modal; close(): void;
}) {
  const current = w.current!;
  const { project } = w.view!, config = project.settings;
  const demo = config.provider === 'demo', running = current.turn?.status === 'running';
  const disabled = w.offline || w.opening, sending = w.busy.includes('send'), stopping = w.busy.includes('stop');
  const { settings, review } = actions;
  const pending = running && !w.offline ? current.questions?.find(item => item.turnId === current.turn?.id) : undefined;
  const { field, chooseSkill, canSend, fill, submit, stop, local } = useCommandInput(w, actions);
  return <div className="column composer-area">
    {(modal === 'skills' || modal === 'plugins') && <ExtensionsDialog project={project} tab={modal}
      close={close} choose={name => { close(); chooseSkill(name); }} />}
    {empty && <div className="intro">
      <img src="./avatar.jpg" alt="" />
      <h1>今天想做点什么？</h1>
      <span className="row ellipsis" title={project.path}><Folder />{project.name}</span>
    </div>}
    {!w.offline && !!current.approvals.length && <button className="callout" onClick={current.approvals[0].name === 'browser' ? actions.browser : review}>
      <CircleAlert />{current.approvals.length} 项操作等待审批<span>查看详情</span><ChevronRight />
    </button>}
    {current.inputs.length > 0 && <div className="queued">
      {current.inputs.map(item => <div className="row" key={item.id}>
        <small>{item.kind === 'follow_up' ? '下一轮' : running && current.turn?.id === item.turnId ? '待调整' : '未送达'}</small>
        <span className="ellipsis" title={item.message}>{item.message}</span>
        <button className="icon" aria-label="移除待发消息" disabled={disabled || w.busy.includes(item.id)}
          onClick={() => void w.act(item.id, target => window.kraken.removeInput(target, item.id))}><X /></button>
      </div>)}
      {!running && current.inputs.some(item => item.kind === 'follow_up') && <button className="small" disabled={disabled || w.busy.includes('resume')}
        onClick={() => void w.act('resume', target => window.kraken.resumeFollowUps(target))}>继续队列</button>}
    </div>}
    {w.goal && <GoalBar workspace={w} goal={w.goal} />}
    {pending && <QuestionCard key={pending.id} workspace={w} request={pending} />}
    <div className="compose">
      {field}
      <div className="compose-actions">
        {!w.draft && <button className="slash-trigger" onClick={() => fill('/')} aria-label="斜杠命令" title="查看命令  /"><Slash /></button>}
        <button onClick={settings} title={project.useGlobalModel ? '选择模型 · 跟随全局默认' : '选择模型 · 项目独立'} className="model">
          {project.useGlobalModel ? <Globe /> : demo ? <Terminal /> : <Sparkles />}<span className="ellipsis">{demo ? '离线 Demo' : config.model}</span>
          {!demo && config.reasoningEffort !== 'auto' && <span className="effort-value">{efforts[config.reasoningEffort]}</span>}
          <ChevronDown />
        </button>
        <button onClick={settings} title="工具权限" className="policy"><ShieldCheck /><span>{permissions[config.approval]}</span><ChevronDown /></button>
        <button className="extensions-trigger" title="技能与插件  $" aria-label="技能与插件" aria-haspopup="dialog"
          disabled={disabled} onClick={() => actions.extensions('skills')}><Puzzle /><span>扩展</span></button>
        <span className="spacer" />
        {running && <>
          {!local && <button className="small follow-up" aria-label="排到下一轮" disabled={!canSend} title="排到下一轮  ⌘↵" onClick={() => submit(true)}><ListEnd /><span>排到下一轮</span></button>}
          <button className="circle stop" aria-label="停止任务" title="停止任务" disabled={disabled || stopping}
            onClick={() => stop()}><Square fill="currentColor" /></button>
        </>}
        {(!running || !!w.draft.trim()) && <button className="circle send" aria-label={running ? '调整当前任务' : '发送'}
          title={running ? '调整当前任务  ↵' : '发送  ↵'} disabled={!canSend} onClick={() => submit()}>
          {sending ? <LoaderCircle className="spin" /> : <ArrowUp />}
        </button>}
      </div>
    </div>
    <div className="compose-foot">
      {local?.name === '/goal' ? <span className="goal-hint">
        {demo ? '输入离线指令作为目标，如 /goal /files' : '输入目标，每次启动或继续最多运行 5 轮。可随时暂停。'}
      </span> : <span>{running ? 'Enter 调整当前任务  ·  ⌘ Enter 排到下一轮' : demo ? '离线 Demo 仅支持预设指令' : 'Shift + Enter 换行'}</span>}
      <Billing events={current.events} demo={demo} active={modal === 'usage'} open={actions.usage} close={close} />
      <ContextUsage config={config} events={current.events} open={actions.context} />
    </div>
    {empty && local?.name !== '/goal' && <div className="suggestions">
      {demo ? <>
        <button onClick={() => fill('/agents')}><Workflow />并行子任务<code>/agents</code></button>
        <button onClick={() => fill('/files')}><Layers3 />列出文件<code>/files</code></button>
        <button onClick={() => fill('/read README.md')}><FileText />阅读 README</button>
        <button onClick={() => fill('/search TODO')}><Search />搜索 TODO</button>
      </> : <>
        <button onClick={() => fill('梳理项目结构，解释核心模块及其调用关系。')}><Layers3 />了解项目结构</button>
        <button onClick={() => fill('找出当前项目的测试入口，并运行测试，分析失败原因。')}><Check />运行测试</button>
        <button onClick={() => fill('审查当前改动，指出可能引入的错误和缺少的测试。')}><Search />审查改动</button>
      </>}
    </div>}
  </div>;
}

function App() {
  const w = useWorkspace();
  const [chromeSession, setChromeSession] = useState<string>();
  const chromeOpen = !!w.key && w.key === chromeSession;
  const chromeDisabled = !w.current || w.opening || w.offline || w.busy.includes('chrome');
  function chrome(close = false) {
    void w.act('chrome', target => window.kraken.chrome(target, { action: close ? 'close' : chromeOpen ? 'focus' : 'open' }));
  }
  useEffect(() => {
    const target = w.target;
    if (!target || w.offline || !w.current) return;
    let current = true;
    const off = window.kraken.onHostEvent(event => {
      if (event.type !== 'chrome-state' || event.target.workspaceId !== target.workspaceId || event.target.sessionId !== target.sessionId) return;
      current = false;
      setChromeSession(event.state.open ? w.key : undefined);
    });
    void window.kraken.chrome(target, { action: 'status' }).then(state => {
      if (current) setChromeSession(state.open ? w.key : undefined);
    }).catch(() => {});
    return () => { current = false; off(); };
  }, [w.key, w.offline, !!w.current]);
  const [sidebar, setSidebar] = useState(true);
  const [pane, setPane] = useState<'review' | 'browser' | { session: string; turn: string; agent: string } | null>(null);
  const [deleting, setDeleting] = useState<SessionSummary>();
  const [modal, setModal] = useState<Modal>(null);
  const [remove, setRemove] = useState<Project>();
  const [search, setSearch] = useState('');
  const activeTurnId = !w.offline && w.current?.turn?.status === 'running' ? w.current.turn.id : undefined;
  const timeline = useMemo(() => projectTimeline(w.current?.events ?? [], activeTurnId), [w.current?.events, activeTurnId]);
  const project = w.view?.project;
  const approval = w.current?.approvals[0];
  const approvalPane = approval?.name === 'browser' ? 'browser' : 'review';
  const empty = !timeline.items.length && !w.current?.turn;
  const close = () => setModal(null);
  function show(value: Modal, project?: Project) { setRemove(project); setSearch(''); setModal(value); }
  const settings = () => show('settings');
  const askDelete = (session: SessionSummary) => { setDeleting(session); show('delete'); };
  const toggleReview = () => setPane(old => old === 'review' ? null : 'review');
  useEffect(() => { if (approval) setPane(approvalPane); }, [approval?.id, approvalPane]);
  useEffect(() => window.kraken.onHostEvent(event => {
    if (event.type === 'browser-open' && event.target.workspaceId === w.target?.workspaceId &&
        event.target.sessionId === w.target.sessionId) setPane('browser');
  }), [w.key]);
  useEffect(() => { setModal(null); }, [w.key]);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (modal || event.isComposing || !(event.metaKey || event.ctrlKey)) return;
      const key = event.key.toLowerCase();
      if (key === 'o' && !w.opening) void w.choose();
      else if (key === 'n' && !w.opening) void w.create();
      else if (key === 'k') show('search');
      else if (key === 'b') setSidebar(value => !value);
      else if (key === ',' && project) settings();
      else if (key === 'j' && project) toggleReview();
      else return;
      event.preventDefault();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });
  const matches = (text: string) => text.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase());
  const sessions = w.view?.sessions.filter(s => matches(s.title)) ?? [];
  const projects = w.projects.filter(p => matches(p.name) || matches(p.path));
  const title = w.view?.sessions.find(s => s.id === w.target?.sessionId)?.title ?? '新会话';
  const inspecting = !!project && pane === 'review';
  const browsing = !!w.current && pane === 'browser';
  const selection = pane && typeof pane === 'object' && pane.session === w.key ? pane : undefined;
  const run = selection && timeline.items.find((item): item is AgentRun => item.kind === 'agents' && item.turnId === selection.turn);
  const selected = selection && run?.agents.get(selection.agent);
  return <div className={'layout' + (inspecting || browsing || selected ? ' inspecting' : '')}>
    {sidebar && <Sidebar workspace={w} hide={() => setSidebar(false)} show={show} remove={askDelete} />}
    <main>
      <header className={sidebar ? '' : 'reserve'}>
        {!sidebar && <button className="icon" title="展开侧栏  ⌘B" aria-label="展开侧栏" onClick={() => setSidebar(true)}><PanelLeft /></button>}
        {project ? <>
          <strong className="ellipsis" title={title}>{title}</strong>
          <ChevronRight className="crumb" /><span className="ellipsis" title={project.path}>{project.name}</span>
          <span className="spacer" />
          {w.offline && <button className="small" onClick={() => void w.recent(project.workspaceId, w.target?.sessionId)}><RotateCw />重新连接</button>}
          {!sidebar && <button className="icon" aria-label="新建会话" onClick={() => void w.create()}><SquarePen /></button>}
          <button className="icon" aria-label="项目设置" title="项目设置  ⌘," onClick={settings}><Settings2 /></button>
          <button className="icon" aria-label="打开画布" title="打开画布" disabled={!w.target} onClick={() => show('canvas')}><PanelsTopLeft /></button>
          <button className="icon" aria-label="浏览器" title="浏览器" aria-pressed={browsing} disabled={!w.target}
            onClick={() => setPane(browsing ? null : 'browser')}><Globe /></button>
          <button className={'icon chrome-toggle' + (chromeOpen ? ' active' : '')} aria-label="外部 Chrome"
            title={chromeOpen ? '切换到外部 Chrome' : '打开独立的外部 Chrome 窗口'} aria-pressed={chromeOpen}
            disabled={chromeDisabled} onClick={() => chrome()}><AppWindow /></button>
          {chromeOpen && <button className="icon chrome-close" aria-label="关闭外部 Chrome" title="关闭本会话的 Chrome 窗口"
            disabled={chromeDisabled} onClick={() => chrome(true)}><X /></button>}
          <button className="icon" aria-label="变更审阅" title="变更审阅  ⌘J" aria-pressed={inspecting} onClick={toggleReview}><PanelRight /></button>
        </> : <strong>Kraken</strong>}
      </header>
      {w.notice && <div className="notice"><CircleAlert /><span>{w.notice}</span><button className="icon" aria-label="关闭提示" onClick={() => w.setNotice('')}><X /></button></div>}
      {w.view?.temporaryKey && <div className="notice temporary-key-notice" role="status">
        <CircleAlert /><span>系统未能加密{project?.useGlobalModel ? '全局' : '项目'} API Key。密钥仅本次运行有效，重启后需重新填写。</span>
        <button className="small" disabled={w.busy.includes('retryKey') || w.opening || w.offline || !w.current}
          onClick={() => void w.retryKey()}>{w.busy.includes('retryKey') ? <LoaderCircle className="spin" /> : <RotateCw />}重试保存</button>
      </div>}
      {!project && !w.opening ? <Welcome workspace={w} /> : w.current && project ? <div className={'workspace' + (empty ? ' empty' : '')}>
        {!empty && <AgentSelection.Provider value={{ selected, inspect: (run, agent) =>
          setPane({ session: w.key, turn: run.turnId, agent: agent.id }) }}>
          <Transcript key={w.key} workspace={w} timeline={timeline} />
        </AgentSelection.Provider>}
        <Composer key={w.key} workspace={w} empty={empty} modal={modal} close={close} actions={{
          settings, context: () => show('context'), usage: () => show('usage'), canvas: () => show('canvas'), schedules: () => show('schedules'),
          review: () => setPane('review'), browser: () => setPane('browser'), chrome, archives: () => show('archives'),
          remove: askDelete, extensions: show, help: () => show('help'),
        }} />
      </div> : <div className="loading">{w.opening || w.target && !w.offline ? <LoaderCircle className="spin" /> :
        w.view?.keyUnavailable ? <div className="row">{project?.useGlobalModel ? '全局默认模型' : '本项目'}缺少可用的 API Key。<button className="secondary" onClick={settings}>配置模型和密钥</button></div> :
        <button className="secondary" onClick={() => project && void w.recent(project.workspaceId)}>重新打开项目</button>}</div>}
    </main>
    {inspecting && <Inspector key={w.key} workspace={w} timeline={timeline} close={() => setPane(null)} />}
    {selected && run && <AgentPane key={JSON.stringify(selection)} workspace={w} agent={selected} run={run} close={() => setPane(null)} />}
    {browsing && w.target && <Browser key={w.key} workspace={w} target={w.target} hidden={!!modal} close={() => setPane(null)} />}
    {modal === 'canvas' && <CanvasViewer workspace={w} close={close} />}
    {modal === 'delete' && deleting && <DeleteDialog session={deleting} workspace={w} close={close} />}
    {modal === 'schedules' && project && <SchedulesDialog key={project.workspaceId} workspace={w} close={close} />}
    {modal === 'archives' && w.view && <ArchivesDialog workspace={w} close={close} remove={askDelete} />}
    {modal === 'help' && project && <Dialog title="斜杠命令" close={close}>
      <p>在输入框中键入 /，使用 ↑ ↓ 选择，Tab 补全，Enter 确认。输入 $ 可搜索技能。</p>
      <div className="shortcuts command-help">{commands(project.settings.provider === 'demo').map(([name, description]) =>
        <div className="row" key={name}><code>{name}</code>{description}</div>)}</div>
    </Dialog>}
    {(modal === 'settings' || modal === 'context') && w.view &&
      <SettingsDialog view={w.view} contextOnly={modal === 'context'} saved={w.saved} close={close} />}
    {modal === 'keys' && <Dialog title="快捷键" close={close}>
      <div className="shortcuts">{[['打开本地项目','⌘O'],['新建会话','⌘N'],['搜索项目与会话','⌘K'],['显示或隐藏侧栏','⌘B'],['变更审阅','⌘J'],['项目设置','⌘,'],['发送或调整当前任务','↵'],['排到下一轮','⌘↵'],['输入换行','⇧↵'],['查看斜杠命令','/']].map(([label, key]) =>
        <div className="row" key={key}>{label}<kbd>{key}</kbd></div>)}</div>
    </Dialog>}
    {modal === 'search' && <Dialog title="搜索项目与会话" close={close}>
      <input autoFocus type="search" placeholder="搜索最近项目和当前项目的会话" aria-label="搜索内容" value={search} onChange={e => setSearch(e.target.value)} />
      <div className="results">
        {sessions.map(session => <button key={session.id} onClick={() => { close(); w.switchSession(session); }}>
          <MessageCircle /><span className="ellipsis">{session.title}</span><CornerDownLeft /></button>)}
        {projects.map(item => <button key={item.workspaceId} onClick={() => { close(); void w.recent(item.workspaceId); }}>
          <Folder /><span className="ellipsis">{item.name}</span><span className="ellipsis result-path">{item.path}</span></button>)}
        {!sessions.length && !projects.length && <p>没有匹配的项目或会话。</p>}
      </div>
    </Dialog>}
    {modal === 'forget' && remove && <Dialog title="移出最近项目？" close={close}>
      <p>将「{remove.name}」移出最近项目列表并删除该项目的定时任务。已有会话和本地文件会保留。</p>
      <div className="dialog-actions"><button className="secondary" onClick={close}>取消</button>
        <button className="primary" onClick={() => { void w.forget(remove.workspaceId); close(); }}>移出列表</button></div>
    </Dialog>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);

import { useState } from 'react';
import {
  ArrowRight, ArrowUp, Bot, Check, ChevronRight, CircleAlert, CircleCheck, Clock3, CornerDownRight, FolderSearch,
  Inbox, LoaderCircle, MessageSquarePlus, Network, Play, Square, Wrench, X,
} from 'lucide-react';
import type { AgentMail } from '../../src/runtime/types.js';
import { busyAgent, type AgentNode, type AgentRun, type AgentView } from './agents.js';
import type { Workspace } from './useWorkspace.js';

const statuses = {
  running: '运行中', waiting: '等消息', completed: '已完成', failed: '失败',
  cancelled: '已停止', closed: '已关闭', interrupted: '已中断',
};
const mailKinds = { task: '任务', message: '消息', result: '结果', error: '错误', cancelled: '停止' };
type Props = { run: AgentRun; workspace: Workspace };

function State({ status }: { status: AgentView['status'] }) {
  const Icon = { running: LoaderCircle, waiting: Clock3, completed: CircleCheck, failed: CircleAlert,
    cancelled: Square, closed: Check, interrupted: CircleAlert }[status];
  return <span className={'agent-status ' + status}>
    <Icon className={status === 'running' ? 'spin' : undefined} />{statuses[status]}
  </span>;
}

function Controls({ run, workspace: w, agent }: Props & { agent: AgentView }) {
  const [composing, setComposing] = useState<'send' | 'followup'>();
  const [text, setText] = useState('');
  const key = 'agent-' + agent.id;
  const disabled = w.busy.includes(key) || w.opening;
  const running = busyAgent(agent);
  const parent = run.agents.get(agent.parentId);
  const blocked = !running && agent.parentId !== 'root' && (!parent || !busyAgent(parent));
  if (!run.live || w.offline || agent.status === 'closed' || agent.status === 'interrupted') return null;
  const mode = running ? 'send' : 'followup';
  const open = composing === mode;
  function submit(action: 'send' | 'followup' | 'interrupt') {
    if (disabled || (action !== 'interrupt' && !text.trim())) return;
    void w.act(key, async target => {
      await window.kraken.agentAction(target, run.turnId, agent.id, action, action === 'interrupt' ? undefined : text.trim());
      setText(''); setComposing(undefined);
    });
  }
  return <div className="agent-controls">
    {!open && <button disabled={disabled || blocked} title={blocked ? '需要先唤醒上级 Agent' : undefined}
      onClick={() => setComposing(mode)}>
      {running ? <><MessageSquarePlus />发消息</> : <><Play />唤醒</>}
    </button>}
    {running && !open && <button disabled={disabled} className="agent-stop" onClick={() => submit('interrupt')}>
      <Square />停止
    </button>}
    {open && <form className="agent-note" onSubmit={event => { event.preventDefault(); submit(mode); }}>
      <textarea autoFocus aria-label={'发给 ' + agent.name} rows={1} maxLength={8000} disabled={disabled || blocked}
        value={text} onChange={event => setText(event.target.value)} placeholder={running ? '补充消息…' : '输入新任务以唤醒此 Agent…'}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Escape') { event.preventDefault(); setComposing(undefined); }
          if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit(mode); }
        }} />
      <button type="button" aria-label="取消编辑" disabled={disabled} onClick={() => setComposing(undefined)}><X /></button>
      <button className="agent-submit" aria-label={running ? '发送消息' : '发送并唤醒'} type="submit"
        disabled={disabled || blocked || !text.trim()}><ArrowUp /></button>
    </form>}
  </div>;
}

export function AgentDetails({ agent, run }: { agent: AgentView; run: AgentRun }) {
  const turns = run.executions(agent.id);
  return <div className="agent-detail">
    <code className="agent-path">{agent.path}</code>
    {turns.map(({ agent: turn, tools }, index) => <div key={turn.turnId} className="agent-turn" data-turn-id={turn.turnId}>
      {turns.length > 1 && <div className="agent-turn-caption">
        <strong>第 {index + 1} 轮</strong><State status={turn.status} />
      </div>}
      <p>{turn.task}</p>
      {tools.length > 0 && <div className="agent-tools">{tools.map(tool => <div key={tool.callId} title={tool.callId}>
        <CornerDownRight /><code className="ellipsis">{tool.name}</code><State status={tool.status} />
      </div>)}</div>}
      {turn.result && <div className={turn.turnId === agent.turnId ? 'agent-turn-result agent-result' : 'agent-turn-result'}>
        <strong>执行结果</strong><p>{turn.result}</p>
      </div>}
    </div>)}
  </div>;
}

function Branch({ node, ...props }: Props & { node: AgentNode }) {
  const { agent, children } = node;
  const [expanded, setExpanded] = useState(false);
  const tools = Array.from(props.run.tools.values()).filter(tool => tool.agentId === agent.id);
  const latest = tools.at(-1);
  const Icon = agent.role === 'explorer' ? FolderSearch : Wrench;
  return <li>
    <div className="agent-entry">
      <button className="agent-heading" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        <span className={'agent-symbol ' + agent.role}><Icon /></span>
        <strong className="ellipsis" title={agent.path}>{agent.name}</strong>
        <span className="agent-role">{agent.role === 'explorer' ? '只读探索' : '执行任务'}</span>
        <State status={agent.status} /><ChevronRight className="caret" />
      </button>
      <div className="agent-info">
        {expanded ? <AgentDetails agent={agent} run={props.run} /> : <>
          <p className="clamp" title={agent.task}>{agent.task}</p>
          {latest && <div className="agent-last"><Wrench />{tools.length} 次工具调用 · <code className="ellipsis">{latest.name}</code></div>}
        </>}
        <Controls {...props} agent={agent} />
      </div>
    </div>
    {!!children.length && <ul>{children.map(child => <Branch {...props} key={child.agent.id} node={child} />)}</ul>}
  </li>;
}

function Mail({ mail, run }: { mail: AgentMail; run: AgentRun }) {
  const received = run.received(mail);
  const from = run.path(mail.from), to = run.path(mail.to);
  function short(path: string) { return path === '/root' ? '主 Agent' : path.replace(/^\/root\//, ''); }
  return <li>
    <div className="mail-route">
      <span className="mail-kind">{mailKinds[mail.kind]}</span>
      <strong title={from} className="ellipsis">{short(from)}</strong><ArrowRight />
      <strong title={to} className="ellipsis">{short(to)}</strong>
      <span className={received ? 'delivered' : 'pending'}>{received ? '已收' : '待送'}</span>
    </div>
    <p>{mail.text}</p>
  </li>;
}

export function AgentCard(props: Props) {
  const { run } = props;
  const [expanded, setExpanded] = useState(true);
  const [mailbox, setMailbox] = useState(false);
  const agents = Array.from(run.agents.values());
  const active = agents.filter(busyAgent).length;
  const completed = agents.filter(a => a.status === 'completed').length;
  const mails = Array.from(run.mail.values());
  const unread = mails.filter(mail => !run.received(mail)).length;
  const showMail = mailbox || !agents.length;
  return <section className="agent-card" aria-label="子 Agent 协作">
    <button className="agent-card-title" onClick={() => setExpanded(value => !value)} aria-expanded={expanded}>
      <Network /><strong>子 Agent 协作</strong>
      <span>{!agents.length ? mails.length + ' 条消息' : active ? active + ' 个运行中' : completed + ' / ' + agents.length + ' 已完成'}</span>
      <ChevronRight className="caret" />
    </button>
    {expanded && <>
      <div className="agent-tabs">
        <button aria-pressed={!showMail} disabled={!agents.length} onClick={() => setMailbox(false)}><Bot />任务树 {agents.length}</button>
        <button aria-pressed={showMail} onClick={() => setMailbox(true)}><Inbox />消息箱 {mails.length}
          {unread > 0 && <span className="unread">{unread} 待送</span>}
        </button>
      </div>
      {showMail ? <ul className="agent-mail">
        {mails.length ? mails.map(mail => <Mail key={mail.id} mail={mail} run={run} />) : <li>暂无消息</li>}
      </ul> : <ul className="agent-tree">
        {run.tree().map(node => <Branch {...props} key={node.agent.id} node={node} />)}
      </ul>}
    </>}
  </section>;
}

import type { Event, Message } from '../../src/core/types.js';
import type { AgentMail } from '../../src/runtime/types.js';
import type { ServerFrame, SessionSnapshot } from '../../src/server/protocol.js';
import { AgentRun, coordinationTools } from './agents.js';
import { appendAgentDelta } from '../../src/client/agent-trace.js';

export interface Conversation extends SessionSnapshot {
  answer: string;
  reasoning: string;
}

const hookStatus: Record<string, string> = {
  ok: '已完成', skipped: '已跳过', blocked: '已阻止', denied: '未获许可', cancelled: '已取消', error: '执行失败',
};
const noDeltas = { answer: '', reasoning: '' };

/** An IPC subscription begins with a full snapshot. Never combine generations. */
export function receive(previous: Conversation | null, id: string, frame: ServerFrame): Conversation | null {
  if (frame.type === 'snapshot') {
    if (frame.snapshot.session.id !== id) return previous;
    const { draft, ...snapshot } = frame.snapshot;
    return { ...snapshot, ...(snapshot.turn?.status === 'running' && draft ? draft : noDeltas) };
  }
  if (!previous || frame.sessionId !== id || previous.session.id !== id) return previous;
  switch (frame.type) {
    case 'jobs':
      return { ...previous, jobs: frame.jobs };
    case 'state':
      return { ...previous, turn: frame.turn, inputs: frame.inputs, approvals: frame.approvals, questions: frame.questions,
        ...(frame.turn?.status === 'running' && frame.turn.id === previous.turn?.id ? {} : noDeltas) };
    case 'event': {
      const { event } = frame;
      if (event.type === 'model.delta' || event.type === 'agent.delta') {
        if (previous.turn?.status !== 'running' || previous.turn.id !== frame.turnId) return previous;
        if (event.type === 'agent.delta') return { ...previous, events: appendAgentDelta(previous.events, event) };
        const key = event.channel === 'reasoning' ? 'reasoning' : 'answer';
        return { ...previous, [key]: previous[key] + String(event.text ?? '') };
      }
      const clear = event.type === 'model.start' || event.type === 'turn.started'
        || (event.type === 'message' && (event.message as Message)?.role === 'assistant')
        || ['turn.completed', 'turn.cancelled', 'turn.failed'].includes(event.type);
      return { ...previous, events: [...previous.events, event], ...(clear ? noDeltas : {}) };
    }
  }
}

export interface ToolItem {
  kind: 'tool';
  name: string;
  args: string;
  result?: string;
  status: 'pending' | 'running' | 'success' | 'error' | 'unknown';
}
type CompactItem = { kind: 'compact'; count: number; text: string };
export type Item = ToolItem | AgentRun | CompactItem | { kind: 'user' | 'assistant' | 'reasoning' | 'notice' | 'error' | 'receipt'; text: string };
export interface Timeline {
  items: Item[];
  tools: ToolItem[];
  paths: string[];
  uncertainPatch: boolean;
}

/** History contains turn.input and its checkpointed user message. Show a single bubble.
 * Only files.changed confirms a successful write, and only for the most recent turn.
 */
export function projectTimeline(events: Event[], activeTurnId?: string): Timeline {
  const items: Item[] = [], tools: ToolItem[] = [];
  const calls = new Map<string, ToolItem>(), paths = new Set<string>();
  const coordinated = new Set<ToolItem>();
  const agentPaths = new Map<string, string>(), mailRuns = new Map<string, AgentRun>();
  let turnId = '', run: AgentRun | undefined;
  function agents(): AgentRun {
    if (!run) {
      run = new AgentRun(turnId, agentPaths);
      run.live = !!turnId && turnId === activeTurnId;
      items.push(run);
      for (const item of calls.values()) if (coordinationTools.has(item.name)) coordinated.add(item);
    }
    return run;
  }
  // A queued message can be checkpointed or acknowledged on a later root turn.
  function mailRun(mail: AgentMail): AgentRun {
    const owner = mailRuns.get(mail.id) ?? agents();
    mailRuns.set(mail.id, owner);
    return owner;
  }
  let submitted: string | undefined, uncertainPatch = false;
  let compact: CompactItem | undefined;
  let step = 0;
  function tool(id: string, name = 'tool'): ToolItem {
    const known = calls.get(id);
    if (known) return known;
    const item: ToolItem = { kind: 'tool', name, args: '', status: 'pending' };
    if (run && coordinationTools.has(name)) coordinated.add(item);
    calls.set(id, item); items.push(item); tools.push(item);
    return item;
  }
  function closeTurn() {
    run?.finish();
    for (const item of calls.values()) {
      if (item.status === 'running' || item.status === 'pending') item.status = 'unknown';
      if (item.name === 'apply_patch' && ['unknown', 'error'].includes(item.status)) uncertainPatch = true;
    }
  }
  for (const event of events) {
    switch (event.type) {
      case 'turn.started':
        closeTurn(); calls.clear(); paths.clear(); submitted = undefined; uncertainPatch = false;
        run = undefined; compact = undefined; step = 0; turnId = String(event.turnId ?? '');
        break;
      case 'model.start':
        step = Number(event.step) + 1;
        break;
      case 'agent.state':
      case 'agent.delta':
      case 'agent.progress':
      case 'agent.tool':
        agents().consume(event);
        break;
      case 'agent.mail':
        mailRun(event.mail as AgentMail).consume(event);
        break;
      case 'agent.received':
        mailRuns.get(String(event.mailId))?.consume(event);
        break;
      case 'turn.input':
        submitted = String(event.content);
        items.push({ kind: 'user', text: submitted });
        break;
      case 'message': {
        const message = event.message as Message;
        if (message.agentMail) {
          mailRun(message.agentMail).observe(message.agentMail);
        } else if (message.hookFeedback) {
          items.push({ kind: 'notice', text: message.content });
        } else if (message.jobResult) {
          items.push({ kind: 'receipt', text: message.content });
        } else if (message.role === 'user') {
          if (message.steered || message.content !== submitted) items.push({ kind: 'user', text: message.content });
          submitted = undefined;
        } else if (message.role === 'assistant') {
          if (message.reasoningContent?.trim()) items.push({ kind: 'reasoning', text: message.reasoningContent });
          if (message.content) items.push({ kind: 'assistant', text: message.content });
          for (const call of message.toolCalls ?? []) tool(call.id, call.name).args = call.arguments;
        } else if (message.role === 'tool' && message.toolCallId) {
          const item = tool(message.toolCallId);
          item.result = message.content;
          try { item.status = JSON.parse(message.content).ok === false ? 'error' : 'success'; }
          catch { item.status = 'unknown'; }
        }
        break;
      }
      case 'context.trimmed': {
        // A long turn may need repeated compaction. Keep one expandable notice per turn.
        if (!compact) {
          compact = { kind: 'compact', count: 0, text: '' };
          items.push(compact);
        }
        compact.count++;
        const tools = Number(event.toolResults);
        const before = Number(event.beforeMessages), after = Number(event.afterMessages);
        const trimmed = tools > 0 ? '精简了 ' + tools + ' 条工具结果' : '省略了较早的对话';
        compact.text = '最近一次请求' + trimmed + (before > after ? '，消息从 ' + before + ' 条减少到 ' + after + ' 条' : '') +
          '。完整记录仍保存在本会话中。';
        break;
      }
      case 'extension.warning':
      case 'extension.diagnostic':
        items.push({ kind: 'notice', text: ['扩展提示', event.plugin, event.server, event.message].filter(Boolean).join(' · ') });
        break;
      case 'hook.end':
        items.push({ kind: event.status === 'error' ? 'error' : 'notice',
          text: ['Hook', event.source, event.event, hookStatus[String(event.status)] || event.status, event.message].filter(Boolean).join(' · ') });
        break;
      case 'tool.start':
      case 'tool.end':
        tool(String(event.callId), String(event.name)).status =
          event.type === 'tool.start' ? 'running' : event.ok ? 'success' : 'error';
        break;
      case 'files.changed':
        if (Array.isArray(event.paths)) for (const path of event.paths) if (typeof path === 'string') paths.add(path);
        break;
      case 'turn.cancelled':
      case 'turn.completed':
      case 'turn.failed':
        closeTurn();
        if (event.type === 'turn.cancelled') items.push({ kind: 'notice', text: '已停止这一轮任务。' });
        if (event.type === 'turn.failed') {
          const error = String(event.error || '任务失败');
          items.push({ kind: 'error', text: step && error === 'Step limit reached before executing tools'
            ? '该轮已达到 ' + step.toLocaleString('zh-CN') + ' 步上限，最后一组工具未执行。发送「继续」可开始下一轮。'
            : error });
        }
        break;
    }
  }
  if (turnId !== activeTurnId) closeTurn();
  // Collaboration is already visible on the card. Keep the raw calls in the inspector and surface errors inline.
  const rows = items.filter(item => item.kind !== 'tool' || !coordinated.has(item) || item.status === 'error');
  return { items: rows, tools, paths: Array.from(paths), uncertainPatch };
}

export function pretty(text: string): string {
  try { return JSON.stringify(JSON.parse(text), null, 2); }
  catch { return text; }
}

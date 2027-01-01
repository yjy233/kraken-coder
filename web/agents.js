import { AgentTrace } from '../src/client/agent-trace.js';
export { appendAgentDelta } from '../src/client/agent-trace.js';

const coordination = new Set([
  'spawn_agent', 'list_agents', 'send_message', 'followup_task', 'wait_agent', 'interrupt_agent', 'close_agent',
]);

export const busyAgent = agent => agent.status === 'running' || agent.status === 'waiting';
export const agentLabels = {
  running: '运行中', waiting: '等待消息', completed: '已完成', cancelled: '已停止',
  closed: '已关闭', failed: '失败', interrupted: '已中断',
};

// A child thread can be reactivated in another root turn. Keep its task history,
// but only its latest state controls which actions are currently available.
export function projectAgents(events, turn) {
  const agents = new Map(), mail = new Map(), shortcuts = new Map();
  let turnId, activity, lastEvent, lastMailEvent;
  function endTask(task) {
    if (!task) return;
    task.trace.finish();
    if (busyAgent(task)) task.status = 'interrupted';
    for (const tool of task.tools.values()) if (tool.status === 'running') tool.status = 'interrupted';
  }
  function finish() {
    for (const agent of agents.values()) endTask(agent.current);
    turnId = undefined;
  }
  function receive(id, to) {
    const item = mail.get(id);
    if (item && item.to === to) item.received = true;
  }
  for (const [index, event] of events.entries()) {
    if (event.type === 'turn.started') {
      finish();
      turnId = event.turnId;
      activity = undefined;
    }
    if (['turn.completed', 'turn.failed', 'turn.cancelled'].includes(event.type)) finish();
    const observed = event.type === 'message' && event.message?.agentMail;
    if (event.type === 'agent.usage' || (!observed && !event.type.startsWith('agent.'))) continue;
    lastEvent = event;
    if (!activity) {
      activity = { ids: new Set(), tasks: new Map(), count: 0 };
      shortcuts.set(index, activity);
    }
    if (event.type === 'agent.state') {
      const snapshot = event.agent;
      if (!snapshot || snapshot.id === 'root') continue;
      const agent = agents.get(snapshot.id) ?? { tasks: new Map(), children: [] };
      const task = agent.tasks.get(snapshot.turnId) ?? { tools: new Map(), trace: new AgentTrace() };
      if (agent.current !== task) endTask(agent.current);
      Object.assign(task, snapshot);
      if (!busyAgent(task)) endTask(task);
      agent.current = task;
      agent.tasks.set(snapshot.turnId, task);
      agents.set(snapshot.id, agent);
      activity.ids.add(snapshot.id);
      activity.tasks.set(snapshot.id, task);
    } else if (event.type === 'agent.tool' || event.type === 'agent.progress' || event.type === 'agent.delta') {
      const task = agents.get(event.agentId)?.tasks.get(event.turnId);
      task?.trace.consume(event);
      if (event.type !== 'agent.tool') continue;
      task?.tools.set(event.callId, { name: event.name, status: event.status });
    } else if (event.type === 'agent.received') {
      lastMailEvent = event;
      receive(event.mailId, event.agentId);
    } else if (event.type === 'agent.mail' || observed) {
      lastMailEvent = event;
      const item = observed || event.mail;
      if (item.from !== 'root') activity.ids.add(item.from);
      if (item.to !== 'root') activity.ids.add(item.to);
      if (!mail.has(item.id)) {
        mail.set(item.id, { ...item, received: false });
        activity.count++;
      }
      if (observed && item.to === 'root') receive(item.id, 'root');
    }
  }
  const live = Boolean(turnId && turn?.status === 'running' && turn.id === turnId);
  if (!live) finish();
  const roots = [];
  for (const agent of agents.values()) {
    const parent = agents.get(agent.current.parentId);
    (parent?.children ?? roots).push(agent);
  }
  const path = id => id === 'root' ? '/root' : agents.get(id)?.current.path ?? id;
  return { agents, roots, mail, shortcuts, path, live, lastEvent, lastMailEvent };
}

// Show failures and calls without a corresponding collaboration view verbatim.
export function visibleItem(item) {
  return item.type !== 'tool' || !item.grouped || !coordination.has(item.name) || item.status !== 'completed';
}

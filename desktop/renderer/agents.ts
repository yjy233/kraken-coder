import type { Event } from '../../src/core/types.js';
import type { AgentInfo, AgentMail } from '../../src/runtime/types.js';
import { AgentTrace } from '../../src/client/agent-trace.js';

export const coordinationTools = new Set([
  'spawn_agent', 'list_agents', 'send_message', 'followup_task', 'wait_agent', 'interrupt_agent', 'close_agent',
]);
export type AgentView = Omit<AgentInfo, 'status'> & { status: AgentInfo['status'] | 'interrupted' };
export type AgentTool = {
  agentId: string; turnId: string; callId: string; name: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
};
export type AgentNode = { agent: AgentView; children: AgentNode[] };
export type AgentTurn = { agent: AgentView; tools: AgentTool[]; trace: AgentTrace };
export const busyAgent = (agent: AgentView) => agent.status === 'running' || agent.status === 'waiting';

/** One projection per root turn. A follow-up may reuse an agent id and tool call id. */
export class AgentRun {
  readonly kind = 'agents';
  readonly agents = new Map<string, AgentView>();
  private readonly turns = new Map<string, Map<string, AgentView>>();
  private readonly traces = new Map<string, AgentTrace>();
  readonly tools = new Map<string, AgentTool>();
  readonly mail = new Map<string, AgentMail>();
  private receipts = new Set<string>();
  live = false;

  constructor(readonly turnId: string, private paths = new Map<string, string>()) {}

  private trace(agentId: string, turnId: string) {
    const key = JSON.stringify([agentId, turnId]);
    let trace = this.traces.get(key);
    if (!trace) this.traces.set(key, trace = new AgentTrace());
    return trace;
  }

  consume(event: Event) {
    if (event.type === 'agent.state') {
      const agent = event.agent as AgentInfo;
      if (!agent || agent.id === 'root') return;
      const previous = this.agents.get(agent.id);
      if (previous && previous.turnId !== agent.turnId) {
        if (busyAgent(previous)) previous.status = 'interrupted';
        this.endTools(previous.id, previous.turnId);
      }
      this.paths.set(agent.id, agent.path);
      const view: AgentView = { ...agent, status: event.interrupted === true ? 'interrupted' : agent.status };
      const history = this.turns.get(agent.id) ?? new Map<string, AgentView>();
      history.set(agent.turnId, view);
      this.turns.set(agent.id, history);
      this.agents.set(agent.id, view);
      if (!busyAgent(view)) this.endTools(agent.id, agent.turnId);
    } else if (event.type === 'agent.tool' || event.type === 'agent.progress' || event.type === 'agent.delta') {
      this.trace(String(event.agentId), String(event.turnId)).consume(event);
      if (event.type !== 'agent.tool') return;
      const { agentId, turnId, callId, name, status } = event as unknown as AgentTool;
      this.tools.set(JSON.stringify([agentId, turnId, callId]), { agentId, turnId, callId, name, status });
    } else if (event.type === 'agent.mail') {
      const mail = event.mail as AgentMail;
      this.mail.set(mail.id, mail);
    } else if (event.type === 'agent.received') {
      const mail = this.mail.get(String(event.mailId));
      if (mail && mail.to === event.agentId) this.receipts.add(mail.id);
    }
  }

  /** A checkpointed observation is also delivery evidence if an explicit receipt is missing. */
  observe(mail: AgentMail) {
    if (!this.mail.has(mail.id)) this.mail.set(mail.id, mail);
    if (mail.to === 'root' && this.mail.get(mail.id)?.to === 'root') this.receipts.add(mail.id);
  }

  /** Each child turn keeps its own task and final report, even when the same agent resumes. */
  executions(agentId: string): AgentTurn[] {
    const history = this.turns.get(agentId);
    if (!history) return [];
    const groups = new Map<string, AgentTurn>();
    for (const [id, agent] of history) groups.set(id, { agent, tools: [], trace: this.trace(agentId, id) });
    for (const tool of this.tools.values()) {
      if (tool.agentId === agentId) groups.get(tool.turnId)?.tools.push(tool);
    }
    return [...groups.values()];
  }

  private endTools(agentId?: string, turnId?: string) {
    if (agentId && turnId) this.trace(agentId, turnId).finish();
    else for (const trace of this.traces.values()) trace.finish();
    for (const tool of this.tools.values()) {
      if (tool.status === 'running' && (!agentId || (tool.agentId === agentId && tool.turnId === turnId))) {
        tool.status = 'interrupted';
      }
    }
  }

  finish() {
    this.live = false;
    for (const agent of this.agents.values()) if (busyAgent(agent)) agent.status = 'interrupted';
    this.endTools();
  }

  path(id: string): string {
    return id === 'root' ? '/root' : this.paths.get(id) ?? id;
  }

  received(mail: AgentMail): boolean {
    return this.receipts.has(mail.id);
  }

  /** Order by first sighting, even if the child snapshot preceded its parent. */
  tree(): AgentNode[] {
    const children = new Map<string, AgentView[]>();
    for (const agent of this.agents.values()) {
      const list = children.get(agent.parentId) ?? [];
      list.push(agent);
      children.set(agent.parentId, list);
    }
    const seen = new Set<string>();
    function collect(list: Iterable<AgentView>): AgentNode[] {
      const nodes: AgentNode[] = [];
      for (const agent of list) {
        if (seen.has(agent.id)) continue;
        seen.add(agent.id);
        nodes.push({ agent, children: collect(children.get(agent.id) ?? []) });
      }
      return nodes;
    }
    return [...collect(children.get('root') ?? []), ...collect(this.agents.values())];
  }
}

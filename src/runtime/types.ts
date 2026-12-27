export interface AgentMail {
  id: string;
  from: string;
  to: string;
  kind: 'task' | 'message' | 'result' | 'error' | 'cancelled';
  text: string;
  createdAt: string;
  wake: boolean;
}

export type AgentRole = 'explorer' | 'worker';
export interface AgentInfo {
  id: string;
  path: string;
  parentId: string;
  name: string;
  role: AgentRole;
  task: string;
  status: 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'closed';
  turnId: string;
  result?: string;
  updatedAt: string;
}

export interface AgentControl {
  spawn(name: string, task: string, role?: AgentRole): AgentInfo;
  list(): AgentInfo[];
  send(target: string, message: string, wake: boolean): AgentMail;
  wait(timeoutMs: number, signal: AbortSignal): Promise<'message' | 'timeout' | 'interrupted'>;
  interrupt(target: string): void;
  close(target: string): void;
}

import { integer, params, str, type ToolRegistry } from '../tools/registry.js';
import type { AgentControl, AgentRole } from './types.js';

function required(text: unknown, field: string): string {
  if (typeof text !== 'string' || !text.trim()) throw new Error(field + ' must not be empty');
  return text;
}

/** Runtime owns routing, role limits and lifecycle. Preparing a preview must never dispatch work. */
export function registerAgentTools(registry: ToolRegistry, control: AgentControl): void {
  registry.register({
    name: 'spawn_agent', effect: 'state',
    description: 'Start a named child (1–40 letters, digits, underscores or hyphens) on a self-contained task and immediately return its ID and path. Use explorer for read-only investigation, worker for a scoped change. Spawn independent tasks together and keep file ownership disjoint. Results arrive as messages.',
    parameters: params({ name: str(40), task: str(8000), role: { type: 'string', enum: ['explorer', 'worker'] } }, ['name', 'task']),
    async prepare(args) {
      const name = required(args.name, 'name'), task = required(args.task, 'task');
      return { preview: name + ': ' + task, run: async () => control.spawn(name, task, args.role as AgentRole | undefined) };
    },
  });
  registry.register({
    name: 'list_agents', effect: 'state',
    description: 'Inspect visible agents, their paths, roles and current status. Use this to locate a target. Use wait_agent instead of repeatedly polling this list.',
    parameters: params({}),
    async prepare() {
      // Return an addressable roster even when full tasks/results exceed the generic tool limit.
      return { preview: 'List agents', run: async () => control.list().map(node => ({
        ...node, task: node.task.slice(0, 160), ...(node.result && { result: node.result.slice(0, 240) }),
      })) };
    },
  });
  for (const wake of [false, true]) {
    registry.register({
      name: wake ? 'followup_task' : 'send_message', effect: 'state',
      description: wake
        ? 'Give an existing child another task by ID or path. Wake an idle child with its history, or queue instructions for an active one. A receipt confirms submission only.'
        : 'Send a note to an agent by ID or path. A running recipient can read it at the next message boundary. This does not start a new turn for an idle agent. Use followup_task when more work is required.',
      parameters: params({ target: str(256), message: str(8000) }),
      async prepare(args) {
        const target = required(args.target, 'target'), message = required(args.message, 'message');
        return { preview: target + ': ' + message, run: async () => control.send(target, message, wake) };
      },
    });
  }
  registry.register({
    name: 'wait_agent', effect: 'state',
    description: 'Wait for incoming agent mail, interruption or timeout (default 30000 ms, maximum 300000 ms). Results appear as messages after the tool group. A timeout does not stop any child. Wait only when no independent work remains.',
    parameters: params({ timeout_ms: integer(1, 300_000) }, []),
    async prepare(args) {
      const timeout = Number(args.timeout_ms ?? 30_000);
      return { preview: 'Wait for agent mail (' + timeout + ' ms)', run: async signal => ({ status: await control.wait(timeout, signal) }) };
    },
  });
  for (const close of [false, true]) {
    registry.register({
      name: close ? 'close_agent' : 'interrupt_agent', effect: 'state',
      description: close
        ? 'Close a child by ID or path when its work is finished or no longer needed. This ends its availability for further tasks.'
        : 'Request cancellation of the current turn of a child by ID or path. Use followup_task to give it a new task after interruption.',
      parameters: params({ target: str(256) }),
      async prepare(args) {
        const target = required(args.target, 'target');
        return { preview: target, run: async () => {
          if (close) { control.close(target); return { target, closed: true }; }
          control.interrupt(target); return { target, interrupted: true };
        } };
      },
    });
  }
}

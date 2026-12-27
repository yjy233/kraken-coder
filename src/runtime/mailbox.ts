import { randomUUID } from 'node:crypto';
import type { Emit, Event, Message } from '../core/types.js';
import type { AgentMail } from './types.js';

type Wake = 'message' | 'interrupted' | 'timeout';
type Waiter = (reason: Wake) => void;
const kinds = new Set<AgentMail['kind']>(['task', 'message', 'result', 'error', 'cancelled']);
const MAX_PENDING = 32;

function checkMail(mail: AgentMail): void {
  if (!mail || !kinds.has(mail.kind) || typeof mail.wake !== 'boolean'
    || [mail.id, mail.to, mail.from, mail.createdAt].some(field => typeof field !== 'string' || !field.trim())) {
    throw new Error('Invalid agent mail metadata');
  }
  if (typeof mail.text !== 'string' || !mail.text.trim() || mail.text.length > 8000) {
    throw new Error('Agent mail must contain 1–8000 characters');
  }
}

/** One per agent tree. The root journal owns delivery order; watching never consumes mail. */
export class Mailbox {
  private readonly queues = new Map<string, Map<string, AgentMail>>();
  private readonly listeners = new Map<string, Set<Waiter>>();
  private closed = false;

  constructor(private readonly emit: Emit, history: readonly Event[] = []) {
    const seen = new Set<string>();
    for (const event of history) {
      if (event.type === 'agent.mail') {
        const mail = event.mail as AgentMail;
        checkMail(mail);
        if (seen.has(mail.id)) continue;
        seen.add(mail.id);
        this.enqueue(Object.freeze({ ...mail }));
      } else if (event.type === 'agent.received') {
        if (typeof event.agentId === 'string' && typeof event.mailId === 'string') this.remove(event.agentId, event.mailId);
      } else if (event.type === 'message') {
        // A crash can separate the root's durable checkpoint from its receipt.
        // Child checkpoints live in their own journal and cannot retire root mail.
        const message = event.message as Message;
        if (message?.role === 'user' && message.agentMail?.to === 'root') this.remove('root', message.agentMail.id);
      }
    }
  }

  private enqueue(mail: AgentMail): void {
    let queue = this.queues.get(mail.to);
    if (!queue) this.queues.set(mail.to, queue = new Map());
    queue.set(mail.id, mail);
  }

  private remove(to: string, id: string): void {
    const queue = this.queues.get(to);
    if (queue?.delete(id) && !queue.size) this.queues.delete(to);
  }

  send(from: string, to: string, kind: AgentMail['kind'], text: string, wake = false): AgentMail {
    if (this.closed) throw new Error('Agent mailbox is closed');
    const mail = Object.freeze({ id: randomUUID(), from, to, kind, text, createdAt: new Date().toISOString(), wake });
    checkMail(mail);
    // A saturated queue must still admit completion reports and the task that wakes an idle recipient.
    if (kind === 'message' && this.pending(to).filter(item => item.kind === 'message').length >= MAX_PENDING) {
      throw new Error('Agent mailbox is full (32 pending messages)');
    }
    this.emit(Object.freeze({ type: 'agent.mail', mail }));
    this.enqueue(mail);
    this.notify(to, 'message');
    return mail;
  }

  pending(to: string): AgentMail[] {
    return Array.from(this.queues.get(to)?.values() ?? []);
  }

  /** Call only after the recipient's message checkpoint has succeeded. */
  ack(to: string, id: string): boolean {
    if (this.closed || !this.queues.get(to)?.has(id)) return false;
    this.emit(Object.freeze({ type: 'agent.received', agentId: to, mailId: id }));
    this.remove(to, id);
    return true;
  }

  async wait(to: string, timeoutMs: number, signal: AbortSignal): Promise<Wake> {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) throw new Error('Invalid mailbox timeout');
    if (this.closed) return 'interrupted';
    if (this.queues.has(to)) return 'message';
    if (!timeoutMs) return 'timeout';
    // No await between the queue check and registration. Multiple observers share a wake, not a cursor.
    return new Promise<Wake>((resolve, reject) => {
      const group = this.listeners.get(to) ?? new Set<Waiter>();
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        group.delete(done);
        if (!group.size) this.listeners.delete(to);
      };
      const done: Waiter = reason => { cleanup(); resolve(reason); };
      const abort = () => { cleanup(); reject(signal.reason); };
      const timer = setTimeout(done, timeoutMs, 'timeout');
      group.add(done);
      this.listeners.set(to, group);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  private notify(to: string, reason: Wake): void {
    for (const done of this.listeners.get(to) ?? []) done(reason);
  }

  interrupt(to: string): void { this.notify(to, 'interrupted'); }

  close(): void {
    this.closed = true;
    for (const to of this.listeners.keys()) this.interrupt(to);
  }
}

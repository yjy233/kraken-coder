// @ts-check
/** @typedef {import('../core/types.js').Event} AgentEvent */
/** @typedef {{kind:'assistant'|'reasoning', text:string, streaming:boolean}} TraceText */
/** @typedef {{kind:'tool', name:string, callId:string, args:string, result?:string,
 * status:'pending'|'running'|'completed'|'failed'|'interrupted'}} TraceTool */
/** @typedef {TraceText|TraceTool} TraceItem */

/** Coalesce a live channel even when siblings interleave. Leave existing
 * snapshots immutable so a client can safely memoize earlier render results.
 * @param {readonly AgentEvent[]} events @param {AgentEvent} event @returns {AgentEvent[]} */
export function appendAgentDelta(events, event) {
  if (event.type !== 'agent.delta') return [...events, event];
  const index = events.findLastIndex(e => e.type === 'agent.delta' && e.agentId === event.agentId &&
    e.turnId === event.turnId && e.step === event.step && e.channel === event.channel);
  if (index < 0) return [...events, event];
  return events.with(index, { ...event, text: String(events[index]?.text ?? '') + String(event.text ?? '') });
}

/** Ordered display for one child activation. Feed agent.progress, agent.delta
 * and agent.tool in event order. Tool ids are local to the activation. */
export class AgentTrace {
  step = 0;
  /** @type {TraceItem[]} */
  items = [];
  /** @type {Map<string, TraceTool>} */
  #calls = new Map();
  /** @type {Map<string, TraceText>} */
  #draft = new Map();

  #clearDraft() {
    // The durable assistant checkpoint supersedes the two transient channels.
    if (this.#draft.size) {
      this.items.splice(this.items.length - this.#draft.size);
      this.#draft.clear();
    }
  }

  /** @param {string} callId @param {string} name */
  #tool(callId, name) {
    let item = this.#calls.get(callId);
    if (!item) {
      item = { kind: 'tool', callId, name, status: 'pending', args: '' };
      this.#calls.set(callId, item);
      this.items.push(item);
    }
    return item;
  }

  /** @param {AgentEvent} event */
  consume(event) {
    if (event.type === 'agent.delta') {
      if (typeof event.text !== 'string' || !event.text) return;
      const kind = event.channel === 'reasoning' ? 'reasoning' : 'assistant';
      let item = this.#draft.get(kind);
      if (!item) {
        item = { kind, text: '', streaming: true };
        this.#draft.set(kind, item);
        this.items.push(item);
      }
      item.text += event.text;
    } else if (event.type === 'agent.progress') {
      if (typeof event.step === 'number') this.step = event.step;
      if (event.kind === 'step' || event.kind === 'assistant') this.#clearDraft();
      if (event.kind === 'assistant') {
        if (typeof event.reasoning === 'string' && event.reasoning) {
          this.items.push({ kind: 'reasoning', text: event.reasoning, streaming: false });
        }
        if (typeof event.text === 'string' && event.text) {
          this.items.push({ kind: 'assistant', text: event.text, streaming: false });
        }
        if (Array.isArray(event.calls)) {
          for (const call of event.calls) this.#tool(call.id, call.name).args = call.arguments;
        }
      } else if (event.kind === 'tool') {
        const item = this.#calls.get(String(event.callId));
        if (item && typeof event.result === 'string') item.result = event.result;
      }
    } else if (event.type === 'agent.tool' && typeof event.callId === 'string' && typeof event.name === 'string') {
      const item = this.#tool(event.callId, event.name);
      if (event.status === 'running' || event.status === 'completed' || event.status === 'failed') item.status = event.status;
    }
  }

  finish() {
    this.#clearDraft();
    for (const tool of this.#calls.values()) {
      if (tool.status === 'pending' || tool.status === 'running') tool.status = 'interrupted';
    }
  }
}

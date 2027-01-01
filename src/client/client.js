// @ts-check

/** @typedef {import('../server/protocol.js').ServerFrame} ServerFrame */

export class AgentClientError extends Error {
  /** @param {number} status @param {string} message @param {string} [code] */
  constructor(status, message, code = 'REQUEST_FAILED') {
    super(message);
    this.name = 'AgentClientError';
    this.status = status;
    this.code = code;
  }
}

/** Shared by the browser and CLI; no agent logic or provider credentials live here. */
export class AgentClient {
  /** @param {string} [baseUrl] */
  constructor(baseUrl = '') {
    const url = new URL(baseUrl || globalThis.location.origin);
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || url.username || url.password) {
      throw new Error('Agent server must be a local http://127.0.0.1 or http://localhost URL');
    }
    this.baseUrl = url.origin;
  }

  /** @param {string} path @param {unknown} [body] @returns {Promise<any>} */
  async request(path, body) {
    const response = await fetch(this.baseUrl + '/api/v1' + path, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      credentials: 'omit', signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) await this.failure(response);
    return response.json();
  }

  /** @param {Response} response @returns {Promise<never>} */
  async failure(response) {
    const data = await response.json().catch(() => ({}));
    throw new AgentClientError(response.status, data.error?.message || `Agent server returned HTTP ${response.status}`, data.error?.code);
  }

  /** @returns {Promise<import('../server/protocol.js').ServerInfo>} */
  info() { return this.request('/info'); }
  /** @returns {Promise<import('../server/agent-service.js').SessionActivity[]>} */
  activity() { return this.request('/activity'); }
  /** @returns {Promise<import('../server/protocol.js').ExtensionInventory>} */
  extensions() { return this.request('/extensions'); }
  /** @returns {Promise<import('../server/protocol.js').ServerSettings>} */
  settings() { return this.request('/settings'); }
  /** @param {Partial<import('../config.js').RuntimeSettings>} settings @returns {Promise<import('../server/protocol.js').ServerSettings>} */
  updateSettings(settings) { return this.request('/settings', settings); }
  /** @param {import('../providers/profiles.js').ModelProvider} [provider] @returns {Promise<import('../server/protocol.js').ModelSelection>} */
  modelSelection(provider) { return this.request('/model-selection' + (provider ? '?provider=' + encodeURIComponent(provider) : '')); }
  /** @param {Pick<import('../server/protocol.js').ModelSelectionInput, 'provider' | 'apiKey'>} input @returns {Promise<import('../server/protocol.js').ModelSelection>} */
  previewModelCatalog(input) { return this.request('/model-selection/catalog', input); }
  /** @param {import('../server/protocol.js').ModelSelectionInput} input @returns {Promise<import('../server/protocol.js').ModelSelection>} */
  saveModelSelection(input) { return this.request('/model-selection', input); }
  /** @returns {Promise<import('../server/protocol.js').SessionSummary[]>} */
  async sessions() { return (await this.request('/sessions')).sessions; }
  /** @returns {Promise<import('../server/protocol.js').SessionSummary[]>} */
  async archives() { return (await this.request('/archives')).sessions; }
  /** @param {string} id @returns {Promise<{ok:true}>} */
  archiveSession(id) { return this.request(`/sessions/${encodeURIComponent(id)}/archive`, {}); }
  /** @param {string} id @returns {Promise<{ok:true}>} */
  restoreSession(id) { return this.request(`/sessions/${encodeURIComponent(id)}/restore`, {}); }
  /** @param {string} id @returns {Promise<{ok:true}>} */
  deleteSession(id) { return this.request(`/sessions/${encodeURIComponent(id)}/delete`, { confirm: true }); }
  /** @returns {Promise<import('../server/protocol.js').SessionSummary>} */
  async createSession() { return (await this.request('/sessions', {})).session; }
  /** @param {string} id @returns {Promise<import('../server/protocol.js').SessionSnapshot>} */
  session(id) { return this.request(`/sessions/${encodeURIComponent(id)}`); }
  /** @param {string} id @param {string} message @returns {Promise<import('../server/protocol.js').TurnState>} */
  async startTurn(id, message) { return (await this.request(`/sessions/${encodeURIComponent(id)}/turns`, { message })).turn; }
  /** @param {string} id @param {string} turnId @param {import('../server/protocol.js').PendingInput['kind']} kind @param {string} message @returns {Promise<import('../server/protocol.js').PendingInput>} */
  async queueInput(id, turnId, kind, message) { return (await this.request(`/sessions/${encodeURIComponent(id)}/inputs`, { turnId, kind, message })).input; }
  /** @param {string} id @param {string} inputId @returns {Promise<{ok: true}>} */
  removeInput(id, inputId) { return this.request(`/sessions/${encodeURIComponent(id)}/inputs/${encodeURIComponent(inputId)}/remove`, {}); }
  /** @param {string} id @returns {Promise<import('../server/protocol.js').TurnState>} */
  async resumeFollowUps(id) { return (await this.request(`/sessions/${encodeURIComponent(id)}/inputs/resume`, {})).turn; }
  /** @param {string} id @param {string} turnId @returns {Promise<{ok: true}>} */
  cancelTurn(id, turnId) { return this.request(`/sessions/${encodeURIComponent(id)}/turns/${encodeURIComponent(turnId)}/cancel`, {}); }
  /** @param {string} id @param {string} turnId @param {string} agentId @param {'send'|'followup'|'interrupt'} action @param {string} [message] @returns {Promise<{ok:true}>} */
  agentAction(id, turnId, agentId, action, message) {
    return this.request(`/sessions/${encodeURIComponent(id)}/agents/actions`, { turnId, agentId, action, message });
  }
  /** @param {string} id @param {string} jobId @returns {Promise<{ok: true}>} */
  cancelJob(id, jobId) { return this.request(`/sessions/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}/cancel`, {}); }
  /** @param {string} id @param {string} questionId @param {import('../server/protocol.js').QuestionAnswer[] | null} answers @returns {Promise<{ok: true}>} */
  answerQuestion(id, questionId, answers) {
    return this.request(`/sessions/${encodeURIComponent(id)}/questions/${encodeURIComponent(questionId)}`, { answers });
  }
  /** @param {string} id @param {string} approvalId @param {boolean} approved @param {boolean} [remember] @returns {Promise<{ok: true}>} */
  approve(id, approvalId, approved, remember = false) {
    return this.request(`/sessions/${encodeURIComponent(id)}/approvals/${encodeURIComponent(approvalId)}`, remember ? { approved, remember } : { approved });
  }

  /**
   * A fresh authoritative snapshot starts each connection. Reconnect explicitly;
   * never retry startTurn automatically after a transport failure.
   * @param {string} id @param {(frame: ServerFrame) => void} onFrame @param {AbortSignal} signal
   */
  async watchSession(id, onFrame, signal) {
    const response = await fetch(`${this.baseUrl}/api/v1/sessions/${encodeURIComponent(id)}/events`, {
      headers: { Accept: 'text/event-stream' },
      credentials: 'omit', signal,
    });
    if (!response.ok) await this.failure(response);
    if (!response.body) throw new Error('Agent server returned an empty event stream');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) { if (!signal.aborted) throw new Error('Agent server event stream disconnected'); return; }
        buffer += decoder.decode(value, { stream: true });
        let match;
        while ((match = /\r?\n\r?\n/.exec(buffer))) {
          const block = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
          if (data) onFrame(JSON.parse(data));
        }
        if (buffer.length > 40_000_000) throw new Error('Agent server event frame exceeds limit');
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
}

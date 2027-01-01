import { randomUUID } from 'node:crypto';
import { resolve, join } from 'node:path';
import type { AgentRuntime } from '../runtime/runtime.js';
import { runTurn, createProvider, type AgentOptions } from '../core/agent.js';
import { saveModelSelection, saveRuntimeEnv, validateConfig, type Config, type RuntimeSettings } from '../config.js';
import { apiKeyForConfig, isModelProvider, isValidProfileKey, modelConfig, modelProfiles, OPENROUTER_DEFAULT_MODEL, profileApiKey, profileForBaseUrl, rememberedModel, type ModelProvider } from '../providers/profiles.js';
import { listChatModels } from '../providers/models.js';
import { resolveContextBudget } from '../context/budget.js';
import { errorText } from '../core/validation.js';
import type { Event, Message, Provider } from '../core/types.js';
import { Workspace } from '../tools/workspace.js';
import { ShellJobs, type JobResult } from '../tools/jobs.js';
import { describeExtensions, extensionInventory } from '../extensions/inventory.js';
import { imageTool } from '../tools/images.js';
import { canvasTool } from '../tools/canvas.js';
import { parseAnswers, type AskUser, type QuestionAnswer } from '../tools/questions.js';
import type { ApprovalDecision, Approve } from '../tools/registry.js';
import { changeSession, listSessions, readSession, SessionStore, sessionId, sessionProvidersMatch, type RecordLine } from '../session/store.js';
import type { ExtensionInventory, ModelSelection, PendingApproval, PendingQuestion, PendingInput, ServerFrame, ServerInfo, ServerSettings, SessionSnapshot, SessionSummary, TurnState } from './protocol.js';

export interface AgentServiceOptions {
  config: Config;
  workspace: string;
  home: string;
  allowShell?: boolean;
  provider?: Provider;
  /** A supplied credential belongs only to the configured endpoint. Null disables environment fallback. */
  apiKey?: string | null;
  /** Host owns settings and opts out of persisted CLI approvals. */
  isolated?: boolean;
  hostTools?: AgentOptions['hostTools'];
  hostCatalog?: AgentOptions['hostCatalog'];
  onActivity?: () => void;
  /** Pending inputs handed over by a stopped server. Never starts a turn on boot. */
  pausedQueues?: Pick<SessionSnapshot, 'session' | 'inputs'>[];
  /** File used by the CLI at startup for runtime settings. */
  envFile?: string;
}

export interface SessionActivity {
  sessionId: string;
  running: boolean;
  approvals: number;
  questions?: number;
  jobs: number;
  inputs: number;
  wakePending: boolean;
}

type Listener = (frame: ServerFrame) => void;
type Ok = { ok: true };

/** Untrusted command fields are validated here for every transport. */
export interface AgentService {
  info(): Promise<ServerInfo>;
  extensions(): Promise<ExtensionInventory>;
  settings(): Promise<ServerSettings>;
  updateSettings(input: Record<string, unknown>): Promise<ServerSettings>;
  modelSelection(provider?: unknown): Promise<ModelSelection>;
  previewModelCatalog(input: Record<string, unknown>): Promise<ModelSelection>;
  saveModelSelection(input: Record<string, unknown>): Promise<ModelSelection>;
  sessions(): Promise<SessionSummary[]>;
  archives(): Promise<SessionSummary[]>;
  archiveSession(id: string): Promise<void>;
  restoreSession(id: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  createSession(): Promise<SessionSummary>;
  session(id: string): Promise<SessionSnapshot>;
  startTurn(id: string, message: unknown): Promise<TurnState>;
  queueInput(id: string, turnId: unknown, kind: unknown, message: unknown): Promise<PendingInput>;
  removeInput(id: string, inputId: string): Promise<Ok>;
  resumeFollowUps(id: string): Promise<TurnState>;
  cancelTurn(id: string, turnId: string): Promise<Ok>;
  cancelJob(id: string, jobId: string): Promise<Ok>;
  agentAction(id: string, turnId: unknown, agentId: unknown, action: unknown, message?: unknown): Promise<Ok>;
  answerQuestion(id: string, questionId: string, answers: unknown): Promise<Ok>;
  approve(id: string, approvalId: string, approved: unknown, remember?: unknown): Promise<Ok>;
  /** Synchronously deliver the current snapshot. Unsubscribing never cancels work. */
  subscribe(id: string, listener: Listener): () => void;
  /** Empty when idle. Does not read session history or enumerate old job records. */
  activity(): SessionActivity[];
  close(): Promise<void>;
}

export class AgentServiceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
interface QuestionWaiter { request: PendingQuestion; settle(answers: QuestionAnswer[] | null): void }
interface ApprovalWaiter { approval: PendingApproval; settle(decision: ApprovalDecision): void }
interface LiveSession {
  turn: TurnState;
  draft?: SessionSnapshot['draft'];
  wakingForJob?: string;
  runtime?: AgentRuntime;
  controller: AbortController;
  questions: Map<string, QuestionWaiter>;
  approvals: Map<string, ApprovalWaiter>;
  inputs: PendingInput[];
  followUpsPaused: boolean;
  done?: Promise<void>;
}
const fail = (status: number, code: string, message: string): never => { throw new AgentServiceError(status, code, message); };
const MESSAGE_LIMIT = 32_000;
const QUEUE_LIMIT = 16;

/** Expose returned reasoning text; raw provider items and encrypted state stay in the journal. */
function visible(event: Event): Event | undefined {
  if (event.type === 'instructions.snapshot') return;
  if (event.type !== 'message') return event;
  const m = event.message as Message;
  return { type: 'message', message: { role: m.role, content: m.content,
    ...(m.role === 'user' && m.steered ? { steered: true } : {}),
    ...(m.role === 'user' && m.hookFeedback ? { hookFeedback: true } : {}),
    ...(m.jobStarted ? { jobStarted: m.jobStarted } : {}),
    ...(m.jobResult ? { jobResult: m.jobResult } : {}),
    ...(m.agentMail ? { agentMail: m.agentMail } : {}),
    ...(m.role === 'assistant' && m.reasoningContent?.trim() ? { reasoningContent: m.reasoningContent } : {}),
    ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}), ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}) } };
}
function summary(id: string, records: RecordLine[]): SessionSummary {
  const first = records.find(r => r.event.type === 'turn.input' || (r.event.type === 'message' && (r.event.message as Message).role === 'user'))?.event;
  const input = first?.type === 'turn.input' ? String(first.content) : (first?.message as Message | undefined)?.content;
  return { id, title: input?.replace(/\s+/g, ' ').slice(0, 72) || '新会话', updatedAt: records.at(-1)?.time ?? new Date().toISOString() };
}
function previousTurn(records: RecordLine[]): TurnState | null {
  const start = records.findLastIndex(r => r.event.type === 'turn.started');
  if (start < 0) return null;
  const end = records.slice(start).findLast(r => ['turn.completed', 'turn.cancelled', 'turn.failed'].includes(r.event.type));
  const turnId = records[start]!.event.turnId;
  return { id: typeof turnId === 'string' ? turnId : `previous-${records[start]!.seq}`, status: end ? end.event.type.slice(5) as TurnState['status'] : 'failed',
    ...(!end ? { error: '上次运行已中断；未完成工具的结果未知。发送新消息时由会话恢复处理。' } : typeof end.event.error === 'string' ? { error: end.event.error } : {}) };
}
function fields(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) fail(400, 'invalid_body', 'Unexpected request field');
}
function messageText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MESSAGE_LIMIT) return fail(400, 'invalid_message', 'message must contain 1–32000 characters');
  return value;
}

/** One workspace owner. A service can run without an HTTP listener or an attached UI. */
export async function createAgentService(options: AgentServiceOptions): Promise<AgentService> {
  let config = validateConfig({ ...options.config });
  const workspace = (await Workspace.open(options.workspace)).root, home = resolve(options.home);
  const credential = options.isolated ? options.apiKey ?? null : options.apiKey;
  let providerOverride = options.provider;
  let providerName = (providerOverride ?? createProvider(config, () => {}, credential)).name;
  const activeProfile = () => config.provider === 'compatible' && !providerOverride ? profileForBaseUrl(config.baseUrl) : undefined;
  const selectedKey = (id: ModelProvider) => profileApiKey(id) ?? (id === activeProfile() ? apiKeyForConfig(config) : undefined);
  const modelSelection = async (forCatalog?: ModelProvider, previewKey?: string): Promise<ModelSelection> => {
    const activeId = activeProfile();
    const view: ModelSelection = { active: { provider: activeId ?? null, model: config.provider === 'demo' ? '' : config.model },
      providers: (Object.keys(modelProfiles) as ModelProvider[]).map(id => ({ id, label: modelProfiles[id].label,
        configured: !!selectedKey(id), model: id === activeId ? config.model : rememberedModel(id) || (id === 'openrouter' ? OPENROUTER_DEFAULT_MODEL : '') })), models: [] };
    if (!forCatalog) return view;
    const key = previewKey ?? selectedKey(forCatalog);
    if (forCatalog === 'volcengine' && !key) {
      view.catalogError = '输入火山方舟 API Key 后可以获取模型列表。';
      return view;
    }
    try {
      view.models = await listChatModels(modelProfiles[forCatalog].baseUrl, key);
    } catch (error) {
      // Upstream response bodies and fetch errors can reference private request data.
      const status = /^Provider HTTP (\d{3})$/.exec(errorText(error))?.[1];
      view.catalogError = `获取模型列表失败${status ? `（HTTP ${status}）` : ''}，可重试或手动填写模型 ID。`;
    }
    return view;
  };
  const info = (): ServerInfo => ({
    version: 1, workspace, provider: config.provider, modelProvider: activeProfile(), model: config.provider === 'demo' ? '' : config.model,
    mode: config.mode, approval: config.approval, shellEnabled: options.allowShell === true,
    requestTimeoutMs: config.requestTimeoutMs, turnTimeoutMs: config.turnTimeoutMs,
  });
  const runtimeSettings = async (): Promise<ServerSettings> => {
    // Snapshot before awaiting discovery so the reported threshold matches the ratio.
    const current = { ...config };
    return { approval: current.approval, reasoningEffort: current.reasoningEffort ?? 'auto', requestTimeoutMs: current.requestTimeoutMs, turnTimeoutMs: current.turnTimeoutMs,
      contextWindowTokens: current.contextWindowTokens, contextCompactRatio: current.contextCompactRatio,
      contextBudget: await resolveContextBudget(current, providerOverride === undefined, credential) };
  };
  const live = new Map<string, LiveSession>();
  const listeners = new Map<string, Set<Listener>>();
  const pausedJobWakes = new Set<string>();
  // Keep ownership through terminal notifications so a reentrant observer
  // cannot race this session's queued follow-ups or job delivery.
  const active = new Set<string>();
  let stopping = false;
  let closing: Promise<void> | undefined;
  const ensureOpen = (): void => {
    if (stopping) fail(503, 'stopping', 'Server is shutting down');
  };
  const requireSettingsAccess = (): void => {
    ensureOpen();
    if (credential !== undefined) fail(403, 'settings_managed', 'Settings are managed by the host');
  };
  const recordsFor = (id: string, archived = false): RecordLine[] => {
    ensureOpen();
    if (typeof id !== 'string') return fail(400, 'invalid_session', 'Invalid session ID');
    try { sessionId(id); } catch { return fail(400, 'invalid_session', 'Invalid session ID'); }
    let records: RecordLine[];
    try { records = readSession(home, id, archived); } catch (e) {
      if (errorText(e).startsWith('Unknown session:')) return fail(404, 'unknown_session', 'Unknown session');
      throw e;
    }
    const meta = records[0]?.event;
    if (!meta || meta.type !== 'session.created' || meta.id !== id || meta.workspace !== workspace || !sessionProvidersMatch(meta.provider, providerName)) fail(409, 'session_mismatch', 'Session belongs to a different workspace/provider/model');
    return records;
  };
  const pendingQuestions = (state?: LiveSession) => state?.questions.size
    ? { questions: [...state.questions.values()].map(item => item.request) } : {};
  const pending = (state?: LiveSession): PendingApproval[] => [...(state?.approvals.values() ?? [])].map(item => item.approval);
  for (const { session, inputs } of options.pausedQueues ?? []) {
    const records = recordsFor(session.id), turn = previousTurn(records);
    if (!turn || records.at(-1)?.time !== session.updatedAt || live.has(session.id)) {
      throw new Error('Paused queue does not match the latest session snapshot');
    }
    live.set(session.id, { turn, controller: new AbortController(), approvals: new Map(), questions: new Map(),
      inputs: structuredClone(inputs), followUpsPaused: true });
  }
  const snapshot = (id: string): SessionSnapshot => {
    const records = recordsFor(id), state = live.get(id);
    return {
      session: summary(id, records),
      events: records.flatMap(r => { const event = visible(r.event); return event ? [event] : []; })
        .concat(state?.runtime?.pendingDeltas() ?? []),
      ...(state?.draft ? { draft: { ...state.draft } } : {}),
      turn: state ? { ...state.turn } : previousTurn(records), approvals: structuredClone(pending(state)), ...structuredClone(pendingQuestions(state)),
      inputs: structuredClone(state?.inputs ?? []), jobs: jobs.list(id),
    };
  };
  const notifyActivity = (): void => {
    try { options.onActivity?.(); } catch { /* A disconnected host observer cannot block a turn. */ }
  };
  const publish = (id: string, value: ServerFrame): void => {
    const clients = listeners.get(id);
    if (clients) {
      for (const listener of [...clients]) {
        // Never let a disconnected or mutating observer affect another client or the tool loop.
        try { listener(structuredClone(value)); }
        catch { clients.delete(listener); }
      }
      if (!clients.size && listeners.get(id) === clients) listeners.delete(id);
    }
  };
  const jobs: ShellJobs = new ShellJobs(workspace, home, id => {
    if (listeners.has(id)) publish(id, { type: 'jobs', sessionId: id, jobs: jobs.list(id) });
    notifyActivity();
    drainJobWakes();
  });
  const publishState = (id: string, state: LiveSession): void => {
    publish(id, { type: 'state', sessionId: id, turn: state.turn, approvals: pending(state), ...pendingQuestions(state), inputs: state.inputs });
    notifyActivity();
  };
  const requestQuestions = (id: string, state: LiveSession): AskUser => (questions, signal) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const request = { id: randomUUID(), turnId: state.turn.id, questions };
    const settle = (answers: QuestionAnswer[] | null): void => {
      if (!state.questions.delete(request.id)) return;
      signal.removeEventListener('abort', abort);
      publishState(id, state);
      if (signal.aborted) reject(signal.reason); else resolve(answers);
    };
    const abort = (): void => settle(null);
    state.questions.set(request.id, { request, settle });
    signal.addEventListener('abort', abort, { once: true });
    publishState(id, state);
  });
  const requestApproval = (id: string, state: LiveSession): Approve => (request, signal) => new Promise<ApprovalDecision>((resolveApproval, reject) => {
    signal.throwIfAborted();
    const approval: PendingApproval = { id: randomUUID(), turnId: state.turn.id, ...request };
    const finish = (decision: ApprovalDecision, aborted = false): void => {
      if (!state.approvals.delete(approval.id)) return;
      signal.removeEventListener('abort', abort);
      publishState(id, state);
      if (aborted) reject(signal.reason); else resolveApproval(decision);
    };
    const abort = (): void => finish(false, true);
    state.approvals.set(approval.id, { approval, settle: decision => finish(decision) });
    signal.addEventListener('abort', abort, { once: true });
    publishState(id, state);
  });
  const start = (id: string, message: string | JobResult): TurnState => {
    if (active.has(id)) return fail(409, 'turn_busy', 'A turn is already running in this session');
    const previous = live.get(id);
    if (typeof message === 'string') pausedJobWakes.delete(id);
    const state: LiveSession = {
      turn: { id: randomUUID(), status: 'running' }, controller: new AbortController(), approvals: new Map(), questions: new Map(),
      wakingForJob: typeof message === 'string' ? undefined : message.job_id,
      inputs: previous?.inputs ?? [], followUpsPaused: previous?.followUpsPaused ?? false,
    };
    active.add(id); live.set(id, state); publishState(id, state);
    const emit = (event: Event): void => {
      const publicEvent = visible(event);
      if (!publicEvent) return;
      // A client may have switched sessions. Keep only the current reply's
      // visible prefix until the assistant message enters the journal.
      if (event.type === 'model.delta') {
        if (state.controller.signal.aborted || typeof event.text !== 'string' || !event.text) return;
        const draft = state.draft ??= { answer: '', reasoning: '' };
        draft[event.channel === 'reasoning' ? 'reasoning' : 'answer'] += event.text;
      } else if (event.type === 'model.start' || (event.type === 'message' && (event.message as Message).role === 'assistant')
          || event.type === 'turn.completed' || event.type === 'turn.cancelled' || event.type === 'turn.failed') {
        state.draft = undefined;
      }
      publish(id, { type: 'event', sessionId: id, turnId: state.turn.id, event: publicEvent });
    };
    const takeSteering = (): string[] => {
      const inputs = state.inputs.filter(item => item.kind === 'steer' && item.turnId === state.turn.id);
      if (inputs.length) {
        state.inputs = state.inputs.filter(item => !inputs.includes(item));
        publishState(id, state);
      }
      return inputs.map(item => item.message);
    };
    // Returning the accepted turn never transfers execution ownership to the client.
    state.done = (async () => {
      try {
        await runTurn({
          config: { ...config }, workspace, home, session: id, turnId: state.turn.id,
          apiKey: credential, disableCommandRules: options.isolated, hostTools: session => [canvasTool, imageTool, ...(options.hostTools?.(session) ?? [])], hostCatalog: options.hostCatalog,
          allowShell: options.allowShell, provider: providerOverride, emit, approve: requestApproval(id, state), takeSteering,
          askUser: requestQuestions(id, state),
          onRuntime: runtime => { state.runtime = runtime; },
          jobTools: jobs.perSession(id, state.turn.id), takeJobResults: () => jobs.pending(id),
          publishJob: jobId => jobs.publish(id, jobId), acknowledgeJob: jobId => jobs.acknowledge(id, jobId),
        }, message, state.controller.signal);
        state.turn = { ...state.turn, status: 'completed' };
      } catch (error) {
        const cancelled = state.controller.signal.aborted || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name));
        state.turn = { ...state.turn, status: cancelled ? 'cancelled' : 'failed', error: errorText(error) };
      } finally {
        state.draft = undefined;
        const steerWaiting = state.inputs.some(item => item.kind === 'steer' && item.turnId === state.turn.id);
        if (state.turn.status !== 'completed' || steerWaiting) {
          pausedJobWakes.add(id);
          state.followUpsPaused = state.inputs.some(item => item.kind === 'follow_up');
        }
        for (const waiter of state.questions.values()) waiter.settle(null);
        for (const waiter of state.approvals.values()) waiter.settle(false);
        publishState(id, state);
        active.delete(id);
        if (!stopping && !state.followUpsPaused) startFollowUp(id, state);
        drainJobWakes();
      }
    })();
    return { ...state.turn };
  };
  const startFollowUp = (id: string, state: LiveSession): TurnState | undefined => {
    const index = state.inputs.findIndex(item => item.kind === 'follow_up');
    if (index === -1) return;
    const [next] = state.inputs.splice(index, 1);
    state.followUpsPaused = false;
    return start(id, next!.message);
  };
  // Running sessions consume their own results in-turn or on completion.
  // Each idle session can wake immediately, even if other sessions are busy.
  function drainJobWakes(): void {
    if (stopping) return;
    for (const id of jobs.sessionsWithPending()) {
      if (active.has(id) || pausedJobWakes.has(id) || live.get(id)?.followUpsPaused) continue;
      try { recordsFor(id); }
      catch { continue; } // A different selected provider can hide this session.
      const result = jobs.pending(id)[0];
      if (!result) continue;
      start(id, result);
    }
  }

  const changeModel = async (input: Record<string, unknown>, preview: boolean): Promise<ModelSelection> => {
    requireSettingsAccess();
    fields(input, preview ? ['provider', 'apiKey'] : ['provider', 'model', 'apiKey']);
    const { provider, model, apiKey } = input;
    if (!isModelProvider(provider)) return fail(400, 'invalid_provider', '请选择火山方舟或 OpenRouter。');
    if (apiKey !== undefined && !isValidProfileKey(apiKey)) return fail(400, 'invalid_key', '请检查 API Key 格式。');
    if (preview) return modelSelection(provider, apiKey);
    if (typeof model !== 'string') return fail(400, 'invalid_model', '请填写模型 ID。');
    let next: Config;
    try { next = modelConfig(config, provider, model); }
    catch { return fail(400, 'invalid_model', '请检查模型 ID。'); }
    if (!(apiKey ?? selectedKey(provider))) return fail(400, 'missing_key', '请先为该平台配置 API Key。');
    // Incompatible saved threads become hidden after the switch. Keep their active work reachable.
    if (!activeProfile() && (active.size || jobs.activity().size || [...live.values()].some(session => session.inputs.length))) {
      return fail(409, 'turn_busy', '请先结束当前任务并处理待发消息，再切换服务商。');
    }
    saveModelSelection(options.envFile ?? join(workspace, '.env'), provider, model, apiKey, config);
    config = next;
    providerOverride = undefined;
    providerName = createProvider(config, () => {}, credential).name;
    drainJobWakes();
    return modelSelection();
  };
  const summaries = (archived: boolean): SessionSummary[] => {
    ensureOpen();
    return listSessions(home, archived).flatMap(item => {
      if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string'
        || !('workspace' in item) || item.workspace !== workspace
        || !('provider' in item) || !sessionProvidersMatch(item.provider, providerName)) return [];
      return [summary(item.id, recordsFor(item.id, archived))];
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  };
  const mutateSession = (id: string, operation: 'archive' | 'restore' | 'delete'): void => {
    ensureOpen();
    try { sessionId(id); } catch { return fail(400, 'invalid_session', 'Invalid session ID'); }
    const state = live.get(id);
    if (active.has(id) || state?.approvals.size || state?.inputs.length || jobs.activity().has(id)) {
      return fail(409, 'session_busy', '会话仍有任务、审批或待发消息，请先处理后再操作');
    }
    // No await between checking in-memory work and acquiring the journal writer lock.
    changeSession(home, { id, workspace, provider: providerName }, operation, () => jobs.deleteHistory(id));
    live.delete(id);
    pausedJobWakes.delete(id);
    listeners.delete(id);
  };
  return {
    async info() { ensureOpen(); return info(); },
    async extensions() {
      ensureOpen();
      return options.hostCatalog
        ? describeExtensions(await options.hostCatalog(await Workspace.open(workspace)), config.hookFiles)
        : extensionInventory(workspace, config);
    },
    async settings() { ensureOpen(); return runtimeSettings(); },
    async updateSettings(input) {
      requireSettingsAccess();
      fields(input, ['approval', 'reasoningEffort', 'requestTimeoutMs', 'turnTimeoutMs', 'contextWindowTokens', 'contextCompactRatio']);
      if (!Object.keys(input).length) fail(400, 'invalid_settings', '请提供要修改的设置。');
      if (('requestTimeoutMs' in input || 'turnTimeoutMs' in input)
        && (typeof input.requestTimeoutMs !== 'number' || typeof input.turnTimeoutMs !== 'number')) fail(400, 'invalid_settings', '请提供两个时限数值（毫秒）。');
      if ((input.contextWindowTokens !== undefined && input.contextWindowTokens !== null && typeof input.contextWindowTokens !== 'number')
        || (input.contextCompactRatio !== undefined && typeof input.contextCompactRatio !== 'number')) {
        return fail(400, 'invalid_settings', '请检查模型窗口和上下文压缩比例。');
      }
      let next: Config;
      try { next = validateConfig({ ...config, ...input }); }
      catch (error) { return fail(400, 'invalid_settings', errorText(error)); }
      const changes: Partial<RuntimeSettings> = {};
      if (input.requestTimeoutMs !== undefined) {
        changes.requestTimeoutMs = next.requestTimeoutMs;
        changes.turnTimeoutMs = next.turnTimeoutMs;
      }
      if (input.reasoningEffort !== undefined) changes.reasoningEffort = next.reasoningEffort;
      if (input.approval !== undefined) changes.approval = next.approval;
      if (input.contextWindowTokens !== undefined) changes.contextWindowTokens = next.contextWindowTokens;
      if (input.contextCompactRatio !== undefined) changes.contextCompactRatio = next.contextCompactRatio;
      saveRuntimeEnv(options.envFile ?? join(workspace, '.env'), changes);
      Object.assign(config, changes);
      return runtimeSettings();
    },
    async modelSelection(provider) {
      requireSettingsAccess();
      if (provider !== undefined && !isModelProvider(provider)) return fail(400, 'invalid_provider', '请选择火山方舟或 OpenRouter。');
      return modelSelection(provider);
    },
    previewModelCatalog: input => changeModel(input, true),
    saveModelSelection: input => changeModel(input, false),
    async sessions() { return summaries(false); },
    async archives() { return summaries(true); },
    async archiveSession(id) { mutateSession(id, 'archive'); },
    async restoreSession(id) { mutateSession(id, 'restore'); },
    async deleteSession(id) { mutateSession(id, 'delete'); },
    async createSession() {
      ensureOpen();
      const id = randomUUID();
      SessionStore.open(home, { id, workspace, provider: providerName }).close();
      return summary(id, recordsFor(id));
    },
    async session(id) { return snapshot(id); },
    subscribe(id, listener) {
      const first = snapshot(id);
      const clients = listeners.get(id) ?? new Set<Listener>();
      listeners.set(id, clients);
      const receive: Listener = frame => listener(frame);
      clients.add(receive);
      const unsubscribe = (): void => {
        clients.delete(receive);
        if (!clients.size && listeners.get(id) === clients) listeners.delete(id);
      };
      try { receive({ type: 'snapshot', snapshot: first }); }
      catch (error) { unsubscribe(); throw error; }
      return unsubscribe;
    },
    activity() {
      const bySession = jobs.activity();
      const result: SessionActivity[] = [];
      for (const [sessionId, state] of live) {
        const running = state.turn.status === 'running', approvals = state.approvals.size, inputs = state.inputs.length;
        const pending = bySession.get(sessionId);
        if (running || approvals || inputs || pending) {
          result.push({ sessionId, running, approvals, inputs, ...(state.questions.size ? { questions: state.questions.size } : {}), jobs: pending?.jobs ?? 0, wakePending: pending?.wakePending ?? false });
        }
      }
      return result;
    },
    async startTurn(id, message) {
      recordsFor(id);
      return start(id, messageText(message));
    },
    async agentAction(id, turnId, agentId, action, message) {
      recordsFor(id);
      const state = live.get(id);
      if (!state?.runtime || state.turn.id !== turnId || state.turn.status !== 'running' || state.controller.signal.aborted) {
        return fail(409, 'stale_turn', '该回合已结束或正在停止');
      }
      const control = state.runtime.control();
      if (typeof agentId !== 'string' || !control.list().some(item => item.id === agentId)) {
        return fail(409, 'stale_agent', '此会话没有该子 Agent');
      }
      if (action !== 'interrupt' && action !== 'send' && action !== 'followup') return fail(400, 'invalid_action', '未知子 Agent 操作');
      if (action !== 'interrupt' && (typeof message !== 'string' || !message.trim() || message.length > 8000)) {
        return fail(400, 'invalid_message', '消息长度应为 1 到 8000 个字符');
      }
      try {
        if (action === 'interrupt') control.interrupt(agentId);
        else control.send(agentId, message as string, action === 'followup');
      } catch (error) { return fail(409, 'agent_conflict', errorText(error)); }
      return { ok: true };
    },
    async queueInput(id, turnId, kind, text) {
      recordsFor(id);
      const message = messageText(text);
      if (kind !== 'steer' && kind !== 'follow_up') return fail(400, 'invalid_input_kind', 'Use steer or follow_up');
      const state = live.get(id);
      if (!state || state.turn.id !== turnId || state.turn.status !== 'running' || state.controller.signal.aborted) {
        return fail(409, 'stale_turn', '该回合已结束或正在停止，请检查当前回合后再发送。');
      }
      if (state.inputs.length >= QUEUE_LIMIT) return fail(409, 'queue_full', '待发队列最多保留 16 条消息。');
      const item: PendingInput = { id: randomUUID(), turnId: state.turn.id, kind, message };
      state.inputs.push(item);
      if (kind === 'steer') state.runtime?.steer();
      publishState(id, state);
      return { ...item };
    },
    async resumeFollowUps(id) {
      recordsFor(id);
      if (active.has(id)) return fail(409, 'turn_busy', '当前会话有任务正在执行，请等待该回合结束。');
      const state = live.get(id);
      const turn = state && startFollowUp(id, state);
      if (!turn) return fail(409, 'empty_queue', '没有待执行的后续任务。');
      return turn;
    },
    async removeInput(id, inputId) {
      recordsFor(id);
      const state = live.get(id);
      const index = state?.inputs.findIndex(item => item.id === inputId) ?? -1;
      if (!state || index === -1) return fail(409, 'stale_input', '这条消息已送出或已移除。');
      state.inputs.splice(index, 1);
      if (!state.inputs.some(item => item.kind === 'steer' && item.turnId === state.turn.id)) state.runtime?.steeringConsumed();
      if (!state.inputs.some(item => item.kind === 'follow_up')) state.followUpsPaused = false;
      publishState(id, state);
      return { ok: true };
    },
    async cancelTurn(id, turnId) {
      recordsFor(id);
      const state = live.get(id);
      if (!state || state.turn.id !== turnId || state.turn.status !== 'running') return fail(409, 'stale_turn', 'Turn is no longer running');
      pausedJobWakes.add(id);
      state.draft = undefined;
      state.controller.abort(new Error('Cancelled by client'));
      if (state.wakingForJob) jobs.acknowledge(id, state.wakingForJob);
      jobs.cancelTurn(id, state.turn.id);
      return { ok: true };
    },
    async cancelJob(id, jobId) {
      recordsFor(id);
      if (active.has(id) && live.get(id)?.wakingForJob === jobId) {
        fail(409, 'wake_started', '后续回合已启动，可停止当前回合。');
      }
      if (!jobs.cancel(id, jobId)) fail(409, 'stale_job', '任务已结束或不存在。');
      return { ok: true };
    },
    async answerQuestion(id, questionId, answers) {
      recordsFor(id);
      const waiter = live.get(id)?.questions.get(questionId);
      if (!waiter) return fail(409, 'stale_question', 'Question was already answered or cancelled');
      let parsed: QuestionAnswer[] | null;
      try { parsed = parseAnswers(waiter.request.questions, answers); }
      catch (error) { return fail(400, 'invalid_answer', error instanceof Error ? error.message : 'Invalid answer'); }
      waiter.settle(parsed);
      return { ok: true };
    },
    async approve(id, approvalId, approved, remember = false) {
      recordsFor(id);
      if (typeof approved !== 'boolean') return fail(400, 'invalid_approval', 'approved must be a boolean');
      if (typeof remember !== 'boolean') return fail(400, 'invalid_approval', 'remember must be a boolean');
      const waiter = live.get(id)?.approvals.get(approvalId);
      if (!waiter) return fail(409, 'stale_approval', 'Approval was already handled or cancelled');
      if (remember && (!approved || !waiter.approval.commandPrefix)) return fail(400, 'invalid_approval', 'Only an approved command with an offered prefix can be remembered');
      waiter.settle(remember ? 'remember' : approved);
      return { ok: true };
    },
    close() {
      return closing ??= (async () => {
        stopping = true;
        for (const state of live.values()) if (state.turn.status === 'running') state.controller.abort(new Error('Server is shutting down'));
        await jobs.close();
        await Promise.all([...live.values()].map(state => state.done));
        listeners.clear();
        live.clear();
      })();
    },
  };
}

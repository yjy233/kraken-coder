import { classifyImage } from '/images.js';
import { parseCanvas, canvasFence, canvasImage, canvasLinks, canvasUrl, mountCanvas } from '/canvas.js';
import { renderWidget } from '/canvas-widgets.js';
import { canvasPicker } from '/canvas-viewer.js';
import { AgentClient } from '/client.js';
import { usageSummary, usageRows, formatCost, cacheRate, lastBillingEvent } from '/billing.js';
import { projectAgents, visibleItem, busyAgent, agentLabels, appendAgentDelta } from '/agents.js';

const $ = id => document.getElementById(id);
const selectionKey = 'kraken.server.session';
const policyLabels = { ask: '每次问我', 'auto-review': '替我审批', 'full-auto': '完全权限', 'read-only': '只读模式', 'workspace-write': '工作区可写' };
const providerLabels = { volcengine: '火山方舟', openrouter: 'OpenRouter' };
const policyHelp = {
  ask: '修改文件或运行命令前请你确认。你可以记住常用命令。',
  'auto-review': '由当前模型单独审核补丁和命令。审核无法判断时交给你确认。',
  'full-auto': '直接应用补丁；启用 Shell 后，命令以你的本机用户身份执行。',
  'read-only': '只允许读取文件和更新计划。',
  'workspace-write': '直接应用工作区补丁，运行命令前请你确认。',
};
const state = {
  client: null, info: null, sessions: [], selectedId: null, events: [], turn: null, approvals: [], questions: [], inputs: [], jobs: [],
  delta: '', reasoningDelta: '', stream: null, generation: 0, connected: false,
  submitting: false, creating: false, cancelling: false, settingsBusy: false, pendingApprovals: new Set(),
  connection: 'connecting', notice: '',
};
const suggestionButtons = [...$('suggestions').querySelectorAll('button')];
const onlineSuggestions = suggestionButtons.map(button => [
  button.dataset.prompt, button.querySelector('strong').textContent, button.querySelector('.suggestion-detail').textContent,
]);
const demoSuggestions = [
  ['/files', '查看项目文件', '运行 list_files 工具'],
  ['/read README.md', '阅读项目说明', '运行 read_file 工具'],
  ['/agents', '子 Agent 协作', '并行列出文件、搜索待办事项'],
];
// Clean up credentials from bookmarks and tabs used by earlier versions.
if (location.hash.startsWith('#token=')) history.replaceState(null, '', location.pathname + location.search);
try { sessionStorage.removeItem('kraken.server.token'); } catch { /* Optional storage. */ }

function node(tag, className, content) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content !== undefined) element.textContent = String(content);
  return element;
}
function text(id, value) { $(id).textContent = value; }
function errorText(error) { return error instanceof Error ? error.message : String(error); }
function showNotice(message = '') {
  state.notice = message;
  text('notice', message);
  $('notice').hidden = !message;
}
function setConnection(status) {
  state.connection = status;
  const labels = { connecting: '连接中', live: '已连接', reconnecting: '重新连接', offline: '未连接' };
  text('connection-text', labels[status]);
  const dotClass = status === 'live' ? 'online' : status === 'offline' ? 'offline' : 'connecting';
  $('sidebar-dot').className = `connection-dot ${dotClass}`;
  $('connection-badge').querySelector('.connection-dot').className = `connection-dot ${dotClass}`;
  text('server-label', state.info ? `Agent Server · v${state.info.version}` : '正在连接…');
  renderControls();
}
function configure(info) {
  state.info = info;
  const name = info.workspace.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || info.workspace;
  text('workspace-name', name);
  text('workspace-location', info.workspace);
  $('workspace-location').title = info.workspace;
  const vendor = providerLabels[info.modelProvider] || info.provider;
  const model = info.model || (info.provider === 'demo' ? '离线 Demo' : info.provider);
  text('composer-model', model);
  $('open-model-picker').title = `切换模型（${vendor} · ${model}）`;
  $('open-model-picker').setAttribute('aria-label', $('open-model-picker').title);
  text('permission-label', policyLabels[info.approval] || info.approval);
  text('config-provider', vendor);
  text('config-mode', info.mode);
  text('config-approval', policyLabels[info.approval] || info.approval);
  text('config-shell', info.shellEnabled ? '已启用' : '未启用');
  text('config-protocol', `HTTP + SSE · v${info.version}`);
  text('config-request-timeout', `${Number((info.requestTimeoutMs / 60000).toFixed(3))} 分钟`);
  text('config-turn-timeout', `${Number((info.turnTimeoutMs / 3600000).toFixed(3))} 小时`);
  const prompts = info.provider === 'demo' ? demoSuggestions : onlineSuggestions;
  suggestionButtons.forEach((button, i) => {
    button.dataset.prompt = prompts[i][0];
    button.querySelector('strong').textContent = prompts[i][1];
    button.querySelector('.suggestion-detail').textContent = prompts[i][2];
  });
  if (info.provider === 'demo') text('composer-caption', '离线 Demo 可用 /image 路径、/canvas、/ask、/agents、/files、/read 或 /search。');
  $('composer-caption').hidden = info.provider !== 'demo';
}
// Keep one event stream, for the foreground conversation. Summaries for other
// sessions must never replace this session's controls, turn ID or transcript.
let activity = new Map(), checkingActivity = false;
function syncSessionActivity() {
  if (state.selectedId && state.connection === 'live') {
    const here = {
      running: isRunning(), approvals: state.approvals.length, questions: state.questions.length,
      inputs: state.inputs.length, jobs: state.jobs.filter(j => j.status === 'running').length,
      wakePending: state.jobs.some(j => j.wake_pending),
    };
    if (Object.values(here).some(Boolean)) activity.set(state.selectedId, here);
    else activity.delete(state.selectedId);
  }
  for (const row of $('session-list').querySelectorAll('.session-row')) {
    const status = activity.get(row.dataset.id);
    const badge = row.querySelector('.session-activity'), more = row.querySelector('.session-more');
    const waiting = status?.approvals || status?.questions;
    badge.hidden = !status;
    badge.classList.toggle('waiting', !!waiting);
    const label = !status ? '' : status.approvals ? '待审批' : status.questions ? '待回答' :
      status.running ? '运行中' : status.jobs ? '后台运行' : status.inputs ? '待发送' : '待唤醒';
    if (badge.textContent !== label) badge.textContent = label;
    more.disabled = !state.connected || !!status;
    more.title = status ? '请先完成任务并处理待发消息' : '会话操作';
  }
}
async function refreshActivity() {
  if (checkingActivity || !state.connected || document.hidden) return;
  checkingActivity = true;
  try {
    const info = state.info, generation = state.generation, sessions = await state.client.activity();
    if (info !== state.info || !state.connected || generation !== state.generation) return;
    activity = new Map(sessions.map(item => [item.sessionId, item]));
    syncSessionActivity();
  } catch { /* Leave the last known status intact until the next refresh. */ }
  finally { checkingActivity = false; }
}
setInterval(refreshActivity, 2500);
function renderSessions() {
  text('session-count', String(state.sessions.length));
  const list = $('session-list');
  list.replaceChildren();
  if (!state.sessions.length) list.append(node('p', 'sidebar-empty', '暂无会话'));
  for (const session of state.sessions) {
    const button = node('button', `session-item${session.id === state.selectedId ? ' active' : ''}`);
    button.type = 'button';
    button.title = session.title || session.id;
    if (session.id === state.selectedId) button.setAttribute('aria-current', 'page');
    button.append($('session-icon').content.cloneNode(true), node('span', '', session.title || '新任务'));
    if (session.updatedAt) {
      const time = new Date(session.updatedAt);
      if (!Number.isNaN(time.getTime())) {
        const display = time.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
        button.append(node('time', '', display));
      }
    }
    button.addEventListener('click', () => { void selectSession(session.id); closeMobileNav(); });
    const row = node('div', 'session-row');
    row.dataset.id = session.id;
    button.append(node('span', 'session-activity'));
    const more = node('button', 'icon-button session-more', '•••');
    more.type = 'button';
    more.setAttribute('aria-haspopup', 'dialog');
    more.setAttribute('aria-label', '会话操作 · ' + button.title);
    more.addEventListener('click', () => openSessionActions(session));
    row.append(button, more);
    list.append(row);
  }
  syncSessionActivity();
  text('session-title', state.sessions.find(s => s.id === state.selectedId)?.title || '新任务');
  text('current-session-id', state.selectedId || '尚未建立会话');
  $('copy-session-id').disabled = !state.selectedId;
}
let managedSession, sessionChanging = false, archiveLoad = 0, listVersion = 0;
const sessionDialog = $('session-dialog'), archivesDialog = $('archives-dialog');
function openSessionActions(session, deleting = false) {
  if (sessionChanging) return;
  managedSession = session;
  text('manage-title', deleting ? '永久删除会话？' : '会话操作');
  const title = session.title || '新任务';
  text('manage-description', deleting
    ? `将永久删除「${title}」的会话记录和子任务历史，无法恢复。项目文件会保留。`
    : `「${title}」归档后可在“已归档会话”中恢复。`);
  text('manage-error', '');
  $('archive-session').hidden = $('remove-session').hidden = deleting;
  $('confirm-delete').hidden = $('cancel-delete').hidden = !deleting;
  if (!sessionDialog.open) sessionDialog.showModal();
  $(deleting ? 'cancel-delete' : 'archive-session').focus();
}
async function openArchives() {
  const version = ++archiveLoad;
  if (!archivesDialog.open) archivesDialog.showModal();
  const list = $('archive-list');
  list.replaceChildren(node('p', 'settings-description', '正在加载…'));
  text('archives-error', '');
  try {
    const sessions = await state.client.archives();
    if (!archivesDialog.open || version !== archiveLoad) return;
    list.replaceChildren();
    if (!sessions.length) list.append(node('p', 'settings-description', '当前项目还没有已归档会话。'));
    for (const session of sessions) {
      const row = node('div', 'archive-row');
      const title = node('span', '', session.title || '新任务');
      title.title = title.textContent;
      const restore = node('button', 'restore-session', '恢复');
      const remove = node('button', 'delete-archive', '删除…');
      restore.addEventListener('click', () => void changeSession(session, 'restoreSession'));
      remove.addEventListener('click', () => openSessionActions(session, true));
      row.append($('session-icon').content.cloneNode(true), title, restore, remove);
      list.append(row);
    }
  } catch (error) {
    if (version !== archiveLoad) return;
    list.replaceChildren();
    text('archives-error', errorText(error));
  }
}
async function changeSession(session, action) {
  if (sessionChanging || !session) return;
  sessionChanging = true;
  const dialog = sessionDialog.open ? sessionDialog : archivesDialog;
  const errorId = dialog === sessionDialog ? 'manage-error' : 'archives-error';
  text(errorId, '');
  for (const button of dialog.querySelectorAll('button')) button.disabled = true;
  try {
    await state.client[action](session.id);
    ++listVersion; // A list response requested before the change is now stale.
    dialog.close();
    if (action === 'restoreSession') {
      mergeSession(session);
      await selectSession(session.id);
      closeMobileNav();
    } else {
      state.sessions = state.sessions.filter(item => item.id !== session.id);
      if (state.selectedId === session.id) await selectSession(null);
      else renderSessions();
      if (archivesDialog.open) void openArchives();
    }
    void refreshSessions();
  } catch (error) {
    text(errorId, errorText(error));
  } finally {
    sessionChanging = false;
    for (const button of dialog.querySelectorAll('button')) button.disabled = false;
  }
}
for (const dialog of [archivesDialog, sessionDialog]) {
  dialog.addEventListener('cancel', event => { if (sessionChanging) event.preventDefault(); });
}
$('open-archives').addEventListener('click', () => void openArchives());
$('archive-session').addEventListener('click', () => void changeSession(managedSession, 'archiveSession'));
$('remove-session').addEventListener('click', () => openSessionActions(managedSession, true));
$('cancel-delete').addEventListener('click', () => sessionDialog.close());
$('confirm-delete').addEventListener('click', () => void changeSession(managedSession, 'deleteSession'));
function mergeSession(session) {
  ++listVersion;
  const index = state.sessions.findIndex(item => item.id === session.id);
  if (index < 0) state.sessions.unshift(session);
  else state.sessions[index] = session;
  state.sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  renderSessions();
}
async function refreshSessions() {
  const info = state.info, version = ++listVersion;
  try {
    const sessions = await state.client.sessions();
    if (info !== state.info || version !== listVersion) return;
    state.sessions = sessions;
    renderSessions();
  } catch { /* The stream's connection indicator owns transport errors. */ }
}
function isRunning() { return state.turn?.status === 'running'; }
function renderControls() {
  const connected = state.connected && state.connection === 'live';
  const running = isRunning(), hasMessage = Boolean($('message-input').value.trim());
  $('message-input').disabled = !state.connected;
  $('send-message').disabled = !connected || running || state.submitting || !hasMessage;
  $('send-message').hidden = running;
  $('send-hint').hidden = running;
  for (const id of ['steer-turn', 'follow-up-turn']) {
    $(id).hidden = !running;
    $(id).disabled = !connected || state.submitting || state.cancelling || !hasMessage;
  }
  $('resume-follow-ups').disabled = !connected || state.submitting;
  $('cancel-turn').hidden = !running;
  $('cancel-turn').disabled = state.cancelling || !connected;
  $('new-session').disabled = !state.connected || state.creating;
  $('top-new-session').disabled = $('new-session').disabled;
  $('open-settings').disabled = !state.connected || state.settingsBusy;
  $('composer-permission').disabled = $('open-settings').disabled;
  $('open-archives').disabled = !state.connected;
  $('open-extensions').disabled = !state.connected;
  $('open-model-picker').disabled = !state.connected || state.submitting || state.creating;
  syncAgentControls();
  renderQuestion();
  $('message-input').placeholder = running ? '补充要求，或排到下一轮…' : '发消息，或描述一个编程任务…';
}
function currentTurnEvents() {
  const start = state.events.findLastIndex(event => event.type === 'turn.started');
  return state.events.slice(Math.max(0, start));
}
const jobLabels = {
  running: '运行中', succeeded: '成功', failed: '失败', timed_out: '超时', cancelled: '已取消', unknown: '结果未知',
};
function renderJobs() {
  $('job-section').hidden = !state.jobs.length;
  const rows = state.jobs.map(job => {
    const row = node('li');
    const status = [jobLabels[job.status] || job.status];
    if (job.exit_code != null) status.push(`退出码 ${job.exit_code}`);
    if (job.status === 'running' && job.on_exit === 'resume') status.push('结束时继续会话');
    if (job.wake_pending) status.push('等待继续会话');
    row.append(node('code', '', job.command), node('small', '', status.join(' · ')));
    if (job.status === 'running' || job.wake_pending) {
      const cancel = node('button', 'queue-button', job.wake_pending ? '取消续跑' : '停止命令');
      cancel.type = 'button';
      cancel.disabled = state.connection !== 'live';
      cancel.addEventListener('click', async () => {
        const generation = state.generation;
        cancel.disabled = true;
        try { await state.client.cancelJob(state.selectedId, job.job_id); }
        catch (error) { if (generation === state.generation) showNotice(errorText(error)); }
        finally { if (generation === state.generation) renderJobs(); }
      });
      row.append(cancel);
    }
    return row;
  });
  $('job-list').replaceChildren(...rows);
}
let agentView = projectAgents([], null), renderedAgents, renderedEvents, agentGeneration, agentTarget;
const drafts = new Map(), pendingAgents = new Set();
const mailKinds = { task: '任务', message: '消息', result: '结果', error: '错误', cancelled: '已停止' };
const draftKey = id => JSON.stringify([state.selectedId, id]);
const traceData = new WeakMap();
function updateAgentTask(detail, task) {
  const [label, prompt, trace, result] = detail.children;
  const progress = (agentLabels[task.status] || task.status) + (task.trace.step ? ' · 第 ' + task.trace.step + ' 步' : '');
  if (label.textContent !== progress) label.textContent = progress;
  if (prompt.textContent !== task.task) prompt.textContent = task.task;
  const follow = trace.clientHeight && atBottom(trace);
  const items = task.trace.items;
  for (const [i, entry] of items.entries()) {
    let row = trace.children[i];
    let previous = traceData.get(row);
    if (previous?.kind !== entry.kind || previous?.callId !== entry.callId) {
      const next = entry.kind === 'tool' ? toolElement({ ...entry, id: entry.callId }) :
        entry.kind === 'reasoning' ? reasoningElement({ open: entry.streaming }) : node('div', 'agent-answer');
      if (row) row.replaceWith(next);
      else trace.append(next);
      row = next;
      previous = undefined;
    }
    if (entry.kind === 'tool') updateTool(row, entry, previous);
    else if (previous?.text !== entry.text || previous?.streaming !== entry.streaming) {
      if (entry.kind === 'reasoning') {
        updateProse(row, { type: 'reasoning', content: entry.text, generating: entry.streaming },
          previous && { content: previous.text, generating: previous.streaming });
      } else {
        renderRichText(row, entry.text);
        row.classList.toggle('streaming-text', entry.streaming);
      }
    }
    traceData.set(row, entry);
  }
  while (trace.childElementCount > items.length) trace.lastElementChild.remove();
  if (follow) trace.scrollTop = trace.scrollHeight;
  const answer = items.at(-1);
  const output = task.result && !(answer?.kind === 'assistant' && answer.text === task.result) ? task.result : '';
  if (result.textContent !== output) result.textContent = output;
  result.hidden = !output;
}
function createAgentBranch(agent) {
  const group = node('div', 'agent-branch');
  const item = node('details', 'agent-item');
  item.dataset.id = agent.id;
  const title = node('summary');
  title.append(node('strong', '', agent.name), node('span', 'tool-status'));
  const actions = node('div', 'agent-actions');
  const contact = node('button'), stop = node('button', 'agent-stop', '停止');
  contact.type = stop.type = 'button';
  contact.addEventListener('click', () => {
    agentTarget = { id: agent.id, turnId: state.turn?.id, key: draftKey(agent.id) };
    text('agent-title', '联系 ' + agent.path);
    $('agent-input').value = drafts.get(agentTarget.key)?.value ?? '';
    $('agent-error').hidden = true;
    $('agent-dialog').showModal();
    syncAgentControls();
  });
  stop.dataset.id = agent.id;
  stop.addEventListener('click', () => void actOnAgent({ id: agent.id, turnId: state.turn?.id, key: draftKey(agent.id) }, 'interrupt'));
  actions.append(contact, stop);
  item.append(title, node('small', '', agent.path + ' · ' + (agent.role === 'worker' ? '执行' : '只读探索')),
    actions, node('div', 'agent-tasks'));
  group.append(item);
  return group;
}
// Preserve open tools, text selections, keyboard focus and manual scroll while
// the parent and any number of siblings stream concurrently.
function syncAgentBranches(parent, agents, offset = 0) {
  for (const { current: agent, tasks, children } of agents) {
    let group = parent.children[offset++];
    if (group?.firstElementChild?.dataset.id !== agent.id) {
      const next = createAgentBranch(agent);
      if (group) group.replaceWith(next);
      else parent.append(next);
      group = next;
    }
    const [summary, , actions, history] = group.firstElementChild.children;
    const status = summary.lastElementChild;
    if (status.textContent !== agentLabels[agent.status]) {
      status.className = 'tool-status ' + agent.status;
      status.textContent = agentLabels[agent.status];
    }
    const [contact, stop] = actions.children;
    const available = agentView.live && agent.status !== 'closed';
    contact.hidden = !available && !drafts.has(draftKey(agent.id));
    contact.textContent = available ? '联系' : '查看草稿';
    stop.hidden = !busyAgent(agent);
    actions.hidden = contact.hidden && stop.hidden;
    let i = 0;
    for (const task of tasks.values()) {
      let detail = history.children[i++];
      if (detail?.dataset.turnId !== task.turnId) {
        const next = node('div', 'agent-task');
        next.dataset.turnId = task.turnId;
        const trace = node('div', 'agent-trace');
        trace.tabIndex = 0;
        trace.setAttribute('aria-label', agent.name + ' 的执行过程');
        next.append(node('small'), node('p', 'agent-prompt'), trace, node('p', 'agent-result'));
        if (detail) detail.replaceWith(next);
        else history.append(next);
        detail = next;
      }
      updateAgentTask(detail, task);
    }
    while (history.childElementCount > i) history.lastElementChild.remove();
    syncAgentBranches(group, children, 1);
  }
  while (parent.childElementCount > offset) parent.lastElementChild.remove();
}
function renderAgents() {
  const { agents, roots, mail, path } = agentView;
  const list = $('agent-list');
  if (agentGeneration !== state.generation) {
    agentGeneration = state.generation;
    agentTarget = null;
    $('agent-dialog').close();
    $('agent-input').value = '';
    $('agent-mailbox').open = false;
    list.replaceChildren();
    renderedAgents = null;
  } else if (renderedEvents === state.events && renderedAgents?.lastEvent === agentView.lastEvent && renderedAgents?.live === agentView.live) {
    return;
  }
  const updateMail = !renderedAgents || renderedAgents.lastMailEvent !== agentView.lastMailEvent;
  renderedAgents = agentView;
  renderedEvents = state.events;
  $('agent-section').hidden = !agents.size && !mail.size;
  syncAgentBranches(list, roots);
  syncAgentControls();
  if (!updateMail) return;
  $('agent-mailbox').hidden = !mail.size;
  const received = [...mail.values()].filter(item => item.received).length;
  text('agent-mail-count', `消息箱 · ${received}/${mail.size} 已送达`);
  $('agent-mail-list').replaceChildren(...[...mail.values()].map(item => {
    const row = node('li');
    row.append(node('strong', '', path(item.from) + ' → ' + path(item.to)),
      node('small', '', mailKinds[item.kind] + ' · ' + (item.received ? '已送达' : '待接收')), node('p', '', item.text));
    return row;
  }));
}
function canAct(target) {
  const agent = agentView.agents.get(target.id)?.current;
  return agent && agent.status !== 'closed' && target.key === draftKey(target.id) && !pendingAgents.has(target.key)
    && agentView.live && state.turn?.id === target.turnId && isRunning() && !state.cancelling && state.connection === 'live';
}
function syncAgentControls() {
  for (const button of $('agent-list').querySelectorAll('.agent-stop')) {
    button.disabled = !canAct({ id: button.dataset.id, key: draftKey(button.dataset.id), turnId: state.turn?.id });
  }
  if (!agentTarget || !$('agent-dialog').open) return;
  const available = canAct(agentTarget);
  $('agent-send').disabled = $('agent-followup').disabled = !available || !$('agent-input').value.trim();
  text('agent-hint', available || pendingAgents.has(agentTarget.key)
    ? '发送消息不会唤醒空闲的子 Agent。追加任务会让它继续工作。'
    : '当前回合暂时无法发送。草稿会保留在此页面。');
}
async function actOnAgent(target, action) {
  if (!canAct(target)) return;
  const generation = state.generation, { key, turnId, id } = target;
  const draft = action === 'interrupt' ? undefined : drafts.get(key);
  if (action !== 'interrupt' && !draft?.value.trim()) return;
  pendingAgents.add(key);
  $('agent-error').hidden = true;
  syncAgentControls();
  try {
    await state.client.agentAction(state.selectedId, turnId, id, action, draft?.value);
    if (draft && drafts.get(key) === draft) {
      drafts.delete(key);
      if (agentTarget?.key === key) {
        $('agent-input').value = '';
        $('agent-dialog').close();
      }
    }
  } catch (error) {
    if (generation !== state.generation) return;
    if ($('agent-dialog').open && agentTarget?.key === key) {
      text('agent-error', errorText(error)); $('agent-error').hidden = false;
    } else showNotice(errorText(error));
  } finally {
    pendingAgents.delete(key);
    syncAgentControls();
  }
}
$('agent-input').addEventListener('input', () => {
  const value = $('agent-input').value;
  if (value) drafts.set(agentTarget.key, { value });
  else drafts.delete(agentTarget.key);
  syncAgentControls();
});
$('agent-dialog').addEventListener('close', () => {
  if (!agentView.live || agentView.agents.get(agentTarget?.id)?.current.status === 'closed') {
    renderedAgents = null;
    renderAgents();
  }
});
$('agent-send').addEventListener('click', () => void actOnAgent(agentTarget, 'send'));
$('agent-followup').addEventListener('click', () => void actOnAgent(agentTarget, 'followup'));

// The same ledger serves the persistent session shortcut and each inspector
// scope. Avoid rebuilding it on every token from a streaming child.
let billing, billedSession, lastUsageEvent, billingScope = 'session';
function renderBillingRows(scope) {
  billingScope = scope;
  for (const button of $('billing-scopes').children) {
    button.setAttribute('aria-pressed', String(button.dataset.scope === scope));
  }
  const totals = billing[scope];
  $('billing-rows').replaceChildren(...usageRows(totals).map(([name, value]) => {
    const row = node('div');
    row.append(node('dt', '', name), node('dd', '', value));
    return row;
  }));
  $('billing-note').hidden = !totals.requests;
}
function renderBilling() {
  const last = lastBillingEvent(state.events);
  if (billing && lastUsageEvent === last && billedSession === state.selectedId) return;
  if (billedSession !== state.selectedId) billingScope = 'session';
  billedSession = state.selectedId;
  lastUsageEvent = last;
  billing = usageSummary(state.events);
  const { session } = billing;
  const shortcut = $('billing-summary');
  shortcut.hidden = !session.requests;
  const cost = session.costRequests ? '会话费用 ' + formatCost(session) : '会话用量';
  const metric = session.cacheRequests ? '缓存命中 ' + cacheRate(session)
    : (session.estimatedRequests ? '约 ' : '') + session.totalTokens.toLocaleString('zh-CN') + ' tokens';
  shortcut.title = cost + ' · ' + metric + ' · 查看明细（/usage）';
  text('billing-brief-cost', cost);
  text('billing-brief-metric', metric);
  renderBillingRows(billingScope);
}
function openBilling() {
  if ($('inspector').hidden) $('inspector-toggle').click();
  if (billingScope !== 'session') renderBillingRows('session');
  $('billing-scopes').firstElementChild.focus({ preventScroll: true });
  $('billing-section').scrollIntoView({ block: 'nearest' });
}
$('billing-summary').addEventListener('click', openBilling);
for (const button of $('billing-scopes').children) {
  button.addEventListener('click', () => renderBillingRows(button.dataset.scope));
}

function renderInspector() {
  renderBilling();
  renderJobs();
  renderAgents();
  const events = currentTurnEvents();
  const maxSteps = events.find(e => e.type === 'turn.started')?.maxSteps;
  const usage = events.findLast(e => e.type === 'context.usage');
  $('usage-section').hidden = !usage;
  if (usage) {
    const budget = usage.budget;
    const fallback = budget.source === 'fallback';
    const ratio = fallback ? usage.usedChars / budget.thresholdChars : usage.totalTokens / budget.windowTokens;
    const format = n => n.toLocaleString('zh-CN');
    text('usage-total', (usage.source === 'estimate' ? '约 ' : '') + format(usage.totalTokens)
      + (fallback ? '' : ' / ' + format(budget.windowTokens)) + ' tokens');
    $('usage-bar').value = Math.min(1, ratio);
    text('usage-detail', '最近请求 · ' + (usage.source === 'api' ? '接口返回' : '本地估算')
      + ' · 输入 ' + format(usage.inputTokens) + ' / 输出 ' + format(usage.outputTokens)
      + ' · ' + (fallback ? '字符预算' : '窗口') + '已用 ' + (ratio * 100).toFixed(1) + '% · 压缩阈值 '
      + (fallback ? format(budget.thresholdChars) + ' 字符' : format(budget.thresholdTokens) + ' tokens'));
  }
  const running = isRunning();
  const waiting = state.approvals.length || state.questions.length;
  const status = state.turn?.status;
  const statusInfo = state.questions.length ? ['等待你的回答', '回答或跳过提问后，Agent 将继续当前任务。', '?']
    : state.approvals.length ? ['等待你的审批', '确认工具操作后，Agent 将继续执行。', '◇']
    : running ? ['正在执行', 'Agent 正在分析任务并调用工具。', '◌']
    : state.jobs.some(job => job.status === 'running') ? ['后台命令运行中', '可在下方查看或停止命令。', '◌']
    : status === 'completed' ? ['执行完成', '本回合已完成，可以继续对话。', '✓']
    : status === 'cancelled' ? ['已停止', '本回合已取消，已有记录仍然保留。', '■']
    : status === 'failed' ? ['执行失败', '查看对话中的错误信息后再试。', '!']
    : ['准备就绪', '发送任务后，执行过程会显示在这里。', '◌'];
  text('run-status', statusInfo[0]);
  text('run-description', statusInfo[1]);
  text('run-status-symbol', statusInfo[2]);
  $('run-status-symbol').className = `run-status-symbol${running && !waiting ? ' running' : ''}`;
  text('model-count', String(events.filter(e => e.type === 'model.start').length));
  text('tool-count', String(events.filter(e => e.type === 'tool.start').length));
  const timeline = [];
  for (const event of events) {
    if (event.type === 'turn.started') timeline.push([event.trigger === 'job' ? '后台命令结束，继续会话' : '任务开始', 'turn.started']);
    if (event.type === 'model.start') timeline.push([`模型步骤 ${Number(event.step) + 1}` + (maxSteps ? ' / ' + maxSteps : ''), 'model.start']);
    if (event.type === 'tool.start') timeline.push([event.name, 'tool.start']);
    if (event.type === 'hook.end') timeline.push([`Hook · ${event.event}`, [event.source, event.status, event.message].filter(Boolean).join(' · ')]);
    if (event.type === 'extension.warning' || event.type === 'extension.diagnostic') timeline.push(['扩展提示', event.message]);
    if (event.type === 'approval.reviewing') timeline.push(['模型正在替你审批', event.name]);
    if (event.type === 'approval.result') {
      const label = event.source === 'rule' ? '命中已允许的命令'
        : event.source === 'reviewer' ? (event.approved ? '模型已批准' : '模型已拒绝')
        : event.commandPrefix ? '已记住命令规则' : (event.approved ? '你已批准' : '你已拒绝');
      timeline.push([label, event.commandPrefix || event.name]);
    }
    if (event.type === 'files.changed') timeline.push([event.agentPath ? '文件已修改 · ' + event.agentPath : '文件已修改', (event.paths || []).join(', ')]);
    if (event.type === 'context.trimmed') timeline.push([event.toolResults ? `已压缩 ${event.toolResults} 条工具结果` : '已精简旧轮次', 'context.trimmed']);
    if (event.type === 'turn.completed') timeline.push(['本回合完成', 'turn.completed']);
    if (event.type === 'turn.cancelled') timeline.push(['本回合已取消', 'turn.cancelled']);
    if (event.type === 'turn.failed') timeline.push(['本回合失败', 'turn.failed']);
  }
  const list = $('activity-list');
  list.replaceChildren();
  if (!timeline.length) list.append(node('li', 'activity-placeholder', '还没有执行记录'));
  for (const [label, detail] of timeline.slice(-6)) {
    const item = node('li', '', label);
    item.append(node('small', '', detail));
    list.append(item);
  }
}
// Only render images after the message is complete. Preview bytes stay in the UI.
function imageElement(path, title, markdown = false) {
  const card = node('span', 'chat-image'), button = node('button', 'chat-image-button', '正在读取图片…');
  const source = classifyImage(path, markdown);
  const caption = title || source?.path?.split('/').at(-1) || source?.host || '图片';
  button.type = 'button'; button.disabled = true;
  card.append(button, node('span', 'chat-image-title', caption));
  function fail(message) {
    button.disabled = true;
    button.textContent = message;
  }
  function display(src) {
    const img = node('img');
    img.alt = caption;
    img.referrerPolicy = 'no-referrer';
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const follow = atBottom(transcript);
      button.replaceChildren(img);
      button.disabled = false;
      button.title = '点击放大';
      button.onclick = () => {
        const dialog = node('dialog', 'chat-image-dialog');
        const close = node('button', '', '关闭');
        close.type = 'button'; close.onclick = () => dialog.close();
        dialog.append(close, img.cloneNode(), node('span', 'chat-image-title', caption));
        dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
        dialog.onclose = () => dialog.remove();
        card.append(dialog); dialog.showModal();
      };
      if (follow) transcript.scrollTop = transcript.scrollHeight;
    };
    img.onerror = () => fail('图片加载失败');
    img.src = src;
  }
  if (!source) fail('不支持该图片地址');
  else if (source.kind === 'inline') display(source.url);
  else if (source.kind === 'remote') {
    button.disabled = false;
    button.textContent = '加载外部图片 · ' + source.host;
    button.title = '将向此网站发起请求，不发送登录凭据';
    button.onclick = () => { button.disabled = true; button.textContent = '正在加载…'; display(source.url); };
  } else {
    void state.client.request('/images', { path: source.path }).then(result => display(result.data))
      .catch(error => fail(errorText(error)));
  }
  return card;
}

// Match ![alt](path) and ![alt](<path with spaces>). Leave inline code,
// escaped syntax, raw HTML and malformed destinations as ordinary text.
function inlineImages(block, value) {
  const pattern = /(?<!\\)!\[([^\]\n]{0,300})\]\((?:<([^>\n]+)>|([^\s()]+(?:\([^()\s]*\)[^\s()]*)*))(?:\s+"[^"\n]*")?\)|`[^`\n]*`/g;
  let start = 0, count = 0;
  const fragment = document.createDocumentFragment();
  for (const match of value.matchAll(pattern)) {
    if (match[1] === undefined) continue;
    if (++count > 16) break;
    fragment.append(value.slice(start, match.index), imageElement(match[2] || match[3], match[1], true));
    start = match.index + match[0].length;
  }
  if (start) block.replaceChildren(fragment, value.slice(start));
}

// Only a matching, standalone closing fence can activate a Canvas. Keep partial
// code and nested examples (e.g. triple ticks in a four-tick block) inert.
function* proseParts(content) {
  let offset = 0, fence;
  for (const match of content.matchAll(/^ {0,3}(`{3,}|~{3,})([^\n]*)/gm)) {
    const [, marker, info] = match;
    if (!fence) {
      if (marker.startsWith('`') && info.includes('`')) continue;
      if (match.index > offset) yield { value: content.slice(offset, match.index) };
      fence = { marker, language: info.trim(), code: true };
      offset = match.index + match[0].length + 1;
    } else if (marker.startsWith(fence.marker) && !info.trim()) {
      yield { ...fence, closed: true, value: content.slice(offset, match.index).replace(/\r?\n$/, '') };
      fence = undefined;
      offset = match.index + match[0].length;
    }
  }
  if (fence || offset < content.length) yield { ...fence, value: content.slice(offset) };
}

// Keep existing text and code nodes attached so selections and code scrollbars survive a delta.
function renderRichText(container, content, images = false, canvas = false) {
  let count = 0;
  for (const { code, language, closed, value } of proseParts(content)) {
    let block = container.children[count++];
    const card = canvas && closed && canvasFence(language, value);
    if (card) {
      const next = canvasElement(card);
      if (block) block.replaceWith(next);
      else container.append(next);
      continue;
    }
    if (block?.localName !== (code ? 'pre' : 'span')) {
      const next = code ? node('pre', 'code-block') : node('span');
      if (code) next.append(node('code'));
      if (block) block.replaceWith(next);
      else container.append(next);
      block = next;
    }
    if (images && !code && value.includes('![')) {
      block.textContent = value;
      inlineImages(block, value);
      continue;
    }
    const target = code ? block.firstChild : block;
    const textNode = target.firstChild;
    if (!textNode || !value.startsWith(textNode.data)) target.textContent = value;
    else if (value.length > textNode.length) textNode.appendData(value.slice(textNode.length));
  }
  while (container.children.length > count) container.lastElementChild.remove();
}
function messageElement(item) {
  const article = node('article', `message ${item.role}`);
  const assistant = item.role === 'assistant';
  article.append(node('div', `message-avatar${assistant ? ' agent-avatar' : ''}`, assistant ? 'k' : '你'));
  const body = node('div', 'message-content');
  body.append(node('span', 'message-label', assistant ? 'Kraken' : item.steered ? '你 · 调整任务' : '你'), node('div', 'message-text'));
  article.append(body);
  return article;
}
function pretty(value) {
  if (typeof value !== 'string') return JSON.stringify(value, null, 2) ?? '';
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
}
// Tool calls are immutable throughout a subscription. Reuse their validated
// cards when a sibling streams, and let the cache expire with the transcript.
const canvasCalls = new WeakMap();
function buildItems(streamedReply) {
  let modelStart, submitted, grouped = false;
  agentView = projectAgents(state.events, state.turn);
  const items = [], tools = new Map();
  function getTool(id, name) {
    if (tools.has(id)) return tools.get(id);
    const tool = { type: 'tool', id, name: name || 'tool', args: '', result: null, status: 'pending', grouped };
    tools.set(id, tool); items.push(tool); return tool;
  }
  for (const [index, event] of state.events.entries()) {
    if (event.type === 'turn.started') {
      submitted = undefined;
      grouped = false;
      tools.clear();
    }
    const activity = agentView.shortcuts.get(index);
    if (activity) {
      grouped = true;
      for (const tool of tools.values()) tool.grouped = true;
      if (!activity.tasks.size) items.push({ type: 'agents', id: index, content: '查看子 Agent 消息  ›' });
      for (const [agentId, task] of activity.tasks) {
        const progress = task.trace.step ? ' · 第 ' + task.trace.step + ' 步' : '';
        items.push({ type: 'agents', id: index + ':' + agentId, agentId, turnId: task.turnId,
          content: '子 Agent · ' + task.name + ' · ' + agentLabels[task.status] + progress + '  ›', task: task.task, path: task.path });
      }
    }
    if (event.type === 'turn.input') {
      submitted = event.content;
      items.push({ type: 'message', id: index, role: 'user', content: submitted });
    }
    if (event.type === 'turn.started' || event.type === 'model.start') modelStart = index;
    if (event.type === 'turn.completed' || event.type === 'turn.cancelled' || event.type === 'turn.failed') modelStart = undefined;
    if (event.type === 'message') {
      const message = event.message;
      if (!message || message.agentMail) continue;
      if (message.hookFeedback) items.push({ type: 'notice', id: index, content: message.content });
      else if (message.role === 'user' && message.jobResult) {
        const receipt = getTool(message.jobResult, '后台命令结果');
        receipt.status = 'completed';
        receipt.result = message.content.slice(message.content.indexOf('\n') + 1);
      } else if (message.role === 'user') {
        if (message.steered || message.content !== submitted) {
          items.push({ type: 'message', id: index, role: 'user', content: message.content, steered: message.steered });
        }
        submitted = undefined;
      }
      if (message.role === 'assistant') {
        const id = modelStart ?? index;
        modelStart = undefined;
        if (message.reasoningContent?.trim()) items.push({ type: 'reasoning', id, content: message.reasoningContent, open: message === streamedReply });
        if (message.content) items.push({ type: 'message', id, role: 'assistant', content: message.content });
        for (const call of message.toolCalls || []) {
          const tool = getTool(call.id, call.name); tool.name = call.name; tool.args = call.arguments;
          if (call.name === 'render_canvas') tool.call = call;
        }
      }
      if (message.role === 'tool') {
        const tool = getTool(message.toolCallId);
        tool.result = message.content;
        try { tool.status = JSON.parse(message.content).ok === false ? 'failed' : 'completed'; }
        catch { tool.status = 'completed'; }
      }
    }
    if (event.type === 'tool.start') getTool(event.callId, event.name).status = 'running';
    if (event.type === 'tool.end') getTool(event.callId, event.name).status = event.ok ? 'completed' : 'failed';
    if (event.type === 'turn.failed') items.push({ type: 'notice', id: index, error: true, content: `执行失败：${event.error || '未知错误'}` });
    if (event.type === 'turn.cancelled') items.push({ type: 'notice', id: index, content: '本回合已停止。你可以发送新的消息继续。' });
  }
  for (const item of items) {
    if (item.type !== 'tool' || item.status !== 'completed' || !item.result) continue;
    if (item.name === 'show_image') {
      try {
        const { ok, result } = JSON.parse(item.result);
        if (ok && typeof result?.path === 'string') { item.type = 'image'; item.image = result; }
      } catch { /* Keep the original tool card if the receipt cannot be read. */ }
    }
    if (item.name !== 'render_canvas' || !item.call) continue;
    if (!canvasCalls.has(item.call)) canvasCalls.set(item.call, parseCanvas(item.args));
    const card = canvasCalls.get(item.call);
    if (card) { item.type = 'canvas'; item.card = card; }
  }
  return { items: items.filter(visibleItem), nextReplyId: modelStart };
}
function reasoningElement(item) {
  const card = node('details', 'reasoning-card');
  card.open = Boolean(item.open);
  const summary = node('summary');
  summary.append(node('span', 'tool-arrow', '›'), node('span'));
  const body = node('div', 'reasoning-body');
  body.append(node('p', 'reasoning-caption', '模型接口返回的思考文本，不代表完整内部推理。'), node('div', 'message-text'));
  card.append(summary, body);
  return card;
}
function toolElement(tool) {
  const card = node('details', 'tool-card');
  const summary = node('summary');
  summary.append(node('span', 'tool-arrow', '›'), node('span', 'tool-name', tool.name), node('span', 'tool-status'));
  const body = node('div', 'tool-body');
  body.append(node('span', 'tool-label', `CALL ${tool.id || '—'}`));
  card.append(summary, body);
  return card;
}
function updateTool(card, tool, previous) {
  const labels = { pending: '待执行', running: isRunning() ? '执行中' : '未收到结果', completed: '已完成', failed: '未成功', interrupted: '已中断' };
  const status = card.querySelector('.tool-status');
  if (status.textContent !== labels[tool.status]) {
    status.className = `tool-status ${tool.status}`;
    status.textContent = labels[tool.status];
  }
  if (tool.name !== previous?.name) card.querySelector('.tool-name').textContent = tool.name;
  const body = card.querySelector('.tool-body');
  for (const [field, label] of [['args', '参数'], ['result', '结果']]) {
    if (!tool[field] || tool[field] === previous?.[field]) continue;
    let pre = body.querySelector(`.${field}`);
    if (!pre) { pre = node('pre', field); body.append(node('span', 'tool-label', label), pre); }
    pre.textContent = pretty(tool[field]);
  }
}
const atBottom = el => el.scrollHeight - el.clientHeight - el.scrollTop <= 1;
const transcript = $('messages-scroll');
let readingPanel = null;
transcript.addEventListener('scroll', ({ target }) => {
  if (target === transcript) readingPanel = null;
  else if (target.matches('.reasoning-body, .tool-body pre')) {
    if (!atBottom(target)) readingPanel = target;
    else if (readingPanel === target) readingPanel = null;
  }
}, true);

const rows = [];
let historyLength = 0, nextReplyId;
function liveItems() {
  const items = [], id = nextReplyId ?? state.events.length;
  if (state.reasoningDelta) items.push({ type: 'reasoning', id, content: state.reasoningDelta, open: true, generating: !state.delta });
  if (state.delta) items.push({ type: 'message', id, role: 'assistant', content: state.delta, streaming: true });
  else if (isRunning() && nextReplyId !== undefined && !state.approvals.length && !state.questions.length && !state.reasoningDelta) items.push({ type: 'thinking' });
  if (state.turn?.status === 'failed' && !state.events.some(e => e.type === 'turn.failed' && e.error === state.turn.error)) {
    items.push({ type: 'notice', error: true, content: `执行失败：${state.turn.error || '请检查服务端日志'}` });
  }
  return items;
}
function openCanvasUrl(value) {
  const url = canvasUrl(value);
  if (url) window.open(url, '_blank', 'noopener,noreferrer');
}

// A small Markdown subset for notes and graph nodes. Never interpret raw HTML,
// fenced examples or arbitrary URLs as browser markup.
function canvasMarkdown(content) {
  const doc = node('div', 'canvas-document');
  let images = 0;
  function inline(block, text) {
    const tokens = /(`[^\n`]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*)|(!?)\[([^\]\n]{0,300})\]\((?:<([^>\n]+)>|([^\s()]+))\)/g;
    let offset = 0;
    for (const m of text.matchAll(tokens)) {
      block.append(text.slice(offset, m.index));
      if (m[1]) {
        const tag = m[1][0] === '`' ? 'code' : m[1][0] === '~' ? 'del' : m[1].startsWith('**') ? 'strong' : 'em';
        const length = tag === 'code' || tag === 'em' ? 1 : 2;
        block.append(node(tag, '', m[1].slice(length, -length)));
      } else {
        const src = m[4] || m[5], url = canvasUrl(src);
        if (m[2] && images++ < 16) block.append(imageElement(src, m[3], true));
        else if (!m[2] && url) {
          const link = node('button', 'kc-open', m[3] || url);
          link.type = 'button';
          link.title = url;
          link.onclick = e => { if (e.isTrusted) openCanvasUrl(url); };
          block.append(link);
        } else block.append(m[0]);
      }
      offset = m.index + m[0].length;
    }
    block.append(text.slice(offset));
  }
  for (const { code, value } of proseParts(content)) {
    if (code) { doc.append(node('pre', 'code-block', value)); continue; }
    let group;
    for (const line of value.split(/\r?\n/)) {
      if (!line.trim()) { group = undefined; continue; }
      const prefix = line.match(/^ {0,3}(#{1,6}|>|[-+*]|\d+[.)])\s+/)?.[1];
      const tag = !prefix ? 'p' : prefix[0] === '#' ? 'h' + prefix.length :
        prefix === '>' ? 'blockquote' : /\d/.test(prefix) ? 'ol' : 'ul';
      if (group?.localName !== tag || tag.startsWith('h')) {
        group = node(tag);
        doc.append(group);
      }
      let block = group;
      if (tag === 'ol' || tag === 'ul') { block = node('li'); group.append(block); }
      else if (group.childNodes.length) group.append(node('br'));
      inline(block, prefix ? line.trimStart().slice(prefix.length).trimStart() : line);
    }
  }
  return doc;
}

function openCanvasViewer() {
  const dialog = node('dialog', 'kc-viewer'), header = node('header');
  dialog.setAttribute('aria-label', 'Canvas 预览');
  const close = node('button', '', '关闭');
  close.type = 'button';
  close.onclick = () => dialog.close();
  header.append(node('strong', '', 'Canvas 预览'), close);
  const body = node('div', 'kc-viewer-body'), editor = node('div', 'kc-editor'), result = node('div', 'kc-result');
  result.append(node('div', 'kc-empty', '选择示例、打开文件或粘贴 JSON 以预览画布。'));
  editor.append(canvasPicker(card => result.replaceChildren(canvasElement(card))));
  body.append(editor, result);
  dialog.append(header, body);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}

function canvasElement(card, expanded = false) {
  const section = node('section', 'canvas-preview');
  const header = node('header');
  const title = node('strong', '', card.title);
  const mode = node('button', '', '源码');
  const copy = node('button', '', '复制');
  const expand = node('button', '', expanded ? '关闭' : '放大');
  title.title = card.title;
  mode.type = copy.type = expand.type = 'button';
  header.append(title, node('small', '', card.language || card.format.toUpperCase()), mode, copy, expand);
  const body = node('div', 'canvas-body');
  const source = node('pre', 'canvas-source', card.content);
  source.hidden = true;
  const links = canvasLinks(card);
  const image = links ? undefined : canvasImage(card);
  const failed = () => body.replaceChildren(node('p', '', '预览失败，请查看源码。'));
  if (card.widget) {
    body.append(renderWidget(card, {
      openUrl: openCanvasUrl, image: imageElement, markdown: canvasMarkdown, embed: canvasElement,
    }));
  } else if (links) {
    const view = node('div', 'canvas-page');
    const frame = node('iframe', 'canvas-html');
    const hint = node('div', 'canvas-link-hint');
    const address = node('span');
    hint.append(address);
    frame.title = card.title;
    frame.setAttribute('sandbox', 'allow-same-origin');
    frame.onload = () => {
      if (!mountCanvas(frame, links, openCanvasUrl,
        url => { address.textContent = url; })) failed();
    };
    frame.onerror = failed;
    frame.src = '/canvas-frame.html';
    view.append(frame);
    body.append(view, hint);
  } else if (image) {
    const img = node('img');
    img.alt = card.title; img.draggable = false;
    img.onerror = failed;
    img.src = image; body.append(img);
  } else if (card.format === 'markdown') body.append(canvasMarkdown(card.content));
  else { body.append(node('pre', '', card.content)); mode.hidden = true; }
  mode.onclick = () => { body.hidden = !body.hidden; source.hidden = !body.hidden; mode.textContent = source.hidden ? '源码' : '预览'; };
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(card.content); copy.textContent = '已复制'; }
    catch { copy.textContent = '复制失败'; }
    setTimeout(() => { copy.textContent = '复制'; }, 1500);
  };
  expand.onclick = () => {
    if (expanded) { section.closest('dialog').close(); return; }
    const dialog = node('dialog', 'canvas-dialog');
    dialog.setAttribute('aria-label', card.title);
    const enlarged = canvasElement(card, true);
    if (body.hidden) enlarged.querySelector('header button').click();
    dialog.append(enlarged); section.append(dialog);
    dialog.onclose = () => dialog.remove();
    dialog.showModal();
  };
  section.append(header, body, source);
  return section;
}
function createRow(item) {
  if (item.type === 'image') return imageElement(item.image.path, item.image.title);
  if (item.type === 'canvas') return canvasElement(item.card);
  if (item.type === 'reasoning') return reasoningElement(item);
  if (item.type === 'message') return messageElement(item);
  if (item.type === 'tool') return toolElement(item);
  if (item.type === 'agents') {
    const button = node('button', 'agent-link');
    button.type = 'button';
    button.setAttribute('aria-controls', 'agent-section');
    button.dataset.id = item.agentId || '';
    button.append(node('strong', '', item.content));
    if (item.task) button.append(node('span', '', item.task));
    if (item.path) button.title = item.path;
    button.addEventListener('click', () => {
      if ($('inspector').hidden) $('inspector-toggle').click();
      const card = [...$('agent-list').querySelectorAll('.agent-item')].find(el => el.dataset.id === button.dataset.id);
      if (card) card.open = true;
      const task = [...(card?.querySelectorAll('.agent-task') ?? [])].find(el => el.dataset.turnId === button.dataset.turnId);
      const target = task || card || $('agent-section');
      (task?.querySelector('.agent-trace') || card?.firstElementChild || target).focus({ preventScroll: true });
      target.scrollIntoView({ block: 'start' });
    });
    return button;
  }
  if (item.type === 'thinking') {
    const thinking = node('div', 'thinking');
    thinking.append(node('span', 'thinking-dot'), 'Agent 正在处理…');
    return thinking;
  }
  return node('div', `turn-notice${item.error ? ' error' : ''}`, item.content);
}
function updateProse(element, item, previous) {
  const prose = element.querySelector('.message-text');
  if (item.content !== previous?.content || (previous?.streaming && !item.streaming)) {
    const body = item.type === 'reasoning' && element.querySelector('.reasoning-body');
    const follow = body && element.open && atBottom(body);
    const complete = item.type === 'message' && !item.streaming;
    renderRichText(prose, item.content, complete, complete && item.role === 'assistant');
    if (follow) body.scrollTop = body.scrollHeight;
  }
  if (item.type === 'reasoning' && (!previous || item.generating !== previous.generating)) {
    element.querySelector('summary span:last-child').textContent = item.generating ? '模型思考 · 生成中' : '模型思考';
  }
  if (item.type === 'message' && item.streaming !== previous?.streaming) {
    prose.classList.toggle('streaming-text', Boolean(item.streaming));
  }
}
// History grows by appending events. A streaming reply keeps its slot and ID when committed.
function renderRows(items, start = 0) {
  const follow = atBottom(transcript) && !(readingPanel?.clientHeight && !atBottom(readingPanel));
  const list = $('message-list');
  let index = start;
  for (const item of items) {
    const row = rows[index];
    let previous = row?.item, element = row?.element;
    if (!previous || previous.type !== item.type || previous.id !== item.id || previous.role !== item.role) {
      element = createRow(item);
      if (row) row.element.replaceWith(element);
      else list.append(element);
      previous = undefined;
    }
    if (item.type === 'message' || item.type === 'reasoning') updateProse(element, item, previous);
    else if (item.type === 'tool') updateTool(element, item, previous);
    else if (item.type === 'agents') {
      element.dataset.turnId = item.turnId || '';
      if (previous && item.content !== previous.content) element.firstElementChild.textContent = item.content;
      if (previous && item.task !== previous.task && element.lastElementChild?.localName === 'span') element.lastElementChild.textContent = item.task;
    } else if (item.type === 'notice' && previous && item.content !== previous.content) element.textContent = item.content;
    rows[index++] = { item, element };
  }
  while (rows.length > index) rows.pop().element.remove();
  if (!readingPanel?.isConnected) readingPanel = null;
  if (follow && !atBottom(transcript)) transcript.scrollTop = transcript.scrollHeight;
}
function renderConversation(streamedReply) {
  const history = buildItems(streamedReply);
  historyLength = history.items.length;
  nextReplyId = history.nextReplyId;
  $('welcome').hidden = historyLength > 0 || !state.connected;
  renderRows([...history.items, ...liveItems()]);
  renderInspector();
  renderControls();
}
let conversationRenderQueued = false, agentRenderQueued = false;
function scheduleConversationRender(agents = false) {
  agentRenderQueued ||= agents;
  if (conversationRenderQueued) return;
  conversationRenderQueued = true;
  requestAnimationFrame(() => {
    conversationRenderQueued = false;
    if (agentRenderQueued) { agentRenderQueued = false; renderConversation(); }
    else renderRows(liveItems(), historyLength);
  });
}
function questionField(question, index) {
  const field = node('fieldset', 'question-field');
  const legend = node('legend');
  const hint = question.multiSelect ? '多选' : question.options ? '单选' : '文字回答';
  legend.append(node('small', '', [index + 1, question.header, hint].filter(Boolean).join(' · ')), question.question);
  field.append(legend);
  const choices = node('div', 'question-choices');
  function choice(label, description) {
    const row = node('label'), input = node('input');
    input.type = question.multiSelect ? 'checkbox' : 'radio';
    input.name = `answer-${index}`;
    input.value = label;
    const caption = node('span', '', label);
    if (description) caption.append(node('small', '', description));
    row.append(input, caption);
    choices.append(row);
    return input;
  }
  const options = (question.options ?? []).map(option => choice(option.label, option.description));
  const other = options.length && !question.multiSelect ? choice('自定义') : null;
  if (options.length) field.append(choices);
  const custom = node('textarea');
  custom.placeholder = !options.length ? '填写你的回答' : other ? '或输入自定义回答' : '其他选择或补充说明（可选）';
  custom.setAttribute('aria-label', custom.placeholder);
  custom.rows = options.length ? 1 : 2;
  custom.maxLength = 1000;
  if (other) custom.addEventListener('input', () => { other.checked = true; });
  field.append(custom);
  return { field, read() {
    const selected = options.filter(input => input.checked).map(input => input.value);
    const text = !other || other.checked ? custom.value.trim() : '';
    return { selected, ...(text ? { text } : {}) };
  } };
}

// Keep the same form and draft across queue updates and reconnects for this request.
let questionCard;
function renderQuestion() {
  const panel = $('question-panel');
  const request = isRunning() && state.questions.find(item => item.turnId === state.turn.id);
  if (!request) {
    if (questionCard) { questionCard = null; panel.replaceChildren(); }
    return;
  }
  if (questionCard?.id === request.id) return questionCard.sync();
  const session = state.selectedId, generation = state.generation;
  const form = node('form', 'question-card');
  const heading = node('div', 'question-heading', '等待你的回答');
  heading.append(node('span', '', '回答会保存到会话并发送给模型，请勿填写密码或密钥。'));
  const body = node('div', 'question-body');
  const fields = request.questions.map(questionField);
  body.append(...fields.map(item => item.field));
  const actions = node('div', 'approval-actions');
  const progress = node('span', 'question-progress');
  const skip = node('button', '', '跳过提问'), submit = node('button', '', '提交回答');
  skip.type = 'button';
  submit.type = 'submit';
  actions.append(progress, skip, submit);
  form.append(heading, body, actions);
  let busy = false;
  function active() {
    return !busy && generation === state.generation && questionCard?.id === request.id
      && state.connected && state.connection === 'live' && !state.cancelling;
  }
  function sync() {
    const disabled = !active();
    for (const { field } of fields) field.disabled = disabled;
    skip.disabled = disabled;
    const count = fields.filter(({ read }) => {
      const answer = read();
      return answer.selected.length || answer.text;
    }).length;
    const label = `已回答 ${count}/${fields.length}`;
    if (progress.textContent !== label) progress.textContent = label;
    submit.disabled = disabled || count !== fields.length;
  }
  async function send(answers) {
    if (!active()) return;
    busy = true; sync();
    try { await state.client.answerQuestion(session, request.id, answers); }
    catch (error) {
      if (generation !== state.generation || questionCard?.id !== request.id) return;
      busy = false; sync();
      showNotice(`回答未提交：${errorText(error)}`);
    }
  }
  form.addEventListener('input', sync);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!submit.disabled) void send(fields.map(item => item.read()));
  });
  skip.addEventListener('click', () => { void send(null); });
  questionCard = { id: request.id, sync };
  sync();
  const follow = atBottom(transcript);
  panel.replaceChildren(form);
  if (follow) transcript.scrollTop = transcript.scrollHeight;
}
function renderApprovals() {
  const list = $('approval-list');
  list.replaceChildren();
  for (const approval of state.approvals) {
    const card = node('section', 'approval-card');
    const heading = node('div', 'approval-heading');
    heading.append(node('span', '', '◇'), [approval.agentPath, '需要确认', approval.name].filter(Boolean).join(' · '));
    card.append(heading, node('p', '', approval.effect === 'shell' ? '此命令将在本机执行，请核对后批准。' : '请检查以下操作内容，再决定是否继续。'), node('pre', 'approval-preview', approval.preview));
    const actions = node('div', 'approval-actions');
    const choices = [['拒绝', false, false]];
    if (approval.commandPrefix) {
      const script = approval.commandPrefix.startsWith('npm ');
      card.append(node('p', '', script ? '记住后会运行此工作区当时定义的同名脚本。' : '记住后也会允许此命令的常用显示参数。'));
      choices.push([`此工作区以后允许「${approval.commandPrefix}」`, true, true]);
    }
    choices.push(['批准本次操作', true, false]);
    for (const [label, approved, remember] of choices) {
      const button = node('button', '', label);
      button.type = 'button';
      button.disabled = state.pendingApprovals.has(approval.id) || state.connection !== 'live';
      button.addEventListener('click', () => { void decideApproval(approval.id, approved, remember); });
      actions.append(button);
    }
    card.append(actions); list.append(card);
  }
}
function renderQueue() {
  $('input-queue').hidden = !state.inputs.length;
  $('resume-follow-ups').hidden = isRunning() || !state.inputs.some(item => item.kind === 'follow_up');
  const rows = state.inputs.map(item => {
    const row = node('li', 'queued-input');
    const status = item.kind === 'follow_up' ? '下一轮' : isRunning() && item.turnId === state.turn.id ? '待调整' : '未送达';
    const remove = node('button', 'queue-button', '移除');
    remove.type = 'button';
    remove.disabled = state.connection !== 'live';
    remove.addEventListener('click', () => { void removeInput(item.id); });
    row.append(node('span', 'queued-input-kind', status), node('span', 'queued-input-text', item.message), remove);
    return row;
  });
  $('queued-inputs').replaceChildren(...rows);
}
function render() { renderSessions(); renderConversation(); renderApprovals(); renderQueue(); }
function consumeFrame(frame, generation) {
  if (generation !== state.generation) return;
  if (state.connection !== 'live') setConnection('live');
  if (frame.type === 'snapshot') {
    state.events = frame.snapshot.events;
    state.turn = frame.snapshot.turn;
    state.approvals = frame.snapshot.approvals;
    state.questions = frame.snapshot.questions ?? [];
    state.inputs = frame.snapshot.inputs ?? [];
    state.jobs = frame.snapshot.jobs ?? [];
    state.delta = frame.snapshot.draft?.answer ?? '';
    state.reasoningDelta = frame.snapshot.draft?.reasoning ?? '';
    mergeSession(frame.snapshot.session);
    render();
    return;
  }
  if (frame.sessionId !== state.selectedId) return;
  if (frame.type === 'state') {
    state.turn = frame.turn;
    state.approvals = frame.approvals;
    state.questions = frame.questions ?? [];
    state.inputs = frame.inputs ?? [];
    if (frame.turn?.status !== 'running') {
      state.delta = ''; state.reasoningDelta = ''; state.cancelling = false;
      void refreshSessions();
    }
    render();
  } else if (frame.type === 'jobs') {
    state.jobs = frame.jobs;
    renderSessions(); renderInspector();
  } else if (frame.type === 'event') {
    if (frame.event.type === 'model.delta') {
      if (frame.event.channel === 'reasoning') state.reasoningDelta += frame.event.text || '';
      else state.delta += frame.event.text || '';
      scheduleConversationRender();
    } else if (frame.event.type === 'agent.delta') {
      state.events = appendAgentDelta(state.events, frame.event);
      scheduleConversationRender(true);
    } else {
      const reply = frame.event.type === 'message' && frame.event.message?.role === 'assistant' ? frame.event.message : undefined;
      const streamedReply = state.reasoningDelta ? reply : undefined;
      state.events.push(frame.event);
      if (frame.event.type === 'model.start' || reply) {
        state.delta = ''; state.reasoningDelta = '';
      }
      if (frame.event.type === 'message' && frame.event.message?.role === 'user' && !frame.event.message.agentMail) void refreshSessions();
      renderConversation(streamedReply);
    }
  }
}
async function streamSession(id, generation, controller) {
  let attempts = 0;
  while (!controller.signal.aborted && generation === state.generation) {
    try {
      await state.client.watchSession(id, frame => { attempts = 0; consumeFrame(frame, generation); }, controller.signal);
      if (controller.signal.aborted) return;
      throw new Error('事件连接已断开');
    } catch (error) {
      if (controller.signal.aborted || generation !== state.generation) return;
      if (error.status === 401 || error.status === 403) {
        disconnect('本机服务拒绝了连接。请从服务启动时显示的本机地址打开控制台。');
        return;
      }
      if (error.status === 404 || error.status === 409) {
        controller.abort();
        state.stream = null;
        const recovery = ++state.generation;
        state.selectedId = null; state.events = []; state.turn = null;
        state.approvals = []; state.questions = []; state.inputs = []; state.jobs = []; state.delta = ''; state.reasoningDelta = ''; state.submitting = false; state.cancelling = false;
        state.pendingApprovals.clear();
        try { sessionStorage.removeItem(selectionKey); } catch { /* Optional preference. */ }
        showNotice('这个会话已不存在，或不属于当前工作区 / 模型。请选择其他会话，或新建会话。');
        setConnection('connecting'); render();
        try {
          const [info, sessions] = await Promise.all([state.client.info(), state.client.sessions()]);
          if (recovery !== state.generation) return;
          configure(info); state.sessions = sessions;
          setConnection('live'); render();
        } catch (refreshError) {
          if (recovery !== state.generation) return;
          disconnect(`无法重新加载会话：${errorText(refreshError)}。请刷新页面重试。`);
        }
        return;
      }
      setConnection('reconnecting');
      renderApprovals();
      renderQueue();
      if (attempts >= 2) showNotice('与 Agent Server 的连接已断开，正在重连。服务端任务会继续运行；重新连接后将恢复会话状态。');
      const delay = Math.min(8000, 1000 * 2 ** Math.min(attempts++, 3));
      await new Promise(resolve => {
        const timer = setTimeout(done, delay);
        function done() { clearTimeout(timer); controller.signal.removeEventListener('abort', done); resolve(); }
        controller.signal.addEventListener('abort', done, { once: true });
      });
      if (!controller.signal.aborted && generation === state.generation) showNotice('');
    }
  }
}
function disconnect(message) {
  state.stream?.abort(); ++state.generation;
  state.stream = null; state.connected = false;
  state.turn = null; state.approvals = []; state.questions = []; state.inputs = []; state.jobs = []; state.delta = ''; state.reasoningDelta = '';
  state.submitting = false; state.cancelling = false;
  state.pendingApprovals.clear();
  showNotice(message); setConnection('offline'); render();
}
const composerDrafts = new Map();
async function selectSession(id) {
  if (id === state.selectedId && state.stream && !state.stream.signal.aborted) return;
  state.stream?.abort();
  const generation = ++state.generation;
  const input = $('message-input');
  if (state.selectedId && input.value) composerDrafts.set(state.selectedId, input.value);
  // The first send creates its session before submitting the user's text.
  if (state.selectedId || !state.creating) input.value = composerDrafts.get(id) ?? '';
  composerDrafts.delete(id);
  state.selectedId = id;
  state.events = []; state.turn = null; state.approvals = []; state.questions = []; state.inputs = []; state.jobs = []; state.delta = ''; state.reasoningDelta = '';
  state.submitting = false; state.cancelling = false;
  state.pendingApprovals.clear();
  showNotice('');
  try {
    if (id) sessionStorage.setItem(selectionKey, id);
    else sessionStorage.removeItem(selectionKey);
  } catch { /* Optional preference. */ }
  setConnection(id ? 'connecting' : 'live');
  resizeComposer();
  render();
  void refreshActivity();
  if (!id) { state.stream = null; return; }
  const controller = new AbortController();
  state.stream = controller;
  void streamSession(id, generation, controller);
}
async function refreshModelSessions(client, info) {
  const current = state.info;
  const sessions = await client.sessions();
  if (state.info !== current) return;
  configure(info);
  state.sessions = sessions;
  if (state.selectedId && !sessions.some(session => session.id === state.selectedId)) await selectSession(null);
  renderSessions();
}
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || !state.connected || modelPicker.saving) return;
  void refreshActivity();
  const current = state.info;
  try {
    const info = await state.client.info();
    if (current !== state.info || modelPicker.saving) return;
    if (info.model !== current.model || info.modelProvider !== current.modelProvider || info.provider !== current.provider) {
      await refreshModelSessions(state.client, info);
    }
  } catch { /* Normal session reconnect handles transport errors. */ }
});
async function createSession() {
  if (!state.client || state.creating) return null;
  state.creating = true; renderControls();
  const generation = state.generation;
  try {
    const session = await state.client.createSession();
    mergeSession(session);
    if (generation !== state.generation) return null;
    await selectSession(session.id);
    closeMobileNav();
    $('message-input').focus();
    return session;
  } catch (error) {
    if (generation === state.generation) showNotice(`无法新建会话：${errorText(error)}`);
    return null;
  } finally { state.creating = false; renderControls(); }
}
async function sendMessage(kind) {
  const input = $('message-input');
  const message = input.value.trim();
  if (!message || !state.client || state.submitting || state.cancelling || state.connection !== 'live' || Boolean(kind) !== isRunning()) return;
  if (message === '/usage' || (message === '/canvas' && state.info?.provider !== 'demo')) {
    input.value = '';
    input.dispatchEvent(new Event('input'));
    if (message === '/usage') openBilling();
    else openCanvasViewer();
    return;
  }
  let generation = state.generation;
  if (!kind) transcript.scrollTop = transcript.scrollHeight;
  state.submitting = true; renderControls(); showNotice('');
  try {
    if (!state.selectedId) {
      const session = await createSession();
      if (!session) return;
      generation = state.generation;
      state.submitting = true;
    }
    const id = state.selectedId;
    const previousTurnId = state.turn?.id;
    if (kind) {
      await state.client.queueInput(id, previousTurnId, kind, message);
    } else {
      const turn = await state.client.startTurn(id, message);
      // The stream can finish before the command response arrives: do not rewind it.
      if (generation === state.generation && (!state.turn || state.turn.id === previousTurnId ||
          (state.turn.id === turn.id && state.turn.status === 'running'))) state.turn = turn;
    }
    if (generation !== state.generation) {
      if (composerDrafts.get(id)?.trim() === message) composerDrafts.delete(id);
      void refreshActivity();
      return;
    }
    if (input.value.trim() === message) input.value = '';
    resizeComposer(); render();
  } catch (error) {
    if (generation === state.generation) {
      if (typeof error.status === 'number' && error.status < 500) showNotice(`发送未被接受：${errorText(error)}`);
      else showNotice(`未收到明确的发送结果：${errorText(error)}。请求可能已被服务端接收，请先检查当前会话和执行状态，再决定是否重试；页面不会自动重发。`);
    }
  } finally {
    if (generation === state.generation) { state.submitting = false; renderControls(); }
  }
}
async function removeInput(inputId) {
  const generation = state.generation;
  try { await state.client.removeInput(state.selectedId, inputId); }
  catch (error) { if (generation === state.generation) showNotice(`移除失败：${errorText(error)}`); }
}
async function resumeFollowUps() {
  if (isRunning() || state.submitting || state.connection !== 'live') return;
  const generation = state.generation;
  state.submitting = true; renderControls(); showNotice('');
  try { await state.client.resumeFollowUps(state.selectedId); }
  catch (error) { if (generation === state.generation) showNotice(`无法继续队列：${errorText(error)}`); }
  finally {
    if (generation === state.generation) { state.submitting = false; renderControls(); }
  }
}
async function cancelTurn() {
  if (!state.turn || state.cancelling || !isRunning()) return;
  const id = state.selectedId, turnId = state.turn.id, generation = state.generation;
  state.cancelling = true; renderControls();
  try { await state.client.cancelTurn(id, turnId); }
  catch (error) { if (generation === state.generation) showNotice(`停止失败：${errorText(error)}`); }
  finally { if (generation === state.generation) { state.cancelling = false; renderControls(); } }
}
async function decideApproval(id, approved, remember) {
  if (state.pendingApprovals.has(id)) return;
  const generation = state.generation, session = state.selectedId;
  state.pendingApprovals.add(id); renderApprovals();
  try { await state.client.approve(session, id, approved, remember); }
  catch (error) { if (generation === state.generation) showNotice(`审批未提交：${errorText(error)}`); }
  finally {
    if (generation === state.generation) { state.pendingApprovals.delete(id); renderApprovals(); }
  }
}
async function connect() {
  setConnection('connecting'); render();
  try {
    state.client = new AgentClient(location.origin);
    const [info, sessions] = await Promise.all([state.client.info(), state.client.sessions()]);
    configure(info); state.sessions = sessions; state.connected = true;
    setConnection('live'); render();
    let selected;
    try { selected = sessionStorage.getItem(selectionKey); } catch { /* No saved selection. */ }
    if (sessions.some(session => session.id === selected)) await selectSession(selected);
    else if (sessions.length) await selectSession(sessions[0].id);
    else void refreshActivity();
    $('message-input').focus();
  } catch (error) {
    disconnect(`连接失败：${errorText(error)}。确认本机服务已启动后，刷新页面重试。`);
  }
}
const mobileNav = matchMedia('(max-width: 720px)');
const floatingInspector = matchMedia('(max-width: 1000px)');
const shell = document.querySelector('.app-shell');
function syncPanels() {
  const navOpen = mobileNav.matches ? $('sidebar').classList.contains('open') : !shell.classList.contains('nav-collapsed');
  const detailsOpen = !$('inspector').hidden;
  $('menu-toggle').setAttribute('aria-expanded', String(navOpen));
  $('inspector-toggle').setAttribute('aria-expanded', String(detailsOpen));
  $('panel-backdrop').hidden = !(mobileNav.matches && navOpen || floatingInspector.matches && detailsOpen);
}
function closeMobileNav() { $('sidebar').classList.remove('open'); syncPanels(); }
function closePanels() {
  if (!$('inspector').hidden) {
    $('inspector').hidden = true;
    $('inspector-toggle').focus();
  } else if ($('sidebar').classList.contains('open')) {
    $('menu-toggle').focus();
  }
  closeMobileNav();
}
function setSettingsBusy(busy) {
  state.settingsBusy = busy;
  for (const id of ['settings-approval', 'settings-effort', 'settings-request-timeout', 'settings-turn-timeout', 'settings-context-ratio', 'settings-context-window', 'save-settings']) $(id).disabled = busy;
  renderControls();
}
function settingsError(message = '') {
  text('settings-error', message); $('settings-error').hidden = !message;
}
function describeApproval() {
  text('settings-approval-help', policyHelp[$('settings-approval').value]);
}
function previewContextLimit() {
  const field = $('settings-context-window'), ratio = $('settings-context-ratio');
  const tokens = field.valueAsNumber;
  if (!field.validity.valid || !ratio.validity.valid) return;
  const hint = field.value === '' ? '自动探测模型窗口，保存后从下一轮生效。'
    : tokens === 0 ? '使用本地字符预算，压缩比例不生效。'
    : '预计用到 ' + Math.floor(tokens * (ratio.valueAsNumber / 100)).toLocaleString('zh-CN') + ' tokens 时自动压缩。';
  text('settings-context-budget', hint);
}
async function openSettings(focusApproval = false) {
  if (!state.connected || state.settingsBusy) return;
  const client = state.client;
  $('settings-approval-field').hidden = true;
  $('settings-dialog').showModal(); settingsError(); setSettingsBusy(true);
  try {
    const limits = await client.settings();
    if (client !== state.client) return;
    if (limits.approval) {
      const select = $('settings-approval');
      select.value = select.dataset.saved = limits.approval;
      $('settings-approval-field').hidden = false;
      describeApproval();
    }
    $('settings-effort').value = limits.reasoningEffort ?? 'auto';
    $('settings-request-timeout').value = String(Number((limits.requestTimeoutMs / 60000).toFixed(6)));
    $('settings-turn-timeout').value = String(Number((limits.turnTimeoutMs / 3600000).toFixed(6)));
    const budget = limits.contextBudget;
    $('settings-context').hidden = !budget;
    if (budget) {
      $('settings-context-ratio').value = String(Number((limits.contextCompactRatio * 100).toFixed(6)));
      $('settings-context-window').value = limits.contextWindowTokens ?? '';
      const format = value => value.toLocaleString('zh-CN');
      text('settings-context-budget', budget.source === 'fallback'
        ? `当前按 ${format(budget.thresholdChars)} 字符压缩。探测到窗口或手动填写后会使用比例。`
        : `${budget.source === 'api' ? '接口返回' : budget.source === 'profile' ? '模型预设' : '手动配置'}窗口 ${format(budget.windowTokens)} token，当前阈值约 ${format(budget.thresholdTokens)} token。`);
    }
    configure({ ...state.info, ...limits });
  } catch (error) { settingsError(`无法加载设置：${errorText(error)}`); }
  finally {
    setSettingsBusy(false);
    if (focusApproval && !$('settings-approval-field').hidden) $('settings-approval').focus();
  }
}
async function saveSettings() {
  if (!state.connected || state.settingsBusy) return;
  const client = state.client;
  const limits = {
    reasoningEffort: $('settings-effort').value,
    requestTimeoutMs: Math.round(Number($('settings-request-timeout').value) * 60000),
    turnTimeoutMs: Math.round(Number($('settings-turn-timeout').value) * 3600000),
  };
  const select = $('settings-approval');
  if (!$('settings-approval-field').hidden && select.value !== select.dataset.saved) limits.approval = select.value;
  if (!$('settings-context').hidden) {
    const window = $('settings-context-window').value;
    limits.contextWindowTokens = window === '' ? null : Number(window);
    limits.contextCompactRatio = Number($('settings-context-ratio').value) / 100;
  }
  settingsError(); setSettingsBusy(true);
  try {
    const saved = await client.updateSettings(limits);
    if (client !== state.client) return;
    configure({ ...state.info, ...saved });
    $('settings-dialog').close();
    showNotice('运行设置已保存到 .env，从下一轮任务生效。');
  } catch (error) { settingsError(`保存失败：${errorText(error)}`); }
  finally { setSettingsBusy(false); }
}
function resizeComposer() {
  const input = $('message-input'); input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
  renderControls();
}

const modelPicker = { providers: [], models: [], query: '', request: 0, saving: false };
function modelError(message = '') {
  text('model-error', message); $('model-error').hidden = !message;
}
function updateModelSave() {
  $('save-model').disabled = $('model-fields').disabled || !$('model-id').value.trim()
    || ($('model-key').required && !$('model-key').value.trim());
}
function renderModelList() {
  const list = $('model-list');
  const matches = modelPicker.models.filter(id => id.toLowerCase().includes(modelPicker.query.toLowerCase()));
  list.replaceChildren(...matches.map(id => new Option(id, id)));
  list.value = $('model-id').value.trim();
  list.hidden = !matches.length;
  if (modelPicker.models.length) {
    text('model-catalog-status', matches.length ? '' : '列表中没有匹配项，也可以直接使用输入的模型 ID。');
  }
  updateModelSave();
}
async function loadModelCatalog() {
  const request = ++modelPicker.request;
  const provider = $('model-provider').value, apiKey = $('model-key').value.trim();
  modelPicker.models = [];
  renderModelList();
  text('model-catalog-status', '正在读取模型列表…');
  try {
    const client = state.client;
    const result = apiKey ? await client.previewModelCatalog({ provider, apiKey }) : await client.modelSelection(provider);
    if (request !== modelPicker.request || !$('model-dialog').open) return;
    modelPicker.models = result.models;
    text('model-catalog-status', result.catalogError || (result.models.length ? '' : '暂无模型列表，可以手动输入模型 ID。'));
    renderModelList();
  } catch (error) {
    if (request === modelPicker.request && $('model-dialog').open) {
      text('model-catalog-status', `读取模型列表失败：${errorText(error)}。可以手动输入模型 ID。`);
    }
  }
}
function changeModelProvider() {
  const provider = modelPicker.providers.find(p => p.id === $('model-provider').value);
  $('model-key').value = '';
  $('model-key').required = !provider.configured;
  $('model-credentials').open = !provider.configured;
  text('model-key-status', provider.configured ? '已配置' : '待配置');
  text('model-key-label', `${provider.label} API Key`);
  $('model-key').placeholder = provider.configured ? '留空沿用现有 Key' : '输入此服务商的 Key';
  $('model-id').value = provider.model;
  modelPicker.query = '';
  modelError();
  if (provider.id === 'volcengine' && !provider.configured) {
    ++modelPicker.request;
    modelPicker.models = []; renderModelList();
    text('model-catalog-status', '填写 Key 后，可点击「读取模型」查看列表。');
  } else { void loadModelCatalog(); }
}
async function openModelPicker() {
  const dialog = $('model-dialog');
  if (!state.connected || dialog.open) return;
  const request = ++modelPicker.request;
  $('model-fields').disabled = true;
  $('model-key').value = ''; $('model-id').value = '';
  $('model-list').hidden = true; $('model-credentials').open = false;
  $('model-provider').replaceChildren(); text('model-key-status', '');
  modelError(); updateModelSave();
  text('model-catalog-status', '正在读取服务商设置…');
  dialog.showModal();
  try {
    const selection = await state.client.modelSelection();
    if (request !== modelPicker.request || !dialog.open) return;
    modelPicker.providers = selection.providers;
    const select = $('model-provider');
    select.replaceChildren(...selection.providers.map(p => new Option(p.label, p.id)));
    select.value = selection.active.provider || selection.providers.find(p => p.configured)?.id || selection.providers[0].id;
    $('model-fields').disabled = false;
    changeModelProvider();
    select.focus();
  } catch (error) {
    if (request === modelPicker.request && dialog.open) {
      text('model-catalog-status', '');
      modelError(`无法读取服务商设置：${errorText(error)}`);
    }
  }
}
async function saveModelSelection() {
  if (!state.connected || $('save-model').disabled || modelPicker.saving) return;
  const provider = $('model-provider').value, model = $('model-id').value.trim(), apiKey = $('model-key').value.trim();
  ++modelPicker.request;
  modelPicker.saving = true;
  $('model-fields').disabled = true; $('close-model').disabled = true;
  modelError(); updateModelSave();
  const client = state.client;
  try {
    const saved = await client.saveModelSelection({ provider, model, ...(apiKey ? { apiKey } : {}) });
    $('model-key').value = '';
    configure({ ...state.info, provider: 'compatible', modelProvider: saved.active.provider, model: saved.active.model });
    try {
      const info = await client.info();
      await refreshModelSessions(client, info);
      showNotice(`已选择 ${providerLabels[info.modelProvider] || info.provider} · ${info.model}，从下一轮任务生效。`);
    } catch { showNotice('模型已保存。请刷新页面以重新加载会话列表。'); }
    $('model-dialog').close();
  } catch (error) {
    modelError(`保存失败：${errorText(error)}`);
  } finally {
    modelPicker.saving = false;
    $('model-fields').disabled = false; $('close-model').disabled = false; updateModelSave();
  }
}
$('open-model-picker').addEventListener('click', () => { void openModelPicker(); });
$('close-model').addEventListener('click', () => $('model-dialog').close());
$('model-dialog').addEventListener('cancel', event => { if (modelPicker.saving) event.preventDefault(); });
$('model-dialog').addEventListener('close', () => { ++modelPicker.request; $('model-key').value = ''; });
$('model-provider').addEventListener('change', changeModelProvider);
$('model-key').addEventListener('input', () => {
  ++modelPicker.request; modelPicker.models = []; renderModelList();
  text('model-catalog-status', '点击「读取模型」获取列表，或直接输入模型 ID。');
});
$('load-models').addEventListener('click', () => { void loadModelCatalog(); });
$('model-id').addEventListener('input', () => { modelPicker.query = $('model-id').value.trim(); renderModelList(); });
$('model-list').addEventListener('change', () => { $('model-id').value = $('model-list').value; updateModelSave(); });
$('model-form').addEventListener('submit', event => { event.preventDefault(); void saveModelSelection(); });

async function openExtensions() {
  const dialog = $('extensions-dialog'), list = $('extension-list'), client = state.client;
  if (!client || dialog.open) return;
  dialog.showModal();
  list.textContent = '正在读取扩展…';
  try {
    const catalog = await client.extensions();
    if (client !== state.client || !dialog.open) return;
    list.replaceChildren();
    list.append(node('h3', '', '可用技能'));
    if (!catalog.skills.length) list.append(node('p', '', '将 SKILL.md 放在工作区的 .agents/skills/<名称>/ 中，或在 config.json 中启用插件。'));
    for (const skill of catalog.skills) {
      const button = node('button', 'skill-choice');
      button.type = 'button';
      button.append(node('strong', '', skill.name), node('span', '', skill.description));
      button.addEventListener('click', () => {
        dialog.close();
        const input = $('message-input'), start = input.selectionStart, end = input.selectionEnd;
        const gap = start && !/\s/.test(input.value[start - 1]) ? ' ' : '';
        input.setRangeText(gap + '$' + skill.name + ' ', start, end, 'end');
        resizeComposer();
        input.focus();
      });
      list.append(button);
    }
    if (catalog.plugins.length) list.append(node('h3', '', '已启用插件'));
    for (const plugin of catalog.plugins) {
      const row = node('div', 'plugin-details');
      row.append(node('strong', '', plugin.name + (plugin.version ? ' · ' + plugin.version : '')));
      if (plugin.description) row.append(node('span', '', plugin.description));
      if (plugin.hookEvents.length) row.append(node('span', '', 'Hooks · ' + plugin.hookEvents.join('、')));
      if (plugin.mcpServers.length) row.append(node('span', '', 'MCP · ' + plugin.mcpServers.join('、')));
      list.append(row);
    }
    const standalone = catalog.hooks.filter(hook => !catalog.plugins.some(plugin => plugin.name === hook.source));
    if (standalone.length) {
      list.append(node('h3', '', '独立 Hooks'));
      for (const hook of standalone) list.append(node('p', '', hook.event + ' · ' + hook.source));
    }
    for (const warning of catalog.diagnostics) list.append(node('p', 'settings-error', warning));
  } catch (error) { list.textContent = '无法读取扩展。' + errorText(error); }
}
$('open-extensions').addEventListener('click', () => { void openExtensions(); });
$('composer-form').addEventListener('submit', event => { event.preventDefault(); void sendMessage(); });
$('message-input').addEventListener('input', resizeComposer);
$('message-input').addEventListener('keydown', event => {
  // Some browsers end composition before dispatching its confirming Enter.
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void sendMessage(isRunning() ? 'steer' : undefined);
});
$('steer-turn').addEventListener('click', () => { void sendMessage('steer'); });
$('follow-up-turn').addEventListener('click', () => { void sendMessage('follow_up'); });
$('resume-follow-ups').addEventListener('click', () => { void resumeFollowUps(); });
$('new-session').addEventListener('click', () => { void createSession(); });
$('top-new-session').addEventListener('click', () => { void createSession(); });
$('open-canvas').addEventListener('click', () => { closeMobileNav(); openCanvasViewer(); });
$('open-settings').addEventListener('click', () => { closeMobileNav(); void openSettings(); });
$('composer-permission').addEventListener('click', () => { void openSettings(true); });
$('settings-approval').addEventListener('change', describeApproval);
$('close-settings').addEventListener('click', () => $('settings-dialog').close());
$('settings-context-window').addEventListener('input', previewContextLimit);
$('settings-context-ratio').addEventListener('input', previewContextLimit);
$('settings-form').addEventListener('submit', event => { event.preventDefault(); void saveSettings(); });
$('cancel-turn').addEventListener('click', () => { void cancelTurn(); });
$('copy-session-id').addEventListener('click', async () => {
  const id = state.selectedId;
  if (!id) return;
  try {
    await navigator.clipboard.writeText(id);
    if (state.selectedId !== id) return;
    text('copy-session-id', '已复制');
    setTimeout(() => { text('copy-session-id', '复制'); }, 1800);
  } catch {
    if (state.selectedId !== id) return;
    const range = document.createRange();
    range.selectNodeContents($('current-session-id'));
    const selection = window.getSelection();
    selection?.removeAllRanges(); selection?.addRange(range);
    showNotice('浏览器未允许自动复制，已选中会话 ID。可手动复制，并用于 CLI 的 --session 参数。');
  }
});
$('suggestions').addEventListener('click', event => {
  const button = event.target.closest('button[data-prompt]');
  if (!button) return;
  $('message-input').value = button.dataset.prompt; resizeComposer(); $('message-input').focus();
});
$('menu-toggle').addEventListener('click', () => {
  if (mobileNav.matches) {
    $('inspector').hidden = true;
    $('sidebar').classList.toggle('open');
  } else { shell.classList.toggle('nav-collapsed'); }
  syncPanels();
});
$('inspector-toggle').addEventListener('click', () => {
  const inspector = $('inspector');
  inspector.hidden = !inspector.hidden;
  closeMobileNav();
  if (!inspector.hidden && floatingInspector.matches) $('close-inspector').focus();
});
$('close-inspector').addEventListener('click', closePanels);
$('panel-backdrop').addEventListener('click', closePanels);
mobileNav.addEventListener('change', closeMobileNav);
floatingInspector.addEventListener('change', syncPanels);
syncPanels();
document.addEventListener('keydown', event => {
  if (document.querySelector('dialog[open]')) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault(); if (state.connected) void createSession();
  }
  if (event.key === 'Escape') closePanels();
});
window.addEventListener('beforeunload', () => state.stream?.abort());
void connect();

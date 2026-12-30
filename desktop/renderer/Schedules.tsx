import { useEffect, useRef, useState } from 'react';
import { CalendarClock, ChevronDown, CircleAlert, Folder, History, LoaderCircle, MessageCircle, Pause, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import type { Project, ScheduleAction, ScheduleCadence, ScheduleInput, ScheduleRun, ScheduledTask } from '../shared.js';
import { Dialog, permissions } from './Settings.js';
import { errorText, type Workspace } from './useWorkspace.js';
import './schedules.css';

const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
const week = [1, 2, 3, 4, 5, 6, 0];
const statuses = { running: '运行中', completed: '已完成', failed: '失败', cancelled: '已停止', interrupted: '已中断' };
const stamp = (at: number) => new Date(at).toLocaleString('zh-CN', { hour12: false });
function localDateTime(at: number) {
  const local = new Date(at);
  return new Date(at - local.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
}
function cadenceText(cadence: ScheduleCadence) {
  switch (cadence.kind) {
    case 'once': return '仅一次 · ' + stamp(cadence.at);
    case 'interval': return '每 ' + cadence.minutes + ' 分钟';
    case 'daily': return '每天 ' + cadence.time;
    case 'weekly': return '每周' + week.filter(n => cadence.days.includes(n)).map(n => weekdays[n]).join('、') + ' ' + cadence.time;
  }
}

function ScheduleForm({ project, task, cancel, save }: {
  project: Project; task?: ScheduledTask; cancel(): void; save(input: ScheduleInput): void;
}) {
  const cadence = task?.cadence;
  const [kind, setKind] = useState<ScheduleCadence['kind']>(cadence?.kind ?? 'daily');
  const [at, setAt] = useState(() => localDateTime(cadence?.kind === 'once' && cadence.at > Date.now()
    ? cadence.at : Math.ceil(Date.now() / 60000) * 60000 + 3600000));
  const [time, setTime] = useState(cadence && 'time' in cadence ? cadence.time : '09:00');
  const [minutes, setMinutes] = useState(cadence?.kind === 'interval' ? String(cadence.minutes) : '60');
  const [days, setDays] = useState(cadence?.kind === 'weekly' ? cadence.days : [1, 2, 3, 4, 5]);
  const demo = project.settings.provider === 'demo';
  const expired = cadence?.kind === 'once' && cadence.at <= Date.now();
  const invalidTime = kind === 'once' && !(Date.parse(at) > Date.now());
  return <form className="schedule-form" onSubmit={event => {
    event.preventDefault();
    if (invalidTime || kind === 'weekly' && !days.length) return;
    const data = new FormData(event.currentTarget);
    save({
      name: String(data.get('name')).trim(), prompt: String(data.get('prompt')).trim(),
      cadence: kind === 'once' ? { kind, at: Date.parse(at) } : kind === 'interval' ? { kind, minutes: Number(minutes) }
        : kind === 'weekly' ? { kind, days, time } : { kind, time },
    });
  }}>
    <label>任务名称
      <input name="name" autoFocus required maxLength={80} defaultValue={task?.name} placeholder="例如，每日项目检查" />
    </label>
    <label>任务内容
      <textarea name="prompt" required maxLength={32000} rows={3} defaultValue={task?.prompt}
        placeholder={demo ? '离线 Demo 请填写预设指令，例如 /files' : '告诉 Kraken 要做什么，以及如何汇报结果…'} />
    </label>
    <div className="schedule-time">
      <label>重复方式
        <select name="kind" value={kind} onChange={e => setKind(e.target.value as ScheduleCadence['kind'])}>
          <option value="once">仅一次</option><option value="interval">固定间隔</option>
          <option value="daily">每天</option><option value="weekly">每周</option>
        </select>
      </label>
      {kind === 'once' ? <label>运行时间（本地）
        <input name="at" type="datetime-local" required step={1} value={at} onChange={e => setAt(e.target.value)} />
      </label> : kind === 'interval' ? <label>间隔（分钟）
        <input name="minutes" type="number" required min={1} max={525600} value={minutes} onChange={e => setMinutes(e.target.value)} />
      </label> : <label>运行时间（本地）
        <input name="time" type="time" required value={time} onChange={e => setTime(e.target.value)} />
      </label>}
    </div>
    {kind === 'weekly' && <div className="schedule-days" role="group" aria-label="选择星期">
      {week.map(day => <button key={day} data-day={day} type="button" aria-pressed={days.includes(day)}
        onClick={() => setDays(old => old.includes(day) ? old.filter(n => n !== day) : [...old, day])}>周{weekdays[day]}</button>)}
    </div>}
    {invalidTime && <p className="warning">请选择未来的时间。</p>}
    {kind === 'weekly' && !days.length && <p className="warning">请至少选择一天。</p>}
    {expired && kind === 'once' && <p>原定时间已过，请确认新的运行时间。</p>}
    <p className="schedule-note">每次在新会话中使用项目当前的模型和权限（{permissions[project.settings.approval]}）。
      {project.settings.approval === 'full-auto' && '完全权限下，已授权的操作将直接执行。'}
      {task && !task.enabled && cadence?.kind !== 'once' && '保存后仍为暂停状态。'}</p>
    <div className="dialog-actions">
      <button type="button" className="secondary" onClick={cancel}>取消</button>
      <button type="submit" className="primary" disabled={invalidTime || kind === 'weekly' && !days.length}>{task ? '保存修改' : '创建任务'}</button>
    </div>
  </form>;
}

function ScheduleItem({ task, workspace: w, close, edit, act }: {
  task: ScheduledTask; workspace: Workspace; close(): void; edit(): void; act(action: ScheduleAction): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const { cadence, runs, nextRun, enabled, name } = task;
  const latest = runs[0];
  const running = latest?.status === 'running';
  function status(run: ScheduleRun) {
    if (run.status !== 'running') return statuses[run.status];
    const active = w.activity[w.view!.project.workspaceId]?.find(item => item.sessionId === run.sessionId);
    return active?.approvals ? '等待审批' : active?.questions ? '等待回答' : statuses.running;
  }
  const once = cadence.kind === 'once';
  const done = once && !enabled && nextRun === null && !!latest;
  const expired = once && !enabled && cadence.at <= Date.now();
  const next = nextRun !== null ? nextRun <= Date.now() ? '等待空闲' : '下次 ' + stamp(nextRun)
    : done ? running ? '本次运行后结束' : '已结束' : expired ? '已过期，请编辑时间' : '已暂停';
  return <section className="schedule-item" data-id={task.id} data-enabled={enabled} data-status={latest?.status ?? ''}>
    <div className="row">
      <strong className="ellipsis" title={name}>{name}</strong>
      <small className="schedule-next">{next}</small>
    </div>
    <p className="schedule-cadence">{cadenceText(cadence)}</p>
    <p className="schedule-prompt ellipsis" title={task.prompt}>{task.prompt}</p>
    <div className="row schedule-controls">
      <button className="schedule-history" aria-expanded={expanded} disabled={!latest} onClick={() => setExpanded(!expanded)}>
        <History />{latest ? '运行记录 · ' + status(latest) : '暂无记录'}{latest && <ChevronDown />}</button>
      <button className="small schedule-run" disabled={running} title={once && !done ? '现在运行，原定时间不再重复' : '立即运行一次'}
        onClick={() => act('run')}><Play />立即运行</button>
      {!done && !expired && <button className="small schedule-pause" onClick={() => act(enabled ? 'pause' : 'resume')}>
        {enabled ? <><Pause />暂停</> : '恢复'}</button>}
      <button className="icon schedule-edit" title="编辑" aria-label={'编辑 ' + name} disabled={running} onClick={edit}><Pencil /></button>
      <button className="icon schedule-delete" title="删除" aria-label={'删除 ' + name} disabled={running}
        onClick={() => setDeleting(!deleting)}><Trash2 /></button>
    </div>
    {deleting && !running && <div className="row schedule-confirm">
      <span>删除此任务？已生成的会话会保留。</span>
      <button className="small" onClick={() => setDeleting(false)}>取消</button>
      <button className="small danger schedule-confirm-delete" onClick={() => act('delete')}>确认删除</button>
    </div>}
    {expanded && <ol className="schedule-runs">
      {runs.map((run, i) => {
        const session = w.view!.sessions.find(item => item.id === run.sessionId);
        return <li key={i}>
          <div className="row">
            <time>{stamp(run.startedAt)}</time><span>{status(run)}</span>
            {session ? <button className="schedule-session" onClick={() => { close(); w.switchSession(session); }}>
              <MessageCircle />打开会话</button> : run.sessionId && run.status !== 'running' && <span>会话已归档或删除</span>}
          </div>
          {run.error && <p className="warning">{run.error}</p>}
        </li>;
      })}
    </ol>}
  </section>;
}

export function SchedulesDialog({ workspace: w, close }: { workspace: Workspace; close(): void }) {
  const { project } = w.view!;
  const id = project.workspaceId;
  const [items, setItems] = useState<ScheduledTask[]>();
  const [editing, setEditing] = useState<ScheduledTask | 'new'>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  useEffect(() => {
    async function refresh() {
      const seq = ++revision.current;
      try {
        const list = await window.kraken.listSchedules(id);
        if (seq === revision.current) setItems(list);
      } catch (reason) { if (seq === revision.current) setError(errorText(reason)); }
    }
    const off = window.kraken.onHostEvent(event => {
      if (event.type === 'schedules' && event.workspaceId === id) void refresh();
    });
    void refresh();
    return () => { ++revision.current; off(); };
  }, [id]);
  // Busy projects do not emit a launch event until they are idle.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let due = Infinity;
    for (const { nextRun, cadence } of items ?? []) {
      const at = nextRun ?? (cadence.kind === 'once' ? cadence.at : null);
      if (at && at > now) due = Math.min(due, at);
    }
    if (due === Infinity) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(1, Math.min(60_000, due - Date.now())));
    return () => clearTimeout(timer);
  }, [items, now]);
  function edit(item?: ScheduledTask | 'new') { setEditing(item); setError(''); }
  async function change(send: () => Promise<ScheduledTask[]>) {
    if (busy) return;
    setBusy(true); setError('');
    const seq = ++revision.current;
    try {
      const list = await send();
      if (seq === revision.current) setItems(list);
      setEditing(undefined);
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }
  return <Dialog title="定时任务" close={() => { if (!busy) close(); }}>
    <fieldset className="schedules" disabled={busy} aria-busy={busy}>
      <div className="row schedule-head">
        <Folder /><span className="ellipsis" title={project.path}>{project.name}</span>
        {editing ? <strong>{editing === 'new' ? '新建任务' : '编辑任务'}</strong>
          : <button className="primary schedule-add" disabled={!items} onClick={() => edit('new')}><Plus />新建任务</button>}
      </div>
      {error && <p role="alert" className="warning"><CircleAlert />{error}</p>}
      {editing ? <ScheduleForm project={project} task={editing === 'new' ? undefined : editing} cancel={() => edit()}
        save={input => void change(() => window.kraken.saveSchedule(id, input, editing === 'new' ? undefined : editing.id))} />
        : <>
          {!items ? !error && <LoaderCircle className="spin" /> : !items.length ?
            <div className="schedule-empty"><CalendarClock /><strong>还没有定时任务</strong>
              <p>安排一次运行，或按间隔、每天、每周重复执行。</p></div> :
            <div className="schedule-list">{items.map(task => <ScheduleItem key={task.id} task={task} workspace={w}
              close={close} edit={() => edit(task)} act={action => void change(() => window.kraken.scheduleAction(id, task.id, action))} />)}</div>}
          <p className="schedule-note">请保持 Kraken 运行。项目忙时等待空闲，重启或唤醒后每个任务只补跑一次。</p>
        </>}
    </fieldset>
  </Dialog>;
}

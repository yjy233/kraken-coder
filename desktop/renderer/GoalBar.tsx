import { CheckCircle2, ChevronRight, CirclePause, Play, Target, X } from 'lucide-react';
import type { GoalState } from '../shared.js';
import type { Workspace } from './useWorkspace.js';

const labels = { active: '执行中', paused: '已暂停', completed: '已完成', blocked: '遇到阻碍', cancelled: '已取消' };

export function GoalBar({ workspace: w, goal }: { workspace: Workspace; goal: GoalState }) {
  const { status, objective, turns, reason } = goal;
  const active = status === 'active', resumable = status === 'paused' || status === 'blocked';
  const disabled = w.offline || w.opening || w.busy.includes('goal');
  const run = (action: 'pause' | 'resume' | 'cancel') => void w.act('goal', target => window.kraken.goalAction(target, action));
  return <div className={'goal-bar ' + status}>
    <details>
      <summary title={objective}>
        {status === 'completed' ? <CheckCircle2 /> : <Target />}
        <strong>目标 · {labels[status]}</strong>
        <span className="ellipsis">{resumable && reason ? reason : objective}</span>
        <small>{turns} 轮</small><ChevronRight className="caret" />
      </summary>
      <div className="goal-detail">
        <p>{objective}</p>
        {reason && <p>{reason}</p>}
      </div>
    </details>
    {(active || resumable) && <div className="goal-controls">
      <button className="icon" aria-label={active ? '暂停目标' : '继续目标'} title={active ? '暂停目标' : '继续目标'}
        disabled={disabled} onClick={() => run(active ? 'pause' : 'resume')}>{active ? <CirclePause /> : <Play />}</button>
      <button className="icon" aria-label="取消目标" title="取消目标" disabled={disabled} onClick={() => run('cancel')}><X /></button>
    </div>}
  </div>;
}
